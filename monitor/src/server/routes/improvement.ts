// Improvement API: read-only endpoints joining learning + autoagent for the
// self-improvement dashboard.
//
// 2-tier public surface over a 4-value PG enum: 'auto' ← DB 'auto'; 'safety' ← DB
// 'user' | 'user-pending' | legacy 'llm'. Legacy 'llm' folds into 'safety' in BOTH
// foldTierCounts AND buildProposalWhere so count and filter share one 3-value safety
// set (no orphan legacy row). The actionable feed is safety-only by construction.
//
// tier_distribution is process-cached for STATS_CACHE_TTL_MS (monotonic clock);
// main /api/improvement re-computes per-request.

import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Prisma } from "../../generated/prisma/client.js";
import {
  buildAgentMembershipFilter,
  buildAgentMembershipFragment,
  loadCanonicalAgentKeys,
} from "../agents/registry.js";
import { APPROVE_TOKEN_ENV, type ApproveToken, issueApproveToken } from "../approve-token.js";
import { STRUCTUREDOUTPUT_COMPLETION_SOURCE } from "../attribution-sources.js";
import { getPrisma } from "../db.js";
import { respondDbFailure } from "../db-failure.js";
import { errnoCode } from "../errno.js";
import { parseIdParam } from "../route-params.js";
import { buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { getMonitorPort } from "../monitor-port.js";
import { TASK_TYPES } from "../task-types.js";
import type {
  ApproveProposalResponse,
  CorrectionSignalAgreement,
  CorrectionSignalRow,
  ImprovementConfidenceDistribution,
  ImprovementConfidenceTierBucket,
  ImprovementCorpusAuditRow,
  ImprovementCorpusAuditsResponse,
  ImprovementCorrectionSignalsResponse,
  ImprovementCtmEpmBuckets,
  ImprovementErrorBody,
  ImprovementFilterEcho,
  ImprovementJoinMeta,
  ImprovementApplyCapState,
  ImprovementLoopSuppressionState,
  ImprovementLearningLogResponse,
  ImprovementLearningLogRow,
  ImprovementParkedPatternRow,
  ImprovementLearningLogStatusBucket,
  ImprovementLoopEventResultBucket,
  ImprovementLoopEventRow,
  ImprovementLoopEventsResponse,
  ImprovementMutationErrorBody,
  ImprovementOutcomeSummary,
  ImprovementProposalRow,
  ImprovementProseOnlyAddAgentRow,
  ImprovementProseOnlyAddSummary,
  ImprovementRejectBucketSummary,
  ImprovementResponse,
  ImprovementStatsResponse,
  ImprovementStyleRefAgentRow,
  ImprovementStyleRefSummary,
  ImprovementGraderCrosscheckBucket,
  ImprovementGraderCrosscheckSummary,
  ImprovementTier,
  ImprovementTierBreakdown,
  ImprovementTierDistribution,
  PreVerifyAxes,
  RejectProposalResponse,
} from "../types/improvement.js";

const execFileAsync = promisify(execFile);

const ALLOWED_TIERS: ReadonlySet<ImprovementTier> = new Set(["auto", "safety"]);

// Pagination — keep ceilings defensive even though current dataset is small.
const LIMIT_MAX = 200;
const LIMIT_DEFAULT = 50;

// Actionable feed cap: fetch (status ∈ pending/snoozed) is decoupled from the user
// `limit` so action rows aren't truncated by recency; guards a pending backlog blowout.
const ACTIONABLE_FETCH_CAP = 200;

// Orphan-table read bound: each endpoint returns a bounded recency slice + table-wide
// rollups, so LIMIT caps the row payload while the summary stays complete.
const ORPHAN_LIMIT_DEFAULT = 50;
const ORPHAN_LIMIT_MAX = 200;

const WINDOW_DAYS_DEFAULT = 30;
const WINDOW_DAYS_MAX = 180;
const WINDOW_DAYS_MIN = 1;

// Always-present zero-init keys so the FE renders stable skeletons. task_type
// keys come from the shared 9-type TASK_TYPES SoT (task-types.ts) — a local
// subset would zero-init only part of the by_metric surface.
const RESULT_KEYS = ["done", "done_with_concerns", "blocked", "needs_context", "fail"] as const;

// tier_distribution / haiku_skipped_rate cache TTL (30s).
const STATS_CACHE_TTL_MS = 30_000;

// style_ref telemetry window fixed at 7 days, independent of the `window` query
// param (which controls the generic outcome/proposal aggregation) so the
// graduation-evaluation telemetry signal stays stable when users toggle the
// broader window filter.
const STYLE_REF_WINDOW_DAYS = 7;

// 3-Tier baseline cohort split window fixed at 30 days, independent of the user
// `window` param so cohort attribution stays comparable across panel refreshes
// (post-wire-in cohort needs ~30d to accumulate signal).
const TIER_BREAKDOWN_WINDOW_DAYS = 30;

// Cross-layer SoT for the greenfield sentinel string, mirrored verbatim in:
//   - bash:    ~/.glass-atrium/hooks/lib/style-ref-consts.sh   STYLE_REF_GREENFIELD
//   - python:  ~/.glass-atrium/hooks/_style_ref_consts.py      STYLE_REF_GREENFIELD
//   - TypeScript: this file (module-private — types/ stays type-only)
// The JSX consumer (public/src/screens/improvement.jsx) cannot import this const
// (Babel-standalone in-browser, public/ outside tsconfig include) — it tracks the
// value via this cross-layer reference comment only.
const STYLE_REF_GREENFIELD = 'greenfield' as const;

// style_ref telemetry is a DEV-only graduation signal — non-DEV agents do not
// emit style_ref, so including them corrupts overall_emission_rate (inflates the
// denominator). DEV membership is derived at RUNTIME from the agent-registry
// (canonical SoT) via this 'glass-atrium-dev-' name prefix — the registry has no `scope`
// field, so the prefix is the DEV discriminator per core-compliance-matrix Scope
// Legend. No hardcoded DEV_AGENTS array.
const DEV_AGENT_PREFIX = 'glass-atrium-dev-';

// The task_types the probe-omission charging function holds a writer responsible on.
// Cross-layer mirror of the in-function case-glob in hooks/lib/style-ref-consts.sh
// (style_ref_compute_review_flag) — that glob is deliberately not an exported bash
// constant, so this list is a manual-sync mirror, not an import. TASK_TYPES cannot
// supply it: that SoT is the full 9-type set, and 6 of them carry no probe obligation.
const STYLE_REF_CHARGEABLE_TASK_TYPES: readonly string[] = [
  'feature',
  'bug-fix',
  'refactor',
];

// The attribution channels that carry a complete writer [COMPLETION] emission — the
// only rows a writer-side omission may be charged against. Mirror of
// WRITER_ATTRIBUTION_SOURCES in hooks/lib/review-flag-reasons.sh; the one member with
// an existing TS declaration is imported rather than re-spelled. A NULL
// attribution_source never matches, which is the intended exclusion: a row with no
// recorded channel has no writer emission to hold responsible.
const WRITER_ATTRIBUTION_SOURCES: readonly string[] = [
  'hook-input',
  'cron-derived',
  STRUCTUREDOUTPUT_COMPLETION_SOURCE,
];

interface TierCountDbRow {
  approval_tier: string;
  count: bigint;
}

interface ProposalListDbRow {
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

interface MetricCountDbRow {
  metric_type: string;
  count: bigint;
}

interface ResultCountDbRow {
  result: string;
  count: bigint;
}

// One row of the collapsed outcome aggregate (GROUPING SETS over the identical
// outcomeWhere window). A single scan yields three granularities in one row set:
//   - grand-total set ()        → grp_metric=1 AND grp_result=1; carries the four
//                                 scalar buckets (total/review_flag/ctm/epm) which
//                                 are valid ONLY on this row.
//   - per-task_type set (task)  → grp_metric=0; metric_type is the group key.
//   - per-result set (result)   → grp_result=0; result is the group key.
// grp_metric/grp_result are GROUPING(col) flags (1 = column folded out of this
// grouping set, 0 = column is the active group key). The conditional FILTER
// columns are computed on every set row but read only from the grand-total row.
interface OutcomeAggDbRow {
  grp_metric: number;
  grp_result: number;
  metric_type: string | null;
  result: string | null;
  total: bigint;
  review_flag_count: bigint;
  ctm_count: bigint;
  epm_count: bigint;
}

interface BigintRow {
  total: bigint;
}

interface AgentJoinRow {
  agent: string;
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

// Synthetic bucket key for outcome rows whose grader_crosscheck is NULL. Distinct
// from every recorder state token (na | verified | contradicted | withhold) so an
// unwritten row can never be read as a recorded not-applicable.
const GRADER_CROSSCHECK_UNRECORDED = "unrecorded";

// Recorder token for the withheld branch — the subset review_flag_reasons does not encode.
const GRADER_CROSSCHECK_WITHHOLD = "withhold";

// Recorder token for cross-check inapplicable.
const GRADER_CROSSCHECK_NA = "na";

// grader_crosscheck distribution row — feeds buildGraderCrosscheckSummary.
interface GraderCrosscheckDbRow {
  state: string;
  row_count: bigint;
}

// Per-agent style_ref aggregation row shape — feeds rowToStyleRefAgentSummary.
// All counts are bigint from PG COUNT()/FILTER. `agent` matches
// core.outcomes.agent (TEXT, free-form — no PG enum).
//
// The three verify buckets are each COUNTED under the same eligibility predicate
// rather than one being derived by subtracting another. Subtraction cannot express
// a third state: a row the cross-check never adjudicated (style_ref_verified NULL)
// would land in whichever bucket the subtraction produced, and read as a row the
// cross-check examined and failed to corroborate.
interface StyleRefAgentDbRow {
  agent: string;
  emission_count: bigint;
  emission_total: bigint;
  corroborated_count: bigint;
  uncorroborated_count: bigint;
  unverifiable_count: bigint;
}

// 3-Tier baseline cohort split row — single-row PG result (3 parallel COUNT()
// FILTER aggregates in one SELECT). Feeds foldTierBreakdownRow →
// ImprovementTierBreakdown shape.
interface TierBreakdownDbRow {
  code_based_pass_30d: bigint;
  code_based_fail_30d: bigint;
  pre_3tier_baseline_count: bigint;
}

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
interface ConfidenceTierDbRow {
  promotion_tier: string;
  proposal_count: bigint;
  confidence_observed_avg: number | null;
}

// Orphan-table read row shapes. Decimal columns (jaccard_threshold / rice) are
// cast ::float8 in SQL so Prisma raw maps them to plain `number` (not a
// Prisma.Decimal object) — same numeric handling as confidence_observed.
interface LearningLogDbRow {
  id: bigint;
  pattern_signature: string;
  frequency: number;
  agent: string | null;
  status: string;
  approval_tier: string;
  discovered_date: Date;
  last_updated: Date;
  last_transition_at: Date | null;
  last_transition_reason: string | null;
  intake_skipped: boolean;
}

// A parked row plus the bucket key its transition reason classifies into. Computed
// in SQL by the same CASE the parked buckets group on, so a row and the bucket
// counting it can never disagree.
interface ParkedPatternDbRow extends LearningLogDbRow {
  cause: string;
}

interface LearningLogStatusDbRow {
  status: string;
  approval_tier: string;
  count: bigint;
}

// Opening literal of daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE, stamped onto
// last_transition_reason by drop_apply_capped_patterns. It is the only marker that
// separates a repeat-apply cap from any other terminal 'rejected' transition, so the
// count keys on it rather than on status alone.
const APPLY_CAP_REASON_PREFIX = "repeat-apply cap:";

// Operator-facing text for a parked pattern, making the same claims as the daemon's
// APPLY_CAP_REASON_TEMPLATE: a status reset is inert and lossy, because
// drop_apply_capped_patterns recomputes the cap each cycle from the agent's applied
// proposals, so a reset row re-parks and loses its original park timestamp and reason.
// The two are worded separately rather than shared because their budgets differ — the
// daemon's reason is sliced to LEARNING_LOG_REASON_MAX on write, this banner is not.
// Exported for test/improvement.rearm-hint.unit.test.ts, which pins the claims this
// text makes without standing up a database.
export const APPLY_CAP_REARM_HINT =
  "The repeat-apply cap is terminal and never self re-arms. Setting a parked " +
  "pattern's core.learning_log status back to 'identified' does NOT re-arm it: " +
  "the cap is recomputed every cycle from that agent's applied-proposal history " +
  "in core.autoagent_proposals, so the pattern re-parks on the next run and its " +
  "original park timestamp and reason are overwritten. A real re-arm has to " +
  "clear or scope that apply evidence; until that ships, treat a parked row as " +
  "an open design decision and leave its status alone.";

interface ApplyCapDbRow {
  capped_patterns: bigint;
  capped_agents: bigint;
}

// -- Loop suppression surface ------------------------------------------------
//
// The repeat-apply cap is one of several mechanisms that stop a pattern from
// reaching a proposal. Each of the other suppression mechanisms (non-promptable
// selections, staleness skips, roster mismatches) outnumbered the repeat-apply cap,
// and only the cap was visible anywhere.
//
// Reported over three populations that are never summed — contract and the reason
// on ImprovementLoopSuppressionState (types/improvement.ts).

// Opening literals of the daemon's last_transition_reason stamps
// (daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE / REJECT_STREAK_REASON_TEMPLATE /
// NON_AUTO_FIXABLE_REASON / REVERTED_SNOOZE_REASON).
// Hardcoded rather than derived: a daemon rewording must surface as a bucket
// dropping to zero, not as a silently tracked rename.
//
// 'non-promptable' — no longer written; terminal rows stamped by the retired label
// skip, in two wordings that share this bare prefix.
const SUPPRESSION_REASON_PREFIXES = {
  "repeat-apply-cap": APPLY_CAP_REASON_PREFIX,
  "non-promptable": "non-promptable",
  "reject-streak-snooze": "reject-streak snooze:",
  "non-auto-fixable": "non-auto-fixable:",
  "reverted-snooze": "reverted snooze:",
} as const;

// Dormant-reason openers (aggregator PAIR_REASON_PREFIX, roster-mismatch drop) — hardcoded as above
const DORMANT_REASON_PREFIXES = {
  "aggregator-pair": "aggregator-pair",
  "roster-mismatch": "roster-mismatch",
} as const;

// eval_result tokens the daemon emits when a gate DROPS or fails open on a
// selection. 'stale-gate-unknown-family' is the loud fail-open: the pattern was
// KEPT because no gate could judge it, which is a different fact from a drop and
// is labelled as one. 'non-promptable', 'stale-unobserved-skip' and
// 'stale-gate-unknown-family' are no longer emitted; kept so events still inside
// the window stay counted.
const SUPPRESSION_EVAL_RESULTS = [
  "no-metric-key",
  "non-promptable",
  "stale-pattern-skip",
  "stale-unobserved-skip",
  "stale-gate-unknown-family",
  "roster-mismatch",
  "repeat-apply-cap",
  "reject-streak-snooze",
  "reverted-snooze",
  "non-auto-fixable-skip",
] as const;

// Operator-facing name + remedy per cause. Shared by every population: the same
// mechanism can hold a row AND recur per cycle (the cap and roster mismatch do both),
// and a reader comparing the lists must not meet two descriptions of one thing.
const NON_AUTO_FIXABLE_COPY = {
  label: "Non-auto-fixable",
  hint: "The fix would remove a locked line. Wrap it in an EDITABLE region.",
};

const SUPPRESSION_CAUSE_COPY: Record<string, { label: string; hint: string }> = {
  "repeat-apply-cap": {
    label: "Repeat-apply cap",
    hint: "Applied fixes did not reduce it, so the loop stopped. Nothing here restarts it.",
  },
  "no-metric-key": {
    label: "No metric key",
    hint:
      "A discovery row with no primary metric, so no trial can measure a patch " +
      "against it. Skipped at intake every cycle; only a keyed pattern is eligible.",
  },
  "non-promptable": {
    label: "Non-promptable signal (retired)",
    hint: "Set aside by a retired intake rule. Nothing to do.",
  },
  "stale-pattern-skip": {
    label: "Pair re-check skip",
    hint:
      "The intake re-check found the keyed pattern's detection and confirmation " +
      "pair no longer passing. No status is written; the aggregator moves the row " +
      "to dormant.",
  },
  "stale-unobserved-skip": {
    label: "Not re-observed (retired)",
    hint:
      "The retired staleness gate's skip for a family with no live-rate recompute. " +
      "No longer emitted; its events age out of the window.",
  },
  "stale-gate-unknown-family": {
    label: "Unchecked (unknown family, retired)",
    hint:
      "NOT a suppression — the retired staleness gate could not judge this label " +
      "family and let the pattern through. No longer emitted; its events age out " +
      "of the window.",
  },
  "roster-mismatch": {
    label: "Roster mismatch",
    hint: "It names an agent with no agent file. Correct the name or retire the row.",
  },
  "aggregator-pair": {
    label: "Pair verdict not met",
    hint:
      "The aggregator's detection and confirmation windows no longer both support " +
      "the pattern — a keyed row by its occurrence floor, a discovery row by its " +
      "family rule. Self re-arming: a passing pair whose detection starts after " +
      "the move returns it to identified.",
  },
  "reject-streak-snooze": {
    label: "Reject-streak snooze",
    hint: "Review refused this fix several times in a row. Clear those refusals to restart it.",
  },
  "reverted-snooze": {
    label: "Reverted snooze",
    hint: "A person reverted the applied fix. Nothing to do.",
  },
  "non-auto-fixable": NON_AUTO_FIXABLE_COPY,
  // Same gate, two keys: the transition-reason marker above, the eval_result token
  // here. One copy object so a reworded remedy cannot land on only one of them.
  "non-auto-fixable-skip": NON_AUTO_FIXABLE_COPY,
};

// Loop-event window. 7d = one week of daily cycles — long enough that a
// weekday-only gap does not read as the mechanism stopping, short enough that a
// mechanism retired last month does not keep reporting.
const SUPPRESSION_WINDOW_DAYS = 7;

// Intake skip (no metric key) via jsonb → a column-less schema reads all rows keyless, as the daemon
const KEYLESS_PREDICATE = Prisma.sql`(to_jsonb(learning_log) ->> 'metric_key') IS NULL`;

interface SuppressionBucketDbRow {
  cause: string;
  count: bigint;
  agents: bigint;
}

// Per-cycle buckets add cycle coverage: the daemon stamps loop events per UTC day.
interface CycleSuppressionBucketDbRow extends SuppressionBucketDbRow {
  cycles: bigint;
  window_cycles: bigint;
}

interface PendingSplitDbRow {
  unpromptable: bigint;
  total: bigint;
}

/**
 * Reason-marker CASE → bucket key, 'other' for no match or no reason.
 * Each arm binds its prefix as a parameter — no literal is concatenated into SQL.
 */
function buildReasonCase(prefixes: Readonly<Record<string, string>>): Prisma.Sql {
  return Prisma.sql`CASE ${Prisma.join(
    Object.entries(prefixes).map(
      ([cause, prefix]) =>
        Prisma.sql`WHEN last_transition_reason LIKE ${`${prefix}%`} THEN ${cause}`,
    ),
    " ",
  )} ELSE 'other' END`;
}

// A cause with no copy entry still surfaces — an unlabelled bucket is a bug report,
// an omitted one is a silent hole of exactly the kind this field exists to close.
function suppressionBucket(cause: string, count: number, agents: number) {
  const copy = SUPPRESSION_CAUSE_COPY[cause];
  return {
    cause,
    label: copy?.label ?? cause,
    count,
    agents,
    hint: copy?.hint ?? "Unrecognized suppression cause — no operator copy exists for it yet.",
  };
}

// Per-target-agent prose-only-add count row.
interface ProseOnlyAddAgentDbRow {
  target_agent: string | null;
  count: bigint;
}

// pre_verify_axes passenger key, daemon_cycle_parts/pre_verify_text.py PROSE_ONLY_ADD_AXIS_KEY.
const PROSE_ONLY_ADD_AXIS_KEY = "prose_only_add";

// Stated on the payload rather than left to the reader: the verdict is derived from
// the stored diff, which the daemon caps, so a longer patch whose removals fall past
// the cut classifies prose-only-add. Every count built on it is a floor.
const PROSE_ONLY_ADD_TRUNCATION_CAVEAT =
  "Floor, not a total — the verdict is derived from the stored diff, which is " +
  "truncated before classification, so a longer patch whose removals fall past the " +
  "cut is still classified prose-only-add.";

// One reject-lifecycle bucket and the rows in it. Bucket is the SQL CASE label, so the
// three tokens below are its only possible values.
interface RejectBucketDbRow {
  bucket: string;
  row_count: bigint;
}

// The three reject-lifecycle bucket labels, shared by the SQL CASE that assigns them and
// the fold that reads them — one definition, both sides derived from it.
const REJECT_BUCKET_LIFECYCLE = "lifecycle";
const REJECT_BUCKET_INFRA = "infra";
const REJECT_BUCKET_QUALITY = "quality";

// Head of daemon_cycle.py's _SUPERSEDE_REASON, stamped on a prior-cycle pending row that
// supersede_prior_pending_for_agent terminates. The tail carries the anchoring detail, so
// the marker is a prefix match. The rationale, never the status, separates a supersede row
// from other non-verdict rows, whether it carries 'rejected' or 'unadjudicated'.
const SUPERSEDE_RATIONALE_LIKE = "superseded by fresher per-agent proposal%";

// Head of daemon_cycle.py's _PARKED_PATTERN_REASON — apply guard's unjudged reject, lifecycle like a supersede
const PARKED_PATTERN_RATIONALE_LIKE = "covering pattern parked before apply%";

// The daemon's own apply gate (is_apply_eligible_haiku_status / the daemon-apply
// `haiku_status LIKE 'ok%'` SELECT) reads an ok-prefixed status as "the model produced a
// usable diff". The quality bucket reuses that reading rather than enumerating skip
// tokens: a skip reason added upstream then books as infra, which is what it is, instead
// of silently inflating the quality count.
const HAIKU_OK_LIKE = "ok%";

interface LoopEventDbRow {
  id: bigint;
  event_ts: Date;
  agent: string;
  rice: number | null; // ::float8 cast (NULL preserved)
  eval_result: string;
  changes_added: number;
  changes_removed: number;
}

interface LoopEventResultDbRow {
  eval_result: string;
  count: bigint;
}

interface LoopEventAggDbRow {
  total: bigint;
  latest_event_ts: Date | null;
}

// cycle_date / latest_cycle_date arrive pre-rendered as text: a DATE carries no
// timezone, so letting the driver hand back a local-midnight Date would shift the
// day across the UTC boundary on any non-UTC host.
interface CorpusAuditDbRow {
  id: bigint;
  cycle_date: string;
  word_count: number;
  token_estimate: number;
  file_count: number;
  seeded_threshold: number;
  gate_pass_count: number;
  gate_trip_count: number;
  gate_total_count: number;
  trend_delta: number | null;
  trend_alert: boolean;
  absolute_alert: boolean;
  compliance_rate: number | null;
  override_rate: number | null;
  indexed_at: Date;
}

interface CorpusAuditAggDbRow {
  total: bigint;
  latest_cycle_date: string | null;
}

export async function registerImprovementRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/improvement", handleImprovement);
  app.get("/api/improvement/stats", handleImprovementStats);
  // Read-only surfaces for the orphan learning tables (learning_log /
  // autoagent_loop_events) populated by hooks/daemons.
  app.get("/api/improvement/learning-log", handleLearningLog);
  app.get("/api/improvement/loop-events", handleLoopEvents);
  app.get("/api/improvement/corpus-audits", handleCorpusAudits);
  app.get("/api/improvement/correction-signals", handleCorrectionSignals);
  // Interactive approval writers. approve shells to daemon-apply.sh (high-impact; an
  // unwanted apply is recoverable via the agents-bak before-image restore below). reject
  // is a status-only, low-risk transition to 'rejected'.
  // Owner-only: like the other high-impact page acts, approve, reject and restore need the
  // monitor page's own origin signal, so a header-less local client (a curl, a hook, a
  // prompt-injected agent) can neither apply a proposal nor roll one back.
  app.post<{ Params: { id: string } }>("/api/improvement/:id/approve", { onRequest: buildPageOriginHook(getPageOrigins(getMonitorPort())) }, handleApprove);
  app.post<{ Params: { id: string } }>("/api/improvement/:id/reject", { onRequest: buildPageOriginHook(getPageOrigins(getMonitorPort())) }, handleReject);
  // Git-free recovery for an applied proposal: rolls the touched agent .md files back from
  // the agents-bak before-image (handleRestore → scripts/update.sh --restore-agents). The
  // git-free daemon keeps no in-repo history, so there is no VCS rollback path.
  // No page, script or hook calls it yet; from a shell the owner runs the same step as
  // `glass-atrium update --restore-agents <cycle_date>_p<id>`. Its route class stays agent
  // (remote/route-classes.ts) until the page calls it, so no registered device reaches it.
  app.post<{ Params: { id: string } }>("/api/improvement/:id/restore", { onRequest: buildPageOriginHook(getPageOrigins(getMonitorPort())) }, handleRestore);
}

// GET /api/improvement
interface ImprovementQuerystring {
  limit?: string;
  window?: string;
  tier?: string;
  agent?: string;
}

// Fastify does not reject unrecognized querystring keys without a route schema — a
// misspelled/legacy key (e.g. `window_days`) would fall through silently, leaving the
// `window` default in effect. parseImprovementQuery rejects any key outside this set.
const IMPROVEMENT_QUERY_KEYS: ReadonlySet<string> = new Set([
  "limit",
  "window",
  "tier",
  "agent",
]);

async function handleImprovement(
  request: FastifyRequest<{ Querystring: ImprovementQuerystring }>,
  reply: FastifyReply,
): Promise<ImprovementResponse | ImprovementErrorBody> {
  const start = Date.now();

  const parsed = parseImprovementQuery(request.query);
  if (parsed.kind === "error") {
    return reply.code(400).send(parsed.body);
  }
  const { limit, windowDays, tier, agent } = parsed.value;

  // Registry load hoisted above the WHERE builders — the proposal/actionable feeds, the
  // tier_breakdown cohort, and the style_ref DEV subset below all gate on the same cached
  // entries. Cached singleton, so the early load adds no cost.
  const canonicalKeys = await loadCanonicalAgentKeys();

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
  const devAgents = canonicalKeys.filter((name) =>
    name.startsWith(DEV_AGENT_PREFIX),
  );
  // H6 rename-transition dual-match — pre-rename core.outcomes rows carry the
  // bare 'dev-*' agent form; the graduation signal keeps that history by
  // matching each registry DEV key alongside its bare sibling. The in-builder
  // canonicalKeys gate stays omitted on the DEV branch: the dual-form IN-list
  // below is derived from registry DEV keys alone, so the T8
  // registry-as-display-SoT intent holds without it (since the registry.ts H6
  // dual-match, canonicalKeys itself carries the bare aliases too — the gate
  // would now be redundant rather than alias-dropping, but omission stays the
  // simpler contract). GROUP BY agent keeps the two forms as separate rows;
  // buildStyleRefSummary sums both into the overall rates.
  // Transition-window cleanup (reciprocal): remove this block TOGETHER with
  // the loadCanonicalAgentKeys H6 dual-match in ../agents/registry.ts — that
  // block points back here.
  const devTelemetryAgents = devAgents.flatMap((name) => [
    name,
    `dev-${name.slice(DEV_AGENT_PREFIX.length)}`,
  ]);
  // Chargeable-population gate appended to BOTH branches — the fail-soft empty-DEV
  // branch publishes the same rates, so exempting it would leave one path measuring a
  // different population from the other.
  const styleRefChargeable = buildStyleRefChargeableFilter();
  const styleRefEligible = buildStyleRefEligibleFilter();
  const styleRefWhere =
    devAgents.length === 0
      ? Prisma.sql`${buildOutcomeWhere(STYLE_REF_WINDOW_DAYS, agent, canonicalKeys)} ${styleRefChargeable}`
      : Prisma.sql`${buildOutcomeWhere(STYLE_REF_WINDOW_DAYS, agent)} AND agent IN (${Prisma.join(devTelemetryAgents)}) ${styleRefChargeable}`;

  const prisma = getPrisma();
  try {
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
      // tier_distribution — UNFILTERED by `tier` param so the FE chip badges
      // stay stable when the user toggles a tier filter. `agent` + window apply.
      prisma.$queryRaw<TierCountDbRow[]>`
        SELECT approval_tier::text AS approval_tier, COUNT(*)::bigint AS count
        FROM core.autoagent_proposals
        ${buildProposalWhere(windowDays, null, agent, canonicalKeys)}
        GROUP BY approval_tier
      `,
      // proposals — limit-bounded paginated rows, including the rationale +
      // pre_verify_* provenance chain.
      prisma.$queryRaw<ProposalListDbRow[]>`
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
      `,
      // Actionable feed — status ∈ pending/snoozed AND safety-tier, recency-window-
      // independent (no user LIMIT) so the Kanban "Awaiting approval" column is
      // never crowded out by the recent-terminal slice. Same column projection +
      // row shape as `proposals`. Bounded by ACTIONABLE_FETCH_CAP. actionableWhere
      // supplies the status gate + safety-tier gate + agent filter (auto-
      // parameterized by Prisma.sql).
      // Index: autoagent_proposals_status_tier_idx covers the status predicate.
      prisma.$queryRaw<ProposalListDbRow[]>`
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
      `,
      // outcome_summary buckets — collapsed into ONE scan over the identical
      // outcomeWhere window. GROUP BY GROUPING SETS yields three granularities in
      // a single row set: grand total (the () set, carrying the scalar
      // total/review_flag/ctm/epm FILTER counts), per-task_type (by_metric), and
      // per-result (by_result). The four conditional FILTER columns are evaluated
      // on every set row but read only from the grand-total row (foldOutcomeAgg),
      // so each bucket is reassembled byte-identically to the former 6 separate
      // COUNT/GROUP BY queries. Index: outcomes_ts_idx covers the window predicate.
      prisma.$queryRaw<OutcomeAggDbRow[]>`
        SELECT
          GROUPING(task_type)::int AS grp_metric,
          GROUPING(result)::int AS grp_result,
          task_type::text AS metric_type,
          result::text AS result,
          COUNT(*)::bigint AS total,
          COUNT(*) FILTER (WHERE review_flag = TRUE)::bigint AS review_flag_count,
          COUNT(*) FILTER (
            WHERE confidence = 'high'::core."Confidence"
              AND metric_pass = TRUE
              AND result = 'done'::core."OutcomeResult"
          )::bigint AS ctm_count,
          COUNT(*) FILTER (
            WHERE revision_count >= 2 OR result = 'fail'::core."OutcomeResult"
          )::bigint AS epm_count
        FROM core.outcomes
        ${outcomeWhere}
        GROUP BY GROUPING SETS ((), (task_type), (result))
      `,
      // join_meta.linked_agent_count — DISTINCT outcome agents whose `agent`
      // appears in proposals.target_agent for the same window. Coarse linkage (no
      // proposal id → outcome id FK exists in the schema); used as a sanity counter.
      prisma.$queryRaw<AgentJoinRow[]>`
        SELECT DISTINCT o.agent
        FROM core.outcomes o
        ${outcomeWhere}
          AND EXISTS (
            SELECT 1
            FROM core.autoagent_proposals p
            ${buildProposalWhere(windowDays, null, null, canonicalKeys)}
              AND p.target_agent = o.agent
          )
      `,
      // style_ref telemetry — per-agent 7-day rolling aggregation over the CHARGEABLE
      // population only (styleRefWhere carries buildStyleRefChargeableFilter), so every
      // figure below shares one population: the rows the probe-omission charging
      // function could hold a writer responsible on.
      //   emission_rate = emission_count / emission_total (style_ref IS NOT NULL — path OR 'greenfield')
      // The remaining three are a COUNTED partition of the verify-eligible rows
      // (style_ref IS NOT NULL AND <> 'greenfield'), each keyed on style_ref_verified so
      // the column's three states survive into the published payload:
      //   corroborated_count   — TRUE  (the path appeared in the session Read history)
      //   uncorroborated_count — FALSE (a Read history existed and did not carry it)
      //   unverifiable_count   — NULL  (nothing to adjudicate against; see the
      //                           withhold-on-empty-history branch in
      //                           hooks/track-outcome.sh _compute_style_ref_verified)
      // A greenfield row carries NULL too, so every bucket shares the eligibility
      // fragment — it is what keeps a greenfield row out of the unverifiable bucket.
      prisma.$queryRaw<StyleRefAgentDbRow[]>`
        SELECT
          agent,
          COUNT(*) FILTER (WHERE style_ref IS NOT NULL)::bigint AS emission_count,
          COUNT(*)::bigint AS emission_total,
          COUNT(*) FILTER (
            WHERE ${styleRefEligible} AND style_ref_verified = TRUE
          )::bigint AS corroborated_count,
          COUNT(*) FILTER (
            WHERE ${styleRefEligible} AND style_ref_verified = FALSE
          )::bigint AS uncorroborated_count,
          COUNT(*) FILTER (
            WHERE ${styleRefEligible} AND style_ref_verified IS NULL
          )::bigint AS unverifiable_count
        FROM core.outcomes
        ${styleRefWhere}
        GROUP BY agent
        ORDER BY agent
      `,
      // prose-only-add rolling count, per target agent, over the same user window.
      // Three predicates, each doing distinct work:
      //   1. proposalWhere        — window + registry + agent drill-down (tier omitted:
      //                             the verdict is tier-independent).
      //   2. provenance filter    — drops updater-written release rows.
      //   3. `->> = 'true'`       — counts a TRUE verdict only. An absent key reads NULL
      //                             and a false verdict reads 'false'; neither counts,
      //                             which is what keeps absence distinct from false.
      prisma.$queryRaw<ProseOnlyAddAgentDbRow[]>`
        SELECT target_agent, COUNT(*)::bigint AS count
        FROM core.autoagent_proposals
        ${buildProposalWhere(windowDays, null, agent, canonicalKeys)}
        ${buildDaemonProvenanceFilter()}
          AND pre_verify_axes->>${PROSE_ONLY_ADD_AXIS_KEY} = 'true'
        GROUP BY target_agent
        ORDER BY target_agent
      `,
      // Reject lifecycle split. Tier is omitted for the same reason as the prose-only-add
      // count above — the split is tier-independent.
      //   - CASE order is the contract: a superseded or parked-pattern row carries
      //     haiku_status 'ok', so the lifecycle arms must precede the quality arm or the
      //     mechanical rows book as quality rejects (the defect).
      //   - COALESCE on both columns keeps the CASE total: a NULL rationale or NULL status
      //     compares NULL against LIKE and would otherwise fall through untyped.
      //   - An unadjudicated row reached no verdict: past the lifecycle arms it is infra,
      //     whatever its model status, so it precedes the quality arm too.
      //   - status::text, never an enum literal: an install not yet migrated lacks the
      //     unadjudicated label, and a literal cast to it fails the whole statement.
      //   - The provenance filter drops updater-written release rows, which are not
      //     rejections at all — the same guard the prose-only-add count carries.
      //   - GROUP BY 1 (ordinal): the bucket labels are bind parameters, so a repeated
      //     textual copy of the CASE would arrive as distinct placeholders (42803).
      prisma.$queryRaw<RejectBucketDbRow[]>`
        SELECT
          CASE
            WHEN COALESCE(rationale, '') LIKE ${SUPERSEDE_RATIONALE_LIKE}
              THEN ${REJECT_BUCKET_LIFECYCLE}
            WHEN COALESCE(rationale, '') LIKE ${PARKED_PATTERN_RATIONALE_LIKE}
              THEN ${REJECT_BUCKET_LIFECYCLE}
            WHEN status::text = 'unadjudicated'
              THEN ${REJECT_BUCKET_INFRA}
            WHEN COALESCE(haiku_status, '') LIKE ${HAIKU_OK_LIKE}
              THEN ${REJECT_BUCKET_QUALITY}
            ELSE ${REJECT_BUCKET_INFRA}
          END AS bucket,
          COUNT(*)::bigint AS row_count
        FROM core.autoagent_proposals
        ${buildProposalWhere(windowDays, null, agent, canonicalKeys)}
        ${buildDaemonProvenanceFilter()}
          AND status::text IN ('rejected', 'unadjudicated')
        GROUP BY 1
        ORDER BY 1
      `,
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
      // 3-Tier baseline cohort split — fixed 30d window (TIER_BREAKDOWN_WINDOW_DAYS, independent
      // of the `windowDays` user filter). 3 COUNT() FILTER aggregates in one SELECT, folded by
      // foldTierBreakdownRow. Scoped to the positive registry allowlist (agent IN
      // loadAgentRegistry()), which excludes infra tokens + non-registry noise. Fail-open on an
      // empty registry (buildAgentMembershipFilter → Prisma.empty → predicate skipped).
      // poisoned_window rows excluded — metric_pass=false mis-measurements that would inflate
      // code_based_fail_30d. Index: outcomes_baseline_pre_3tier_idx (partial) + outcomes_ts_idx.
      prisma.$queryRaw<TierBreakdownDbRow[]>`
        SELECT
          COUNT(*) FILTER (WHERE metric_pass = TRUE AND baseline_pre_3tier IS NULL)::bigint AS code_based_pass_30d,
          COUNT(*) FILTER (WHERE metric_pass = FALSE AND baseline_pre_3tier IS NULL)::bigint AS code_based_fail_30d,
          COUNT(*) FILTER (WHERE baseline_pre_3tier = TRUE)::bigint AS pre_3tier_baseline_count
        FROM core.outcomes
        WHERE record_ts > NOW() - (${TIER_BREAKDOWN_WINDOW_DAYS}::int * INTERVAL '1 day')
          ${buildAgentMembershipFilter(canonicalKeys)}
          AND poisoned_window = FALSE
      `,
      // confidence_observed × promotion_tier distribution — isolated in the same allSettled batch
      // as tier_breakdown (only proposal-side aggregate touching the late-added
      // confidence_observed/promotion_tier columns): a future add/drop degrades to empty buckets,
      // not a 503. GROUP BY the COALESCE'd lane so NULL promotion_tier surfaces as 'unassigned'
      // (no silent drop). AVG(confidence_observed) is NULL for an all-NULL lane → null avg ("not
      // computed"). Window reuses the user `windowDays`. Index: autoagent_proposals_confidence_idx
      // (partial) + autoagent_proposals_cycle_idx.
      prisma.$queryRaw<ConfidenceTierDbRow[]>`
        SELECT
          COALESCE(promotion_tier, 'unassigned') AS promotion_tier,
          COUNT(*)::bigint AS proposal_count,
          AVG(confidence_observed)::double precision AS confidence_observed_avg
        FROM core.autoagent_proposals
        WHERE cycle_date >= CURRENT_DATE - (${windowDays}::int * INTERVAL '1 day')
        GROUP BY COALESCE(promotion_tier, 'unassigned')
        ORDER BY COALESCE(promotion_tier, 'unassigned')
      `,
      // grader_crosscheck distribution — the NAMED consumer of the grader cross-check
      // state. Grouped over the same outcome window as outcome_summary; NULL folds to
      // the 'unrecorded' key so a not-yet-written row is never counted as a state.
      // The column is written only on rows that pass the recorder scan gate, so no
      // task_type/result predicate is repeated here — the column's own NULL-ness is
      // the gate. Cast to text keeps the query independent of whether the column
      // lands as an enum or a plain text token.
      // GROUP BY 1 (ordinal), not a repeated COALESCE: the fold token is a bind
      // parameter, so a second textual copy arrives as a DISTINCT placeholder and PG
      // no longer matches it to the select expression → 42803 at runtime.
      prisma.$queryRaw<GraderCrosscheckDbRow[]>`
        SELECT
          COALESCE(grader_crosscheck::text, ${GRADER_CROSSCHECK_UNRECORDED}) AS state,
          COUNT(*)::bigint AS row_count
        FROM core.outcomes
        ${outcomeWhere}
        GROUP BY 1
        ORDER BY 1
      `,
    ]);

    // Isolated fold: fulfilled → real rows; rejected (column absent / query
    // error) → empty-array fold = zero-init partial. Logged warn (not error)
    // since the endpoint still 200s.
    let tierBreakdownRows: TierBreakdownDbRow[];
    if (tierBreakdownResult.status === "fulfilled") {
      tierBreakdownRows = tierBreakdownResult.value;
    } else {
      tierBreakdownRows = [];
      request.log.warn(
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
      request.log.warn(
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
      request.log.warn(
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

    // orphan_proposals = proposals whose target_agent has zero outcome records
    // in the window (proposal exists but no observable behavioural trace).
    const linkedAgents = new Set(linkedAgentRows.map((r) => r.agent));
    const orphanProposals = proposals.filter(
      (p) => p.target_agent === null || !linkedAgents.has(p.target_agent),
    ).length;
    const joinMeta: ImprovementJoinMeta = {
      linked_agent_count: linkedAgents.size,
      orphan_proposals: orphanProposals,
    };

    const filterEcho: ImprovementFilterEcho = {
      limit,
      window_days: windowDays,
      tier,
      agent,
    };

    // Always emitted — empty agents array + null rates during the sparse-emission
    // phase.
    const styleRefSummary = buildStyleRefSummary(styleRefAgentRows);

    const tierBreakdown = foldTierBreakdownRow(tierBreakdownRows);

    const confidenceDistribution = foldConfidenceDistribution(confidenceDistRows, windowDays);

    const proseOnlyAddSummary = buildProseOnlyAddSummary(proseOnlyAddRows, windowDays);

    const rejectBucketSummary = buildRejectBucketSummary(rejectBucketRows, windowDays);

    request.log.info(
      {
        route: "/api/improvement",
        windowDays,
        tier,
        agent,
        proposalCount: proposals.length,
        actionableProposalCount: actionableProposals.length,
        styleRefAgentCount: styleRefSummary.agents.length,
        durationMs: Date.now() - start,
      },
      "improvement query complete",
    );

    return {
      fetched_at: new Date().toISOString(),
      window_days: windowDays,
      filter: filterEcho,
      tier_distribution: tierDistribution,
      outcome_summary: outcomeSummary,
      ctm_epm_buckets: buckets,
      proposals,
      actionable_proposals: actionableProposals,
      join_meta: joinMeta,
      style_ref_summary: styleRefSummary,
      tier_breakdown_30d: tierBreakdown,
      confidence_distribution: confidenceDistribution,
      grader_crosscheck_summary: buildGraderCrosscheckSummary(
        graderCrosscheckRows,
        windowDays,
      ),
      prose_only_add_summary: proseOnlyAddSummary,
      reject_bucket_summary: rejectBucketSummary,
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/improvement", error);
  }
}

// GET /api/improvement/stats
interface StatsCacheEntry {
  expiresAt: number; // monotonic ms — Date.now() comparison
  payload: ImprovementStatsResponse;
}

// Process-singleton — reset only on daemon restart. Single-key map (no window
// parameter on stats endpoint), so we cache the latest payload directly.
let statsCache: StatsCacheEntry | null = null;

async function handleImprovementStats(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<ImprovementStatsResponse | ImprovementErrorBody> {
  const start = Date.now();
  const now = Date.now();

  if (statsCache !== null && statsCache.expiresAt > now) {
    return statsCache.payload;
  }

  const prisma = getPrisma();
  try {
    const canonicalKeys = await loadCanonicalAgentKeys();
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

    const payload: ImprovementStatsResponse = {
      fetched_at: new Date().toISOString(),
      tier_distribution: tierDistribution,
      applied_last_7d: appliedRow === undefined ? 0 : bigintToNumber(appliedRow.total),
      rejected_last_7d: rejectedRow === undefined ? 0 : bigintToNumber(rejectedRow.total),
      applied_all_time:
        lifetimeRow === undefined ? 0 : bigintToNumber(lifetimeRow.applied_all_time),
      rejected_all_time:
        lifetimeRow === undefined ? 0 : bigintToNumber(lifetimeRow.rejected_all_time),
      review_flag_last_7d: reviewFlagRow === undefined ? 0 : bigintToNumber(reviewFlagRow.total),
      haiku_skipped_rate: Number(haikuSkippedRate.toFixed(4)),
      zero_apply_cycle_rate: Number(haikuSkippedRate.toFixed(4)),
      cycle_total_7d: totalCycles,
      cycles_generated_applied_7d:
        cycleRow === undefined ? 0 : bigintToNumber(cycleRow.generated_applied),
      cycles_generated_not_applied_7d:
        cycleRow === undefined ? 0 : bigintToNumber(cycleRow.generated_not_applied),
      cycles_nothing_generated_7d:
        cycleRow === undefined ? 0 : bigintToNumber(cycleRow.nothing_generated),
      latest_cycle_started_at:
        latestCycleStartedAt === null ? null : latestCycleStartedAt.toISOString(),
    };

    statsCache = {
      expiresAt: Date.now() + STATS_CACHE_TTL_MS,
      payload,
    };

    request.log.info(
      { route: "/api/improvement/stats", durationMs: Date.now() - start },
      "improvement stats query complete",
    );
    return payload;
  } catch (error) {
    return failWithDb(request, reply, "/api/improvement/stats", error);
  }
}

// GET /api/improvement/learning-log

// Shared querystring for the orphan-table read surfaces — only a recency `limit`.
interface OrphanQuerystring {
  limit?: string;
}

// `limit` parser bounded by the orphan-table ceilings (independent of the main
// LIMIT_MAX). null = 400 invalid_param. Empty/absent → ORPHAN_LIMIT_DEFAULT.
function parseOrphanLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    return ORPHAN_LIMIT_DEFAULT;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > ORPHAN_LIMIT_MAX) {
    return null;
  }
  return parsed;
}

// Surfaces core.learning_log — the canonical learning-aggregator patterns and
// authoritative pattern feed. List = last-7-day window (discovered_date DESC) so
// only recent patterns show; total + status × tier rollup stay table-wide for the
// KPI cards. Read-only — monitor matches system.
async function handleLearningLog(
  request: FastifyRequest<{ Querystring: OrphanQuerystring }>,
  reply: FastifyReply,
): Promise<ImprovementLearningLogResponse | ImprovementErrorBody> {
  const start = Date.now();

  const limit = parseOrphanLimit(request.query.limit);
  if (limit === null) {
    return reply.code(400).send(invalidParam("limit"));
  }

  const prisma = getPrisma();
  try {
    // T10 — registry-membership gate (columnRef default `agent`) applied
    // CONSISTENTLY across total + status-distribution + list, so the KPI totals
    // agree with the registry-scoped list (a list-only gate would leave
    // total_patterns counting noise while the list shows registry-only). NULL-agent
    // learning_log rows are correctly excluded (a NULL-agent pattern is not a
    // registry agent). Fail-open: an empty registry skips the predicate (never
    // emit a bare WHERE / invalid IN ()).
    const canonicalKeys = await loadCanonicalAgentKeys();
    const agentFragment = buildAgentMembershipFragment(canonicalKeys);
    // No-WHERE queries (total + status-dist) → bare fragment prefixed with their
    // own WHERE, omitted entirely on an empty registry.
    const agentWhere = toBareWhere(agentFragment);
    // The list query already carries a WHERE (discovered_date window) → append the
    // AND-prefixed form to it.
    const agentAndFilter = buildAgentMembershipFilter(canonicalKeys);

    const suppressionCase = buildReasonCase(SUPPRESSION_REASON_PREFIXES);
    const dormantCase = buildReasonCase(DORMANT_REASON_PREFIXES);
    // 'dormant' compared as text: a schema without the label matches no row instead
    // of failing the cast.
    const dormantPredicate = Prisma.sql`status::text = 'dormant'`;
    // One column list for the pattern list, the parked and the dormant rows — all map through rowToLearningLogSummary.
    const learningLogColumns = Prisma.sql`id, pattern_signature, frequency, agent,
               status::text AS status, approval_tier::text AS approval_tier,
               discovered_date, last_updated, last_transition_at, last_transition_reason,
               ${KEYLESS_PREDICATE} AS intake_skipped`;

    const [
      totalRows,
      statusRows,
      patternRows,
      applyCapRows,
      parkedBucketRows,
      parkedPatternRows,
      parkedUngatedRows,
      dormantBucketRows,
      dormantPatternRows,
      cycleBucketRows,
      pendingSplitRows,
    ] = await Promise.all([
      prisma.$queryRaw<BigintRow[]>`
        SELECT COUNT(*)::bigint AS total FROM core.learning_log ${agentWhere}
      `,
      prisma.$queryRaw<LearningLogStatusDbRow[]>`
        SELECT status::text AS status, approval_tier::text AS approval_tier, COUNT(*)::bigint AS count
        FROM core.learning_log
        ${agentWhere}
        GROUP BY status, approval_tier
        ORDER BY count DESC
      `,
      prisma.$queryRaw<LearningLogDbRow[]>`
        SELECT ${learningLogColumns}
        FROM core.learning_log
        WHERE discovered_date >= CURRENT_DATE - 7
          ${agentAndFilter}
        ORDER BY discovered_date DESC NULLS LAST, last_updated DESC, id DESC
        LIMIT ${limit}
      `,
      // Parked-loop state. Deliberately NOT windowed like the pattern list: a cap
      // stamped weeks ago is still parking the loop today, so a recency window would
      // report the loop as running the moment the terminalizations aged out.
      // Registry-gated like its siblings so the count agrees with the rest of the card.
      prisma.$queryRaw<ApplyCapDbRow[]>`
        SELECT COUNT(*)::bigint AS capped_patterns,
               COUNT(DISTINCT agent)::bigint AS capped_agents
        FROM core.learning_log
        WHERE status = 'rejected'::core."LearningStatus"
          AND last_transition_reason LIKE ${`${APPLY_CAP_REASON_PREFIX}%`}
          ${agentAndFilter}
      `,
      // Parked buckets — terminal rows by cause. Registry-gated like every other
      // count on this payload so the numbers agree with each other.
      prisma.$queryRaw<SuppressionBucketDbRow[]>`
        SELECT ${suppressionCase} AS cause,
               COUNT(*)::bigint AS count,
               COUNT(DISTINCT agent)::bigint AS agents
        FROM core.learning_log
        WHERE status = 'rejected'::core."LearningStatus"
          AND last_transition_reason IS NOT NULL
          ${agentAndFilter}
        GROUP BY 1
        ORDER BY 2 DESC
      `,
      // The rows behind the buckets above. Window-FREE, unlike the pattern list: a
      // cap stamped weeks ago still parks the loop, so a discovery window would
      // return an empty held section beside non-zero counts. Same gate and same
      // CASE as the buckets, so every row lands in the bucket that counted it.
      // Ordered by when the row was last touched — a park with no transition
      // timestamp (pre-audit-column rows) falls back to last_updated rather than
      // sinking to the bottom of a NULLS-LAST ordering and off the LIMIT.
      prisma.$queryRaw<ParkedPatternDbRow[]>`
        SELECT ${learningLogColumns},
               ${suppressionCase} AS cause
        FROM core.learning_log
        WHERE status = 'rejected'::core."LearningStatus"
          AND last_transition_reason IS NOT NULL
          ${agentAndFilter}
        ORDER BY COALESCE(last_transition_at, last_updated) DESC, id DESC
        LIMIT ${limit}
      `,
      // F5 — the same population WITHOUT the registry gate. The delta is the set
      // the gate hides: a parked pattern whose agent left the registry still parks
      // that agent's loop, and reporting zero for it is the same class of lie the
      // rest of this field fixes. A scalar, so the hidden rows are counted without
      // being surfaced past the gate that (deliberately) scopes the lists.
      prisma.$queryRaw<BigintRow[]>`
        SELECT COUNT(*)::bigint AS total
        FROM core.learning_log
        WHERE status = 'rejected'::core."LearningStatus"
          AND last_transition_reason IS NOT NULL
      `,
      // Dormant buckets and the rows behind them, window-free like the parked pair.
      // Deliberately NOT registry-gated: a roster-mismatch row is dormant because its
      // agent is not a roster stem, so the gate would drop the rows it reports.
      prisma.$queryRaw<SuppressionBucketDbRow[]>`
        SELECT ${dormantCase} AS cause,
               COUNT(*)::bigint AS count,
               COUNT(DISTINCT agent)::bigint AS agents
        FROM core.learning_log
        WHERE ${dormantPredicate}
        GROUP BY 1
        ORDER BY 2 DESC
      `,
      prisma.$queryRaw<ParkedPatternDbRow[]>`
        SELECT ${learningLogColumns},
               ${dormantCase} AS cause
        FROM core.learning_log
        WHERE ${dormantPredicate}
        ORDER BY COALESCE(last_transition_at, last_updated) DESC, id DESC
        LIMIT ${limit}
      `,
      // Per-cycle buckets. Deliberately NOT registry-gated: roster-mismatch events
      // are emitted precisely BECAUSE the agent is not a real roster stem, so the
      // gate would zero out the one bucket that reports them and the count would
      // silently exclude its own subject.
      prisma.$queryRaw<CycleSuppressionBucketDbRow[]>`
        SELECT eval_result AS cause,
               COUNT(*)::bigint AS count,
               COUNT(DISTINCT agent)::bigint AS agents,
               COUNT(DISTINCT date_trunc('day', event_ts AT TIME ZONE 'UTC'))::bigint AS cycles,
               (SELECT COUNT(DISTINCT date_trunc('day', e.event_ts AT TIME ZONE 'UTC'))
                FROM core.autoagent_loop_events e
                WHERE e.event_ts >= now() - make_interval(days => ${SUPPRESSION_WINDOW_DAYS})
               )::bigint AS window_cycles
        FROM core.autoagent_loop_events
        WHERE event_ts >= now() - make_interval(days => ${SUPPRESSION_WINDOW_DAYS})
          AND eval_result IN (${Prisma.join([...SUPPRESSION_EVAL_RESULTS])})
        GROUP BY 1
        ORDER BY 2 DESC
      `,
      // The "healthy pending backlog" split. status_distribution reports these rows
      // as 'identified' with nothing to distinguish them, so a majority that can
      // never produce a proposal reads as capacity.
      //
      // Deliberately NOT registry-gated, for the same reason the per-cycle buckets
      // are not: the daemon's intake skip keys on the metric key and never
      // consults agent-registry.json, so gating this count would report a narrower
      // population than the mechanism it measures. Gated, the figure that motivated
      // this field read far below the ungated one — a gated count that
      // silently means something narrower than it appears, which is the failure
      // this whole payload exists to fix. The registry gate stays on the parked
      // buckets and the lists, where it scopes a DISPLAY population rather than
      // a claim about what the loop skips.
      prisma.$queryRaw<PendingSplitDbRow[]>`
        SELECT COUNT(*) FILTER (WHERE ${KEYLESS_PREDICATE})::bigint AS unpromptable,
               COUNT(*)::bigint AS total
        FROM core.learning_log
        WHERE status = 'identified'::core."LearningStatus"
      `,
    ]);

    const parked = parkedBucketRows.map((row) =>
      suppressionBucket(row.cause, bigintToNumber(row.count), bigintToNumber(row.agents)),
    );
    const parkedGatedTotal = parked.reduce((sum, bucket) => sum + bucket.count, 0);
    const parkedUngatedRow = parkedUngatedRows[0];
    const parkedUngatedTotal =
      parkedUngatedRow === undefined ? 0 : bigintToNumber(parkedUngatedRow.total);
    const pendingSplitRow = pendingSplitRows[0];
    const loopSuppressionState: ImprovementLoopSuppressionState = {
      parked,
      parked_patterns: parkedPatternRows.map(rowToParkedPattern),
      dormant: {
        buckets: dormantBucketRows.map((row) =>
          suppressionBucket(row.cause, bigintToNumber(row.count), bigintToNumber(row.agents)),
        ),
        patterns: dormantPatternRows.map(rowToParkedPattern),
      },
      per_cycle: cycleBucketRows.map((row) => ({
        ...suppressionBucket(row.cause, bigintToNumber(row.count), bigintToNumber(row.agents)),
        cycles: bigintToNumber(row.cycles),
      })),
      per_cycle_window_days: SUPPRESSION_WINDOW_DAYS,
      per_cycle_window_cycles:
        cycleBucketRows[0] === undefined ? 0 : bigintToNumber(cycleBucketRows[0].window_cycles),
      pending_unpromptable:
        pendingSplitRow === undefined ? 0 : bigintToNumber(pendingSplitRow.unpromptable),
      pending_total:
        pendingSplitRow === undefined ? 0 : bigintToNumber(pendingSplitRow.total),
      // Clamped at 0: the registry gate can only ever REMOVE rows, so a negative
      // delta would mean the two queries disagreed about the population and a
      // negative count on the card would be the least useful way to say so.
      off_registry_parked: Math.max(0, parkedUngatedTotal - parkedGatedTotal),
    };

    const applyCapRow = applyCapRows[0];
    const cappedPatterns =
      applyCapRow === undefined ? 0 : bigintToNumber(applyCapRow.capped_patterns);
    const applyCapState: ImprovementApplyCapState = {
      capped_patterns: cappedPatterns,
      capped_agents:
        applyCapRow === undefined ? 0 : bigintToNumber(applyCapRow.capped_agents),
      rearm_hint: cappedPatterns > 0 ? APPLY_CAP_REARM_HINT : null,
    };

    const totalRow = totalRows[0];
    const patterns = patternRows.map(rowToLearningLogSummary);
    const payload: ImprovementLearningLogResponse = {
      fetched_at: new Date().toISOString(),
      total_patterns: totalRow === undefined ? 0 : bigintToNumber(totalRow.total),
      apply_cap_state: applyCapState,
      loop_suppression_state: loopSuppressionState,
      returned: patterns.length,
      status_distribution: statusRows.map(rowToLearningLogStatusBucket),
      patterns,
    };

    request.log.info(
      { route: "/api/improvement/learning-log", durationMs: Date.now() - start },
      "improvement learning-log query complete",
    );
    return payload;
  } catch (error) {
    return failWithDb(request, reply, "/api/improvement/learning-log", error);
  }
}

// GET /api/improvement/loop-events

// Surfaces core.autoagent_loop_events — the per-cycle stage event stream.
// Recent events (event_ts DESC, id DESC) + table-wide eval_result distribution + latest
// event timestamp.
async function handleLoopEvents(
  request: FastifyRequest<{ Querystring: OrphanQuerystring }>,
  reply: FastifyReply,
): Promise<ImprovementLoopEventsResponse | ImprovementErrorBody> {
  const start = Date.now();

  const limit = parseOrphanLimit(request.query.limit);
  if (limit === null) {
    return reply.code(400).send(invalidParam("limit"));
  }

  const prisma = getPrisma();
  try {
    // T10 — registry-membership gate (columnRef default `agent`). All three
    // loop-events queries are no-WHERE, so the bare fragment is prefixed with its
    // own WHERE (omitted on an empty registry — fail-open). Gated consistently
    // (agg + result-distribution + event-list) so the KPI totals agree with the
    // registry-scoped event list. AutoagentLoopEvent.agent is NOT NULL.
    const canonicalKeys = await loadCanonicalAgentKeys();
    const agentFragment = buildAgentMembershipFragment(canonicalKeys);
    const agentWhere = toBareWhere(agentFragment);

    const [aggRows, resultRows, eventRows] = await Promise.all([
      prisma.$queryRaw<LoopEventAggDbRow[]>`
        SELECT COUNT(*)::bigint AS total, MAX(event_ts) AS latest_event_ts
        FROM core.autoagent_loop_events
        ${agentWhere}
      `,
      prisma.$queryRaw<LoopEventResultDbRow[]>`
        SELECT eval_result, COUNT(*)::bigint AS count
        FROM core.autoagent_loop_events
        ${agentWhere}
        GROUP BY eval_result
        ORDER BY count DESC
      `,
      // rice (Decimal) cast ::float8 → plain number | null on the raw map.
      // id DESC tie-breaks a shared event_ts — eval_result is part of the census key,
      // so one agent stamps a row per result at a single cycle instant and event_ts
      // alone leaves their order to the scan. id, not inserted_at: the migration's `DEFAULT now()`
      // stamps every pre-existing row with the one migration instant, so
      // inserted_at carries no ordering for them and id is their only history.
      prisma.$queryRaw<LoopEventDbRow[]>`
        SELECT id, event_ts, agent, rice::float8 AS rice, eval_result, changes_added, changes_removed
        FROM core.autoagent_loop_events
        ${agentWhere}
        ORDER BY event_ts DESC, id DESC
        LIMIT ${limit}
      `,
    ]);

    const aggRow = aggRows[0];
    const events = eventRows.map(rowToLoopEventSummary);
    const payload: ImprovementLoopEventsResponse = {
      fetched_at: new Date().toISOString(),
      total_events: aggRow === undefined ? 0 : bigintToNumber(aggRow.total),
      returned: events.length,
      result_distribution: resultRows.map(rowToLoopEventResultBucket),
      latest_event_ts: aggRow === undefined || aggRow.latest_event_ts === null
        ? null
        : aggRow.latest_event_ts.toISOString(),
      events,
    };

    request.log.info(
      { route: "/api/improvement/loop-events", durationMs: Date.now() - start },
      "improvement loop-events query complete",
    );
    return payload;
  } catch (error) {
    return failWithDb(request, reply, "/api/improvement/loop-events", error);
  }
}

// GET /api/improvement/corpus-audits

// Surfaces core.autoagent_corpus_audits — the per-cycle corpus-growth series.
// Recent readings (cycle_date DESC) + table-wide count + newest cycle_date. No
// registry gate: the table has no agent column, each row measures the corpus whole.
async function handleCorpusAudits(
  request: FastifyRequest<{ Querystring: OrphanQuerystring }>,
  reply: FastifyReply,
): Promise<ImprovementCorpusAuditsResponse | ImprovementErrorBody> {
  const start = Date.now();

  const limit = parseOrphanLimit(request.query.limit);
  if (limit === null) {
    return reply.code(400).send(invalidParam("limit"));
  }

  const prisma = getPrisma();
  try {
    const [aggRows, auditRows] = await Promise.all([
      prisma.$queryRaw<CorpusAuditAggDbRow[]>`
        SELECT COUNT(*)::bigint AS total,
               to_char(MAX(cycle_date), 'YYYY-MM-DD') AS latest_cycle_date
        FROM core.autoagent_corpus_audits
      `,
      // compliance_rate / override_rate are REAL and stay nullable end to end —
      // a null is insufficient data, never a measured zero.
      prisma.$queryRaw<CorpusAuditDbRow[]>`
        SELECT id,
               to_char(cycle_date, 'YYYY-MM-DD') AS cycle_date,
               word_count, token_estimate, file_count, seeded_threshold,
               gate_pass_count, gate_trip_count, gate_total_count,
               trend_delta, trend_alert, absolute_alert,
               compliance_rate::float8 AS compliance_rate,
               override_rate::float8 AS override_rate,
               indexed_at
        FROM core.autoagent_corpus_audits
        ORDER BY cycle_date DESC
        LIMIT ${limit}
      `,
    ]);

    const aggRow = aggRows[0];
    const audits = auditRows.map(rowToCorpusAudit);
    const payload: ImprovementCorpusAuditsResponse = {
      fetched_at: new Date().toISOString(),
      total_audits: aggRow === undefined ? 0 : bigintToNumber(aggRow.total),
      returned: audits.length,
      latest_cycle_date: aggRow === undefined ? null : aggRow.latest_cycle_date,
      audits,
    };

    request.log.info(
      { route: "/api/improvement/corpus-audits", durationMs: Date.now() - start },
      "improvement corpus-audits query complete",
    );
    return payload;
  } catch (error) {
    return failWithDb(request, reply, "/api/improvement/corpus-audits", error);
  }
}

interface CorrectionSignalAggDbRow {
  total: bigint;
  both_matched: bigint;
  stage1_only: bigint;
  stage2_only: bigint;
  neither_matched: bigint;
  revision_delta_sum: bigint;
  // MAX over an integer column → integer; COALESCE(...,0) removes the null.
  revision_delta_max: number;
  latest_event_ts: Date | null;
}

interface CorrectionSignalDbRow {
  id: bigint;
  event_ts: Date;
  task_type: string;
  stage1_matched: boolean;
  stage2_matched: boolean;
  final_detected: boolean;
  revision_count_delta: number;
}

// Surfaces core.correction_signals — the orphaned detection-quality table. The
// aggregate is table-wide (the table is small and single-purpose); the list is a
// bounded recency slice. Read-only. No registry gate: correction_signals has no
// agent column (keyed on task_type + outcome_id), so there is nothing to scope.
async function handleCorrectionSignals(
  request: FastifyRequest<{ Querystring: OrphanQuerystring }>,
  reply: FastifyReply,
): Promise<ImprovementCorrectionSignalsResponse | ImprovementErrorBody> {
  const start = Date.now();

  const limit = parseOrphanLimit(request.query.limit);
  if (limit === null) {
    return reply.code(400).send(invalidParam("limit"));
  }

  const prisma = getPrisma();
  try {
    const [aggRows, signalRows] = await Promise.all([
      prisma.$queryRaw<CorrectionSignalAggDbRow[]>`
        SELECT
          COUNT(*)::bigint                                                      AS total,
          COUNT(*) FILTER (WHERE stage1_matched AND stage2_matched)::bigint     AS both_matched,
          COUNT(*) FILTER (WHERE stage1_matched AND NOT stage2_matched)::bigint AS stage1_only,
          COUNT(*) FILTER (WHERE NOT stage1_matched AND stage2_matched)::bigint AS stage2_only,
          COUNT(*) FILTER (WHERE NOT stage1_matched AND NOT stage2_matched)::bigint AS neither_matched,
          COALESCE(SUM(revision_count_delta), 0)::bigint                        AS revision_delta_sum,
          COALESCE(MAX(revision_count_delta), 0)::int                           AS revision_delta_max,
          MAX(event_ts)                                                         AS latest_event_ts
        FROM core.correction_signals
      `,
      prisma.$queryRaw<CorrectionSignalDbRow[]>`
        SELECT id, event_ts, task_type, stage1_matched, stage2_matched, final_detected, revision_count_delta
        FROM core.correction_signals
        ORDER BY event_ts DESC, id DESC
        LIMIT ${limit}
      `,
    ]);

    const agg = aggRows[0];
    const both = agg === undefined ? 0 : bigintToNumber(agg.both_matched);
    const neither = agg === undefined ? 0 : bigintToNumber(agg.neither_matched);
    const agreement: CorrectionSignalAgreement = {
      both_matched: both,
      stage1_only: agg === undefined ? 0 : bigintToNumber(agg.stage1_only),
      stage2_only: agg === undefined ? 0 : bigintToNumber(agg.stage2_only),
      neither_matched: neither,
      agreement_count: both + neither,
      total: agg === undefined ? 0 : bigintToNumber(agg.total),
    };

    const signals = signalRows.map(rowToCorrectionSignal);
    const payload: ImprovementCorrectionSignalsResponse = {
      fetched_at: new Date().toISOString(),
      total_signals: agreement.total,
      agreement,
      revision_delta_sum: agg === undefined ? 0 : bigintToNumber(agg.revision_delta_sum),
      revision_delta_max: agg === undefined ? 0 : agg.revision_delta_max,
      latest_event_ts:
        agg === undefined || agg.latest_event_ts === null
          ? null
          : agg.latest_event_ts.toISOString(),
      returned: signals.length,
      signals,
    };

    request.log.info(
      { route: "/api/improvement/correction-signals", durationMs: Date.now() - start },
      "improvement correction-signals query complete",
    );
    return payload;
  } catch (error) {
    return failWithDb(request, reply, "/api/improvement/correction-signals", error);
  }
}

function rowToCorrectionSignal(row: CorrectionSignalDbRow): CorrectionSignalRow {
  return {
    id: bigintToNumber(row.id),
    event_ts: row.event_ts.toISOString(),
    task_type: row.task_type,
    stage1_matched: row.stage1_matched,
    stage2_matched: row.stage2_matched,
    final_detected: row.final_detected,
    revision_count_delta: row.revision_count_delta,
  };
}

// POST /api/improvement/:id/approve

// Resolves the daemon-apply.sh path. The script flips status itself (single SoT
// — the route does NOT double-write on apply). Path defaults to the fixed
// `~/.glass-atrium/autoagent` dir (the GA data-separation root — the daemon
// installs there, not under the CLI-owned ~/.claude) — never taken from request
// input, so this execFile is not a shell-injection / SSRF surface. The
// AUTOAGENT_APPLY_SCRIPT env override is a server-startup testing seam —
// process-env, never request-derived. Exported for the path-resolution unit test
// (pure string build — reads no filesystem).
export function resolveApplyScript(): string {
  const override = process.env.AUTOAGENT_APPLY_SCRIPT;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return path.join(homedir(), ".glass-atrium", "autoagent", "daemon-apply.sh");
}

const APPLY_TIMEOUT_MS = 10 * 60 * 1000; // --auto-regen runs a model regen + pre-verify → minutes, never unbounded
const APPLY_STDERR_MAX_CHARS = 64 * 1024;

// AUTOAGENT_APPLY_TIMEOUT_MS: server-startup test seam (process-env, never request-derived).
function getApplyTimeoutMs(): number {
  const override = Number.parseInt(process.env.AUTOAGENT_APPLY_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(override) && override > 0 ? override : APPLY_TIMEOUT_MS;
}

interface ApplyRun {
  exitCode: number;
  stderr: string;
  isTimedOut: boolean;
}

// Own process group → the timeout ends the script's python / git children too, which would otherwise hold its pipes open.
// `env` is added to the server's own environment for this one child.
async function runApplyScript(args: string[], env: Record<string, string>): Promise<ApplyRun> {
  const child = spawn(resolveApplyScript(), args, { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...env } });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length < APPLY_STDERR_MAX_CHARS) stderr += chunk;
  });
  let isTimedOut = false;
  const timer = setTimeout(() => {
    isTimedOut = true;
    killProcessGroup(child.pid);
  }, getApplyTimeoutMs());
  try {
    const exitCode = await new Promise<number>((resolve) => {
      child.once("error", (error) => {
        stderr ||= error.message;
        resolve(-1);
      });
      child.once("close", (code) => resolve(code ?? -1));
    });
    return { exitCode, stderr, isTimedOut };
  } finally {
    clearTimeout(timer);
  }
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") throw error;
  }
}

