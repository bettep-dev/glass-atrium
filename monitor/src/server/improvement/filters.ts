// WHERE builders shared by the improvement reads: the proposal window, the
// actionable feed, the outcome window, and the filter that keeps updater-written
// rows out of daemon aggregates.

import { Prisma } from "../../generated/prisma/client.js";
import { buildAgentMembershipFragment } from "../agents/registry.js";
import type { ImprovementTier } from "../types/improvement.js";

// Pushes the target_agent registry-membership fragment onto `fragments` only
// when non-empty (fail-open — an empty registry never contributes a stray
// predicate). Shared by buildProposalWhere/buildActionableProposalWhere,
// whose T8 gate was previously duplicated verbatim at each call site.
function pushMembershipFragment(
  fragments: Prisma.Sql[],
  canonicalKeys: ReadonlyArray<string>,
  columnRef: Prisma.Sql = Prisma.sql`target_agent`,
): void {
  const membership = buildAgentMembershipFragment(canonicalKeys, columnRef);
  if (membership !== Prisma.empty) {
    fragments.push(membership);
  }
}

export function buildProposalWhere(
  windowDays: number,
  tier: ImprovementTier | null,
  agent: string | null,
  canonicalKeys: ReadonlyArray<string>,
): Prisma.Sql {
  // PG INTERVAL bind via Prisma — windowDays is integer-validated, so the
  // multiplication is parameter-safe.
  const fragments: Prisma.Sql[] = [
    Prisma.sql`cycle_date >= CURRENT_DATE - (${windowDays}::int * INTERVAL '1 day')`,
  ];
  // T8 — registry-membership gate on target_agent. Display SoT is
  // loadAgentRegistry() (agent-registry.json), NOT the daemon's fail-open
  // _agent_roster glob; the monitor deliberately uses the registry as the display
  // source of truth regardless of upstream roster divergence. Bare fragment
  // (this builder ends in Prisma.join(fragments, " AND ", "WHERE ") — an
  // AND-prefixed form would inject a stray leading AND). Fail-open: an empty
  // registry yields Prisma.empty → the predicate is skipped (never emit IN ()).
  pushMembershipFragment(fragments, canonicalKeys);
  if (tier === "auto") {
    fragments.push(Prisma.sql`approval_tier = 'auto'::core."ApprovalTier"`);
  } else if (tier === "safety") {
    // 'user' + 'user-pending' + legacy 'llm' fold into the 'safety' public
    // bucket — filter set MUST match foldTierCounts so a legacy 'llm' row is not
    // counted in the safety badge yet dropped by the safety filter (orphan).
    fragments.push(
      Prisma.sql`approval_tier IN ('user'::core."ApprovalTier", 'user-pending'::core."ApprovalTier", 'llm'::core."ApprovalTier")`,
    );
  }
  if (agent !== null) {
    fragments.push(Prisma.sql`target_agent = ${agent}`);
  }
  return Prisma.join(fragments, " AND ", "WHERE ");
}

// Actionable feed WHERE — status ∈ {pending, snoozed} AND safety-tier ONLY.
// Auto-tier is fully terminal by construction: an apply-ineligible auto candidate
// is rewritten to a terminal reject at generation
// (daemon_cycle.py resolve_floor_terminalization), so an auto row can never sit
// pending → the former auto+pending "New suggestions" limbo no longer exists. The
// feed therefore serves the single human-approval column (Awaiting approval) and
// is hard-gated to the 3-value safety set so a legacy stuck auto row could never
// resurface in a feed whose only consumer is the safety column. The `tier` param
// no longer routes this feed (auto has no actionable surface); only `agent`
// filters, preserving FE drill-down consistency with `proposals`. No recency
// window, so actionable rows surface regardless of age.
export function buildActionableProposalWhere(
  agent: string | null,
  canonicalKeys: ReadonlyArray<string>,
): Prisma.Sql {
  const fragments: Prisma.Sql[] = [
    Prisma.sql`status IN ('pending'::core."ProposalStatus", 'snoozed'::core."ProposalStatus")`,
    // 'user' + 'user-pending' + legacy 'llm' fold into the 'safety' public bucket
    // (mirrors buildProposalWhere + foldTierCounts — same 3-value safety filter set).
    Prisma.sql`approval_tier IN ('user'::core."ApprovalTier", 'user-pending'::core."ApprovalTier", 'llm'::core."ApprovalTier")`,
  ];
  // T8 — same target_agent registry gate as buildProposalWhere (display SoT =
  // loadAgentRegistry(), not the daemon _agent_roster). Bare fragment, fail-open
  // on an empty registry.
  pushMembershipFragment(fragments, canonicalKeys);
  if (agent !== null) {
    fragments.push(Prisma.sql`target_agent = ${agent}`);
  }
  return Prisma.join(fragments, " AND ", "WHERE ");
}

export function buildOutcomeWhere(
  windowDays: number,
  agent: string | null,
  canonicalKeys: ReadonlyArray<string> = [],
): Prisma.Sql {
  const fragments: Prisma.Sql[] = [
    Prisma.sql`record_ts > NOW() - (${windowDays}::int * INTERVAL '1 day')`,
    // Rows flagged poisoned_window carry unreliable learning signal — excluded
    // always-on from every outcome aggregate this builder feeds (same exclusion
    // contract as the Python read_outcomes_since chokepoint in
    // hooks/_pg_learning_dualwrite.py).
    Prisma.sql`poisoned_window = FALSE`,
  ];
  // T8/T9/T10 registry-membership gate, brought in-builder (mirrors
  // buildProposalWhere/buildActionableProposalWhere) — replaces the external
  // buildAgentMembershipFilter concatenation previously bolted on at the
  // outcomeWhere call site only, and now applies uniformly to every caller.
  pushMembershipFragment(fragments, canonicalKeys, Prisma.sql`agent`);
  if (agent !== null) {
    fragments.push(Prisma.sql`agent = ${agent}`);
  }
  return Prisma.join(fragments, " AND ", "WHERE ");
}

// Proposal rows written by scripts/update.sh (editable-region gap accounting), not by
// daemon-apply.sh. They land status='applied' to report the release outcome, but no
// agents-bak before-image was ever captured for them, so `update --restore-agents` has
// nothing to roll back for one.
const UPDATER_WRITTEN_PATTERN_LABELS: ReadonlySet<string> = new Set([
  "editable-region-arbiter-resolved",
  // Historical, and retained for that reason alone: rows written under the label the
  // updater used before the arbiter verdict are already in the table, so dropping it
  // would start counting them as daemon activity retroactively.
  "editable-region-resolved-release",
]);

// Row-provenance predicate for every aggregate over core.autoagent_proposals that is
// meant to describe DAEMON activity. Updater-written rows land one per resolved file
// per update day, so an aggregate without this filter moves on a release day with no
// daemon cycle at all. The obligation is unconditional: the emitting plan is barred
// from ever adding the filter on its side, so it can only live here.
// Fail-open on an empty label set (never emit `NOT IN ()`).
export function buildDaemonProvenanceFilter(): Prisma.Sql {
  const labels = [...UPDATER_WRITTEN_PATTERN_LABELS];
  if (labels.length === 0) {
    return Prisma.empty;
  }
  return Prisma.sql`AND pattern_label NOT IN (${Prisma.join(labels)})`;
}
