// Daily cache-hit rate of the cost screen, over core.cost_events.

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, decimalToNumber, formatDateOnly } from "../db-values.js";
import type { DayWindow } from "../timezone.js";
import type { CacheHitRow } from "../types/cost.js";

interface CacheHitDbRow {
  event_date: Date;
  total_cache_read: bigint;
  total_input: bigint;
  cache_hit_rate: Prisma.Decimal | null;
}

// generate_series fills gap days with zero rows so the FE chart has continuous
// x-axis values (no missing-day skips). NULLIF guards against divide-by-zero.
export async function loadCacheHitDaily(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<CacheHitRow[]> {
  const rows = await prisma.$queryRaw<CacheHitDbRow[]>`
    SELECT
      d::date AS event_date,
      COALESCE(SUM(c.cache_read_tokens), 0)::bigint AS total_cache_read,
      COALESCE(SUM(c.input_tokens), 0)::bigint      AS total_input,
      CASE
        WHEN COALESCE(SUM(c.input_tokens + c.cache_read_tokens), 0) = 0 THEN NULL
        ELSE (SUM(c.cache_read_tokens)::numeric
              / NULLIF(SUM(c.input_tokens + c.cache_read_tokens), 0))::numeric(8,6)
      END AS cache_hit_rate
    FROM generate_series(
      ${dayWindow.firstDay},
      ${dayWindow.lastDay},
      '1 day'
    ) d
    LEFT JOIN core.cost_events c ON c.event_date = d::date
    GROUP BY d
    ORDER BY d ASC
  `;

  return rows.map((row) => ({
    event_date: formatDateOnly(row.event_date),
    cache_hit_rate: row.cache_hit_rate === null ? null : decimalToNumber(row.cache_hit_rate),
    total_cache_read: bigintToNumber(row.total_cache_read),
    total_input: bigintToNumber(row.total_input),
  }));
}
