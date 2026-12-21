// Per-session cost distribution of the cost screen, over core.cost_events.

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, decimalToNumber } from "../db-values.js";
import { DAY_BUCKET_TIMEZONE, type DayWindow } from "../timezone.js";
import type { SessionDistributionRow } from "../types/cost.js";

// Per-session payload cap — prevents unbounded JSON growth at high session counts.
export const SESSION_DISTRIBUTION_LIMIT = 200;

interface SessionDistributionDbRow {
  session_id: string;
  total_cost_usd: Prisma.Decimal;
  total_tokens: bigint;
  event_count: bigint;
  last_event_at: Date;
  top_model: string | null;
}

interface SessionCountRow {
  total: bigint;
  no_llm_total: bigint;
}

export interface SessionDistribution {
  rows: SessionDistributionRow[];
  sessionCount: { total: number; noLlm: number };
}

// Two parallel queries: top-N rows + counts. Sessions whose every event is
// zero-token (tracking sentinels / synthetic rows — no LLM call) are excluded
// from rows + total and surfaced separately as no_llm_session_count, so the
// $0 bin reflects cheap real sessions, not the sentinel population.
export async function loadSessionDistribution(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<SessionDistribution> {
  const [rows, countRows] = await Promise.all([
    prisma.$queryRaw<SessionDistributionDbRow[]>`
      SELECT
        session_id,
        (
          SELECT m.model
          FROM core.cost_events m
          WHERE m.session_id = e.session_id
            AND m.event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
            AND m.model IS NOT NULL
          GROUP BY m.model
          ORDER BY SUM(m.cost_usd) DESC, m.model
          LIMIT 1
        ) AS top_model,
        COALESCE(SUM(cost_usd), 0)::numeric(12,6) AS total_cost_usd,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens)::bigint
          AS total_tokens,
        COUNT(*)::bigint AS event_count,
        -- zone-less day-bucket wall-clock → timestamptz, else the driver reads it as UTC
        (MAX(event_date + event_time) AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text) AS last_event_at
      FROM core.cost_events e
      WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
      GROUP BY session_id
      HAVING SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) > 0
      ORDER BY total_cost_usd DESC
      LIMIT ${SESSION_DISTRIBUTION_LIMIT}
    `,
    prisma.$queryRaw<SessionCountRow[]>`
      SELECT
        COUNT(*) FILTER (WHERE session_tokens > 0)::bigint AS total,
        COUNT(*) FILTER (WHERE session_tokens = 0)::bigint AS no_llm_total
      FROM (
        SELECT SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens)
                 AS session_tokens
        FROM core.cost_events
        WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
        GROUP BY session_id
      ) s
    `,
  ]);

  const totalRow = countRows[0];
  if (totalRow === undefined) {
    throw new Error("session count query returned no row");
  }
  const totalSessionCount = bigintToNumber(totalRow.total);
  const noLlmSessionCount = bigintToNumber(totalRow.no_llm_total);

  const mapped: SessionDistributionRow[] = rows.map((row) => ({
    session_id: row.session_id,
    total_cost_usd: decimalToNumber(row.total_cost_usd),
    total_tokens: bigintToNumber(row.total_tokens),
    event_count: bigintToNumber(row.event_count),
    last_event_at: row.last_event_at.toISOString(),
    top_model: row.top_model,
  }));

  return { rows: mapped, sessionCount: { total: totalSessionCount, noLlm: noLlmSessionCount } };
}
