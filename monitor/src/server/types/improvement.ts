// Response shapes for /api/improvement endpoints — learning + autoagent join
// view, 2-tier. Tier semantics: "auto" = daemon-applied without review (PG enum
// 'auto') · "safety" = user-approval queue (PG enum 'user' + 'user-pending',
// folded into safety; the schema retains the 4-value ApprovalTier enum for back-compat).

// Public 2-tier surface.
export type ImprovementTier = "auto" | "safety";

// PG ProposalStatus enum mirror. pending/approved/snoozed = non-terminal ·
// applied/rejected/reverted/unadjudicated = terminal. Every non-terminal status reaches a
// terminal one via the daemon (auto) or the user (approve/reject); 'reverted'
// is set ONLY by a human/CLI back-out of an applied row (the daemon-side
// post-apply regression watch is detection-only — it never writes it).
export type ProposalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "applied"
  | "snoozed"
  | "reverted"
  | "unadjudicated";

// Terminal states — no further transition (applied = git-reversible only;
// rejected = learning-log EPM feed candidate; reverted = human/CLI back-out;
// unadjudicated = closed without a gate verdict). approve/reject re-call → 409.
export const TERMINAL_PROPOSAL_STATUSES: ReadonlySet<ProposalStatus> = new Set([
  "applied",
  "rejected",
  "reverted",
  "unadjudicated",
]);

// Statuses the approve/reject endpoints act on. Mirrors the complement of
// daemon-apply.sh select_single_proposal's terminal set + the reject UPDATE
// predicate. Anything else → already-terminal 409.
export const ACTIONABLE_PROPOSAL_STATUSES: ReadonlySet<ProposalStatus> = new Set([
  "pending",
  "snoozed",
]);

// POST /api/improvement/:id/approve — shells out to daemon-apply.sh
// --proposal-id --auto-regen, mapping the exit code to HTTP status. The daemon
// flips the PG status itself (the route does NOT double-write on the apply path).
// --auto-regen regenerates + pre-verifies + re-applies a stale diff inline, so
// the 200 surface keys off how the change landed: direct apply (exit 0) →
// neither flag · after-regen (exit 10) → regenerated · already-present (exit 12)
// → already_applied · record not written (exit 26) → record_missing. The flags are
// mutually exclusive; absence = direct apply.
export interface ApproveProposalResponse {
  id: number;
  status: "applied";
  // exit 10 — stale diff regenerated + pre-verify passed → re-applied + committed.
  regenerated?: true;
  // exit 12 — change already present in the file → row marked applied, NO new commit.
  already_applied?: true;
  // exit 26 — bytes landed + row applied, but its core.autoagent_apply_records row was not written.
  record_missing?: true;
  // record_missing only — the cause token + where the record survives (the JSONL applied row).
  reason?: string;
}

// Reject (200) — status flipped to `rejected` + reviewed_at/reviewed_by stamped.
export interface RejectProposalResponse {
  id: number;
  status: "rejected";
  reviewed_at: string; // ISO8601 UTC
}

// Discriminated mutation-error envelope — `status` literal is the discriminator
// (distinct from the GET-side ImprovementErrorBody, which keys on `error`).
// Branch → daemon-apply exit code + HTTP status:
//   noop (409)             ← exit 8: already terminal (applied/rejected/approved/reverted/unadjudicated) — idempotent no-op
//   not_found (404)        ← exit 19: no proposal with that id
//   generation_not_ok (409) ← exit 20: stored generation outcome (haiku_status) not ok-prefixed;
//                            nothing applied, row untouched — Reject is the way out
//   live_trial (409)       ← exit 27: a live trial pre-registered the proposal — its decision
//                            state picks the actor; nothing applied, row untouched
//   tier_not_auto (409)    ← exit 28: approval tier not auto for this actor, or unreadable;
//                            nothing applied, row untouched
//   apply_failed (422)     ← exit 9: git apply rejected the stored diff (row pending).
//                            --auto-regen routes stale diffs through 10-14, so kept as a
//                            defensive fallback only.
//   regen_failed (422)     ← exit 11: regenerated diff still would not land (row pending)
//   regen_invalid (422)    ← exit 13: regenerated diff failed 4-axis pre-verify (row pending);
//                            carries failing C1-C4 axes when stderr-parseable
//   unrecoverable (422)    ← exit 14: no landable diff regenerable (row pending)
//   already_terminal (409) ← reject UPDATE matched 0 rows (already terminal)
//   invalid_param (400)    ← :id not a positive integer
//   row_unreadable (422)   ← exit 23: stored proposal row unreadable (nothing applied);
//                            a data problem, so no retry — Reject is the way out
//   apply_error (503)      ← exit 21: proposal DB query failed (nothing applied; retryable)
//   apply_error (503)      ← exit 25: apply-record table unconfirmed (nothing applied; retry after
//                            the pending monitor migration runs)
//   apply_error (500)      ← other infra failure (exit 2 bad-arg / 3 no-psql / 6 DB-update-fail /
//                            27 unread trial state / other)
//   internal (500)         ← unexpected route-level failure
export type ImprovementMutationErrorBody =
  | { status: "noop"; id: number; reason: string }
  | { status: "not_found"; id: number; reason: string }
  | { status: "generation_not_ok"; id: number; reason: string }
  | { status: "live_trial"; id: number; reason: string }
  | { status: "tier_not_auto"; id: number; reason: string }
  | { status: "apply_failed"; id: number; reason: string }
  | { status: "regen_failed"; id: number; reason: string }
  | { status: "regen_invalid"; id: number; reason: string; axes?: PreVerifyAxes }
  | { status: "unrecoverable"; id: number; reason: string }
  | { status: "row_unreadable"; id: number; reason: string }
  | { status: "already_terminal"; id: number; reason: string }
  | { status: "invalid_param"; param: string }
  | { status: "apply_error"; id: number; reason: string }
  | { status: "internal"; id: number };

