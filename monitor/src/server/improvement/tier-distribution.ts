// Tier fold shared by the improvement main view and the stats card: the DB's
// approval tiers counted into the two public tiers.

import { bigintToNumber } from "../db-values.js";
import type { ImprovementTierDistribution } from "../types/improvement.js";

export interface TierCountDbRow {
  approval_tier: string;
  count: bigint;
}

// Folds the 4-value DB ApprovalTier into the 2-value public ImprovementTier:
//   'auto'                          → 'auto'
//   'user' / 'user-pending' / 'llm' → 'safety'
// ('llm' is frozen/legacy — see the routes/improvement.ts header. The safety tier filters apply the
//  same 3-value safety set so count and filter never diverge.)
export function foldTierCounts(rows: TierCountDbRow[]): ImprovementTierDistribution {
  const out: ImprovementTierDistribution = { auto: 0, safety: 0 };
  for (const row of rows) {
    const count = bigintToNumber(row.count);
    if (row.approval_tier === "auto") {
      out.auto += count;
    } else {
      // user / user-pending / llm — all routed to safety bucket.
      out.safety += count;
    }
  }
  return out;
}