// Who an approval through this route files the row under. One member of the closed
// actor set declared at monitor/prisma/schema.prisma -> AutoagentProposal, and the
// same literal handleReject stamps: both routes are the same operator, so both name
// one actor. daemon-apply.sh defaults to its own machine token, which would file an
// operator's decision as the daemon's — hence the explicit hand-off.
const REVIEW_ACTOR_OPERATOR = "monitor-user";

// daemon-apply.sh --proposal-id --auto-regen exit-code contract:
//   0  = applied (direct — diff landed, no regen needed; status flipped by script)
//   8  = no-op, already terminal (status applied/rejected/approved/reverted/unadjudicated)
//   9  = apply failed without auto-regen (won't occur on this route — we always
//        pass --auto-regen — but kept as a defensive fallback branch)
//   10 = applied-after-regen (stale diff → regenerated + pre-verify passed →
//        re-applied + committed; status flipped by script)
//   11 = regen-still-failed (regenerated but the NEW diff still would not land;
//        row left pending)
//   12 = already-applied (change already present in the file → row marked
//        applied, no new commit)
//   13 = regen-invalid (regenerated but 4-axis pre-verify failed; row left
//        pending; failing axes on stderr — "axes: C1=..,C2=..,C3=..,C4=..")
//   14 = regen-unrecoverable (no landable diff could be produced; row left pending)
//   18 = parked-pattern refusal (every covering pattern row is terminal; nothing
//        applied, row untouched; stderr names the rows — Reject is the way out)
//   19 = not found (no proposal with that id; no-op)
//   20 = generation-outcome refusal (stored haiku_status not ok-prefixed; nothing
//        applied, row untouched; stderr names the outcome — Reject is the way out)
//   21 = proposal DB query failed (the lookup errored; nothing applied) — infra,
//        answered 503 rather than the generic 500, and a retry can succeed
//   23 = proposal row unreadable (the lookup answered but the row did not reassemble
//        or answered for another id; nothing applied) — stored data, so a retry reads
//        the same bytes; stderr names the row — Reject is the way out
//   24 = unknown --actor token — unreachable from here (the actor above is a fixed
//        literal, not request input), so it falls to the generic apply_error 500
//   25 = apply-record table unconfirmed (core.autoagent_apply_records absent — the
//        monitor migration has not run, or the probe failed); checked before the first
//        apply, so nothing applied — 503, a retry after the migration succeeds
//   26 = apply record not written (insert failed, or a digest or the landed diff could
//        not be computed) AFTER the bytes landed and the row flipped applied — answered
//        200 applied + record_missing; the JSONL applied row holds the record and stderr
//        names the cause token
//   27 = live-trial refusal (a live trial pre-registered the proposal; its decision state,
//        not the click, picks the actor; nothing applied, row untouched) — 409. Its
//        unread-state leg prints no REFUSED line → a failed read, answered as infra
//   28 = approval-tier refusal (tier not auto for a non-click actor, or unreadable;
//        nothing applied, row untouched) — 409
//   30 = approve record not taken (none for the value in AUTOAGENT_APPROVE_TOKEN, too old,
//        or naming another proposal; nothing applied) — not expected from here, the route
//        writes the record right before it starts the script, so it falls to the generic 500
//   2 = bad arg · 3 = no psql · 6 = DB update failed · 17 = parked-pattern guard gave
//       no verdict (infra-class failures)
const APPLY_EXIT_APPLIED = 0;
const APPLY_EXIT_NOOP = 8;
const APPLY_EXIT_FAILED = 9;
const APPLY_EXIT_APPLIED_AFTER_REGEN = 10;
const APPLY_EXIT_REGEN_FAILED = 11;
const APPLY_EXIT_ALREADY_APPLIED = 12;
const APPLY_EXIT_REGEN_INVALID = 13;
const APPLY_EXIT_REGEN_UNRECOVERABLE = 14;
const APPLY_EXIT_PARKED_PATTERN = 18;
const APPLY_EXIT_NOT_FOUND = 19;
const APPLY_EXIT_GENERATION_NOT_OK = 20;
const APPLY_EXIT_QUERY_FAILED = 21;
const APPLY_EXIT_ROW_UNREADABLE = 23;
const APPLY_EXIT_RECORD_TABLE_UNCONFIRMED = 25;
const APPLY_EXIT_RECORD_NOT_WRITTEN = 26;
const APPLY_EXIT_LIVE_TRIAL = 27;
const APPLY_EXIT_TIER_NOT_AUTO = 28;