// Pre-verify axis outcome (daemon-apply exit 13). Mirrors the daemon's
// `preverify_axes` C1-C4 booleans surfaced on the stderr line
// `axes: C1=true,...`. Each axis optional — the parse omits any axis not present
// (a missing/garbled line yields no `axes` field at all).
export interface PreVerifyAxes {
  C1?: boolean;
  C2?: boolean;
  C3?: boolean;
  C4?: boolean;
}

// 2-tier proposal counts across the window. DB enum 'user'/'user-pending' fold into 'safety'.
export type ImprovementTierDistribution = Record<ImprovementTier, number>;

// Outcome-record histogram across the window (core.outcomes — learning loop write side).
export interface ImprovementOutcomeSummary {
  total_records: number;
  // Keys mirror TaskType enum values; all 5 always present (zero-init) — FE skeleton stability.
  by_metric: Record<string, number>;
  // Keys mirror OutcomeResult enum values; all 5 always present (zero-init).
  by_result: Record<string, number>;
  review_flag_count: number;
}

// CTM (success) / EPM (failure) bucket counts. CTM = confidence='high' +
// metric_pass=true + result='done' · EPM = revision_count >= 2 OR result='fail'.
export interface ImprovementCtmEpmBuckets {
  ctm_count: number;
  epm_count: number;
}

// Per-agent style_ref telemetry (7-day rolling) — Project Convention Probe
// emission + Read-history corroboration coverage. v1.0 OPTIONAL phase, sparse
// until the style_ref + style_ref_verified columns populate. v1.1 graduation:
// emission_rate ≥ 0.50 AND overall_uncorroborated_rate < 0.10 across the DEV agents
// (FE-side gate: styleRefGradeBadgeI in public/src/screens/improvement.jsx).
export interface ImprovementStyleRefAgentRow {
  agent: string;
  // rows where style_ref IS NOT NULL (path or 'greenfield').
  emission_count: number;
  // denominator — per-agent outcomes total in window.
  emission_total: number;
  // emission_count / emission_total · null when total = 0.
  emission_rate: number | null;
  // Three COUNTED buckets partitioning the verify-eligible rows (style_ref IS NOT
  // NULL AND != 'greenfield'), one per state of the style_ref_verified column:
  //   corroborated_count   — TRUE: the emitted path appeared in the session Read history.
  //   uncorroborated_count — FALSE: a Read history existed and did not carry it. A
  //                          coverage fact, not an honesty verdict.
  //   unverifiable_count   — NULL: the cross-check had nothing to adjudicate against.
  // No bucket is derived by subtracting another: subtraction has only two terms, so a
  // never-adjudicated row would read as one that was examined and failed.
  corroborated_count: number;
  uncorroborated_count: number;
  unverifiable_count: number;
  // Sum of the three buckets — the partition total, not an independently counted one.
  eligible_count: number;
}

