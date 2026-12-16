// Agents API: the endpoints feeding the agent-performance detail screen, plus the
// DEV-agent DELETE. This file registers the routes and holds the request
// handlers: query-param parsing, the day window, the log line, the HTTP status
// and the response envelope. The queries over core.outcomes + core.agent_events
// and their row mapping live in ../agents/ (outcome-stats, event-stats, summary,
// failure-reasons); the DELETE child-process side in lifecycle-cli and
// delete-request.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buildAgentMembershipFilter, invalidateAgentRegistryCache } from "../agents/registry.js";
import { formatDateOnly } from "../agents/db-values.js";
import {
  buildDeleteCommitArgv,
  buildDeletePreviewArgv,
  COMMIT_TIMEOUT_MS,
  parseDeleteDryRun,
  PREVIEW_TIMEOUT_MS,
  RECONCILE_HINT,
  RECONCILE_SKILL,
  validateDeleteRequest,
} from "../agents/delete-request.js";
import { loadBudgetOverages, loadLatency, loadLifecycleStats } from "../agents/event-stats.js";
import { loadFailureReasons } from "../agents/failure-reasons.js";
import {
  CLI_EXIT_HALT,
  CLI_EXIT_OK,
  CLI_EXIT_ROLLBACK_FAILED,
  CLI_EXIT_TX_FAILED,
  CLI_EXIT_USAGE,
  type CliInvocation,
  parseRecoveryMarker,
  runCli,
  splitReasons,
  truncateCli,
} from "../agents/lifecycle-cli.js";
import {
  loadFailurePatterns,
  loadReviewFlagByAgent,
  loadReviewFlagTimeseries,
  loadRevisionDistribution,
  loadSuccessRate,
} from "../agents/outcome-stats.js";
import { loadSummary } from "../agents/summary.js";
import { getPrisma } from "../db.js";
import type { AuditChangeCarrier } from "../middleware/audit-log.js";
import { respondDbFailure } from "../db-failure.js";
import { buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { getMonitorPort } from "../monitor-port.js";
import { buildDayWindow, computeBucketTzToday } from "../timezone.js";
import type {
  AgentMutationErrorBody,
  AgentMutationInternalBody,
  DeleteAgentCommitResult,
  DeleteAgentPreviewResult,
  DeleteAgentResponse,
} from "../types/agents.js";
import type {
  AgentBudgetOveragesResponse,
  AgentFailurePatternsResponse,
  AgentFailureReasonResultType,
  AgentFailureReasonsResponse,
  AgentLatencyResponse,
  AgentLifecycleStatsResponse,
  AgentReviewFlagByAgentResponse,
  AgentReviewFlagTimeseriesResponse,
  AgentRevisionDistributionResponse,
  AgentsErrorBody,
  AgentsWindowDays,
  AgentSuccessRateResponse,
  AgentSummaryResponse,
  AgentSummarySortKey,
} from "../types/agents.js";

// Why fixed allowlist: prevents arbitrary INTERVAL injection through query param.
// Mirrors the cost.ts pattern (ALLOWED_DAYS).
const ALLOWED_DAYS: ReadonlyArray<AgentsWindowDays> = [7, 30, 90];
const ALLOWED_DAYS_SET: ReadonlySet<number> = new Set<number>(ALLOWED_DAYS);

// /summary, /latency, /failure-reasons use INTEGER-RANGE windows (not the
// {7|30|90} allowlist) so the FE can render arbitrary 1-90 day windows.

// /summary: days 1-90 default 7, limit 1-50 default 20.
const SUMMARY_DAYS_MIN = 1;
const SUMMARY_DAYS_MAX = 90;
const SUMMARY_DAYS_DEFAULT = 7;
const SUMMARY_LIMIT_MIN = 1;
const SUMMARY_LIMIT_MAX = 50;
const SUMMARY_LIMIT_DEFAULT = 20;
const ALLOWED_SUMMARY_SORTS: ReadonlySet<AgentSummarySortKey> = new Set<AgentSummarySortKey>([
  "name",
  "runs",
  "success",
  "p95",
]);

// /latency: days 1-30 default 7. Tighter ceiling because the percentile_cont
// aggregate over agent_events_dedup index gets expensive past the 30-day
// window — keeps p95 < 400 ms.
const LATENCY_DAYS_MIN = 1;
const LATENCY_DAYS_MAX = 30;
const LATENCY_DAYS_DEFAULT = 7;

// /failure-reasons: days 1-90 default 30 (1-90 range mirrors the other
// validators to avoid an inconsistent third bound).
const FAILURE_REASONS_DAYS_MIN = 1;
const FAILURE_REASONS_DAYS_MAX = 90;
const FAILURE_REASONS_DAYS_DEFAULT = 30;
// Bound the agent param length — outcomes.agent column is varchar(64).
const AGENT_PARAM_MAX_LENGTH = 64;

// /failure-reasons `result` param: scope cause analysis to fail OR blocked
// breakages. Default 'fail' keeps existing consumers unchanged; 'blocked'
// surfaces the dominant breakage type. The allowlist gates the value bound into
// the SQL filter — no arbitrary result literal can reach the query.
const FAILURE_REASONS_RESULT_DEFAULT: AgentFailureReasonResultType = "fail";
const ALLOWED_FAILURE_RESULT_TYPES: ReadonlySet<AgentFailureReasonResultType> =
  new Set<AgentFailureReasonResultType>(["fail", "blocked"]);

export async function registerAgentsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/agents/success-rate", handleSuccessRate);
  app.get("/api/agents/revision-distribution", handleRevisionDistribution);
  app.get("/api/agents/review-flag-timeseries", handleReviewFlagTimeseries);
  // Per-agent review_flag aggregation — agent dimension for the Health Index.
  app.get("/api/agents/review-flag-by-agent", handleReviewFlagByAgent);
  app.get("/api/agents/failure-patterns", handleFailurePatterns);
  app.get("/api/agents/lifecycle-stats", handleLifecycleStats);
  app.get("/api/agents/summary", handleSummary);
  app.get("/api/agents/latency", handleLatency);
  app.get("/api/agents/failure-reasons", handleFailureReasons);
  app.get("/api/agents/budget-overages", handleBudgetOverages);
  // Writable DEV-agent DELETE — preview(--dry-run)/commit(--confirm) two-step.
  // What actually constrains a caller: the loopback-only bind in main.ts, the global
  // onRequest gate in request-guards.ts (a mutation carrying a cross-origin Sec-Fetch
  // signal or a non-loopback Origin is rejected), and the content-type restriction in the
  // same module. None of them identifies a human — a local non-browser client still reaches
  // this handler. The CLI's `run_delete` is the single owner of the registry-mutation lock.
  // Owner-only: the page-origin hook refuses a header-less local client, as on the other
  // high-impact page acts (queue owner routes, PUT /api/model-config/agents).
  app.delete<{ Params: { name: string }; Body: unknown }>("/api/agents/:name", { onRequest: buildPageOriginHook(getPageOrigins(getMonitorPort())) }, handleDeleteAgent);
}