// Approve-only exit-18 refusal — route-local like RestoreErrorBody
interface ApproveRefusalBody {
  status: "parked_pattern";
  id: number;
  reason: string;
}

// SECURITY (LLM06 — Excessive Agency): approve mutates agent .md files via daemon-apply.sh
// (high-impact). What actually constrains a caller: (1) the loopback-only bind in main.ts;
// (2) the global onRequest gate in request-guards.ts, which rejects a mutation carrying a
// cross-origin Sec-Fetch signal or a non-loopback Origin; (3) the content-type restriction in
// the same module, which costs a cross-origin POST its CORS simple-request status. None of
// these identifies a human — a local non-browser client still reaches this handler, so treat
// the request as authenticated by machine locality, not by a person's decision.
// (4) Recoverable — daemon-apply is git-free, so it first captures a per-proposal before-image
// under agents-bak/<cycle_date>_p<id>, restored via POST :id/restore within the 14-day
// window. The DB holds only the forward proposedDiff, so agents-bak is the SOLE recovery
// anchor (no VCS rollback). Bypasses auto-tier + pre_verify because the request was approved.
// `id` is validated positive-int and the script path is a fixed home-dir constant — no
// request-derived shell input.
async function handleApprove(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<ApproveProposalResponse | ImprovementMutationErrorBody | ApproveRefusalBody> {
  const start = Date.now();
  const id = parseIdParam(request.params.id);
  if (id === null) {
    reply.code(400);
    return { status: "invalid_param", param: "id" };
  }

  // spawn with an argv array, no shell → the id is a discrete argv element (defense-in-depth atop the int guard);
  // own process group → the timeout ends the script's children too. --auto-regen: on a stale stored diff the script
  // regenerates + pre-verifies + re-applies inline instead of dead-ending at exit 9.
  // The script applies as the operator only against this record, which it removes when it starts.
  let token: ApproveToken;
  try {
    token = await issueApproveToken(id);
  } catch (error) {
    request.log.error({ route: "/api/improvement/:id/approve", id, err: error }, "approve failed — the approve record could not be written");
    reply.code(500);
    return { status: "apply_error", id, reason: "the approve record could not be written under the data root — nothing was applied" };
  }
  let run: ApplyRun;
  try {
    run = await runApplyScript(["--proposal-id", String(id), "--auto-regen", "--actor", REVIEW_ACTOR_OPERATOR], { [APPROVE_TOKEN_ENV]: token.value });
  } finally {
    // a record the script did not take is useless after this call; one that cannot be removed ages out in the script
    await token.release().catch((error: unknown) => request.log.warn({ route: "/api/improvement/:id/approve", id, err: error }, "an unused approve record could not be removed"));
  }
  const { exitCode, stderr } = run;

  // Loud-fail logging — never swallow the exit code / stderr. info on the
  // actionable branches, error on the infra-class failures so a 500 is observable
  // in the daemon log.
  const logBase = { route: "/api/improvement/:id/approve", id, exitCode, durationMs: Date.now() - start };

  if (run.isTimedOut) {
    request.log.error({ ...logBase, stderr }, "approve failed — daemon-apply ran past its timeout and was stopped");
    reply.code(504);
    return {
      status: "apply_error",
      id,
      reason: `daemon-apply ran past ${Math.round(getApplyTimeoutMs() / 1000)} s and was stopped — refresh the board before approving again`,
    };
  }

  if (exitCode === APPLY_EXIT_APPLIED) {
    request.log.info(logBase, "proposal approved + applied via daemon-apply --proposal-id");
    return { id, status: "applied" };
  }
  if (exitCode === APPLY_EXIT_APPLIED_AFTER_REGEN) {
    // Stored diff was stale → regenerated, 4-axis pre-verify passed, new diff
    // landed + committed. Same 200 `applied` surface, flagged `regenerated`.
    request.log.info(logBase, "proposal approved + applied AFTER auto-regen via daemon-apply --auto-regen");
    return { id, status: "applied", regenerated: true };
  }
  if (exitCode === APPLY_EXIT_ALREADY_APPLIED) {
    // Change already present in the file (no diff to apply) → row marked applied
    // without a new commit. 200 `applied`, flagged `already_applied`.
    request.log.info(logBase, "proposal already applied in-file — row marked applied, no new commit");
    return { id, status: "applied", already_applied: true };
  }
  if (exitCode === APPLY_EXIT_RECORD_NOT_WRITTEN) {
    // Row is applied, so a success the card refreshes on; error log — the missing table row needs an operator
    const cause = getApplyRecordCause(stderr);
    request.log.error(
      { ...logBase, stderr, cause },
      "proposal applied but its apply record was NOT written (status flipped; the JSONL applied row holds the record)",
    );
    const causeText = cause ? ` (cause=${cause})` : "";
    return {
      id,
      status: "applied",
      record_missing: true,
      reason: `apply record not written${causeText} — the JSONL applied row holds it`,
    };
  }
  if (exitCode === APPLY_EXIT_NOOP) {
    request.log.warn({ ...logBase, stderr }, "approve no-op (already terminal)");
    reply.code(409);
    return { status: "noop", id, reason: "proposal already terminal — nothing to apply" };
  }
  if (exitCode === APPLY_EXIT_FAILED) {
    // Defensive fallback: with --auto-regen the stale path no longer emits exit 9
    // (it routes through 10-14). Reaching here means an unexpected exit-9 — row
    // left pending. 422 = request well-formed but cannot be fulfilled.
    request.log.warn({ ...logBase, stderr }, "approve apply failed (diff rejected — needs regen)");
    reply.code(422);
    return { status: "apply_failed", id, reason: "needs_regen" };
  }
  if (exitCode === APPLY_EXIT_REGEN_FAILED) {
    // Diff was regenerated but the NEW diff still would not land → row left
    // pending. Distinct from a pre-verify failure — the regen produced a
    // syntactically-valid patch that the file state still rejected.
    request.log.warn(
      { ...logBase, stderr },
      "approve regen failed (regenerated diff still would not land — row left pending)",
    );
    reply.code(422);
    return {
      status: "regen_failed",
      id,
      reason: "regenerated diff still could not be applied",
    };
  }
  if (exitCode === APPLY_EXIT_REGEN_INVALID) {
    // Diff was regenerated but the 4-axis pre-verify failed → row left pending.
    // Surface the failing C1-C4 axes when the daemon's loud-fail stderr line
    // carries them (omit `axes` entirely if not parseable).
    const axes = parsePreVerifyAxes(stderr);
    request.log.warn(
      { ...logBase, stderr, axes },
      "approve regen invalid (pre-verify failed — row left pending)",
    );
    reply.code(422);
    return axes
      ? { status: "regen_invalid", id, reason: "pre-verify failed", axes }
      : { status: "regen_invalid", id, reason: "pre-verify failed" };
  }
  if (exitCode === APPLY_EXIT_REGEN_UNRECOVERABLE) {
    // No landable diff could be regenerated at all → row left pending. Terminal
    // for this approve attempt; the user must revisit the proposal.
    request.log.warn(
      { ...logBase, stderr },
      "approve unrecoverable (no applyable diff could be regenerated — row left pending)",
    );
    reply.code(422);
    return {
      status: "unrecoverable",
      id,
      reason: "no applyable diff could be regenerated",
    };
  }
  if (exitCode === APPLY_EXIT_PARKED_PATTERN) {
    // Refusal, not a rejection — row stays queued; way out first since the approve toast truncates
    const parkedRows = parseParkedRows(stderr);
    request.log.warn(
      { ...logBase, stderr, parkedRows },
      "approve refused (every covering pattern row is terminal — row left as it was)",
    );
    reply.code(409);
    const reason = "all covering pattern rows are terminal, nothing applied — use Reject instead";
    return {
      status: "parked_pattern",
      id,
      reason: parkedRows ? `${reason} (rows ${parkedRows})` : reason,
    };
  }
  if (exitCode === APPLY_EXIT_NOT_FOUND) {
    request.log.warn({ ...logBase, stderr }, "approve no-op (proposal not found)");
    reply.code(404);
    return { status: "not_found", id, reason: "proposal not found" };
  }
  if (exitCode === APPLY_EXIT_GENERATION_NOT_OK) {
    // Refusal, not a rejection — way out first since the approve toast truncates
    const outcome = parseGenerationOutcome(stderr);
    request.log.warn(
      { ...logBase, stderr, outcome },
      "approve refused (generation outcome not ok-prefixed — row left as it was)",
    );
    reply.code(409);
    const outcomeText = outcome ? ` haiku_status=${outcome}` : "";
    return {
      status: "generation_not_ok",
      id,
      reason: `use Reject — generation outcome${outcomeText} is not ok-prefixed, nothing applied (override: AUTOAGENT_ALLOW_HAIKU_SKIP=1)`,
    };
  }
  const policyRefusal = getPolicyRefusal(exitCode, stderr, id);
  if (policyRefusal) {
    request.log.warn({ ...logBase, stderr }, `approve refused (${policyRefusal.status} — row left as it was)`);
    reply.code(409);
    return policyRefusal;
  }
  if (exitCode === APPLY_EXIT_QUERY_FAILED) {
    request.log.error({ ...logBase, stderr }, "approve failed — proposal DB query failed (nothing applied)");
    reply.code(503);
    return {
      status: "apply_error",
      id,
      reason: `proposal DB query failed, nothing applied — retry once the database is reachable: ${truncateStderr(stderr)}`,
    };
  }
  if (exitCode === APPLY_EXIT_ROW_UNREADABLE) {
    // Data problem, not an outage — no retry offered; way out first since the approve toast truncates
    request.log.error({ ...logBase, stderr }, "approve failed — proposal row unreadable (nothing applied)");
    reply.code(422);
    return {
      status: "row_unreadable",
      id,
      reason: `use Reject — stored proposal row is unreadable (row data, not a DB outage), nothing applied: ${truncateStderr(stderr)}`,
    };
  }
  if (exitCode === APPLY_EXIT_RECORD_TABLE_UNCONFIRMED) {
    // Outcome + remedy first since the approve toast truncates
    request.log.error({ ...logBase, stderr }, "approve failed — apply-record table unconfirmed (nothing applied)");
    reply.code(503);
    return {
      status: "apply_error",
      id,
      reason: `nothing applied — run the pending monitor migration (glass-atrium db-setup), then approve again: ${truncateStderr(stderr)}`,
    };
  }

  // Infra-class failure (exit 2 bad-arg / 3 no-psql / 6 DB-update-fail / other).
  // The status was NOT flipped — surface the cause and let the user retry.
  request.log.error(
    { ...logBase, stderr },
    "approve failed — daemon-apply infra error (status NOT flipped)",
  );
  reply.code(500);
  return {
    status: "apply_error",
    id,
    reason: `daemon-apply exited ${exitCode}: ${truncateStderr(stderr)}`,
  };
}

// POST /api/improvement/:id/reject

// Sole writer of status='rejected' on core.autoagent_proposals. Low-risk:
// status-only transition, no file mutation. Idempotent — a re-call on an
// already-terminal proposal matches 0 rows → 409.
//
// EPM-feed note: no code path feeds proposals.status='rejected' into the
// learning-log EPM (Error-Pattern Memory) bucket. EPM is sourced exclusively
// from core.outcomes (revision_count >= 2 OR result='fail' — see the GET
// /api/improvement EPM query). The only reader of proposals.status='rejected' is
// the stats endpoint's `rejected_last_7d` counter; daemon_cycle.py reads
// autoagent_proposals only for status='pending'. So the EPM aggregation from
// rejected proposals is a follow-up — this endpoint only reaches the terminal
// status.
async function handleReject(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<RejectProposalResponse | ImprovementMutationErrorBody> {
  const start = Date.now();
  const id = parseIdParam(request.params.id);
  if (id === null) {
    reply.code(400);
    return { status: "invalid_param", param: "id" };
  }

  const prisma = getPrisma();
  // UPDATE ... RETURNING — the returned row count IS the idempotency gate:
  //   - 1 row  → transitioned pending/snoozed → rejected (200).
  //   - 0 rows → predicate matched nothing = already terminal/approved (409).
  // reviewed_by 'monitor-user' — one owner on the Mac and every registered device (no per-device rights);
  // a remote call passes the device gate first and its audit row's actor names the device.
  interface RejectedRow {
    id: bigint;
    reviewed_at: Date;
  }
  let rows: RejectedRow[];
  try {
    rows = await prisma.$queryRaw<RejectedRow[]>`
      UPDATE core.autoagent_proposals
      SET status = 'rejected'::core."ProposalStatus",
          reviewed_at = NOW(),
          reviewed_by = 'monitor-user'
      WHERE id = ${BigInt(id)}
        AND status IN ('pending'::core."ProposalStatus", 'snoozed'::core."ProposalStatus")
      RETURNING id, reviewed_at
    `;
  } catch (error) {
    return failWithDbMutation(request, reply, "/api/improvement/:id/reject", id, error);
  }

  const row = rows[0];
  if (row === undefined) {
    // 0 rows — already applied/rejected/approved (terminal) → idempotent no-op.
    request.log.warn(
      { route: "/api/improvement/:id/reject", id, durationMs: Date.now() - start },
      "reject no-op (proposal already terminal)",
    );
    reply.code(409);
    return {
      status: "already_terminal",
      id,
      reason: "proposal already terminal (applied/rejected/approved) — not actionable",
    };
  }

  request.log.info(
    { route: "/api/improvement/:id/reject", id, durationMs: Date.now() - start },
    "proposal rejected (status='rejected' + reviewed_by stamped)",
  );
  return { id, status: "rejected", reviewed_at: row.reviewed_at.toISOString() };
}

// POST /api/improvement/:id/restore

// Resolves scripts/update.sh — git-free recovery entry. --restore-agents <cycle-id> rolls
// every file the cycle holds a before-image for back to it and acquires the shared
// .apply-lock itself, so this route does NOT double-lock. Fixed home-dir path, never
// request-derived → not a shell-injection / SSRF surface. ATRIUM_UPDATE_SCRIPT is a
// server-startup test seam (process-env, never request-derived).
function resolveRestoreScript(): string {
  const override = process.env.ATRIUM_UPDATE_SCRIPT;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return path.join(homedir(), ".glass-atrium", "scripts", "update.sh");
}

// scripts/update.sh --restore-agents <cycle-id> exit-code contract:
//   0  = restored (agent .md files rolled back from the before-image)
//   10 = restore failed — no agents-bak snapshot (pruned past the 14-day window, or the
//        proposal never landed, or a per-file write failure); update.sh loud-fails the reason.
//   2 / other (bad arg / lock held / no python3 / spawn ENOENT) → infra-class default 500.
const RESTORE_EXIT_OK = 0;
const RESTORE_EXIT_FAILED = 10;

// Restore (200) — applied proposal's agent .md files rolled back from its agents-bak
// before-image (git-free recovery; see the SECURITY note above handleApprove).
interface RestoreProposalResponse {
  id: number;
  status: "restored";
  cycle_id: string; // the agents-bak <cycle_date>_p<id> snapshot restored from
}

// Restore-specific mutation errors. invalid_param (400) + internal (500) reuse the shared
// ImprovementMutationErrorBody; the rest stay local rather than widening the shared union.
type RestoreErrorBody =
  | { status: "not_found"; id: number }
  | { status: "not_restorable"; id: number; reason: string }
  | { status: "restore_failed"; id: number; reason: string }
  | { status: "restore_error"; id: number; reason: string };

interface ProposalRestoreRow {
  status: string;
  cycle_id: string;
  pattern_label: string;
}

// Proposal rows written by scripts/update.sh (editable-region gap accounting), not by
// daemon-apply.sh. They land status='applied' to report the release outcome, but no
// agents-bak before-image was ever captured for them — restore can only ever fail.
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
function buildDaemonProvenanceFilter(): Prisma.Sql {
  const labels = [...UPDATER_WRITTEN_PATTERN_LABELS];
  if (labels.length === 0) {
    return Prisma.empty;
  }
  return Prisma.sql`AND pattern_label NOT IN (${Prisma.join(labels)})`;
}

// Recovery net for the approve SECURITY note: undo an applied proposal by restoring the
// agents-bak/<cycle_date>_p<id> before-image. Only an 'applied' proposal has a snapshot, so
// the route gates on status before shelling out. The cycle-id is built server-side from the
// validated int id + the row's DB cycle_date (never request text) and passed as a discrete
// execFile argv element — no shell, no request-derived path.
async function handleRestore(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<RestoreProposalResponse | ImprovementMutationErrorBody | RestoreErrorBody> {
  const start = Date.now();
  const id = parseIdParam(request.params.id);
  if (id === null) {
    reply.code(400);
    return { status: "invalid_param", param: "id" };
  }

  const prisma = getPrisma();
  // Derive the agents-bak cycle-id (<cycle_date>_p<id>) directly in SQL, matching
  // daemon-apply.sh's `${patch_cycle}_p${patch_id}` sink naming. to_char pins the
  // date text to the psql rendering the daemon used (no JS-side TZ drift).
  let rows: ProposalRestoreRow[];
  try {
    rows = await prisma.$queryRaw<ProposalRestoreRow[]>`
      SELECT status::text AS status,
             to_char(cycle_date, 'YYYY-MM-DD') || '_p' || id::text AS cycle_id,
             pattern_label
      FROM core.autoagent_proposals
      WHERE id = ${BigInt(id)}
    `;
  } catch (error) {
    return failWithDbMutation(request, reply, "/api/improvement/:id/restore", id, error);
  }

  const row = rows[0];
  const logBase = { route: "/api/improvement/:id/restore", id, durationMs: Date.now() - start };
  if (row === undefined) {
    request.log.warn(logBase, "restore no-op (proposal id not found)");
    reply.code(404);
    return { status: "not_found", id };
  }
  if (row.status !== "applied") {
    // Only an applied proposal has a captured before-image: pending/snoozed never
    // touched a file, rejected/approved never landed a diff → nothing to roll back.
    request.log.warn(
      { ...logBase, status: row.status },
      "restore no-op (proposal not applied — no before-image)",
    );
    reply.code(409);
    return {
      status: "not_restorable",
      id,
      reason: `proposal status '${row.status}' has no agents-bak before-image (only 'applied' is restorable)`,
    };
  }

  if (UPDATER_WRITTEN_PATTERN_LABELS.has(row.pattern_label)) {
    request.log.warn(
      { ...logBase, patternLabel: row.pattern_label },
      "restore no-op (updater-written row — no before-image was ever captured)",
    );
    reply.code(409);
    return {
      status: "not_restorable",
      id,
      reason: `proposal pattern '${row.pattern_label}' is an updater-written release record, not a daemon-applied patch — no agents-bak before-image exists`,
    };
  }

  const cycleId = row.cycle_id;
  let exitCode: number;
  let stderr: string;
  try {
    // execFile (not exec) — argv array, no shell interpolation. cycleId is a
    // server-derived <date>_p<int> token; update.sh independently rejects path
    // separators in it (defense-in-depth atop the int + DB-date derivation).
    await execFileAsync(resolveRestoreScript(), ["--restore-agents", cycleId]);
    exitCode = RESTORE_EXIT_OK;
    stderr = "";
  } catch (error) {
    const parsed = parseExecFileError(error);
    exitCode = parsed.code;
    stderr = parsed.stderr;
  }

  if (exitCode === RESTORE_EXIT_OK) {
    request.log.info({ ...logBase, cycleId }, "proposal restored from agents-bak before-image");
    return { id, status: "restored", cycle_id: cycleId };
  }
  if (exitCode === RESTORE_EXIT_FAILED) {
    // No snapshot (pruned past retention / never applied via the txn) OR a per-file
    // write failure — update.sh already loud-failed the specific reason to stderr.
    request.log.warn(
      { ...logBase, cycleId, stderr },
      "restore failed (no before-image snapshot or write failure)",
    );
    reply.code(422);
    return {
      status: "restore_failed",
      id,
      reason: `no restorable before-image for cycle-id ${cycleId}: ${truncateStderr(stderr)}`,
    };
  }

  // Infra-class failure (exit 2 bad-arg / lock held / missing python3 / spawn
  // ENOENT). Nothing was restored — surface the cause and let the user retry.
  request.log.error(
    { ...logBase, cycleId, exitCode, stderr },
    "restore failed — update.sh infra error (nothing restored)",
  );
  reply.code(500);
  return {
    status: "restore_error",
    id,
    reason: `update.sh --restore-agents exited ${exitCode}: ${truncateStderr(stderr)}`,
  };
}

interface ParsedImprovementQuery {
  limit: number;
  windowDays: number;
  tier: ImprovementTier | null;
  agent: string | null;
}

type ParseResult =
  | { kind: "ok"; value: ParsedImprovementQuery }
  | { kind: "error"; body: ImprovementErrorBody };

// Object.keys(q) reflects the ACTUAL keys Fastify parsed off the wire,
// regardless of the ImprovementQuerystring TS shape (which only documents the
// known/accepted subset) — so this correctly catches a key the type never
// declared.
function findUnknownQueryKey(q: ImprovementQuerystring): string | null {
  for (const key of Object.keys(q)) {
    if (!IMPROVEMENT_QUERY_KEYS.has(key)) {
      return key;
    }
  }
  return null;
}

function parseImprovementQuery(q: ImprovementQuerystring): ParseResult {
  const unknownKey = findUnknownQueryKey(q);
  if (unknownKey !== null) {
    return { kind: "error", body: invalidParam(unknownKey) };
  }
  const limit = parseLimit(q.limit);
  if (limit === null) {
    return { kind: "error", body: invalidParam("limit") };
  }
  const windowDays = parseWindow(q.window);
  if (windowDays === null) {
    return { kind: "error", body: invalidParam("window") };
  }
  const tierRaw = q.tier;
  let tier: ImprovementTier | null = null;
  if (tierRaw !== undefined && tierRaw !== "") {
    if (!ALLOWED_TIERS.has(tierRaw as ImprovementTier)) {
      return {
        kind: "error",
        body: {
          error: "invalid_param",
          param: "tier",
          allowed: Array.from(ALLOWED_TIERS),
        },
      };
    }
    tier = tierRaw as ImprovementTier;
  }
  const agentRaw = q.agent;
  const agent =
    typeof agentRaw === "string" && agentRaw.length > 0 ? agentRaw : null;

  return { kind: "ok", value: { limit, windowDays, tier, agent } };
}

function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    return LIMIT_DEFAULT;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > LIMIT_MAX) {
    return null;
  }
  return parsed;
}

// `window` query param accepts either bare integer ("30") or trailing-`d`
// form ("30d") for ergonomics. Out-of-range values yield null.
function parseWindow(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    return WINDOW_DAYS_DEFAULT;
  }
  const normalized = raw.endsWith("d") ? raw.slice(0, -1) : raw;
  if (!/^\d+$/.test(normalized)) {
    return null;
  }
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isInteger(parsed) || parsed < WINDOW_DAYS_MIN || parsed > WINDOW_DAYS_MAX) {
    return null;
  }
  return parsed;
}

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

