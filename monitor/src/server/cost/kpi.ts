// Top KPI band of the cost screen: today's cost, 7-day cost, 3h burn and cost per
// successful task, over core.cost_events and core.outcomes.

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFilter, loadCanonicalAgentKeys } from "../agents/registry.js";
import { bigintToNumber, decimalToNumber } from "../db-values.js";
import { DAY_BUCKET_TIMEZONE } from "../timezone.js";
import type { CostKpiResponse } from "../types/cost.js";

interface CostKpiDbRow {
  today_cost: Prisma.Decimal | null;
  window_7d_cost: Prisma.Decimal | null;
  cost_3h: Prisma.Decimal | null;
  done_count_7d: bigint;
}

// The figures of the KPI band; the route adds day_bucket_timezone and fetched_at.
export type CostKpiFigures = Omit<CostKpiResponse, "day_bucket_timezone" | "fetched_at">;

// Day buckets pinned in SQL to the configured day-bucket timezone (bind param;
// event_date is that timezone's calendar day); the 3h burn compares against the
// same wall-clock (event_date + event_time carries no tz).
export async function loadCostKpi(prisma: PrismaClient): Promise<CostKpiFigures> {
  // Registry-membership scope for done_count_7d — this KPI feeds the derived
  // cost_per_done_usd ratio, so a non-registry-agent row (noise) would both
  // inflate the numerator's implied population and skew the ratio. AND-prefixed
  // helper appended after the sub-select's existing complete WHERE.
  const agentMembership = buildAgentMembershipFilter(await loadCanonicalAgentKeys());
  const rows = await prisma.$queryRaw<CostKpiDbRow[]>`
    SELECT
      (SELECT COALESCE(SUM(cost_usd), 0) FROM core.cost_events
        WHERE event_date = (NOW() AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date) AS today_cost,
      (SELECT COALESCE(SUM(cost_usd), 0) FROM core.cost_events
        WHERE event_date >= (NOW() AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date - 6) AS window_7d_cost,
      (SELECT COALESCE(SUM(cost_usd), 0) FROM core.cost_events
        WHERE event_date + event_time
                >= (NOW() AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text) - INTERVAL '3 hours') AS cost_3h,
      (SELECT COUNT(*) FROM core.outcomes
        WHERE result = 'done'
          AND (record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date
                >= (NOW() AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date - 6
          ${agentMembership}) AS done_count_7d
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("cost kpi query returned no row");
  }

  const window7dCost = decimalToNumber(row.window_7d_cost);
  const doneCount7d = bigintToNumber(row.done_count_7d);
  return {
    today_cost_usd: decimalToNumber(row.today_cost),
    window_7d_cost_usd: window7dCost,
    burn_rate_3h_usd_per_hour: decimalToNumber(row.cost_3h) / 3,
    cost_per_done_usd: doneCount7d === 0 ? null : window7dCost / doneCount7d,
    done_count_7d: doneCount7d,
  };
}