// 3-Tier Eval Grader rollout telemetry — baseline cohort split separating
// post-wire-in pass/fail from pre-3Tier baseline noise. Fixed 30-day window.
// Author-side filter: agent NOT IN ('orchestrator', 'subagent_stop_missing',
// 'unknown') — 3 infra-attribution agents out-of-scope.
export interface ImprovementTierBreakdown {
  window_days: number;
  // metric_pass=TRUE AND baseline_pre_3tier IS NULL (post-wire-in genuine pass).
  code_based_pass_30d: number;
  // metric_pass=FALSE AND baseline_pre_3tier IS NULL (post-wire-in genuine fail).
  code_based_fail_30d: number;
  // baseline_pre_3tier=TRUE (legacy EMPTY rows backfilled).
  pre_3tier_baseline_count: number;
}

// confidence_observed distribution by promotion_tier — partition for the FE
// promotion-lane histogram; the value has no producer, so each mean is null. NULL
// promotion_tier rows fold into the 'unassigned' key (no silent drop).
export interface ImprovementConfidenceTierBucket {
  // lane label, OR 'unassigned' for NULL promotion_tier.
  promotion_tier: string;
  proposal_count: number;
  // mean confidence_observed across the lane; null when every lane row is NULL (FE → "—").
  confidence_observed_avg: number | null;
}

// confidence-distribution card summary. Always present; empty `buckets` during
// the forward-looking NULL phase before the daemon populates the columns.
export interface ImprovementConfidenceDistribution {
  window_days: number;
  buckets: ImprovementConfidenceTierBucket[];
  // Cross-lane mean confidence_observed; null when no row has a populated value.
  overall_confidence_observed_avg: number | null;
}

// style_ref KPI-card rollup.
//
// Published as three counts, not one derived rate: any single rate over the eligible
// rows fuses two populations the instrument itself distinguishes — the rows it could
// adjudicate and the rows it never examined — so the number moves as the blind spot
// widens and no reader can see that from the number.
export interface ImprovementStyleRefSummary {
  window_days: number;
  // DEV-agent allowlist (v1.1 escalation gate); FE renders sorted-by-agent.
  agents: ImprovementStyleRefAgentRow[];
  // Cross-agent emission headline; null when the window holds no chargeable row.
  overall_emission_rate: number | null;
  // Cross-agent rollup of the same three-bucket partition (see the agent row above).
  overall_corroborated_count: number;
  overall_uncorroborated_count: number;
  overall_unverifiable_count: number;
  // Sum of the three — the eligible total, held by construction.
  overall_eligible_count: number;
  // Emitted 'greenfield' sentinel rows: verify structurally N/A, outside the partition.
  overall_greenfield_count: number;
  // Graduation gate leg 2 (< 0.10): uncorroborated / (corroborated + uncorroborated).
  // The denominator is the ADJUDICATED subset alone — unverifiable rows are excluded
  // from BOTH terms and published as their own count, so this rate cannot drift with
  // the blind spot. Null when nothing was adjudicated (honest "—", never a clean 0).
  overall_uncorroborated_rate: number | null;
}

// One recorded grader write/edit cross-check state and how many outcome rows carry it.
export interface ImprovementGraderCrosscheckBucket {
  // Recorder state token: na | verified | contradicted | withhold · plus the
  // synthetic 'unrecorded' key for rows whose column is NULL.
  state: string;
  row_count: number;
}

// Distribution of the grader write/edit cross-check state across the outcome window.
//
// Why this is NOT a duplicate of review_flag_reasons: that column stamps a reason
// only on rows the recorder actually flagged, and its grader-contradiction token
// fires on the verified_fail verdict alone. The withhold and na branches both
// promote to the SAME unverified verdict and carry no distinguishing reason token,
// so the withheld-versus-not-applicable split is unreadable from review_flag_reasons
// by construction. This summary reads the state column, which is the only surface
// that separates them.
//
// Distinguishing limits, stated so the numbers are not over-read:
//   - `unrecorded` is not a state — it is the absence of one. Rows written before
//     the column existed cannot be recomputed: an outcome row carries no session or
//     transcript key, so the state is unrecoverable, never zero.
//   - `withheld_count` is a floor over recorded rows only, never a total over history.
//   - The three withhold entry conditions (unverifiable transcript, empty write
//     history, partial claim mismatch) collapse into one token — this summary cannot
//     tell them apart.
export interface ImprovementGraderCrosscheckSummary {
  window_days: number;
  // One bucket per observed state, including 'unrecorded'; sorted by state.
  buckets: ImprovementGraderCrosscheckBucket[];
  // Rows carrying a real state token (excludes 'unrecorded').
  recorded_total: number;
  // The subset review_flag_reasons cannot encode.
  withheld_count: number;
  // Cross-check inapplicable (unwired, glob, or no path-shaped files entry).
  not_applicable_count: number;
}

// One target agent's prose-only-add verdict count inside the window.
export interface ImprovementProseOnlyAddAgentRow {
  agent: string;
  count: number;
}

