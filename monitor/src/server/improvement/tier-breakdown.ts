// 3-Tier baseline cohort split of the improvement main view (fixed 30-day window).

import type { PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFilter } from "../agents/registry.js";
import { bigintToNumber } from "../db-values.js";
import type { ImprovementTierBreakdown } from "../types/improvement.js";

// 3-Tier baseline cohort split window fixed at 30 days, independent of the user
// `window` param so cohort attribution stays comparable across panel refreshes
// (post-wire-in cohort needs ~30d to accumulate signal).
const TIER_BREAKDOWN_WINDOW_DAYS = 30;

// 3-Tier baseline cohort split row — single-row PG result (3 parallel COUNT()
// FILTER aggregates in one SELECT). Feeds foldTierBreakdownRow →
// ImprovementTierBreakdown shape.
export interface TierBreakdownDbRow {
  code_based_pass_30d: bigint;
  code_based_fail_30d: bigint;
  pre_3tier_baseline_count: bigint;
}

// 3-Tier baseline cohort split — fixed 30d window (TIER_BREAKDOWN_WINDOW_DAYS, independent
// of the `windowDays` user filter). 3 COUNT() FILTER aggregates in one SELECT, folded by
// foldTierBreakdownRow. Scoped to the positive registry allowlist (agent IN
// loadAgentRegistry()), which excludes infra tokens + non-registry noise. Fail-open on an
// empty registry (buildAgentMembershipFilter → Prisma.empty → predicate skipped).
// poisoned_window rows excluded — metric_pass=false mis-measurements that would inflate
// code_based_fail_30d. Index: outcomes_baseline_pre_3tier_idx (partial) + outcomes_ts_idx.
export function fetchTierBreakdownRows(
  prisma: PrismaClient,
  canonicalKeys: ReadonlyArray<string>,
): Promise<TierBreakdownDbRow[]> {
  return prisma.$queryRaw<TierBreakdownDbRow[]>`
    SELECT
      COUNT(*) FILTER (WHERE metric_pass = TRUE AND baseline_pre_3tier IS NULL)::bigint AS code_based_pass_30d,
      COUNT(*) FILTER (WHERE metric_pass = FALSE AND baseline_pre_3tier IS NULL)::bigint AS code_based_fail_30d,
      COUNT(*) FILTER (WHERE baseline_pre_3tier = TRUE)::bigint AS pre_3tier_baseline_count
    FROM core.outcomes
    WHERE record_ts > NOW() - (${TIER_BREAKDOWN_WINDOW_DAYS}::int * INTERVAL '1 day')
      ${buildAgentMembershipFilter(canonicalKeys)}
      AND poisoned_window = FALSE
  `;
}

// 3-Tier baseline cohort folder — single-row DB result → 4-field response shape.
// Test-visible export (mirrors rowToProposalSummary pattern) for unit testing via
// node:test.
//
// Empty-result fallback: PG always returns 1 row from `SELECT COUNT() FROM ...`
// even when the FROM has 0 matching rows (PG aggregate produces 0-valued row).
// Defensive `rows[0] === undefined` check kept for parity with other folders in
// case the query shape ever changes (DB error, schema mismatch).
export function foldTierBreakdownRow(rows: TierBreakdownDbRow[]): ImprovementTierBreakdown {
  const row = rows[0];
  if (row === undefined) {
    return {
      window_days: TIER_BREAKDOWN_WINDOW_DAYS,
      code_based_pass_30d: 0,
      code_based_fail_30d: 0,
      pre_3tier_baseline_count: 0,
    };
  }
  return {
    window_days: TIER_BREAKDOWN_WINDOW_DAYS,
    code_based_pass_30d: bigintToNumber(row.code_based_pass_30d),
    code_based_fail_30d: bigintToNumber(row.code_based_fail_30d),
    pre_3tier_baseline_count: bigintToNumber(row.pre_3tier_baseline_count),
  };
}