// Turns a bare membership fragment into a full WHERE clause, or a no-op when
// the fragment is empty (fail-open on an empty registry — never emit a bare
// `WHERE`). Shared by the no-WHERE-base queries (handleImprovementStats,
// handleLearningLog, handleLoopEvents), whose ternary was previously
// duplicated verbatim at each call site.
function toBareWhere(fragment: Prisma.Sql): Prisma.Sql {
  return fragment === Prisma.empty ? Prisma.empty : Prisma.sql`WHERE ${fragment}`;
}

function buildProposalWhere(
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
function buildActionableProposalWhere(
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

function buildOutcomeWhere(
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

// Narrows the style_ref telemetry population to the rows the probe-omission charging
// function (hooks/lib/style-ref-consts.sh style_ref_compute_review_flag) can hold a
// writer responsible on. Without it the published rates count rows that were never
// under a probe obligation, so a non-emitting `doc` row or a synthesized row depresses
// a graduation signal it is not accountable to.
//
// Two of the charging function's three conditions live here; its third — agent ∈
// STYLEREF_AGENTS — is already carried by the caller's registry-derived DEV_AGENT_PREFIX
// subset, verified name-for-name identical to the bash roster, so re-declaring it would
// be a second copy of a roster with a live SoT.
//
// AND-prefixed for append-after-a-complete-WHERE, matching buildAgentMembershipFilter.
// Values are bound (LLM05), and the ::text cast avoids a core."TaskType" enum literal.
export function buildStyleRefChargeableFilter(): Prisma.Sql {
  return Prisma.sql`AND task_type::text IN (${Prisma.join(STYLE_REF_CHARGEABLE_TASK_TYPES)}) AND attribution_source IN (${Prisma.join(WRITER_ATTRIBUTION_SOURCES)})`;
}

// Verify-eligibility predicate, shared by all three style_ref verify buckets so they
// partition ONE population. Held in one fragment rather than repeated per bucket: a
// greenfield row also carries style_ref_verified NULL, so a bucket that dropped this
// guard would absorb every greenfield row into `unverifiable` and the three counts
// would stop summing to the eligible total.
// The greenfield value is bound (LLM05) and keeps the partial index
// outcomes_style_ref_agent_ts_idx usable.
export function buildStyleRefEligibleFilter(): Prisma.Sql {
  return Prisma.sql`style_ref IS NOT NULL AND style_ref <> ${STYLE_REF_GREENFIELD}`;
}

// Folds the 4-value DB ApprovalTier into the 2-value public ImprovementTier:
//   'auto'                          → 'auto'
//   'user' / 'user-pending' / 'llm' → 'safety'
// ('llm' is frozen/legacy — see file header. The safety tier filters apply the
//  same 3-value safety set so count and filter never diverge.)
function foldTierCounts(rows: TierCountDbRow[]): ImprovementTierDistribution {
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

function foldMetricCounts(rows: MetricCountDbRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of TASK_TYPES) {
    out[key] = 0;
  }
  for (const row of rows) {
    out[row.metric_type] = bigintToNumber(row.count);
  }
  return out;
}

function foldResultCounts(rows: ResultCountDbRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of RESULT_KEYS) {
    out[key] = 0;
  }
  for (const row of rows) {
    out[row.result] = bigintToNumber(row.count);
  }
  return out;
}

interface FoldedOutcomeAgg {
  totalRecords: number;
  byMetric: Record<string, number>;
  byResult: Record<string, number>;
  reviewFlagCount: number;
  ctmCount: number;
  epmCount: number;
}

// Demultiplexes the single GROUPING SETS scan back into the six former buckets.
// Each row carries a GROUPING() flag pair identifying its grouping set:
//   grp_metric=1 & grp_result=1 → grand-total () row: the only row whose scalar
//     FILTER columns (total/review_flag/ctm/epm) are meaningful.
//   grp_metric=0                → per-task_type row → feeds foldMetricCounts.
//   grp_result=0                → per-result row    → feeds foldResultCounts.
// foldMetricCounts/foldResultCounts are reused verbatim so the zero-init skeleton
// + overwrite semantics stay byte-identical to the pre-collapse response. An empty
// PG result (the GROUPING SETS () set always returns ≥1 row, but the defensive
// `undefined` path mirrors the former rows[0] guards) folds to all-zero buckets.
function foldOutcomeAgg(rows: OutcomeAggDbRow[]): FoldedOutcomeAgg {
  const metricRows: MetricCountDbRow[] = [];
  const resultRows: ResultCountDbRow[] = [];
  let grandTotal: OutcomeAggDbRow | undefined;

  for (const row of rows) {
    if (row.grp_metric === 1 && row.grp_result === 1) {
      grandTotal = row;
    } else if (row.grp_metric === 0 && row.metric_type !== null) {
      metricRows.push({ metric_type: row.metric_type, count: row.total });
    } else if (row.grp_result === 0 && row.result !== null) {
      resultRows.push({ result: row.result, count: row.total });
    }
  }

  return {
    totalRecords: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.total),
    byMetric: foldMetricCounts(metricRows),
    byResult: foldResultCounts(resultRows),
    reviewFlagCount: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.review_flag_count),
    ctmCount: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.ctm_count),
    epmCount: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.epm_count),
  };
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