// Per-target-agent rolling count of proposals the daemon classified prose-only-add
// (the `prose_only_add` passenger key inside pre_verify_axes).
//
// Two exclusions are load-bearing and neither is incidental:
//   - Updater-written release rows (UPDATER_WRITTEN_PATTERN_LABELS) are merge-resolution
//     records, not daemon proposals — counting them moves the number on an update day
//     with no daemon cycle at all.
//   - A row whose verdict is false or absent contributes nothing; absence is not false.
export interface ImprovementProseOnlyAddSummary {
  window_days: number;
  // Sorted by agent; agents with a zero count are absent rather than zero-filled.
  agents: ImprovementProseOnlyAddAgentRow[];
  total: number;
  // The verdict inherits the classifier's truncated input, so the count is a floor.
  // Surfaced as text rather than left for the reader to know.
  truncation_caveat: string;
}

// Rejected and unadjudicated proposals split into three disjoint lifecycle buckets. An
// undivided reject rate overstates substantive rejection: the population carries a large
// infra share plus a mechanically superseded subset, and neither reached a quality
// verdict.
//
// Membership is ordered — a superseded, parked or unadjudicated row can carry an 'ok' model
// status, so a pure model-status split books it as a quality reject, which is the defect
// this shape exists to prevent:
//   1. lifecycle_count — superseded by a fresher same-agent proposal or refused by a parked
//      covering pattern, terminated by the cycle rather than judged
//      (daemon_cycle.py supersede_prior_pending_for_agent / daemon_cycle_parts/parked_guard.py
//      update_parked_proposal_status).
//   2. infra_count     — every other unadjudicated row, whatever its model status, plus a
//      rejected row whose model call yielded no usable diff (quota-limit / transient /
//      auth, and any other non-'ok' status including a NULL one, which the daemon's own
//      apply gate reads fail-closed).
//   3. quality_count   — a rejected row with an 'ok' model status: a diff existed and was
//      rejected on substance. The only bucket a reject rate may be read from.
//
// Updater-written merge-resolution rows sit outside all three and outside `total` —
// release records, not daemon proposals.
export interface ImprovementRejectBucketSummary {
  window_days: number;
  infra_count: number;
  quality_count: number;
  lifecycle_count: number;
  // Derived by summing the three buckets, which partition the filtered population —
  // never a separately counted total that could disagree with them.
  total: number;
}

// Per-proposal compact summary (UI card row). snake_case matches project convention.
export interface ImprovementProposalRow {
  id: number;
  cycle_date: string; // 'YYYY-MM-DD'
  approval_tier: ImprovementTier;
  status: string; // ProposalStatus enum text (pending / approved / rejected / applied / snoozed / reverted / unadjudicated)
  target_agent: string | null;
  target_file: string;
  pattern_label: string;
  classification: string; // 'apply' | 'reject'
  haiku_status: string | null;
  reviewed_at: string | null; // ISO8601
  // The actor behind the row's current status, one token of the closed set declared at
  // monitor/prisma/schema.prisma -> AutoagentProposal. Independent of reviewed_at: a row a
  // machine step moved carries an actor and no instant.
  reviewed_by: string | null;
  cost_guard_state: string | null;
  // Pre-verify chain provenance (DB → API → FE). pre_verify_axes is JSONB
  // { c1..c4: bool } — `unknown` to force an FE type guard at the render site.
  rationale: string | null;
  pre_verify_rationale: string | null;
  pre_verify_axes: unknown;
  pre_verify_status: string | null;
  pre_verify_passed: boolean | null;
  // Proposal-row labels written by the daemon cycle's upsert.
  // confidence_observed = float 0.0-1.0 with no producer, always NULL —
  // NOT the writer self-report confidence enum ·
  // project_key = per-project partition (NULL = global) · promotion_tier = lane label.
  confidence_observed: number | null;
  project_key: string | null;
  promotion_tier: string | null;
}

// Surfaces orphan proposals (no matching outcome trace).
export interface ImprovementJoinMeta {
  // DISTINCT outcome agents appearing in proposals.target_agent within the window.
  // Agent-level only — no proposal→outcome FK exists, so record-level linkage is
  // unmeasurable here.
  linked_agent_count: number;
  orphan_proposals: number;
}

// Echo of the resolved query parameters — lets the FE reconstruct the request.
export interface ImprovementFilterEcho {
  limit: number;
  window_days: number;
  tier: ImprovementTier | null;
  agent: string | null;
}

