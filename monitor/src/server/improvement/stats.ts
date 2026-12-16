// Reads for GET /api/improvement/stats: tier distribution, 7-day and lifetime
// apply / reject counts, the review-flag count and the autoagent cycle counts.
// The route keeps the process cache and builds the reply (routes/improvement.ts).

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFragment } from "../agents/registry.js";
import { bigintToNumber } from "../db-values.js";
import type { ImprovementTierDistribution } from "../types/improvement.js";
import { toBareWhere } from "./membership-where.js";
import { type TierCountDbRow, foldTierCounts } from "./tier-distribution.js";

interface BigintRow {
  total: bigint;
}

// Latest autoagent cycle start. MAX over an unwindowed scan — null when the table
// holds no autoagent run at all.
interface LatestCycleRow {
  started_at: Date | null;
}

interface CycleCountRow {
  total_cycles: bigint;
  haiku_skipped: bigint;
  generated_applied: bigint;
  generated_not_applied: bigint;
  nothing_generated: bigint;
}

// No-window lifetime apply volume — surfaces the historical applied burst that the
// 7d/30d windows structurally hide. Single scan, two FILTER counts so apply_rate
// = applied/(applied+rejected) carries both numerator and denominator.
interface LifetimeCountRow {
  applied_all_time: bigint;
  rejected_all_time: bigint;
}

export interface ImprovementStatsResult {
  tierDistribution: ImprovementTierDistribution;
  appliedLast7d: number;
  rejectedLast7d: number;
  appliedAllTime: number;
  rejectedAllTime: number;
  reviewFlagLast7d: number;
  haikuSkippedRate: number;
  zeroApplyCycleRate: number;
  cycleTotal7d: number;
  cyclesGeneratedApplied7d: number;
  cyclesGeneratedNotApplied7d: number;
  cyclesNothingGenerated7d: number;
  latestCycleStartedAt: string | null;
}

