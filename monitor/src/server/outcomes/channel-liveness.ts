// Outcomes screen, recording-channel watchdog: the per-channel peaks and last record
// of GET /api/outcomes/channel-liveness, and the thresholds that turn them into an
// eligible / alerting verdict. The query via $queryRaw template-tag (Prisma parameter
// binding → no injection). No request parsing and no HTTP status here —
// routes/outcomes.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type { ChannelLivenessChannel, ChannelLivenessWindowDays } from "../types/outcomes.js";
import { buildUtcDayWindowFilter } from "./attribution-daily.js";

// /channel-liveness: recording-channel watchdog thresholds — the SINGLE definition,
// echoed to every consumer in the response so the dashboard card and doctor §16 read
// a verdict rather than re-deriving one.
//
// Calibrated against the false-positive population, not against the incident alone.
// Replaying the rule hourly over a month of this machine's own outcomes, a window that
// contains the outage which motivated the watchdog, separates the two candidate shapes:
//
//   peak-over-window eligibility + 6h bound   many alerting spans, one real → low precision, often alerting
//   recency-gated eligibility  + 24h bound    one alerting span, the real one → full precision, rarely alerting
//
// Two findings drove the shape, and neither is visible from the incident:
//
//   1. The bound alone cannot separate them. Routine whole-day idleness came within a
//      few hours of the outage's own length, so the flat band that catches one and not
//      the other is narrow and a single longer day off closes it; a bound past the
//      outage's length stops alerting on the outage itself. Deriving the bound from each
//      channel's own recent maximum gap scores well and is disqualified for a worse
//      reason — the outage enters its own history and lifts the bar above its own length
//      for the days after it, so the instrument mutes itself exactly once it fires.
//   2. The false positives were not long silences but channels that had STOPPED BEING
//      USED. Peak-over-the-window asks "was this channel busy at some point in 7
//      days", which stays true for a week after a channel legitimately winds down —
//      completion-synthesized bursts well past the floor and then goes quiet for days by
//      design. Gating the floor on RECENT volume asks the question that makes silence
//      news: is the channel busy NOW and yet silent?
//
// With the eligibility question fixed, the bound is insensitive across a wide band
// around one day (every bound in it catches the outage and nothing else over the same
// replay), so 24h is chosen for a reason outside the sample: a silence of a full day
// has covered every hour of the clock, so it can never be explained away by when the
// machine happens to be idle.
//
// Accepted cost, stated rather than hidden: coverage is intermittent. While a channel
// is itself running below the floor, its silence is not watched at all — on a quiet
// week structuredoutput-completion drops to a recent peak below the floor and stops
// being eligible. That is the floor's original premise (a channel not carrying volume is
// not news) made CURRENT instead of week-stale, and it is the price of the precision above.
export const CHANNEL_ELIGIBILITY_DAILY_FLOOR = 100;
// COUPLED to the bound below, and strictly greater than it (pinned by a test): an
// outage suppresses the very rows that keep its channel eligible, so a recency window
// that closed first would switch the alert off partway through the outage it exists to
// report. Measured — at 1 day the incident stops alerting at every bound above 12h.
//
// DELAYED, NOT PREVENTED — the residual this ordering buys time against rather than
// closing, stated so the alert is not read as latching: the recency window is measured
// in whole UTC days, so once the last qualifying day falls behind
// date_trunc('day', NOW() - 2 days) the channel goes ineligible and the alert clears
// while the outage continues. Replayed against this SQL, a 30h silence alerts and an
// 80h silence does not; the crossing lands anywhere in ~48-72h depending on the hour
// of day the query runs. Downstream the muted channel renders as "Below floor" (info)
// and doctor §16 reports none alerting, so a long outage reads as a wound-down channel.
// This is a DIFFERENT case from the accepted cost above, which covers a channel RUNNING
// below the floor. Latching alerting for a once-eligible channel would close it, at the
// cost of a channel that legitimately wound down alerting forever.
export const CHANNEL_ELIGIBILITY_RECENCY_DAYS = 2;
export const CHANNEL_SILENCE_HOURS = 24;
const MS_PER_HOUR = 3_600_000;

