// confidence_observed x promotion_tier distribution of the improvement main view.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type {
  ImprovementConfidenceDistribution,
  ImprovementConfidenceTierBucket,
} from "../types/improvement.js";

// confidence_observed × promotion_tier distribution row — one row per distinct
// promotion_tier in the window (NULL folded to 'unassigned' via COALESCE in SQL).
// Feeds foldConfidenceDistribution.
//
//   promotion_tier          : COALESCE(promotion_tier, 'unassigned') — TEXT.
//   proposal_count          : COUNT(*) per lane — bigint.
//   confidence_observed_avg : AVG(confidence_observed) — NULL when every row in
//                             the lane has NULL value (PG AVG skips NULLs and
//                             returns NULL for an all-NULL group). REAL → number
//                             | null on the Prisma raw mapping.
export interface ConfidenceTierDbRow {
  promotion_tier: string;
  proposal_count: bigint;
  confidence_observed_avg: number | null;
}

// confidence_observed × promotion_tier distribution — isolated in the same allSettled batch
// as tier_breakdown (only proposal-side aggregate touching the late-added
// confidence_observed/promotion_tier columns): a future add/drop degrades to empty buckets,
// not a 503. GROUP BY the COALESCE'd lane so NULL promotion_tier surfaces as 'unassigned'
// (no silent drop). AVG(confidence_observed) is NULL for an all-NULL lane → null avg ("not
// computed"). Window reuses the user `windowDays`. Index: autoagent_proposals_confidence_idx
// (partial) + autoagent_proposals_cycle_idx.
export function fetchConfidenceTierRows(
  prisma: PrismaClient,
  windowDays: number,
): Promise<ConfidenceTierDbRow[]> {
  return prisma.$queryRaw<ConfidenceTierDbRow[]>`
    SELECT
      COALESCE(promotion_tier, 'unassigned') AS promotion_tier,
      COUNT(*)::bigint AS proposal_count,
      AVG(confidence_observed)::double precision AS confidence_observed_avg
    FROM core.autoagent_proposals
    WHERE cycle_date >= CURRENT_DATE - (${windowDays}::int * INTERVAL '1 day')
    GROUP BY COALESCE(promotion_tier, 'unassigned')
    ORDER BY COALESCE(promotion_tier, 'unassigned')
  `;
}

// confidence_observed distribution folder — per-lane DB rows → buckets array +
// cross-lane weighted rollup. Test-visible export (mirrors foldTierBreakdownRow)
// for unit testing via node:test.
//
// Empty-rows path: `[]` (no proposals in window OR F4 column-gap degradation)
// → empty buckets + null overall avg → FE renders its no-data indicator.
//
// Rollup math: cross-lane mean weighted by each lane's row count, computed from
// per-lane (avg × count) sums so it equals the true row-level mean — NOT a naive
// mean-of-means (which would over-weight sparse lanes). Lanes with a NULL avg
// (all-NULL confidence_observed) contribute 0 to both numerator and denominator,
// so they neither inflate nor deflate the rollup.
export function foldConfidenceDistribution(
  rows: ConfidenceTierDbRow[],
  windowDays: number,
): ImprovementConfidenceDistribution {
  const buckets: ImprovementConfidenceTierBucket[] = rows.map((row) => ({
    promotion_tier: row.promotion_tier,
    proposal_count: bigintToNumber(row.proposal_count),
    // PG AVG returns NULL for an all-NULL group — pass through as null.
    confidence_observed_avg:
      row.confidence_observed_avg === null
        ? null
        : roundRate(row.confidence_observed_avg),
  }));

  let weightedSum = 0;
  let weightedCount = 0;
  for (const bucket of buckets) {
    if (bucket.confidence_observed_avg === null) continue;
    weightedSum += bucket.confidence_observed_avg * bucket.proposal_count;
    weightedCount += bucket.proposal_count;
  }

  return {
    window_days: windowDays,
    buckets,
    overall_confidence_observed_avg:
      weightedCount === 0 ? null : roundRate(weightedSum / weightedCount),
  };
}

// 4-decimal rounder for already-computed rates (confidence_observed avgs). Same
// precision convention as safeRatio — kept separate because the value
// is pre-divided (PG AVG / weighted rollup), not a numerator/denominator pair.
function roundRate(value: number): number {
  return Number(value.toFixed(4));
}