export async function loadImprovementStats(
  prisma: PrismaClient,
  canonicalKeys: ReadonlyArray<string>,
): Promise<ImprovementStatsResult> {
  // Registry allowlist for THIS card's own tier_distribution query — separate
  // from the main /api/improvement handler's windowed tierRows query (which T9
  // already gates via buildProposalWhere). Bare fragment because this query
  // carries NO WHERE at all today (unlike buildProposalWhere/
  // buildActionableProposalWhere, which always have >=1 predicate to join
  // against); wrap manually and omit entirely on an empty registry (fail-open —
  // never emit a bare `WHERE`).
  const tierDistMembership = buildAgentMembershipFragment(canonicalKeys, Prisma.sql`target_agent`);
  const tierDistWhere = toBareWhere(tierDistMembership);
  const last7dWhere = Prisma.sql`WHERE cycle_date >= CURRENT_DATE - INTERVAL '7 days'`;
  // poisoned_window exclusion matches buildOutcomeWhere — stats and main
  // endpoint must report the same review_flag population.
  const last7dOutcomeWhere = Prisma.sql`WHERE record_ts > NOW() - INTERVAL '7 days' AND poisoned_window = FALSE`;
  const last7dRunsWhere = Prisma.sql`
    WHERE daemon_name = 'autoagent'
      AND run_date >= CURRENT_DATE - INTERVAL '7 days'
  `;

  const [
    tierRows,
    appliedRows,
    rejectedRows,
    reviewFlagRows,
    cycleRows,
    lifetimeRows,
    latestCycleRows,
  ] = await Promise.all([
    // tier_distribution — across all proposals (not windowed) so the card stays
    // representative of the steady state; registry-scoped via tierDistWhere.
    prisma.$queryRaw<TierCountDbRow[]>`
      SELECT approval_tier::text AS approval_tier, COUNT(*)::bigint AS count
      FROM core.autoagent_proposals
      ${tierDistWhere}
      GROUP BY approval_tier
    `,
    prisma.$queryRaw<BigintRow[]>`
      SELECT COUNT(*)::bigint AS total
      FROM core.autoagent_proposals
      ${last7dWhere}
        AND status = 'applied'::core."ProposalStatus"
    `,
    prisma.$queryRaw<BigintRow[]>`
      SELECT COUNT(*)::bigint AS total
      FROM core.autoagent_proposals
      ${last7dWhere}
        AND status = 'rejected'::core."ProposalStatus"
    `,
    prisma.$queryRaw<BigintRow[]>`
      SELECT COUNT(*)::bigint AS total
      FROM core.outcomes
      ${last7dOutcomeWhere}
        AND review_flag = TRUE
    `,
    // zero-apply rate = cycles with zero APPLIED patches / total (the old
    // "generation failure" framing was wrong — generation may have succeeded).
    // 3-way decomposition: generated⇔patches_count>0, applied⇔patches_apply_count>0;
    // the three buckets partition total_cycles exactly.
    prisma.$queryRaw<CycleCountRow[]>`
      SELECT
        COUNT(*)::bigint AS total_cycles,
        SUM(CASE WHEN COALESCE(patches_apply_count, 0) = 0 THEN 1 ELSE 0 END)::bigint AS haiku_skipped,
        COUNT(*) FILTER (
          WHERE COALESCE(patches_count, 0) > 0 AND COALESCE(patches_apply_count, 0) > 0
        )::bigint AS generated_applied,
        COUNT(*) FILTER (
          WHERE COALESCE(patches_count, 0) > 0 AND COALESCE(patches_apply_count, 0) = 0
        )::bigint AS generated_not_applied,
        COUNT(*) FILTER (
          WHERE COALESCE(patches_count, 0) = 0
        )::bigint AS nothing_generated
      FROM core.daemon_runs
      ${last7dRunsWhere}
    `,
    // No-window lifetime apply volume — the 7d/30d windows hide the historical
    // applied burst, so a denominator-bearing apply_rate needs both counts here.
    prisma.$queryRaw<LifetimeCountRow[]>`
      SELECT
        COUNT(*) FILTER (WHERE status = 'applied'::core."ProposalStatus")::bigint
          AS applied_all_time,
        COUNT(*) FILTER (WHERE status = 'rejected'::core."ProposalStatus")::bigint
          AS rejected_all_time
      FROM core.autoagent_proposals
    `,
    // Last cycle START, unwindowed. The 7d cycle counts above answer "how did the
    // recent cycles go"; this answers "did a cycle run at all, and when" — the one
    // question a window structurally cannot answer, because a loop stopped 8 days
    // ago empties the window and the counts read as a clean zero.
    prisma.$queryRaw<LatestCycleRow[]>`
      SELECT MAX(started_at) AS started_at
      FROM core.daemon_runs
      WHERE daemon_name = 'autoagent'
    `,
  ]);

  const tierDistribution = foldTierCounts(tierRows);
  const appliedRow = appliedRows[0];
  const rejectedRow = rejectedRows[0];
  const reviewFlagRow = reviewFlagRows[0];
  const cycleRow = cycleRows[0];
  const lifetimeRow = lifetimeRows[0];
  const latestCycleStartedAt = latestCycleRows[0]?.started_at ?? null;

  const totalCycles = cycleRow === undefined ? 0 : bigintToNumber(cycleRow.total_cycles);
  const haikuSkipped = cycleRow === undefined ? 0 : bigintToNumber(cycleRow.haiku_skipped);
  const haikuSkippedRate = totalCycles === 0 ? 0 : haikuSkipped / totalCycles;

  return {
    tierDistribution,
    appliedLast7d: appliedRow === undefined ? 0 : bigintToNumber(appliedRow.total),
    rejectedLast7d: rejectedRow === undefined ? 0 : bigintToNumber(rejectedRow.total),
    appliedAllTime:
      lifetimeRow === undefined ? 0 : bigintToNumber(lifetimeRow.applied_all_time),
    rejectedAllTime:
      lifetimeRow === undefined ? 0 : bigintToNumber(lifetimeRow.rejected_all_time),
    reviewFlagLast7d: reviewFlagRow === undefined ? 0 : bigintToNumber(reviewFlagRow.total),
    haikuSkippedRate: Number(haikuSkippedRate.toFixed(4)),
    zeroApplyCycleRate: Number(haikuSkippedRate.toFixed(4)),
    cycleTotal7d: totalCycles,
    cyclesGeneratedApplied7d:
      cycleRow === undefined ? 0 : bigintToNumber(cycleRow.generated_applied),
    cyclesGeneratedNotApplied7d:
      cycleRow === undefined ? 0 : bigintToNumber(cycleRow.generated_not_applied),
    cyclesNothingGenerated7d:
      cycleRow === undefined ? 0 : bigintToNumber(cycleRow.nothing_generated),
    latestCycleStartedAt:
      latestCycleStartedAt === null ? null : latestCycleStartedAt.toISOString(),
  };
}