// The named consumer of the grader write/edit cross-check state: folds the grouped counts
// into the API summary and pulls out the two buckets the state exists to separate.
// Non-duplication against review_flag_reasons + what these counts cannot distinguish are
// documented once on the returned contract, ImprovementGraderCrosscheckSummary.
export function buildGraderCrosscheckSummary(
  rows: GraderCrosscheckDbRow[],
  windowDays: number,
): ImprovementGraderCrosscheckSummary {
  const buckets: ImprovementGraderCrosscheckBucket[] = rows.map((row) => ({
    state: row.state,
    row_count: bigintToNumber(row.row_count),
  }));

  let recordedTotal = 0;
  let withheldCount = 0;
  let notApplicableCount = 0;
  for (const bucket of buckets) {
    if (bucket.state === GRADER_CROSSCHECK_UNRECORDED) continue;
    recordedTotal += bucket.row_count;
    if (bucket.state === GRADER_CROSSCHECK_WITHHOLD) withheldCount = bucket.row_count;
    if (bucket.state === GRADER_CROSSCHECK_NA) notApplicableCount = bucket.row_count;
  }

  return {
    window_days: windowDays,
    buckets,
    recorded_total: recordedTotal,
    withheld_count: withheldCount,
    not_applicable_count: notApplicableCount,
  };
}

