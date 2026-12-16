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

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { loadCanonicalAgentKeys } from "../agents/registry.js";
import { APPROVE_TOKEN_ENV, type ApproveToken, issueApproveToken } from "../approve-token.js";
import { getPrisma } from "../db.js";
import { respondDbFailure } from "../db-failure.js";
import {
  APPLY_EXIT_ALREADY_APPLIED,
  APPLY_EXIT_APPLIED,
  APPLY_EXIT_APPLIED_AFTER_REGEN,
  APPLY_EXIT_FAILED,
  APPLY_EXIT_GENERATION_NOT_OK,
  APPLY_EXIT_LIVE_TRIAL,
  APPLY_EXIT_NOOP,
  APPLY_EXIT_NOT_FOUND,
  APPLY_EXIT_PARKED_PATTERN,
  APPLY_EXIT_QUERY_FAILED,
  APPLY_EXIT_RECORD_NOT_WRITTEN,
  APPLY_EXIT_RECORD_TABLE_UNCONFIRMED,
  APPLY_EXIT_REGEN_FAILED,
  APPLY_EXIT_REGEN_INVALID,
  APPLY_EXIT_REGEN_UNRECOVERABLE,
  APPLY_EXIT_ROW_UNREADABLE,
  APPLY_EXIT_TIER_NOT_AUTO,
  type ApplyRun,
  getApplyRecordCause,
  getApplyTimeoutMs,
  parseGenerationOutcome,
  parseParkedRows,
  parsePreVerifyAxes,
  runApplyScript,
} from "../improvement/apply-script.js";
import { loadCorpusAudits } from "../improvement/corpus-audits.js";
import { loadCorrectionSignals } from "../improvement/correction-signals.js";
import { UPDATER_WRITTEN_PATTERN_LABELS } from "../improvement/filters.js";
import { loadLearningLog } from "../improvement/learning-log.js";
import { loadLoopEvents } from "../improvement/loop-events.js";
import {
  type ImprovementOverviewQuery,
  buildImprovementOverviewScope,
  loadImprovementOverview,
} from "../improvement/overview.js";
import { loadImprovementStats } from "../improvement/stats.js";
import {
  RESTORE_EXIT_FAILED,
  RESTORE_EXIT_OK,
  runRestoreScript,
} from "../improvement/restore-script.js";
import { parseIdParam } from "../route-params.js";
import { buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { getMonitorPort } from "../monitor-port.js";
import type {
  ApproveProposalResponse,
  ImprovementCorpusAuditsResponse,
  ImprovementCorrectionSignalsResponse,
  ImprovementErrorBody,
  ImprovementFilterEcho,
  ImprovementLearningLogResponse,
  ImprovementLoopEventsResponse,
  ImprovementMutationErrorBody,
  ImprovementResponse,
  ImprovementStatsResponse,
  ImprovementTier,
  RejectProposalResponse,
} from "../types/improvement.js";

const ALLOWED_TIERS: ReadonlySet<ImprovementTier> = new Set(["auto", "safety"]);

// Pagination — keep ceilings defensive even though current dataset is small.
const LIMIT_MAX = 200;
const LIMIT_DEFAULT = 50;

// Orphan-table read bound: each endpoint returns a bounded recency slice + table-wide
// rollups, so LIMIT caps the row payload while the summary stays complete.
const ORPHAN_LIMIT_DEFAULT = 50;
const ORPHAN_LIMIT_MAX = 200;

const WINDOW_DAYS_DEFAULT = 30;
const WINDOW_DAYS_MAX = 180;
const WINDOW_DAYS_MIN = 1;

// tier_distribution / haiku_skipped_rate cache TTL (30s).
const STATS_CACHE_TTL_MS = 30_000;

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

  const scope = buildImprovementOverviewScope(parsed.value, canonicalKeys);

  const prisma = getPrisma();
  try {
    const overview = await loadImprovementOverview(prisma, scope, request.log);

    const filterEcho: ImprovementFilterEcho = {
      limit,
      window_days: windowDays,
      tier,
      agent,
    };

    request.log.info(
      {
        route: "/api/improvement",
        windowDays,
        tier,
        agent,
        proposalCount: overview.proposals.length,
        actionableProposalCount: overview.actionableProposals.length,
        styleRefAgentCount: overview.styleRefSummary.agents.length,
        durationMs: Date.now() - start,
      },
      "improvement query complete",
    );

    return {
      fetched_at: new Date().toISOString(),
      window_days: windowDays,
      filter: filterEcho,
      tier_distribution: overview.tierDistribution,
      outcome_summary: overview.outcomeSummary,
      ctm_epm_buckets: overview.ctmEpmBuckets,
      proposals: overview.proposals,
      actionable_proposals: overview.actionableProposals,
      join_meta: overview.joinMeta,
      style_ref_summary: overview.styleRefSummary,
      tier_breakdown_30d: overview.tierBreakdown,
      confidence_distribution: overview.confidenceDistribution,
      grader_crosscheck_summary: overview.graderCrosscheckSummary,
      prose_only_add_summary: overview.proseOnlyAddSummary,
      reject_bucket_summary: overview.rejectBucketSummary,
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
    const stats = await loadImprovementStats(prisma, canonicalKeys);
    const payload: ImprovementStatsResponse = {
      fetched_at: new Date().toISOString(),
      tier_distribution: stats.tierDistribution,
      applied_last_7d: stats.appliedLast7d,
      rejected_last_7d: stats.rejectedLast7d,
      applied_all_time: stats.appliedAllTime,
      rejected_all_time: stats.rejectedAllTime,
      review_flag_last_7d: stats.reviewFlagLast7d,
      haiku_skipped_rate: stats.haikuSkippedRate,
      zero_apply_cycle_rate: stats.zeroApplyCycleRate,
      cycle_total_7d: stats.cycleTotal7d,
      cycles_generated_applied_7d: stats.cyclesGeneratedApplied7d,
      cycles_generated_not_applied_7d: stats.cyclesGeneratedNotApplied7d,
      cycles_nothing_generated_7d: stats.cyclesNothingGenerated7d,
      latest_cycle_started_at: stats.latestCycleStartedAt,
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
    const canonicalKeys = await loadCanonicalAgentKeys();
    const learningLog = await loadLearningLog(prisma, limit, canonicalKeys);
    const payload: ImprovementLearningLogResponse = {
      fetched_at: new Date().toISOString(),
      total_patterns: learningLog.totalPatterns,
      apply_cap_state: learningLog.applyCapState,
      loop_suppression_state: learningLog.loopSuppressionState,
      returned: learningLog.patterns.length,
      status_distribution: learningLog.statusDistribution,
      patterns: learningLog.patterns,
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
    const canonicalKeys = await loadCanonicalAgentKeys();
    const loopEvents = await loadLoopEvents(prisma, limit, canonicalKeys);
    const payload: ImprovementLoopEventsResponse = {
      fetched_at: new Date().toISOString(),
      total_events: loopEvents.totalEvents,
      returned: loopEvents.events.length,
      result_distribution: loopEvents.resultDistribution,
      latest_event_ts: loopEvents.latestEventTs,
      events: loopEvents.events,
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
    const corpusAudits = await loadCorpusAudits(prisma, limit);
    const payload: ImprovementCorpusAuditsResponse = {
      fetched_at: new Date().toISOString(),
      total_audits: corpusAudits.totalAudits,
      returned: corpusAudits.audits.length,
      latest_cycle_date: corpusAudits.latestCycleDate,
      audits: corpusAudits.audits,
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
    const correctionSignals = await loadCorrectionSignals(prisma, limit);
    const payload: ImprovementCorrectionSignalsResponse = {
      fetched_at: new Date().toISOString(),
      total_signals: correctionSignals.agreement.total,
      agreement: correctionSignals.agreement,
      revision_delta_sum: correctionSignals.revisionDeltaSum,
      revision_delta_max: correctionSignals.revisionDeltaMax,
      latest_event_ts: correctionSignals.latestEventTs,
      returned: correctionSignals.signals.length,
      signals: correctionSignals.signals,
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

// POST /api/improvement/:id/approve

// Who an approval through this route files the row under. One member of the closed
// actor set declared at monitor/prisma/schema.prisma -> AutoagentProposal, and the
// same literal handleReject stamps: both routes are the same operator, so both name
// one actor. daemon-apply.sh defaults to its own machine token, which would file an
// operator's decision as the daemon's — hence the explicit hand-off.
const REVIEW_ACTOR_OPERATOR = "monitor-user";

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
  const { exitCode, stderr } = await runRestoreScript(cycleId);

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

type ParseResult =
  | { kind: "ok"; value: ImprovementOverviewQuery }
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

// Clamp stderr in the user-facing reason so a multi-KB daemon dump does not
// bloat the JSON body. Single-line, trailing whitespace trimmed.
function truncateStderr(stderr: string): string {
  const oneLine = stderr.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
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
