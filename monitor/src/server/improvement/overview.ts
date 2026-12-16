// Reads for GET /api/improvement, the main view: eight queries in one batch, three
// optional metrics in a second batch that degrade to empty on failure, and the
// folds. The route parses the request and builds the reply (routes/improvement.ts).

import type { FastifyBaseLogger } from "fastify";
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type {
  ImprovementConfidenceDistribution,
  ImprovementCtmEpmBuckets,
  ImprovementGraderCrosscheckSummary,
  ImprovementJoinMeta,
  ImprovementOutcomeSummary,
  ImprovementProposalRow,
  ImprovementProseOnlyAddSummary,
  ImprovementRejectBucketSummary,
  ImprovementStyleRefSummary,
  ImprovementTier,
  ImprovementTierBreakdown,
  ImprovementTierDistribution,
} from "../types/improvement.js";
import {
  type ConfidenceTierDbRow,
  fetchConfidenceTierRows,
  foldConfidenceDistribution,
} from "./confidence-distribution.js";
import { buildActionableProposalWhere, buildOutcomeWhere, buildProposalWhere } from "./filters.js";
import {
  type GraderCrosscheckDbRow,
  buildGraderCrosscheckSummary,
  fetchGraderCrosscheckRows,
} from "./grader-crosscheck.js";
import { buildJoinMeta, fetchLinkedAgentRows } from "./join-meta.js";
import { fetchOutcomeAggRows, foldOutcomeAgg } from "./outcome-summary.js";
import { fetchActionableProposalRows, fetchProposalRows, rowToProposalSummary } from "./proposals.js";
import { buildProseOnlyAddSummary, fetchProseOnlyAddRows } from "./prose-only-add.js";
import { buildRejectBucketSummary, fetchRejectBucketRows } from "./reject-buckets.js";
import {
  buildStyleRefEligibleFilter,
  buildStyleRefSummary,
  buildStyleRefWhere,
  fetchStyleRefAgentRows,
} from "./style-ref.js";
import { type TierBreakdownDbRow, fetchTierBreakdownRows, foldTierBreakdownRow } from "./tier-breakdown.js";
import { type TierCountDbRow, foldTierCounts } from "./tier-distribution.js";

export interface ImprovementOverviewQuery {
  limit: number;
  windowDays: number;
  tier: ImprovementTier | null;
  agent: string | null;
}

// The parsed request plus the WHERE fragments every read of the view shares.
export interface ImprovementOverviewScope {
  limit: number;
  windowDays: number;
  agent: string | null;
  canonicalKeys: ReadonlyArray<string>;
  proposalWhere: Prisma.Sql;
  actionableWhere: Prisma.Sql;
  outcomeWhere: Prisma.Sql;
  styleRefWhere: Prisma.Sql;
  styleRefEligible: Prisma.Sql;
}

export function buildImprovementOverviewScope(
  query: ImprovementOverviewQuery,
  canonicalKeys: ReadonlyArray<string>,
): ImprovementOverviewScope {
  const { limit, windowDays, tier, agent } = query;
  const proposalWhere = buildProposalWhere(windowDays, tier, agent, canonicalKeys);
  // Actionable feed WHERE — status ∈ pending/snoozed AND safety-tier only (auto-tier is
  // terminal → no auto actionable). `agent` filter preserved for FE drill-down; recency
  // window dropped so actionable rows aren't crowded out by the recent-terminal slice.
  const actionableWhere = buildActionableProposalWhere(agent, canonicalKeys);
  // Registry-membership scope for outcome_summary + join_meta.linked_agent_count.
  // buildOutcomeWhere takes canonicalKeys directly (in-builder gate, mirrors
  // buildProposalWhere/buildActionableProposalWhere).
  const outcomeWhere = buildOutcomeWhere(windowDays, agent, canonicalKeys);
  // style_ref telemetry window fixed at 7 days, independent of `windowDays`. Agent filter
  // still applies (drill-down matches the canonical prefixed key). DEV-subset gate appended
  // to THIS where var alone, over its OWN buildOutcomeWhere call (not outcomeWhere above).
  // DEV keys derived at runtime from the 'glass-atrium-dev-' prefix. Fail-soft: an empty DEV
  // set skips the predicate (Prisma.join([]) is invalid SQL).
  const styleRefWhere = buildStyleRefWhere(agent, canonicalKeys);
  const styleRefEligible = buildStyleRefEligibleFilter();
  return {
    limit,
    windowDays,
    agent,
    canonicalKeys,
    proposalWhere,
    actionableWhere,
    outcomeWhere,
    styleRefWhere,
    styleRefEligible,
  };
}