export interface ImprovementResponse {
  fetched_at: string; // ISO8601 UTC
  window_days: number;
  filter: ImprovementFilterEcho;
  tier_distribution: ImprovementTierDistribution;
  outcome_summary: ImprovementOutcomeSummary;
  ctm_epm_buckets: ImprovementCtmEpmBuckets;
  proposals: ImprovementProposalRow[];
  // Status-aware actionable feed for the Kanban "Awaiting approval" column: status ∈
  // {pending, snoozed} AND safety-tier ONLY (auto-tier is terminal — no actionable row),
  // fetched WITHOUT the LIMIT that bounds `proposals` so actionable rows are never crowded
  // out. Same row shape; bounded by ACTIONABLE_FETCH_CAP (guards only a pathological backlog).
  actionable_proposals: ImprovementProposalRow[];
  join_meta: ImprovementJoinMeta;
  // Project Convention Probe telemetry. Always present; empty `agents` array +
  // null rates during v1.0 OPTIONAL phase before the style_ref columns are
  // populated. FE skeleton-stable.
  style_ref_summary: ImprovementStyleRefSummary;
  // 3-Tier baseline cohort split.
  // Fixed 30d window — separates post-wire-in pass/fail from backfilled baseline.
  // Pre-migration apply: all counts = 0 (column absent — SELECT returns 0 via
  // COUNT(*) FILTER on missing column would error; route gates query on column
  // presence via try/catch fallback OR migration apply confirmed via /api/health).
  tier_breakdown_30d: ImprovementTierBreakdown;
  // confidence_observed × promotion_tier distribution. Isolated SELECT (Promise.allSettled)
  // — touches late-added NULL-heavy columns, so a column gap degrades to empty buckets, not a
  // 503. Always present (empty buckets during the forward-looking NULL phase).
  confidence_distribution: ImprovementConfidenceDistribution;
  // Grader write/edit cross-check state distribution. Isolated SELECT (Promise.allSettled)
  // like the other late-added columns, so a not-yet-migrated column degrades to
  // empty buckets rather than a 503. Always present.
  grader_crosscheck_summary: ImprovementGraderCrosscheckSummary;
  // Per-target-agent prose-only-add rolling count over the same window.
  // Always present; empty `agents` array when no row carries a true verdict.
  prose_only_add_summary: ImprovementProseOnlyAddSummary;
  // Rejected-proposal lifecycle split over the same window. Always present; all-zero
  // buckets when the window holds no rejected row.
  reject_bucket_summary: ImprovementRejectBucketSummary;
}

// /api/improvement/stats (UI cards)

export interface ImprovementStatsResponse {
  fetched_at: string;
  tier_distribution: ImprovementTierDistribution;
  applied_last_7d: number;
  rejected_last_7d: number;
  // No-window lifetime counts — surface the historical applied burst the windowed
  // counts above structurally hide. apply_rate = applied/(applied+rejected) uses both.
  applied_all_time: number;
  rejected_all_time: number;
  review_flag_last_7d: number;
  // Deprecated alias of zero_apply_cycle_rate — the value measures zero APPLIED
  // patches per cycle, not generation failure; kept one release.
  haiku_skipped_rate: number;
  // 0.000..1.000 — cycles with zero applied patches / total cycles (7d).
  zero_apply_cycle_rate: number;
  // 3-way cycle decomposition over the same 7d window; the three counts partition
  // cycle_total_7d exactly (generated⇔patches_count>0, applied⇔patches_apply_count>0).
  cycle_total_7d: number;
  cycles_generated_applied_7d: number;
  cycles_generated_not_applied_7d: number;
  cycles_nothing_generated_7d: number;
  // Start of the most recent autoagent cycle (ISO8601 UTC); null when no cycle row
  // exists — never a zero or a stale stamp. Deliberately unwindowed: a windowed
  // timestamp goes silent exactly when the loop has been quiet longest.
  latest_cycle_started_at: string | null;
}

// orphan learning-table read surfaces
//
// 3 core tables populated by hooks/daemons (learning-aggregator.py + autoagent loop),
// surfaced read-only. All 3 are bounded (LIMIT) + recency-ordered (ORDER BY) + summarized
// (aggregate rollups alongside recent rows), mirroring the /api/improvement/stats card shape.

