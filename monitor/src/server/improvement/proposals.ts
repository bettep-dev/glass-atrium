// Proposal rows of the improvement main view: the windowed list, the actionable
// feed and the row mapper.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, formatDateOnly } from "../db-values.js";
import type { ImprovementProposalRow } from "../types/improvement.js";

// Actionable feed cap: fetch (status ∈ pending/snoozed) is decoupled from the user
// `limit` so action rows aren't truncated by recency; guards a pending backlog blowout.
const ACTIONABLE_FETCH_CAP = 200;

export interface ProposalListDbRow {
  id: bigint;
  cycle_date: Date;
  pattern_label: string;
  target_file: string;
  target_agent: string | null;
  classification: string;
  haiku_status: string | null;
  approval_tier: string;
  status: string;
  cost_guard_state: string | null;
  reviewed_at: Date | null;
  // Contract + closed token set: monitor/prisma/schema.prisma -> AutoagentProposal.
  // Nullable independently of reviewed_at above — a machine-drained row carries one
  // and not the other, so neither column's presence implies the other's.
  reviewed_by: string | null;
  // Provenance columns surfacing the pre-verify chain to the UI.
  rationale: string | null;
  pre_verify_rationale: string | null;
  pre_verify_axes: Prisma.JsonValue | null;
  pre_verify_status: string | null;
  pre_verify_passed: boolean | null;
  // confidence_observed (no producer, NULL) + project partition + promotion lane.
  // REAL → number | null on the Prisma raw mapping.
  confidence_observed: number | null;
  project_key: string | null;
  promotion_tier: string | null;
}

// proposals — limit-bounded paginated rows, including the rationale +
// pre_verify_* provenance chain.
export function fetchProposalRows(
  prisma: PrismaClient,
  proposalWhere: Prisma.Sql,
  limit: number,
): Promise<ProposalListDbRow[]> {
  return prisma.$queryRaw<ProposalListDbRow[]>`
    SELECT
      id,
      cycle_date,
      pattern_label,
      target_file,
      target_agent,
      classification::text AS classification,
      haiku_status,
      approval_tier::text AS approval_tier,
      status::text AS status,
      cost_guard_state,
      reviewed_at,
      reviewed_by,
      rationale,
      pre_verify_rationale,
      pre_verify_axes,
      pre_verify_status,
      pre_verify_passed,
      confidence_observed,
      project_key,
      promotion_tier
    FROM core.autoagent_proposals
    ${proposalWhere}
    ORDER BY cycle_date DESC, id DESC
    LIMIT ${limit}
  `;
}

// Actionable feed — status ∈ pending/snoozed AND safety-tier, recency-window-
// independent (no user LIMIT) so the Kanban "Awaiting approval" column is
// never crowded out by the recent-terminal slice. Same column projection +
// row shape as `proposals`. Bounded by ACTIONABLE_FETCH_CAP. actionableWhere
// supplies the status gate + safety-tier gate + agent filter (auto-
// parameterized by Prisma.sql).
// Index: autoagent_proposals_status_tier_idx covers the status predicate.
export function fetchActionableProposalRows(
  prisma: PrismaClient,
  actionableWhere: Prisma.Sql,
): Promise<ProposalListDbRow[]> {
  return prisma.$queryRaw<ProposalListDbRow[]>`
    SELECT
      id,
      cycle_date,
      pattern_label,
      target_file,
      target_agent,
      classification::text AS classification,
      haiku_status,
      approval_tier::text AS approval_tier,
      status::text AS status,
      cost_guard_state,
      reviewed_at,
      reviewed_by,
      rationale,
      pre_verify_rationale,
      pre_verify_axes,
      pre_verify_status,
      pre_verify_passed,
      confidence_observed,
      project_key,
      promotion_tier
    FROM core.autoagent_proposals
    ${actionableWhere}
    ORDER BY cycle_date DESC, id DESC
    LIMIT ${ACTIONABLE_FETCH_CAP}
  `;
}

// Test-visible export — provenance mapper unit-tested in
// test/improvement.mapper.test.ts.
export function rowToProposalSummary(row: ProposalListDbRow): ImprovementProposalRow {
  return {
    id: bigintToNumber(row.id),
    cycle_date: formatDateOnly(row.cycle_date),
    approval_tier: row.approval_tier === "auto" ? "auto" : "safety",
    status: row.status,
    target_agent: row.target_agent,
    target_file: row.target_file,
    pattern_label: row.pattern_label,
    classification: row.classification,
    haiku_status: row.haiku_status,
    reviewed_at: row.reviewed_at === null ? null : row.reviewed_at.toISOString(),
    reviewed_by: row.reviewed_by,
    cost_guard_state: row.cost_guard_state,
    // Provenance — snake_case PG → camelCase TS. pre_verify_axes preserved as
    // Prisma.JsonValue (no JSON.stringify; FE handles render).
    rationale: row.rationale,
    pre_verify_rationale: row.pre_verify_rationale,
    pre_verify_axes: row.pre_verify_axes,
    pre_verify_status: row.pre_verify_status,
    pre_verify_passed: row.pre_verify_passed,
    // confidence_observed (no producer, NULL) + partition + lane — direct pass-through.
    confidence_observed: row.confidence_observed,
    project_key: row.project_key,
    promotion_tier: row.promotion_tier,
  };
}