// Test-visible export (mirrors rowToProposalSummary pattern) for unit testing via
// node:test.
//
// NULL target_agent rows are dropped rather than folded into an "unknown" bucket: the
// count is defined per agent, and an unattributable row answers no per-agent question.
// Reachable only on the fail-open empty-registry path, where the membership gate is
// skipped.
export function buildProseOnlyAddSummary(
  rows: ProseOnlyAddAgentDbRow[],
  windowDays: number,
): ImprovementProseOnlyAddSummary {
  const agents: ImprovementProseOnlyAddAgentRow[] = [];
  let total = 0;
  for (const row of rows) {
    if (row.target_agent === null) {
      continue;
    }
    const count = bigintToNumber(row.count);
    agents.push({ agent: row.target_agent, count });
    total += count;
  }
  return {
    window_days: windowDays,
    agents,
    total,
    truncation_caveat: PROSE_ONLY_ADD_TRUNCATION_CAVEAT,
  };
}

// Folds the grouped bucket rows into the payload shape (exported for node:test).
// `total` sums the buckets rather than carrying its own count, so the partition holds by
// construction: a label outside the CASE's three cannot land in a bucket and inflate the
// total behind it.
export function buildRejectBucketSummary(
  rows: RejectBucketDbRow[],
  windowDays: number,
): ImprovementRejectBucketSummary {
  let infra = 0;
  let quality = 0;
  let lifecycle = 0;
  for (const row of rows) {
    const count = bigintToNumber(row.row_count);
    if (row.bucket === REJECT_BUCKET_LIFECYCLE) {
      lifecycle += count;
    } else if (row.bucket === REJECT_BUCKET_QUALITY) {
      quality += count;
    } else if (row.bucket === REJECT_BUCKET_INFRA) {
      infra += count;
    }
  }
  return {
    window_days: windowDays,
    infra_count: infra,
    quality_count: quality,
    lifecycle_count: lifecycle,
    total: infra + quality + lifecycle,
  };
}