// GET /api/agents/budget-overages?days={7|30|90}
// Near-cap tool_use-budget crossings per agent_type. The source table is
// created post-deploy (oss-db-setup.sh) and may be absent on a fresh DB — a
// missing table surfaces as a normal DB failure (503), and the FE degrades to
// "no badge" rather than fabricating a zero.
async function handleBudgetOverages(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentBudgetOveragesResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const rows = await loadBudgetOverages(prisma, dayWindow);

    const payload: AgentBudgetOveragesResponse = {
      rows,
      days,
      fetched_at: new Date().toISOString(),
    };

    request.log.info(
      { route: "/api/agents/budget-overages", durationMs: Date.now() - start },
      "agents budget-overages query complete",
    );
    return payload;
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/budget-overages", error);
  }
}

// GET /api/agents/success-rate?days={7|30|90}
async function handleSuccessRate(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentSuccessRateResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const { rows: mapped, truncated } = await loadSuccessRate(prisma, dayWindow, request.log);
    request.log.info(
      {
        route: "/api/agents/success-rate",
        days,
        rowCount: mapped.length,
        truncated,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return {
      days,
      rows: mapped,
      truncated,
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/success-rate", error);
  }
}

// GET /api/agents/revision-distribution?days={7|30|90}
async function handleRevisionDistribution(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentRevisionDistributionResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadRevisionDistribution(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/agents/revision-distribution",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/revision-distribution", error);
  }
}

// GET /api/agents/review-flag-timeseries?days={7|30|90}
async function handleReviewFlagTimeseries(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentReviewFlagTimeseriesResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadReviewFlagTimeseries(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/agents/review-flag-timeseries",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/review-flag-timeseries", error);
  }
}