// GET /api/improvement/learning-log — canonical learning-aggregator patterns
// (core.learning_log). Replaces the proposals+outcomes CTM/EPM re-derivation as
// the authoritative pattern feed. Recent rows ordered by last_updated DESC.
//
// Field semantics (mirror schema.prisma model LearningLog):
//   - pattern_signature       : aggregated learning-log pattern key (unique).
//   - frequency               : occurrence count feeding the pattern.
//   - agent                   : attributed agent (NULL = cross-agent pattern).
//   - status                  : LearningStatus lifecycle stage.
//   - approval_tier           : ApprovalTier enum text (auto / llm / user-pending / user).
//   - discovered_date         : 'YYYY-MM-DD' first-seen date.
//   - last_updated            : ISO8601 last aggregation touch.
//   - last_transition_at      : ISO8601 status-transition audit timestamp (NULL until transitioned).
//   - last_transition_reason  : status-transition audit note (NULL until transitioned).
export interface ImprovementLearningLogRow {
  id: number;
  pattern_signature: string;
  frequency: number;
  agent: string | null;
  status: string;
  approval_tier: string;
  discovered_date: string; // 'YYYY-MM-DD'
  last_updated: string; // ISO8601 UTC
  last_transition_at: string | null; // ISO8601 UTC
  last_transition_reason: string | null;
  // True when the row carries no metric key — the daemon's intake skips it every
  // cycle (daemon_cycle_parts/park_reasons.py NO_METRIC_KEY_EVAL). Key-only like the skip itself, so it
  // is independent of status and of the registry gate. A schema without the
  // metric_key column reads every row as keyless, as the intake does.
  intake_skipped: boolean;
}

// Status × tier rollup bucket — one per distinct (status, approval_tier) pair.
export interface ImprovementLearningLogStatusBucket {
  status: string;
  approval_tier: string;
  count: number;
}

// Repeat-apply cap state — patterns the daemon terminalized after N applied patches
// failed to abate their signal. The cap has no self re-arm, and no operator re-arm
// either: it is recomputed each cycle from the agent's applied-proposal history, so
// resetting the learning_log status re-parks the row and overwrites its original park
// timestamp and reason. A capped pattern stays parked until that apply evidence is
// cleared or scoped; nothing surfaced that fact outside the daemon log before this
// field existed.
//
// `capped_patterns` counts capped patterns, NOT every pattern row — a count over the
// whole table reports a parked loop as parked regardless of whether it is.
export interface ImprovementApplyCapState {
  // Closed rows whose reason opens with the cap's stamp, plus those that carry the cap's
  // record under a later reason.
  capped_patterns: number;
  // The second kind alone: the cap closed the row and a later reason was stamped over it.
  overwritten_patterns: number;
  // Distinct agents holding at least one capped pattern.
  capped_agents: number;
  // Operator recovery text; null when nothing is capped, so the banner cannot be
  // rendered from a constant.
  rearm_hint: string | null;
}

// One suppression cause, counted on its own. The buckets exist BECAUSE a single
// number cannot carry this: the loop suppresses selections through several separate
// mechanisms with different meanings and different remedies, and a total that adds
// them together tells an operator something is wrong while hiding what — a worse
// signal than the single-mechanism count it replaced, not a better one.
export interface ImprovementSuppressionBucket {
  // Stable machine key (matches the daemon's transition-reason marker or its
  // eval_result token). The client keys copy off this, never off `label`.
  cause: string;
  // Short operator-facing name.
  label: string;
  // Parked and dormant buckets: learning_log rows. Per-cycle buckets: loop events in the
  // window — a RECURRENCE count, not a row count, because these mechanisms write
  // no transition and re-suppress the same row every cycle.
  count: number;
  // Distinct agents contributing to this bucket.
  agents: number;
  // Why this cause suppresses, and what (if anything) clears it.
  hint: string;
}