// style_ref summary builder — folds the bigint DB counts into the published payload.
// Test-visible export for unit testing via node:test.
//
// Null-rate semantics (FE renders "—" instead of a fabricated 0):
//   - emission_rate null            → no chargeable rows for this agent in the 7d window
//   - overall_uncorroborated_rate null → nothing was adjudicated (every emission is
//                                     greenfield, or every eligible row is unverifiable)
export function buildStyleRefSummary(
  rows: StyleRefAgentDbRow[],
): ImprovementStyleRefSummary {
  const agents: ImprovementStyleRefAgentRow[] = rows.map(rowToStyleRefAgentSummary);

  // Cross-agent rollup — sum the per-agent counts then divide. Sum order does
  // not matter (all bigint → number conversions are individually MAX_SAFE_INTEGER
  // bounded; row count cap = number of distinct agents in 7d window, ~12 max).
  let emissionCountTotal = 0;
  let emissionTotalTotal = 0;
  let corroboratedTotal = 0;
  let uncorroboratedTotal = 0;
  let unverifiableTotal = 0;
  for (const row of agents) {
    emissionCountTotal += row.emission_count;
    emissionTotalTotal += row.emission_total;
    corroboratedTotal += row.corroborated_count;
    uncorroboratedTotal += row.uncorroborated_count;
    unverifiableTotal += row.unverifiable_count;
  }

  // eligible sums the three buckets rather than carrying its own count, so the
  // partition holds by construction (same shape as buildRejectBucketSummary): a
  // verify state outside the SQL's three cannot land in a bucket and inflate the
  // total behind it. greenfield is then the emitted remainder outside the partition.
  const eligibleTotal = corroboratedTotal + uncorroboratedTotal + unverifiableTotal;
  const greenfieldTotal = emissionCountTotal - eligibleTotal;

  return {
    window_days: STYLE_REF_WINDOW_DAYS,
    agents,
    overall_emission_rate: safeRatio(emissionCountTotal, emissionTotalTotal),
    overall_corroborated_count: corroboratedTotal,
    overall_uncorroborated_count: uncorroboratedTotal,
    overall_unverifiable_count: unverifiableTotal,
    overall_eligible_count: eligibleTotal,
    overall_greenfield_count: greenfieldTotal,
    // Denominator is the ADJUDICATED subset (corroborated + uncorroborated), never
    // the full eligible set. Dividing by eligible would fold the unverifiable rows
    // into the denominator, so the rate would fall as the cross-check's blind spot
    // widened — the movement no reader could attribute. Null when nothing was
    // adjudicated, so an all-blind window reads "—" rather than a clean 0.
    overall_uncorroborated_rate: safeRatio(
      uncorroboratedTotal,
      corroboratedTotal + uncorroboratedTotal,
    ),
  };
}