// GET /api/agents/review-flag-by-agent?days={7|30|90}
//
// Per-agent review_flag ratio (the agent dimension the date-only
// review-flag-timeseries lacks). The FE Health Index
// (1 − (0.6×revision + 0.4×review_flag)) joins these rows by `agent`.
async function handleReviewFlagByAgent(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentReviewFlagByAgentResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadReviewFlagByAgent(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/agents/review-flag-by-agent",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/review-flag-by-agent", error);
  }
}

// GET /api/agents/failure-patterns?days={7|30|90}
async function handleFailurePatterns(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentFailurePatternsResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadFailurePatterns(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/agents/failure-patterns",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/failure-patterns", error);
  }
}

// GET /api/agents/lifecycle-stats?days={7|30|90}
async function handleLifecycleStats(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentLifecycleStatsResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadLifecycleStats(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/agents/lifecycle-stats",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/lifecycle-stats", error);
  }
}

// GET /api/agents/summary?days={1-90}&order={runs|success|p95}&limit={1-50}
//
// cost ALWAYS null + meta.cost_attribution = "unavailable": core.cost_events
// lacks an `agent` column and core.outcomes lacks session_id, so no per-agent
// join key exists. Distributing cost evenly or estimating is FORBIDDEN.
async function handleSummary(
  request: FastifyRequest<{
    Querystring: { days?: string; order?: string; limit?: string };
  }>,
  reply: FastifyReply,
): Promise<AgentSummaryResponse | AgentsErrorBody> {
  const start = Date.now();

  const days = parseRangeIntParam(
    request.query.days,
    SUMMARY_DAYS_MIN,
    SUMMARY_DAYS_MAX,
    SUMMARY_DAYS_DEFAULT,
  );
  if (days === null) {
    return reply.code(400).send(invalidRangeParam("days", SUMMARY_DAYS_MIN, SUMMARY_DAYS_MAX));
  }
  const order = parseSummaryOrderParam(request.query.order);
  if (order === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "order",
      reason: `must be one of ${Array.from(ALLOWED_SUMMARY_SORTS).join("|")}`,
    } satisfies AgentsErrorBody);
  }
  const limit = parseRangeIntParam(
    request.query.limit,
    SUMMARY_LIMIT_MIN,
    SUMMARY_LIMIT_MAX,
    SUMMARY_LIMIT_DEFAULT,
  );
  if (limit === null) {
    return reply.code(400).send(invalidRangeParam("limit", SUMMARY_LIMIT_MIN, SUMMARY_LIMIT_MAX));
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const {
      agents: limited,
      totalAgents,
      circuitBreaker,
      asOfMs: now,
    } = await loadSummary(prisma, dayWindow, order, limit);

    const periodEnd = formatDateOnly(new Date(now));
    const periodStart = formatDateOnly(new Date(now - days * 86_400_000));

    request.log.info(
      {
        route: "/api/agents/summary",
        days,
        order,
        limit,
        totalAgents,
        returned: limited.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return {
      agents: limited,
      meta: {
        days,
        total_agents: totalAgents,
        period_start: periodStart,
        period_end: periodEnd,
        // honesty flag — cost attribution is unavailable (see handler note above).
        cost_attribution: "unavailable",
        circuit_breaker: circuitBreaker,
      },
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/summary", error);
  }
}

// GET /api/agents/latency?days={1-30} — P50/P95/P99 via Start↔Stop pairing.
async function handleLatency(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AgentLatencyResponse | AgentsErrorBody> {
  const start = Date.now();
  const days = parseRangeIntParam(
    request.query.days,
    LATENCY_DAYS_MIN,
    LATENCY_DAYS_MAX,
    LATENCY_DAYS_DEFAULT,
  );
  if (days === null) {
    return reply.code(400).send(invalidRangeParam("days", LATENCY_DAYS_MIN, LATENCY_DAYS_MAX));
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const items = await loadLatency(prisma, dayWindow);

    const now = Date.now();
    const periodEnd = formatDateOnly(new Date(now));
    const periodStart = formatDateOnly(new Date(now - days * 86_400_000));

    request.log.info(
      {
        route: "/api/agents/latency",
        days,
        totalAgents: items.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return {
      agents: items,
      meta: {
        days,
        total_agents: items.length,
        period_start: periodStart,
        period_end: periodEnd,
      },
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/latency", error);
  }
}

// GET /api/agents/failure-reasons?agent=<name>&days={1-90}&result={fail|blocked}
// (keyword-approximate classification on directive_hint, scoped to the requested
// breakage result-type)
//
// `result` selects which breakage dimension is classified. Default 'fail'
// preserves the fail-only contract for existing consumers; 'blocked' surfaces
// the dominant breakage type otherwise invisible in cause analysis. Same
// classification logic across both result-types — only the SQL result filter
// and the response `result_type` dimension differ.

async function handleFailureReasons(
  request: FastifyRequest<{
    Querystring: { agent?: string; days?: string; result?: string };
  }>,
  reply: FastifyReply,
): Promise<AgentFailureReasonsResponse | AgentsErrorBody> {
  const start = Date.now();
  const agent = parseAgentParam(request.query.agent);
  if (agent === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "agent",
      reason: `required, length 1-${AGENT_PARAM_MAX_LENGTH}`,
    } satisfies AgentsErrorBody);
  }
  const days = parseRangeIntParam(
    request.query.days,
    FAILURE_REASONS_DAYS_MIN,
    FAILURE_REASONS_DAYS_MAX,
    FAILURE_REASONS_DAYS_DEFAULT,
  );
  if (days === null) {
    return reply
      .code(400)
      .send(invalidRangeParam("days", FAILURE_REASONS_DAYS_MIN, FAILURE_REASONS_DAYS_MAX));
  }
  const resultType = parseResultTypeParam(request.query.result);
  if (resultType === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "result",
      reason: `must be one of ${Array.from(ALLOWED_FAILURE_RESULT_TYPES).join("|")}`,
    } satisfies AgentsErrorBody);
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const { reasons, totalBreakages } = await loadFailureReasons(
      prisma,
      dayWindow,
      agent,
      resultType,
    );

    request.log.info(
      {
        route: "/api/agents/failure-reasons",
        agent,
        days,
        resultType,
        totalBreakages,
        categoriesEmitted: reasons.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return {
      reasons,
      meta: {
        agent,
        days,
        // Backward-compat field name; reflects the requested result-type count.
        total_failures: totalBreakages,
        result_type: resultType,
        // FE renders an approximate-classification badge on this flag.
        classification_method: "keyword_approximate",
      },
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/failure-reasons", error);
  }
}

function parseDaysParam(raw: string | undefined): AgentsWindowDays | null {
  // Days is required for all 5 agent endpoints (no fallback) — empty value rejected.
  if (raw === undefined || raw === "") {
    return null;
  }
  // Reject non-integer literals before parseInt swallows trailing fragments
  // (e.g., "7.5" → 7). Strict allowlist enforcement requires exact-match input.
  if (!/^-?\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || !ALLOWED_DAYS_SET.has(parsed)) {
    return null;
  }
  // Type-narrow back to literal union — allowlist guarantees the cast is safe.
  return parsed as AgentsWindowDays;
}

// buildAgentMembershipFilter now lives in the shared `agents/registry.js` module
// (co-located with loadAgentRegistry) as the canonical-membership gate SoT — see
// its doc there. Re-exported (of the imported local binding) from this route
// module so the LIVE import surface consumed by
// test/agents.membership-filter.unit.test.ts (imports it from routes/agents.js)
// stays resolvable after the relocation.
export { buildAgentMembershipFilter };

function failWithDb(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  error: unknown,
): AgentsErrorBody {
  return respondDbFailure(request, reply, route, error, "agents query failed");
}

function invalidDays(): AgentsErrorBody {
  return { error: "invalid_days", allowed: ALLOWED_DAYS };
}

// Integer-range parser for /summary, /latency, /failure-reasons. Empty value
// → fallback; non-integer or out-of-range → null (caller emits HTTP 400).
function parseRangeIntParam(
  raw: string | undefined,
  min: number,
  max: number,
  fallback: number,
): number | null {
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function parseSummaryOrderParam(raw: string | undefined): AgentSummarySortKey | null {
  if (raw === undefined || raw === "") {
    return "runs";
  }
  if (!ALLOWED_SUMMARY_SORTS.has(raw as AgentSummarySortKey)) {
    return null;
  }
  return raw as AgentSummarySortKey;
}

function parseAgentParam(raw: string | undefined): string | null {
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  if (raw.length > AGENT_PARAM_MAX_LENGTH) {
    return null;
  }
  return raw;
}

// /failure-reasons `result` param. Empty/absent → default 'fail'
// (backward-compat); out-of-allowlist → null (caller emits HTTP 400).
function parseResultTypeParam(raw: string | undefined): AgentFailureReasonResultType | null {
  if (raw === undefined || raw === "") {
    return FAILURE_REASONS_RESULT_DEFAULT;
  }
  if (!ALLOWED_FAILURE_RESULT_TYPES.has(raw as AgentFailureReasonResultType)) {
    return null;
  }
  return raw as AgentFailureReasonResultType;
}

function invalidRangeParam(name: string, min: number, max: number): AgentsErrorBody {
  return { error: "invalid_param", param: name, reason: `must be integer in [${min}, ${max}]` };
}

// DELETE /api/agents/:name — writable DEV-agent DELETE via the agent_lifecycle
// CLI. The CLI owns the registry-mutation lock (single owner); this route only
// invokes it and maps the named exit codes to HTTP states.

async function handleDeleteAgent(
  request: FastifyRequest<{ Params: { name: string }; Body: unknown }>,
  reply: FastifyReply,
): Promise<DeleteAgentResponse | AgentMutationErrorBody | AgentMutationInternalBody> {
  const start = Date.now();

  const validation = validateDeleteRequest(request.params.name, request.body);
  if (validation.kind === "error") {
    return reply.code(400).send(validation.body);
  }

  // The audited route key carries no numeric target_id (:name), so the agent identity
  // reaches monitor.audit_log only through the curated carrier.
  (request as FastifyRequest & AuditChangeCarrier).auditChange = {
    agent: validation.name,
    mode: validation.kind,
  };

  if (validation.kind === "preview") {
    return runDeletePreview(request, reply, validation.name, start);
  }
  return runDeleteCommit(request, reply, validation.name, validation.confirm, start);
}

async function runDeletePreview(
  request: FastifyRequest,
  reply: FastifyReply,
  name: string,
  start: number,
): Promise<DeleteAgentPreviewResult | AgentMutationInternalBody> {
  const cli = await runCli(buildDeletePreviewArgv(name), { timeoutMs: PREVIEW_TIMEOUT_MS });
  const logBase = {
    route: "DELETE /api/agents/:name",
    mode: "preview",
    name,
    code: cli.code,
    durationMs: Date.now() - start,
  };

  if (cli.code !== CLI_EXIT_OK) {
    // The dry-run is a pure read — any non-zero exit is an infra/usage bug
    // (a policy refusal still returns exit 0 with REFUSED in stdout).
    request.log.error({ ...logBase, stderr: truncateCli(cli.stderr) }, "agent-delete preview failed");
    reply.code(500);
    return { error: "internal", reason: `delete preview failed: ${truncateCli(cli.stderr)}` };
  }

  const parsed = parseDeleteDryRun(cli.stdout);
  if (parsed === null) {
    request.log.error({ ...logBase, stdout: truncateCli(cli.stdout) }, "agent-delete preview unparseable");
    reply.code(500);
    return { error: "internal", reason: "delete dry-run output was not parseable" };
  }

  request.log.info({ ...logBase, allowed: parsed.allowed }, "agent-delete preview complete");
  return parsed;
}

async function runDeleteCommit(
  request: FastifyRequest,
  reply: FastifyReply,
  name: string,
  confirm: string,
  start: number,
): Promise<DeleteAgentCommitResult | AgentMutationInternalBody> {
  // No route-level lock: the CLI's `run_delete` is the single owner of the
  // registry-mutation lock (flock, kernel-released on process exit — crash-safe).
  // A concurrent mutation surfaces as CLI EXIT_HALT → mapped to 409 `refused`.
  const cli = await runCli(buildDeleteCommitArgv(name, confirm), { timeoutMs: COMMIT_TIMEOUT_MS });
  return mapDeleteExit(request, reply, name, cli, start);
}

// exit-code → state mapper. Exit 4 is CONFLATED (block-list / fail-closed /
// policy / unconfirmed) → all map to `refused` with the CLI HALT reason.
function mapDeleteExit(
  request: FastifyRequest,
  reply: FastifyReply,
  name: string,
  cli: CliInvocation,
  start: number,
): DeleteAgentCommitResult | AgentMutationInternalBody {
  const logBase = {
    route: "DELETE /api/agents/:name",
    mode: "commit",
    name,
    code: cli.code,
    durationMs: Date.now() - start,
  };

  if (cli.code === CLI_EXIT_OK) {
    // The CLI rewrote agent-registry.json — evict the in-process singleton so the
    // next /summary (and every membership gate) excludes the deleted agent without
    // a server restart. mtime revalidation would also catch it, but explicit
    // eviction closes the same-millisecond-rewrite window.
    invalidateAgentRegistryCache();
    request.log.info(logBase, "agent-delete committed");
    return {
      result: "deleted",
      name,
      summary: cli.stdout.trim(),
      skill_to_run: RECONCILE_SKILL,
    };
  }

  if (cli.code === CLI_EXIT_HALT) {
    // Safety-gate refusal — block-list / fail-closed / policy / unconfirmed.
    // Zero writes. 409 (conflict with policy). Reason surfaced verbatim.
    request.log.warn({ ...logBase, stderr: truncateCli(cli.stderr) }, "agent-delete refused");
    reply.code(409);
    return { result: "refused", name, reasons: splitReasons(cli.stderr) };
  }

  if (cli.code === CLI_EXIT_TX_FAILED) {
    // A cleanup step failed, transaction rolled back cleanly — store left intact. 500.
    request.log.error({ ...logBase, stderr: truncateCli(cli.stderr) }, "agent-delete rolled back");
    reply.code(500);
    return { result: "rolled_back", name, detail: truncateCli(cli.stderr) };
  }

  if (cli.code === CLI_EXIT_ROLLBACK_FAILED) {
    // Rollback itself failed — recovery marker written; hand off to orphan-scan.
    request.log.error({ ...logBase, stderr: truncateCli(cli.stderr) }, "agent-delete recovery needed");
    reply.code(500);
    return {
      result: "recovery_needed",
      name,
      recovery_marker_path: parseRecoveryMarker(cli.stderr),
      remediation: RECONCILE_HINT,
      detail: truncateCli(cli.stderr),
    };
  }

  // exit 2 (USAGE) post-validation = a server-side argv bug; -1 = spawn error.
  // Both are 500 internal (the validation gate already rejected bad client input).
  request.log.error(
    { ...logBase, stderr: truncateCli(cli.stderr) },
    cli.code === CLI_EXIT_USAGE
      ? "agent-delete USAGE exit — argv-composition bug"
      : "agent-delete infra error (spawn/unknown exit)",
  );
  reply.code(500);
  return {
    error: "internal",
    reason: `agent_lifecycle exited ${cli.code}: ${truncateCli(cli.stderr)}`,
  };
}
