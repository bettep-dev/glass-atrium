// Agents API: read-only endpoints feeding the agent-performance detail screen
// over core.outcomes + core.agent_events. All queries via $queryRaw template-tag
// (Prisma parameter binding → no injection). Result/task_type columns are cast
// ::text so IN-list literals skip server-side enum binding (query stays portable).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Prisma } from "../../generated/prisma/client.js";
import {
  buildAgentMembershipFilter,
  invalidateAgentRegistryCache,
  loadAgentRegistry,
  loadCanonicalAgentKeys,
} from "../agents/registry.js";
import { loadAgentCircuitBreakerSnapshot } from "../agents/circuit-breaker.js";
import { bigintToNumber, decimalToNumber, formatDateOnly } from "../agents/db-values.js";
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
import { getPrisma } from "../db.js";
import type { AuditChangeCarrier } from "../middleware/audit-log.js";
import { respondDbFailure } from "../db-failure.js";
import { buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { getMonitorPort } from "../monitor-port.js";
import { buildDayWindow, buildWindowFilter, computeBucketTzToday } from "../timezone.js";
import type {
  AgentMutationErrorBody,
  AgentMutationInternalBody,
  DeleteAgentCommitResult,
  DeleteAgentPreviewResult,
  DeleteAgentResponse,
} from "../types/agents.js";
import type {
  AgentBudgetOverageRow,
  AgentBudgetOveragesResponse,
  AgentFailurePatternsResponse,
  AgentFailureReasonCategory,
  AgentFailureReasonResultType,
  AgentFailureReasonRow,
  AgentFailureReasonsResponse,
  AgentLatencyItem,
  AgentLatencyResponse,
  AgentLifecycleStatsResponse,
  AgentLifecycleStatsRow,
  AgentReviewFlagByAgentResponse,
  AgentReviewFlagTimeseriesResponse,
  AgentRevisionDistributionResponse,
  AgentsErrorBody,
  AgentsWindowDays,
  AgentSuccessRateResponse,
  AgentSummaryItem,
  AgentSummaryResponse,
  AgentSummarySortKey,
  AgentSummaryStatus,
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

// Status-bucket cutoffs in ms.
const STATUS_ACTIVE_MS = 24 * 3_600_000; // 24h
const STATUS_IDLE_MS = 7 * 24 * 3_600_000; // 7d

// Keyword-classification table — first-match-wins by array order, so most-specific
// failure modes come first (a hint with both "context" and "timeout" → context_overflow).
// Unmatched → implicit 'other'. Hard-coded because the keyword catalog IS the policy.
const FAILURE_KEYWORDS: ReadonlyArray<{
  category: Exclude<AgentFailureReasonCategory, "other">;
  keywords: ReadonlyArray<string>;
}> = [
  { category: "context_overflow", keywords: ["context", "token limit", "초과", "context window"] },
  { category: "rate_limit", keywords: ["rate limit", "429", "quota"] },
  { category: "api_timeout", keywords: ["timeout", "타임아웃", "504", "deadline exceeded"] },
  { category: "parse_error", keywords: ["parse", "json", "구문", "syntax"] },
  { category: "tool_failure", keywords: ["tool", "mcp", "exec", "execfile"] },
];

// DB row shapes

interface LifecycleStatsDbRow {
  agent_type: string;
  start_count: bigint;
  stop_count: bigint;
  completed_count: bigint;
  avg_duration_sec: Prisma.Decimal | null;
  p95_duration_sec: Prisma.Decimal | null;
  max_duration_sec: Prisma.Decimal | null;
}

// /budget-overages: per-agent_type tool_use-budget crossing rollup over the
// raw-SQL core.budget_overages table (outside schema.prisma). max_crossed_pct is
// already an integer column; COUNT casts to bigint.
interface BudgetOverageDbRow {
  agent_type: string;
  overage_count: bigint;
  max_crossed_pct: number;
  latest_ts: Date;
}

// /summary: per-agent runs / success / last_run_at / last_result.
// denom_count = done+dwc+blocked+fail (matrix semantics — needs_context excluded).
interface SummaryOutcomeDbRow {
  agent: string;
  runs: bigint;
  success_count: bigint;
  denom_count: bigint;
  needs_context_count: bigint;
  last_run_at: Date;
  last_result: string;
}

// /summary: per-agent_type p95_ms via Start↔Stop pairing on agent_events.
interface SummaryLatencyDbRow {
  agent_type: string;
  p95_ms: Prisma.Decimal | null;
}

// Per-agent_type SubagentStart count — spawn frequency, distinct from the
// outcomes-derived `runs` (spawn vs outcome emit).
interface SummaryInvocationsDbRow {
  agent_type: string;
  invocations: bigint;
}

// /latency: per-agent_type P50/P95/P99 via Start↔Stop pairing.
interface LatencyDbRow {
  agent_type: string;
  p50_ms: Prisma.Decimal | null;
  p95_ms: Prisma.Decimal | null;
  p99_ms: Prisma.Decimal | null;
}

// /failure-reasons: per-breakage classification signals. concerns[] + summary
// carry the populated cause text (directive_hint is near-always NULL on breakage
// rows — classifying on it alone left the breakdown 100% 'other'). Pulled raw
// (one row per breakage) because the keyword table is JS-side.
interface FailureReasonDbRow {
  directive_hint: string | null;
  concerns: string[] | null;
  summary: string;
}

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
    // NULL agent_type rows (sidecar recovery miss) can't map to a summary row →
    // excluded. Grouped per agent_type so the FE keys the badge by agent_id
    // (agent_type == agent_id == agent_name in the current convention).
    const rows = await prisma.$queryRaw<BudgetOverageDbRow[]>`
      SELECT
        agent_type,
        COUNT(*)::bigint    AS overage_count,
        MAX(crossed_pct)    AS max_crossed_pct,
        MAX(ts)             AS latest_ts
      FROM core.budget_overages
      WHERE ${buildWindowFilter(Prisma.sql`ts`, dayWindow)}
        AND agent_type IS NOT NULL
      GROUP BY agent_type
      ORDER BY overage_count DESC
    `;

    const payload: AgentBudgetOveragesResponse = {
      rows: rows.map(mapBudgetOverageRow),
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

function mapBudgetOverageRow(row: BudgetOverageDbRow): AgentBudgetOverageRow {
  return {
    agent_type: row.agent_type,
    overage_count: bigintToNumber(row.overage_count),
    max_crossed_pct: Number(row.max_crossed_pct),
    latest_ts: row.latest_ts.toISOString(),
  };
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
    // CTE strategy:
    //   per_agent_id: pair MIN(Start) ↔ MAX(Stop) per agent_id, keeping rows that
    //                 have both events (HAVING). Orphan starts (no matching Stop)
    //                 are excluded from duration math but counted in start_count.
    //   per_type: aggregate Start/Stop/completed counts per agent_type independently
    //             of the pairing CTE, so orphan starts still increment start_count.
    //   Final SELECT joins the two for per-agent_type roll-up.
    // PERCENTILE_CONT(0.95) returns double precision; cast to numeric for the
    // shared decimalToNumber helper.
    // Canonical-membership gate (registry SoT) — applied to BOTH source CTEs that
    // read raw core.agent_events (per_agent_id feeds the duration percentiles,
    // per_type_counts feeds start_count/stop_count) so start_count cannot diverge
    // from the duration stats. The derived per_type_durations inherits the gate
    // (reads FROM per_agent_id) and the final `LEFT JOIN per_type_durations d ON
    // d.agent_type = c.agent_type` stays ungated (a safe roll-up — a predicate in
    // that ON clause is not needed). columnRef = agent_type; fail-opens on an
    // empty registry.
    const agentMembershipFilter = buildAgentMembershipFilter(
      await loadCanonicalAgentKeys(),
      Prisma.sql`agent_type`,
    );
    const rows = await prisma.$queryRaw<LifecycleStatsDbRow[]>`
      WITH per_agent_id AS (
        SELECT
          agent_type,
          agent_id,
          EXTRACT(EPOCH FROM (
            MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop')
            - MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart')
          )) AS duration_sec
        FROM core.agent_events
        WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
          ${agentMembershipFilter}
        GROUP BY agent_type, agent_id
        HAVING
          MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart') IS NOT NULL
          AND MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop') IS NOT NULL
      ),
      per_type_counts AS (
        SELECT
          agent_type,
          COUNT(*) FILTER (WHERE event_name = 'SubagentStart')::bigint AS start_count,
          COUNT(*) FILTER (WHERE event_name = 'SubagentStop')::bigint  AS stop_count
        FROM core.agent_events
        WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
          ${agentMembershipFilter}
        GROUP BY agent_type
      ),
      per_type_durations AS (
        SELECT
          agent_type,
          COUNT(*)::bigint                                                       AS completed_count,
          AVG(duration_sec)::numeric(12,3)                                       AS avg_duration_sec,
          PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_sec)::numeric(12,3) AS p95_duration_sec,
          MAX(duration_sec)::numeric(12,3)                                       AS max_duration_sec
        FROM per_agent_id
        WHERE duration_sec IS NOT NULL AND duration_sec >= 0
        GROUP BY agent_type
      )
      SELECT
        c.agent_type,
        c.start_count,
        c.stop_count,
        COALESCE(d.completed_count, 0)::bigint AS completed_count,
        d.avg_duration_sec,
        d.p95_duration_sec,
        d.max_duration_sec
      FROM per_type_counts c
      LEFT JOIN per_type_durations d ON d.agent_type = c.agent_type
      ORDER BY c.start_count DESC, c.agent_type ASC
    `;

    const mapped: AgentLifecycleStatsRow[] = rows.map((row) => ({
      agent_type: row.agent_type,
      start_count: bigintToNumber(row.start_count),
      stop_count: bigintToNumber(row.stop_count),
      completed_count: bigintToNumber(row.completed_count),
      avg_duration_sec:
        row.avg_duration_sec === null ? null : decimalToNumber(row.avg_duration_sec),
      p95_duration_sec:
        row.p95_duration_sec === null ? null : decimalToNumber(row.p95_duration_sec),
      max_duration_sec:
        row.max_duration_sec === null ? null : decimalToNumber(row.max_duration_sec),
    }));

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
    // 4-way parallel (independent fetches) — outcomes-side aggregates +
    // agent_events latency + agent_events invocation count + registry.
    // The outcome side drives the agent set (agent NAME column); latency +
    // invocations join by agent_type back to that name (existing lifecycle-stats
    // convention). DISTINCT ON yields the latest outcome per agent for
    // last_result/last_run_at. Registry maps agent name → compatibility metadata;
    // a missing/corrupt registry yields an empty Map → all agents get
    // compatibility = null (backwards-compat).
    const [outcomeRows, latencyRows, invocationsRows, registryEntries] = await Promise.all([
      prisma.$queryRaw<SummaryOutcomeDbRow[]>`
        WITH last_per_agent AS (
          SELECT DISTINCT ON (agent)
            agent,
            record_ts AS last_run_at,
            result::text AS last_result
          FROM core.outcomes
          WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
          ORDER BY agent, record_ts DESC
        ),
        rollup AS (
          SELECT
            agent,
            COUNT(*)::bigint                                              AS runs,
            COUNT(*) FILTER (
              WHERE result::text IN ('done', 'done_with_concerns')
            )::bigint                                                     AS success_count,
            COUNT(*) FILTER (
              WHERE result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
            )::bigint                                                     AS denom_count,
            COUNT(*) FILTER (
              WHERE result::text = 'needs_context'
            )::bigint                                                     AS needs_context_count
          FROM core.outcomes
          WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
          GROUP BY agent
        )
        SELECT
          r.agent,
          r.runs,
          r.success_count,
          r.denom_count,
          r.needs_context_count,
          l.last_run_at,
          l.last_result
        FROM rollup r
        JOIN last_per_agent l ON l.agent = r.agent
      `,
      prisma.$queryRaw<SummaryLatencyDbRow[]>`
        WITH paired AS (
          SELECT
            agent_type,
            EXTRACT(EPOCH FROM (
              MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop')
              - MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart')
            )) * 1000.0 AS duration_ms
          FROM core.agent_events
          WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
          GROUP BY agent_type, agent_id
          HAVING
            MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart') IS NOT NULL
            AND MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop') IS NOT NULL
        )
        SELECT
          agent_type,
          PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p95_ms
        FROM paired
        WHERE duration_ms IS NOT NULL AND duration_ms >= 0
        GROUP BY agent_type
      `,
      // SubagentStart count = spawn frequency — a signal distinct from the
      // outcomes-derived `runs` (outcome emit frequency). Feeds low-utilization
      // agent triage. Index: agent_events_type_ts_idx (agent_type, event_ts).
      // Orphan Stops excluded (Start only) — matches the invocation-count definition.
      prisma.$queryRaw<SummaryInvocationsDbRow[]>`
        SELECT
          agent_type,
          COUNT(*)::bigint AS invocations
        FROM core.agent_events
        WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
          AND event_name = 'SubagentStart'
        GROUP BY agent_type
      `,
      loadAgentRegistry(),
    ]);

    // Looked up FORWARD from registry names — the on-disk key is a lossy
    // transform of the agent name, so a listing cannot be reversed into names.
    const circuitBreaker = await loadAgentCircuitBreakerSnapshot(
      Array.from(registryEntries.keys()),
    );

    // Index latency by agent_type (matches outcomes.agent semantically — both
    // hold the agent NAME string).
    const p95ByAgent = new Map<string, number | null>();
    for (const row of latencyRows) {
      p95ByAgent.set(
        row.agent_type,
        row.p95_ms === null ? null : Math.round(decimalToNumber(row.p95_ms)),
      );
    }

    // agent_type → SubagentStart count lookup.
    // Map miss = outcomes-only agent (e.g., orchestrator emits outcomes but
    // is not a SubagentStart target) → null per type contract (informational).
    const invocationsByAgent = buildInvocationsMap(invocationsRows);

    const now = Date.now();
    const items: AgentSummaryItem[] = outcomeRows.map((row) => ({
      ...rowToSummaryItem(row, {
        now,
        p95ByAgent,
        invocationsByAgent,
        compatibility: registryEntries.get(row.agent)?.compatibility ?? null,
        description: registryEntries.get(row.agent)?.description ?? null,
        dualPhase: registryEntries.get(row.agent)?.dual_phase ?? false,
        origin: registryEntries.get(row.agent)?.origin ?? null,
      }),
      circuit_breaker: circuitBreaker.states.get(row.agent) ?? null,
    }));

    // Canonical-membership filter — show only Atrium-system agents (registry SoT).
    // Applied BEFORE sort+slice so LIMIT operates on canonical rows. Fail-soft:
    // an empty registry (read/parse failure) skips the predicate (fail-open).
    const canonicalItems =
      registryEntries.size === 0
        ? items
        : items.filter((item) => registryEntries.has(item.agent_name));

    // Sort + limit per `order` allowlist. Tiebreaker on agent_name keeps output
    // deterministic across pagination (FE depends on stable order for diff highlighting).
    const sorted = sortSummaryItems(canonicalItems, order);
    const limited = sorted.slice(0, limit);

    const periodEnd = formatDateOnly(new Date(now));
    const periodStart = formatDateOnly(new Date(now - days * 86_400_000));

    request.log.info(
      {
        route: "/api/agents/summary",
        days,
        order,
        limit,
        totalAgents: canonicalItems.length,
        returned: limited.length,
        durationMs: Date.now() - start,
      },
      "agents query complete",
    );
    return {
      agents: limited,
      meta: {
        days,
        total_agents: canonicalItems.length,
        period_start: periodStart,
        period_end: periodEnd,
        // honesty flag — cost attribution is unavailable (see handler note above).
        cost_attribution: "unavailable",
        circuit_breaker: circuitBreaker.summary,
      },
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/agents/summary", error);
  }
}

function classifySummaryStatus(
  lastRunAtMs: number,
  lastResult: string,
  nowMs: number,
): AgentSummaryStatus {
  const ageMs = nowMs - lastRunAtMs;
  // status semantics: 24h → active, 24h-7d → idle, > 7d → inactive,
  // most-recent fail → error overrides above.
  if (lastResult === "fail") {
    return "error";
  }
  if (ageMs <= STATUS_ACTIVE_MS) {
    return "active";
  }
  if (ageMs <= STATUS_IDLE_MS) {
    return "idle";
  }
  return "inactive";
}

// Test-visible — invocation count lookup builder.
// Map miss = outcomes-only agent (orchestrator etc.) → caller emits null.
export function buildInvocationsMap(
  rows: ReadonlyArray<SummaryInvocationsDbRow>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(row.agent_type, bigintToNumber(row.invocations));
  }
  return map;
}

// Per-row projection — context bag avoids 6-param signature. Test-visible export.
interface SummaryItemContext {
  now: number;
  p95ByAgent: ReadonlyMap<string, number | null>;
  invocationsByAgent: ReadonlyMap<string, number>;
  compatibility: string | null;
  description: string | null;
  dualPhase: boolean;
  origin: string | null;
}

export function rowToSummaryItem(
  row: SummaryOutcomeDbRow,
  ctx: SummaryItemContext,
): Omit<AgentSummaryItem, "circuit_breaker"> {
  const runs = bigintToNumber(row.runs);
  const successCount = bigintToNumber(row.success_count);
  const denomCount = bigintToNumber(row.denom_count);
  // Matrix semantics — success/(done+dwc+blocked+fail); needs_context excluded
  // from the denominator and surfaced as its own count.
  const successPct = denomCount === 0 ? 0 : (successCount / denomCount) * 100;
  // p95 lookup — null when agent has no Start/Stop pair in window.
  const p95 = ctx.p95ByAgent.has(row.agent) ? (ctx.p95ByAgent.get(row.agent) ?? null) : null;
  // invocations — Map miss = null (outcomes-only agent · informational).
  const invocations = ctx.invocationsByAgent.has(row.agent)
    ? (ctx.invocationsByAgent.get(row.agent) ?? null)
    : null;
  return {
    // agent_id == agent_name in current cycle (outcomes uses NAME column).
    // Schema migration with stable id will widen this contract.
    agent_id: row.agent,
    agent_name: row.agent,
    runs,
    // Round to 2 dp for stable JSON output.
    success_pct: Math.round(successPct * 100) / 100,
    needs_context_count: bigintToNumber(row.needs_context_count),
    // cost attribution unavailable — always null (see handleSummary note).
    cost: null,
    p95_ms: p95,
    status: classifySummaryStatus(row.last_run_at.getTime(), row.last_result, ctx.now),
    last_run_at: row.last_run_at.toISOString(),
    compatibility: ctx.compatibility,
    description: ctx.description,
    dual_phase: ctx.dualPhase,
    origin: ctx.origin,
    invocations,
    invocations_30d: invocations,
  };
}

function sortSummaryItems(
  items: ReadonlyArray<AgentSummaryItem>,
  order: AgentSummarySortKey,
): AgentSummaryItem[] {
  // Sort key allowlist: order is one of {name, runs, success, p95}. Ascending
  // localeCompare for name; descending for runs/success (higher = more
  // interesting); ascending for p95 (lower = faster). Null p95 sinks regardless.
  const copy = [...items];
  switch (order) {
    case "name":
      copy.sort((a, b) => a.agent_name.localeCompare(b.agent_name));
      break;
    case "runs":
      copy.sort((a, b) => b.runs - a.runs || a.agent_name.localeCompare(b.agent_name));
      break;
    case "success":
      copy.sort(
        (a, b) => b.success_pct - a.success_pct || a.agent_name.localeCompare(b.agent_name),
      );
      break;
    case "p95":
      copy.sort((a, b) => {
        const aP = a.p95_ms;
        const bP = b.p95_ms;
        if (aP === null && bP === null) return a.agent_name.localeCompare(b.agent_name);
        if (aP === null) return 1; // nulls sink
        if (bP === null) return -1;
        return aP - bP || a.agent_name.localeCompare(b.agent_name);
      });
      break;
  }
  return copy;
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
    // Canonical-membership gate (registry SoT) — filter raw core.agent_events by
    // agent_type BEFORE the Start↔Stop pairing so non-registry spawn noise
    // (general-purpose, Explore, plugin agents, sentinels) cannot skew the
    // percentile buckets. Single gate point — the outer SELECT ... FROM paired
    // needs no predicate. columnRef = agent_type; fail-opens on an empty registry.
    const agentMembershipFilter = buildAgentMembershipFilter(
      await loadCanonicalAgentKeys(),
      Prisma.sql`agent_type`,
    );
    // Pairing CTE same as lifecycle-stats — but now compute three percentiles
    // in one pass. duration_ms is float (epoch * 1000); cast to numeric so the
    // shared decimalToNumber helper applies without precision loss.
    const rows = await prisma.$queryRaw<LatencyDbRow[]>`
      WITH paired AS (
        SELECT
          agent_type,
          EXTRACT(EPOCH FROM (
            MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop')
            - MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart')
          )) * 1000.0 AS duration_ms
        FROM core.agent_events
        WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
          ${agentMembershipFilter}
        GROUP BY agent_type, agent_id
        HAVING
          MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart') IS NOT NULL
          AND MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop') IS NOT NULL
      )
      SELECT
        agent_type,
        PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p50_ms,
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p95_ms,
        PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p99_ms
      FROM paired
      WHERE duration_ms IS NOT NULL AND duration_ms >= 0
      GROUP BY agent_type
      ORDER BY agent_type ASC
    `;

    const items: AgentLatencyItem[] = rows.map((row) => ({
      // agent_id == agent_name (same convention as /summary).
      agent_id: row.agent_type,
      agent_name: row.agent_type,
      // when pairing absent, percentile_cont returns NULL; emit null rather than
      // substituting a default (default-value injection is banned).
      p50_ms: row.p50_ms === null ? null : Math.round(decimalToNumber(row.p50_ms)),
      p95_ms: row.p95_ms === null ? null : Math.round(decimalToNumber(row.p95_ms)),
      p99_ms: row.p99_ms === null ? null : Math.round(decimalToNumber(row.p99_ms)),
    }));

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
    // Canonical-membership gate (registry SoT) — a non-registry `agent` query
    // param yields an empty breakdown, so the cause analysis is registry-only.
    // columnRef = default `agent`; fail-opens on an empty registry.
    const agentMembershipFilter = buildAgentMembershipFilter(
      await loadCanonicalAgentKeys(),
    );
    // Pull the classification-signal columns — classification is JS-side because
    // the keyword catalog lives there. result filter is parameterized to the
    // allowlist-validated resultType (fail | blocked) — Prisma binds it as a
    // value, so no result literal is interpolated into the SQL text.
    const rows = await prisma.$queryRaw<FailureReasonDbRow[]>`
      SELECT directive_hint, concerns, summary
      FROM core.outcomes
      WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
        AND result::text = ${resultType}
        AND agent = ${agent}
        ${agentMembershipFilter}
    `;

    // Breakage count for the requested result-type — denominator for pct.
    const totalBreakages = rows.length;
    // Bucket counts initialized to 0; classified rows increment one bucket.
    // Rows with no signal in any source column go to 'other'.
    const counts = new Map<AgentFailureReasonCategory, number>();
    for (const row of rows) {
      const category = classifyFailureReason(buildFailureReasonHaystack(row));
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }

    // emit only categories with count > 0; pct sums to 100.
    // Stable ordering: deterministic by keyword-table order, then 'other'.
    const allCategories: ReadonlyArray<AgentFailureReasonCategory> = [
      ...FAILURE_KEYWORDS.map((k) => k.category),
      "other",
    ];
    const reasons: AgentFailureReasonRow[] = [];
    for (const category of allCategories) {
      const count = counts.get(category) ?? 0;
      if (count === 0) continue;
      // Round to 1 dp; final row absorbs rounding drift so sum = 100 exactly.
      const pctRaw = totalBreakages === 0 ? 0 : (count / totalBreakages) * 100;
      reasons.push({ category, count, pct: Math.round(pctRaw * 10) / 10 });
    }
    rebalancePctSum(reasons);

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

// Concatenated cause text per breakage row — concerns[] first (most specific),
// then summary, then directive_hint (legacy, near-always NULL).
function buildFailureReasonHaystack(row: FailureReasonDbRow): string {
  return [...(row.concerns ?? []), row.summary, row.directive_hint ?? ""]
    .join(" ")
    .trim();
}

function classifyFailureReason(signalText: string | null): AgentFailureReasonCategory {
  // No signal to classify against → bucket as 'other'.
  if (signalText === null || signalText.length === 0) {
    return "other";
  }
  const haystack = signalText.toLowerCase();
  for (const entry of FAILURE_KEYWORDS) {
    for (const keyword of entry.keywords) {
      if (haystack.includes(keyword)) {
        return entry.category;
      }
    }
  }
  return "other";
}

function rebalancePctSum(reasons: AgentFailureReasonRow[]): void {
  // After per-row Math.round to 1 dp, the sum can drift by ±0.1 across rows.
  // Absorb the drift in the LAST row so the `pct sum = 100` invariant holds
  // exactly. Mutates in place.
  if (reasons.length === 0) return;
  const total = reasons.reduce((acc, r) => acc + r.pct, 0);
  const drift = Math.round((100 - total) * 10) / 10;
  if (drift === 0) return;
  const last = reasons[reasons.length - 1];
  if (last !== undefined) {
    last.pct = Math.round((last.pct + drift) * 10) / 10;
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