export interface ImprovementOverviewResult {
  tierDistribution: ImprovementTierDistribution;
  outcomeSummary: ImprovementOutcomeSummary;
  ctmEpmBuckets: ImprovementCtmEpmBuckets;
  proposals: ImprovementProposalRow[];
  actionableProposals: ImprovementProposalRow[];
  joinMeta: ImprovementJoinMeta;
  styleRefSummary: ImprovementStyleRefSummary;
  tierBreakdown: ImprovementTierBreakdown;
  confidenceDistribution: ImprovementConfidenceDistribution;
  graderCrosscheckSummary: ImprovementGraderCrosscheckSummary;
  proseOnlyAddSummary: ImprovementProseOnlyAddSummary;
  rejectBucketSummary: ImprovementRejectBucketSummary;
}

// tier_distribution — UNFILTERED by `tier` param so the FE chip badges
// stay stable when the user toggles a tier filter. `agent` + window apply.
function fetchTierCountRows(
  prisma: PrismaClient,
  windowDays: number,
  agent: string | null,
  canonicalKeys: ReadonlyArray<string>,
): Promise<TierCountDbRow[]> {
  return prisma.$queryRaw<TierCountDbRow[]>`
    SELECT approval_tier::text AS approval_tier, COUNT(*)::bigint AS count
    FROM core.autoagent_proposals
    ${buildProposalWhere(windowDays, null, agent, canonicalKeys)}
    GROUP BY approval_tier
  `;
}

