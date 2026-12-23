// Daily turn-parse error ratio of the cost screen, over core.cost_events.

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, decimalToNumber, formatDateOnly } from "../db-values.js";
import type { DayWindow } from "../timezone.js";
import type { ParseErrorRow } from "../types/cost.js";

interface ParseErrorDbRow {
  event_date: Date;
  error_count: bigint;
  total_count: bigint;
  error_ratio: Prisma.Decimal | null;
}

// generate_series gap-fills empty days with zero counts so the FE chart shows
// continuous coverage. error_ratio = error_count / NULLIF(total_count, 0).
// kind='turn' scope on the JOIN — this metric measures main-session Stop-hook
// parse health. subagent rows derive from a separate transcript-scan path
// (always parse_error=false) and would dilute the denominator, understating the
// true turn-parse error rate; excluded to keep the metric meaningful.
export async function loadParseErrorDaily(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<ParseErrorRow[]> {
  const rows = await prisma.$queryRaw<ParseErrorDbRow[]>`
    SELECT
      d::date AS event_date,
      COUNT(*) FILTER (WHERE c.parse_error = true)::bigint AS error_count,
      COUNT(c.id)::bigint AS total_count,
      CASE
        WHEN COUNT(c.id) = 0 THEN NULL
        ELSE (COUNT(*) FILTER (WHERE c.parse_error = true)::numeric
              / NULLIF(COUNT(c.id), 0))::numeric(8,6)
      END AS error_ratio
    FROM generate_series(
      ${dayWindow.firstDay},
      ${dayWindow.lastDay},
      '1 day'
    ) d
    LEFT JOIN core.cost_events c
      ON c.event_date = d::date
     AND c.kind = 'turn'
    GROUP BY d
    ORDER BY d ASC
  `;

  // Spec: error_ratio is `number` (not nullable) — coerce NULL (zero-row days)
  // to 0 so the FE can chart without nullish handling.
  return rows.map((row) => ({
    event_date: formatDateOnly(row.event_date),
    error_count: bigintToNumber(row.error_count),
    total_count: bigintToNumber(row.total_count),
    error_ratio: row.error_ratio === null ? 0 : decimalToNumber(row.error_ratio),
  }));
}