// How much of the improvement loop is suppressed, and by which mechanism.
//
// Three populations, never summed:
//   - parked: terminal rows ('rejected'), written by the daemon's terminal gates;
//   - dormant: non-terminal rows the aggregator's pair verdict or the daemon's roster
//     mismatch set aside — they return to 'identified' on a new passing pair;
//   - per-cycle: skips that write no transition (no metric key, the intake pair
//     re-check) and leave the row at 'identified', re-suppressed every cycle.
export interface ImprovementLoopSuppressionState {
  // Terminal core.learning_log rows, bucketed by transition-reason marker.
  // Window-independent for the same reason apply_cap_state is: a row parked weeks
  // ago is still parked today.
  parked: ImprovementSuppressionBucket[];
  // The rows behind `parked`, window-free for the same reason the buckets are: the
  // pattern list's discovery window would empty this while the counts stayed
  // non-zero, hiding the oldest parks — the ones most likely to be waiting on a
  // human. Registry-gated like `parked` and bounded by the request `limit`; the
  // untruncated per-cause totals stay on the buckets.
  parked_patterns: ImprovementParkedPatternRow[];
  dormant: ImprovementDormantState;
  // Recurring per-cycle suppressions from core.autoagent_loop_events over
  // `per_cycle_window_days`. These write no transition, so a window is the only
  // way to count them at all.
  // Each bucket also carries `cycles`: distinct UTC cycle days it recurred on.
  per_cycle: (ImprovementSuppressionBucket & { cycles: number })[];
  per_cycle_window_days: number;
  // Distinct UTC cycle days with any loop event in the window — the coverage denominator.
  per_cycle_window_cycles: number;
  // status='identified' rows with no metric key, which the daemon skips at intake
  // (NO_METRIC_KEY_EVAL). These are the rows that look like pending backlog and
  // are not: no proposal can ever be generated from them.
  //
  // UNGATED — every agent, registry member or not. The intake skip keys on the
  // metric key alone, so a registry-scoped count would answer a narrower question
  // than the one the field asks. Both numbers below share that scope, so the ratio is
  // internally consistent; it does NOT agree with the registry-gated parked
  // buckets, and is not meant to.
  pending_unpromptable: number;
  // status='identified' rows in total, so the ratio above is readable without a
  // second request. Same ungated scope as the numerator.
  pending_total: number;
  // F5 — parked rows whose agent is NOT in the registry, and which every other
  // count on this payload (all registry-gated) therefore omits. Reported rather
  // than gated away: a capped pattern on a de-registered agent is still parking
  // that agent's loop, and silently dropping it is the failure mode this whole
  // field exists to fix. Registry fail-open (empty registry → no predicate) makes
  // this 0.
  off_registry_parked: number;
}

/**
 * Dormant core.learning_log rows, bucketed by the transition-reason marker of the writer
 * that moved them; no marker or no reason → 'other'.
 * Window-free like `parked` → an old dormant row stays visible.
 * UNGATED, unlike `parked`: a roster-mismatch row is dormant BECAUSE its agent is not a
 * roster stem, so the registry gate would drop the very rows that bucket reports.
 * `patterns` is bounded by the request `limit`; the totals stay on `buckets`.
 */
export interface ImprovementDormantState {
  buckets: ImprovementSuppressionBucket[];
  patterns: ImprovementParkedPatternRow[];
}

// The repeat-apply cap's record as read out of a transition reason
// (improvement/suppression-causes.ts getApplyCapRecord).
export interface ImprovementApplyCapRecord {
  applied_proposals: number;
  cap: number;
  // False when the record opens the reason: the cap's own stamp, untouched.
  is_overwritten: boolean;
  // Operator name of the cause whose opener was stamped over the record; null when the
  // record is not overwritten or the opening words match no marker.
  overwritten_by: string | null;
}

// A parked row carried with the bucket cause that parked it, so the ledger groups
// rows under a bucket's remedy without re-deriving the transition-reason marker
// client-side (two derivations of one marker drift apart; this one cannot).
export interface ImprovementParkedPatternRow extends ImprovementLearningLogRow {
  // Matches ImprovementSuppressionBucket.cause — 'other' when the transition reason
  // matches no marker.
  cause: string;
  // The repeat-apply-cap record the transition reason carries, or null. The cause is
  // 'repeat-apply-cap-overwritten' exactly when a closed row's record is overwritten.
  cap_record: ImprovementApplyCapRecord | null;
}

export interface ImprovementLearningLogResponse {
  fetched_at: string; // ISO8601 UTC
  total_patterns: number; // unfiltered table-wide count
  // Parked-loop state across the registry-scoped table (window-independent).
  apply_cap_state: ImprovementApplyCapState;
  // Per-mechanism suppression breakdown. apply_cap_state above is ONE of its
  // buckets, kept as its own field for the banner's headline and for callers that
  // predate this one.
  loop_suppression_state: ImprovementLoopSuppressionState;
  returned: number; // recent rows returned (≤ limit)
  // Status × approval_tier distribution across the whole table (skim card).
  status_distribution: ImprovementLearningLogStatusBucket[];
  // Most-recently-updated patterns (bounded by limit, ORDER BY last_updated DESC).
  patterns: ImprovementLearningLogRow[];
}

// GET /api/improvement/loop-events — per-cycle stage event stream
// (core.autoagent_loop_events). Recent events ordered by event_ts DESC.
//
// Field semantics (mirror schema.prisma model AutoagentLoopEvent):
//   - event_ts         : ISO8601 cycle-event timestamp.
//   - agent            : agent the cycle event targeted.
//   - rice             : RICE score (Decimal → number via ::float8 cast; NULL when unscored).
//   - eval_result      : daemon eval verdict text (e.g. 'verified' / 'reject' / 'fail').
//   - changes_added    : rule/instruction lines added by the cycle.
//   - changes_removed  : rule/instruction lines removed by the cycle.
export interface ImprovementLoopEventRow {
  id: number;
  event_ts: string; // ISO8601 UTC
  agent: string;
  rice: number | null;
  eval_result: string;
  changes_added: number;
  changes_removed: number;
}