export async function loadImprovementOverview(
  prisma: PrismaClient,
  scope: ImprovementOverviewScope,
  log: FastifyBaseLogger,
): Promise<ImprovementOverviewResult> {
  const {
    limit,
    windowDays,
    agent,
    canonicalKeys,
    proposalWhere,
    actionableWhere,
    outcomeWhere,
    styleRefWhere,
    styleRefEligible,
  } = scope;
  const [
    tierRows,
    proposalRows,
    actionableRows,
    outcomeAggRows,
    linkedAgentRows,
    styleRefAgentRows,
    proseOnlyAddRows,
    rejectBucketRows,
  ] = await Promise.all([
    fetchTierCountRows(prisma, windowDays, agent, canonicalKeys),
    fetchProposalRows(prisma, proposalWhere, limit),
    fetchActionableProposalRows(prisma, actionableWhere),
    fetchOutcomeAggRows(prisma, outcomeWhere),
    fetchLinkedAgentRows(prisma, outcomeWhere, windowDays, canonicalKeys),
    fetchStyleRefAgentRows(prisma, styleRefWhere, styleRefEligible),
    fetchProseOnlyAddRows(prisma, windowDays, agent, canonicalKeys),
    fetchRejectBucketRows(prisma, windowDays, agent, canonicalKeys),
  ]);

  // Graceful degradation: tier_breakdown + confidence_distribution are optional metrics —
  // the only queries touching the late-added baseline_pre_3tier / confidence_observed /
  // promotion_tier columns. Isolated out of the main Promise.all so a single optional-column
  // absence (PG 42703 undefined_column) degrades to a zero-init partial instead of a 503 (DB
  // is up, one column missing); the other queries stay in Promise.all so their failure is
  // still a genuine DB-down 503 (allSettled never rejects — catch reserved for real infra).
  // foldTierBreakdownRow([]) zero-init keeps tier_breakdown_30d a non-null object so the FE
  // renders its no-data indicator instead of crashing on null.
  const [tierBreakdownResult, confidenceDistResult, graderCrosscheckResult] = await Promise.allSettled([
    fetchTierBreakdownRows(prisma, canonicalKeys),
    fetchConfidenceTierRows(prisma, windowDays),
    fetchGraderCrosscheckRows(prisma, outcomeWhere),
  ]);

  // Isolated fold: fulfilled → real rows; rejected (column absent / query
  // error) → empty-array fold = zero-init partial. Logged warn (not error)
  // since the endpoint still 200s.
  let tierBreakdownRows: TierBreakdownDbRow[];
  if (tierBreakdownResult.status === "fulfilled") {
    tierBreakdownRows = tierBreakdownResult.value;
  } else {
    tierBreakdownRows = [];
    log.warn(
      { err: tierBreakdownResult.reason, route: "/api/improvement" },
      "tier_breakdown query failed — degrading to zero-init partial (optional metric)",
    );
  }

  // Same isolated-fold contract — fulfilled → real rows; rejected (column gap /
  // query error) → empty buckets = forward-looking NULL partial.
  let confidenceDistRows: ConfidenceTierDbRow[];
  if (confidenceDistResult.status === "fulfilled") {
    confidenceDistRows = confidenceDistResult.value;
  } else {
    confidenceDistRows = [];
    log.warn(
      { err: confidenceDistResult.reason, route: "/api/improvement" },
      "confidence_distribution query failed — degrading to empty buckets (optional metric)",
    );
  }

  // Same isolated-fold contract. A rejection here is the expected state until the
  // grader_crosscheck column exists — degrade to empty buckets, never a 503.
  let graderCrosscheckRows: GraderCrosscheckDbRow[];
  if (graderCrosscheckResult.status === "fulfilled") {
    graderCrosscheckRows = graderCrosscheckResult.value;
  } else {
    graderCrosscheckRows = [];
    log.warn(
      { err: graderCrosscheckResult.reason, route: "/api/improvement" },
      "grader_crosscheck query failed — degrading to empty buckets (optional metric)",
    );
  }

  const tierDistribution = foldTierCounts(tierRows);
  const proposals = proposalRows.map(rowToProposalSummary);
  // Actionable feed → same compact summary mapper.
  const actionableProposals = actionableRows.map(rowToProposalSummary);
  const outcomeAgg = foldOutcomeAgg(outcomeAggRows);

  const outcomeSummary: ImprovementOutcomeSummary = {
    total_records: outcomeAgg.totalRecords,
    // Payload-only on this screen by F16 decision: the 9-type distribution
    // renders on outcomes via /api/outcomes/cross-analysis
    // task_type_grader_breakdown. Kept under the ADDITIVE-only API contract —
    // not dead code (drop stays a deferred option only if outcomes un-adopts).
    by_metric: outcomeAgg.byMetric,
    by_result: outcomeAgg.byResult,
    review_flag_count: outcomeAgg.reviewFlagCount,
  };
  const buckets: ImprovementCtmEpmBuckets = {
    ctm_count: outcomeAgg.ctmCount,
    epm_count: outcomeAgg.epmCount,
  };

  const joinMeta = buildJoinMeta(linkedAgentRows, proposals);

  // Always emitted — empty agents array + null rates during the sparse-emission
  // phase.
  const styleRefSummary = buildStyleRefSummary(styleRefAgentRows);

  const tierBreakdown = foldTierBreakdownRow(tierBreakdownRows);

  const confidenceDistribution = foldConfidenceDistribution(confidenceDistRows, windowDays);

  const proseOnlyAddSummary = buildProseOnlyAddSummary(proseOnlyAddRows, windowDays);

  const rejectBucketSummary = buildRejectBucketSummary(rejectBucketRows, windowDays);

  return {
    tierDistribution,
    outcomeSummary,
    ctmEpmBuckets: buckets,
    proposals,
    actionableProposals,
    joinMeta,
    styleRefSummary,
    tierBreakdown,
    confidenceDistribution,
    graderCrosscheckSummary: buildGraderCrosscheckSummary(
      graderCrosscheckRows,
      windowDays,
    ),
    proseOnlyAddSummary,
    rejectBucketSummary,
  };
}
