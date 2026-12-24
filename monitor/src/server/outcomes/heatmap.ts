// Heatmap query for the Outcome explorer — the DOW × Hour activity grid behind
// GET /api/outcomes/heatmap. Holds the SQL, the row shape and the 7×24 grid
// fill; request parsing, logging and the response envelope stay in
// routes/outcomes.ts.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFilter } from "../agents/registry.js";
import { bigintToNumber } from "../db-values.js";
import {
  buildDayWindow,
  buildWindowFilter,
  computeBucketTzToday,
  DAY_BUCKET_TIMEZONE,
  shiftIsoDay,
} from "../timezone.js";
import type { OutcomeHeatmapBucketDates, OutcomeHeatmapResultFilter } from "../types/outcomes.js";
import { FAILURE_RESULTS_SQL, SUCCESS_RESULTS_SQL } from "./literals.js";

const HEATMAP_ROWS = 7; // DOW: 0=Sun … 6=Sat — bucket tz (PG EXTRACT(DOW AT TIME ZONE <config>)).
const HEATMAP_COLS = 24; // Hours: 0..23 — bucket tz (PG EXTRACT(HOUR AT TIME ZONE <config>)).

// /heatmap row shape: PG EXTRACT(DOW/HOUR ... AT TIME ZONE <configured bucket tz>)
// returns numeric (bucket-tz-localized) → cast to int in SQL.
interface HeatmapDbRow {
  dow: number;
  hour: number;
  cell_count: bigint;
}

export interface HeatmapQuery {
  days: number;
  resultFilter: OutcomeHeatmapResultFilter;
  /** Registry agent keys the grid is scoped to (empty = no membership predicate). */
  canonicalAgentKeys: ReadonlyArray<string>;
  /** Request time — anchors both the day window and the reported bucket dates. */
  now: Date;
}

export interface HeatmapResult {
  /** 7 rows (DOW, 0=Sun) × 24 columns (hour) of outcome counts. */
  data: number[][];
  totalCount: number;
  bucketDates: OutcomeHeatmapBucketDates;
}

export async function loadHeatmap(
  prisma: PrismaClient,
  { days, resultFilter, canonicalAgentKeys, now }: HeatmapQuery,
): Promise<HeatmapResult> {
  // Build the result-filter clause. `all` → no extra predicate; the day-window
  // clause below carries the only WHERE term in that case.
  const resultClause = buildHeatmapResultClause(resultFilter);
  // Registry-membership scope — no `agent` querystring param exists on this
  // endpoint, so ad-hoc/non-fleet agents would otherwise pollute the DOW×Hour
  // activity grid. AND-prefixed helper appended after the day-window WHERE.
  const agentMembership = buildAgentMembershipFilter(canonicalAgentKeys);
  // Bucket-tz day window — `days` came through the integer-range gate, no user
  // string reaches SQL.
  const today = computeBucketTzToday(now);
  const windowFilter = buildWindowFilter(Prisma.sql`record_ts`, buildDayWindow(today, days));

  // `record_ts AT TIME ZONE <bucket tz>` converts the UTC timestamptz to the
  // configured day-bucket timezone before EXTRACT → DOW/HOUR are that tz's
  // day-of-week / hour-of-day, matching the FE's Sun~Sat / 0-23 labels. The
  // day-WINDOW clause cuts on the same timezone's day edges, so the grid holds
  // exactly the window's `days` dates. The tz flows in as a bind parameter
  // (config-sourced, never user input). GROUP BY uses ordinals because each
  // `${}` placeholder is a distinct $n — repeating the EXTRACT expression
  // would no longer match the SELECT expression tree.
  const rows = await prisma.$queryRaw<HeatmapDbRow[]>`
    SELECT
      EXTRACT(DOW  FROM record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::int AS dow,
      EXTRACT(HOUR FROM record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::int AS hour,
      COUNT(*)::bigint                                                            AS cell_count
    FROM core.outcomes
    WHERE ${windowFilter}
      AND poisoned_window = FALSE
      ${resultClause}
      ${agentMembership}
    GROUP BY 1, 2
  `;

  // Pre-allocate the 7×24 zero grid; only observed (dow, hour) cells overwrite.
  // Spec: row 0 = Sunday … row 6 = Saturday — bucket-tz day-of-week
  // (PG EXTRACT(DOW AT TIME ZONE <config>) range 0-6).
  const data: number[][] = Array.from({ length: HEATMAP_ROWS }, () =>
    new Array<number>(HEATMAP_COLS).fill(0),
  );
  let totalCount = 0;
  for (const row of rows) {
    // Defensive bounds — EXTRACT(DOW AT TIME ZONE <config>) is 0-6 and
    // EXTRACT(HOUR ...) is 0-23 (timezone conversion shifts the bucket but not
    // the range). Drop out-of-range cells rather than crash on
    // `data[row][col]` undefined.
    if (row.dow < 0 || row.dow >= HEATMAP_ROWS) continue;
    if (row.hour < 0 || row.hour >= HEATMAP_COLS) continue;
    const count = bigintToNumber(row.cell_count);
    // Guarded above — index is in-range.
    const grid = data[row.dow];
    if (grid !== undefined) {
      grid[row.hour] = count;
    }
    totalCount += count;
  }

  // Period bounds: the window's first and last bucket-tz day, both inclusive.
  const bucketDates = getHeatmapBucketDates(now, days, DAY_BUCKET_TIMEZONE);

  return { data, totalCount, bucketDates };
}

/** Bucket-tz calendar dates of the heatmap window: that timezone's today and the days - 1 before it. */
export function getHeatmapBucketDates(now: Date, days: number, timeZone: string): OutcomeHeatmapBucketDates {
  const last = computeBucketTzToday(now, timeZone);
  return { first: shiftIsoDay(last, -(days - 1)), last, count: days };
}

function buildHeatmapResultClause(filter: OutcomeHeatmapResultFilter): Prisma.Sql {
  // Each branch hard-codes the validated literal — no user input reaches SQL.
  // Returns Prisma.empty when no extra filter is needed; embedded into the
  // outer template literal where AND-prefix is conditional.
  switch (filter) {
    case "all":
      return Prisma.empty;
    case "empty":
      // Empty-signal cohort: writer-side metric_pass omitted.
      return Prisma.sql`AND metric_pass IS NULL`;
    case "failed":
      // The failure cohort (literals.ts → FAILURE_RESULTS) — needs_context excluded
      // (it's a user-fault context-shortage signal, not an agent breakage).
      return Prisma.sql`AND result::text IN (${FAILURE_RESULTS_SQL})`;
    case "done":
      // The success cohort (literals.ts → SUCCESS_RESULTS).
      return Prisma.sql`AND result::text IN (${SUCCESS_RESULTS_SQL})`;
  }
}