// /channel-liveness row shape: one row per attribution_source in the window,
// carrying its peak single-day volume and its most recent record.
interface ChannelLivenessDbRow {
  attribution_source: string;
  peak_daily_count: bigint;
  // NULL when no day inside the recency window carried a row for this channel — the
  // aggregate has nothing to take a MAX over, which is itself the "wound down" state.
  recent_peak_daily_count: bigint | null;
  last_record_ts: Date;
}

export interface ChannelLivenessResult {
  channels: ChannelLivenessChannel[];
  // attribution_source of every channel whose verdict is alerting, in channel order.
  alerting: string[];
}

export async function loadChannelLiveness(
  prisma: PrismaClient,
  days: ChannelLivenessWindowDays,
): Promise<ChannelLivenessResult> {
  // Two-level aggregate in one scan: day buckets first, then the per-channel peaks
  // over them — the window-wide peak for display and, from the same buckets, the
  // peak restricted to the recency window, which is the one eligibility reads. The
  // FILTER costs no extra scan.
  //
  // Measured plan (EXPLAIN ANALYZE, 7d window): Index Scan using outcomes_ts_idx on
  // the record_ts predicate, then two HashAggregates. Row count and timing move with
  // the table and the cache, so none is recorded here. The STRUCTURAL claim is the
  // durable one: attribution_source is NOT indexed (no such index exists on
  // core.outcomes), so it rides as a Filter on the time-bounded scan, which is why the
  // window predicate is what has to stay index-covered here.
  //
  // date_trunc('day', …) buckets in the PG session timezone, pinned to UTC in
  // db.ts — same convention as the /attribution-daily series.
  const rows = await prisma.$queryRaw<ChannelLivenessDbRow[]>`
    WITH daily AS (
      SELECT
        attribution_source              AS source,
        date_trunc('day', record_ts)    AS day,
        COUNT(*)::bigint                AS cnt,
        MAX(record_ts)                  AS last_ts
      FROM core.outcomes
      WHERE attribution_source IS NOT NULL
        AND ${buildUtcDayWindowFilter(Prisma.sql`record_ts`, days)}
      GROUP BY 1, 2
    )
    SELECT
      source        AS attribution_source,
      MAX(cnt)      AS peak_daily_count,
      MAX(cnt) FILTER (
        WHERE day >= date_trunc('day', NOW() - (${CHANNEL_ELIGIBILITY_RECENCY_DAYS}::int * INTERVAL '1 day'))
      )             AS recent_peak_daily_count,
      MAX(last_ts)  AS last_record_ts
    FROM daily
    GROUP BY source
    ORDER BY source ASC
  `;

  const now = Date.now();
  const channels: ChannelLivenessChannel[] = rows.map((row) => {
    const peakDailyCount = bigintToNumber(row.peak_daily_count);
    // NULL = no day in the recency window carried a row, which reads as zero recent
    // volume — the channel wound down, so its silence is not news.
    const recentPeakDailyCount =
      row.recent_peak_daily_count === null ? 0 : bigintToNumber(row.recent_peak_daily_count);
    const silentHours = (now - row.last_record_ts.getTime()) / MS_PER_HOUR;
    const eligible = recentPeakDailyCount > CHANNEL_ELIGIBILITY_DAILY_FLOOR;
    return {
      attribution_source: row.attribution_source,
      peak_daily_count: peakDailyCount,
      recent_peak_daily_count: recentPeakDailyCount,
      last_record_ts: row.last_record_ts.toISOString(),
      silent_hours: silentHours,
      eligible,
      alerting: eligible && silentHours > CHANNEL_SILENCE_HOURS,
    };
  });
  const alerting = channels.filter((c) => c.alerting).map((c) => c.attribution_source);

  return { channels, alerting };
}