// eval_result rollup bucket — one per distinct verdict.
export interface ImprovementLoopEventResultBucket {
  eval_result: string;
  count: number;
}

export interface ImprovementLoopEventsResponse {
  fetched_at: string; // ISO8601 UTC
  total_events: number; // unfiltered table-wide count
  returned: number; // recent rows returned (≤ limit)
  // eval_result distribution across the whole table (skim card).
  result_distribution: ImprovementLoopEventResultBucket[];
  // Most-recent event timestamp present in the table; null if empty.
  latest_event_ts: string | null; // ISO8601 UTC
  // Recent events (bounded by limit, ORDER BY event_ts DESC).
  events: ImprovementLoopEventRow[];
}

// GET /api/improvement/corpus-audits — per-cycle corpus-growth series
// (core.autoagent_corpus_audits). Newest cycle first.
//
// Field semantics (mirror schema.prisma model AutoagentCorpusAudit):
//   - cycle_date       : YYYY-MM-DD calendar day, the UPSERT key (one reading per cycle).
//   - trend_delta      : null when the emitter had no prior baseline — not a measured 0.
//   - compliance_rate  : null = insufficient data; a 0.0 would read as total failure.
//   - override_rate    : always null today; carried so the row stays 1:1 with the signal.
export interface ImprovementCorpusAuditRow {
  id: number;
  cycle_date: string; // YYYY-MM-DD (rendered in SQL — a DATE has no timezone)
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
  indexed_at: string; // ISO8601 UTC
}

export interface ImprovementCorpusAuditsResponse {
  fetched_at: string; // ISO8601 UTC
  total_audits: number; // unfiltered table-wide count
  returned: number; // recent rows returned (≤ limit)
  // Newest cycle_date present in the table; null if empty.
  latest_cycle_date: string | null; // YYYY-MM-DD
  // Recent readings (bounded by limit, ORDER BY cycle_date DESC).
  audits: ImprovementCorpusAuditRow[];
}

// GET /api/improvement/correction-signals — detection-quality view over the
// orphaned core.correction_signals table. Surfaces the stage1-vs-stage2
// detection agreement + revision_count delta that sit behind the aggregated
// revision_count elsewhere.
//
// stage1_matched = the transcript detector matched; stage2_matched = the agent
// emitted a correction itself. Agreement = both_matched over compared_count: a
// signal neither stage matched compares nothing (a correction recorded by
// another path, or an older row stored without a second-stage result).
export interface CorrectionSignalAgreement {
  both_matched: number; // stage1 && stage2
  stage1_only: number; // stage1 && !stage2
  stage2_only: number; // !stage1 && stage2
  neither_matched: number; // !stage1 && !stage2
  // both_matched + stage1_only + stage2_only (at least one stage matched).
  compared_count: number;
  // Sum of the four disjoint buckets.
  total: number;
}

export interface CorrectionSignalRow {
  id: number;
  event_ts: string; // ISO8601 UTC
  task_type: string;
  stage1_matched: boolean;
  stage2_matched: boolean;
  final_detected: boolean;
  revision_count_delta: number;
}

export interface ImprovementCorrectionSignalsResponse {
  fetched_at: string; // ISO8601 UTC
  total_signals: number; // table-wide count
  // Stage1-vs-stage2 agreement rollup across the whole table.
  agreement: CorrectionSignalAgreement;
  // Sum + max of revision_count_delta table-wide (0 when the table is empty).
  revision_delta_sum: number;
  revision_delta_max: number;
  latest_event_ts: string | null; // ISO8601 UTC
  returned: number; // recent rows returned (≤ limit)
  // Most-recent signals (bounded by limit, ORDER BY event_ts DESC).
  signals: CorrectionSignalRow[];
}

// error envelope

// Discriminated union — every branch carries the `error` literal as discriminator.
export type ImprovementErrorBody =
  | { error: "internal" }
  | { error: "database_unavailable" }
  // DB-rejected client input (SQLSTATE class 22/23) — db-failure.ts taxonomy split.
  | { error: "invalid_input"; reason: string }
  | { error: "invalid_param"; param: string; allowed?: ReadonlyArray<string | number> };