export function rowToStyleRefAgentSummary(
  row: StyleRefAgentDbRow,
): ImprovementStyleRefAgentRow {
  const emissionCount = bigintToNumber(row.emission_count);
  const emissionTotal = bigintToNumber(row.emission_total);
  const corroborated = bigintToNumber(row.corroborated_count);
  const uncorroborated = bigintToNumber(row.uncorroborated_count);
  const unverifiable = bigintToNumber(row.unverifiable_count);
  return {
    agent: row.agent,
    emission_count: emissionCount,
    emission_total: emissionTotal,
    emission_rate: safeRatio(emissionCount, emissionTotal),
    corroborated_count: corroborated,
    uncorroborated_count: uncorroborated,
    unverifiable_count: unverifiable,
    eligible_count: corroborated + uncorroborated + unverifiable,
  };
}

// Null-safe ratio — null when denominator = 0 (FE skips render of "0/0" → "—").
function safeRatio(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  // 4-decimal precision matches haiku_skipped_rate convention (handleImprovementStats).
  return Number((numerator / denominator).toFixed(4));
}

// 4-decimal rounder for already-computed rates (confidence_observed avgs). Same
// precision convention as safeRatio — kept separate because the value
// is pre-divided (PG AVG / weighted rollup), not a numerator/denominator pair.
function roundRate(value: number): number {
  return Number(value.toFixed(4));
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

function rowToLearningLogSummary(row: LearningLogDbRow): ImprovementLearningLogRow {
  return {
    id: bigintToNumber(row.id),
    pattern_signature: row.pattern_signature,
    frequency: row.frequency,
    agent: row.agent,
    status: row.status,
    approval_tier: row.approval_tier,
    discovered_date: formatDateOnly(row.discovered_date),
    last_updated: row.last_updated.toISOString(),
    last_transition_at: row.last_transition_at === null ? null : row.last_transition_at.toISOString(),
    last_transition_reason: row.last_transition_reason,
    intake_skipped: row.intake_skipped,
  };
}

function rowToParkedPattern(row: ParkedPatternDbRow): ImprovementParkedPatternRow {
  return { ...rowToLearningLogSummary(row), cause: row.cause };
}

function rowToLearningLogStatusBucket(
  row: LearningLogStatusDbRow,
): ImprovementLearningLogStatusBucket {
  return {
    status: row.status,
    approval_tier: row.approval_tier,
    count: bigintToNumber(row.count),
  };
}

function rowToLoopEventSummary(row: LoopEventDbRow): ImprovementLoopEventRow {
  return {
    id: bigintToNumber(row.id),
    event_ts: row.event_ts.toISOString(),
    agent: row.agent,
    rice: row.rice,
    eval_result: row.eval_result,
    changes_added: row.changes_added,
    changes_removed: row.changes_removed,
  };
}

function rowToCorpusAudit(row: CorpusAuditDbRow): ImprovementCorpusAuditRow {
  return {
    id: bigintToNumber(row.id),
    cycle_date: row.cycle_date,
    word_count: row.word_count,
    token_estimate: row.token_estimate,
    file_count: row.file_count,
    seeded_threshold: row.seeded_threshold,
    gate_pass_count: row.gate_pass_count,
    gate_trip_count: row.gate_trip_count,
    gate_total_count: row.gate_total_count,
    trend_delta: row.trend_delta,
    trend_alert: row.trend_alert,
    absolute_alert: row.absolute_alert,
    compliance_rate: row.compliance_rate,
    override_rate: row.override_rate,
    indexed_at: row.indexed_at.toISOString(),
  };
}

function rowToLoopEventResultBucket(
  row: LoopEventResultDbRow,
): ImprovementLoopEventResultBucket {
  return {
    eval_result: row.eval_result,
    count: bigintToNumber(row.count),
  };
}

function bigintToNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`bigint ${value} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return Number(value);
}

// Result of inspecting a rejected execFileAsync promise. `code` is the child
// process exit code; -1 sentinel when the failure was a spawn error (e.g. ENOENT
// — script missing) with no numeric exit code, which we treat as an infra-class
// failure (500) rather than a daemon exit-code branch.
interface ExecFileFailure {
  code: number;
  stderr: string;
}

// Type-safe extraction (unknown + guards, no `any`) of the exit code + stderr
// from a rejected promisified execFile. The rejection reason is an Error
// augmented by child_process with optional `code` (number | string) and
// `stderr` (string | Buffer) fields — neither is on the base Error type, so we
// narrow defensively.
function parseExecFileError(error: unknown): ExecFileFailure {
  if (typeof error !== "object" || error === null) {
    return { code: -1, stderr: String(error) };
  }
  const record = error as Record<string, unknown>;

  let code = -1;
  const rawCode = record.code;
  if (typeof rawCode === "number") {
    code = rawCode;
  } else if (typeof rawCode === "string") {
    // Spawn errors surface a string code (e.g. 'ENOENT'); leave numeric code as
    // the -1 infra sentinel and fold the string into stderr for the log.
    code = -1;
  }

  let stderr = "";
  const rawStderr = record.stderr;
  if (typeof rawStderr === "string") {
    stderr = rawStderr;
  } else if (rawStderr instanceof Buffer) {
    stderr = rawStderr.toString("utf8");
  } else if (typeof record.message === "string") {
    stderr = record.message;
  }
  if (typeof rawCode === "string" && stderr.length === 0) {
    stderr = rawCode;
  }

  return { code, stderr };
}

// Clamp stderr in the user-facing reason so a multi-KB daemon dump does not
// bloat the JSON body. Single-line, trailing whitespace trimmed.
function truncateStderr(stderr: string): string {
  const oneLine = stderr.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
}

// Exit-13 axis extraction. daemon-apply.sh emits a loud-fail stderr line
// `... (axes: C1=true,C2=true,C3=false,C4=true)` — parse the C1-C4 booleans out
// of it. Tolerant of casing (jq path → 'true'/'false'; python fallback →
// 'True'/'False') and of any subset of axes being present. Returns undefined
// when no axes pair is found, so the caller omits the `axes` field gracefully.
function parsePreVerifyAxes(stderr: string): PreVerifyAxes | undefined {
  const axes: PreVerifyAxes = {};
  // Match each Cn=<bool> token independently — does not assume all 4 are present
  // or contiguous, so a partial/garbled daemon line still yields what it can.
  const axisPattern = /\bC([1-4])\s*=\s*(true|false)\b/gi;
  for (const match of stderr.matchAll(axisPattern)) {
    const key = `C${match[1]}` as keyof PreVerifyAxes;
    axes[key] = match[2].toLowerCase() === "true";
  }
  return Object.keys(axes).length > 0 ? axes : undefined;
}

/**
 * Exit-18 parked rows from daemon-apply.sh's `REFUSED proposal id=N … (rows 5120:rejected, 7:applied)` line.
 * Only id:status tokens pass — no other stderr text reaches the reason; undefined when none.
 */
function parseParkedRows(stderr: string): string | undefined {
  const match = /guard REFUSED proposal id=\d+[^\n]*?\(rows (\d+:[a-z]+(?:, \d+:[a-z]+)*)\)/.exec(stderr);
  return match?.[1];
}

// Exit-20 outcome token — value charset only, so no free stderr text rides into the reason
function parseGenerationOutcome(stderr: string): string | undefined {
  const match = /use Reject — proposal id=\d+ generation outcome haiku_status=([\w:.<>-]{1,32}) is not ok-prefixed/.exec(stderr);
  return match?.[1];
}

type PolicyRefusalBody = Extract<ImprovementMutationErrorBody, { status: "live_trial" | "tier_not_auto" }>;

// Exit-27/28 refusal → its body; exit 27 with no REFUSED line is a failed read → undefined (infra).
// Captured tokens only — no free stderr text rides into the reason.
function getPolicyRefusal(exitCode: number, stderr: string, id: number): PolicyRefusalBody | undefined {
  if (exitCode === APPLY_EXIT_LIVE_TRIAL) {
    const state = /REFUSED proposal id=\d+ actor=[\w-]+ — its live trial is (open|won|decided)\b/.exec(stderr)?.[1];
    if (!state) return undefined;
    const reason = `nothing applied — its live trial is ${state}; the trial's decision, not Approve, picks who applies it`;
    return { status: "live_trial", id, reason };
  }
  if (exitCode !== APPLY_EXIT_TIER_NOT_AUTO) return undefined;
  const tier = /REFUSED proposal id=\d+ actor=[\w-]+ — its approval tier is ([a-z-]{1,16}), not auto/.exec(stderr)?.[1];
  if (tier) return { status: "tier_not_auto", id, reason: `nothing applied — approval tier is ${tier}, not auto` };
  const isUnread = stderr.includes("approval tier could not be read");
  const leg = isUnread ? "approval tier could not be read" : "approval tier is not auto";
  return { status: "tier_not_auto", id, reason: `nothing applied — ${leg}` };
}

// Exit-26 cause token — value charset only, so no free stderr text rides into the reason
function getApplyRecordCause(stderr: string): string | undefined {
  const match = /apply record NOT written cause=([a-z_]{1,32})(?=\s)/.exec(stderr);
  return match?.[1];
}

// Mutation-side DB failure → 500 with the discriminated mutation-error envelope
// (distinct from failWithDb's GET-side 503 `database_unavailable` body). A reject
// UPDATE failure is a genuine server error, not a transient read outage.
function failWithDbMutation(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  id: number,
  error: unknown,
): ImprovementMutationErrorBody {
  request.log.error({ err: error, route, id }, "improvement mutation query failed");
  reply.code(500);
  return { status: "internal", id };
}

function formatDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function failWithDb(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  error: unknown,
): ImprovementErrorBody {
  return respondDbFailure(request, reply, route, error, "improvement query failed");
}

function invalidParam(param: string): ImprovementErrorBody {
  return { error: "invalid_param", param };
}

// Exposed for tests — reset stats cache between test files.
export function __resetImprovementStatsCacheForTests(): void {
  statsCache = null;
}
