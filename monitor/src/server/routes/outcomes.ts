// Outcomes API — query endpoints for the Outcome explorer detail screen + two close mutations (PATCH /:id/close single · PATCH /close-by-cid set) (Prisma 7 driver-adapter, raw SQL only via the $queryRaw template tag · single table, no joins).
// WHERE collects a Prisma.Sql fragment per active filter → Prisma.join — no string concatenation, every user value crosses the parameter-binding boundary (blocks SQL injection).
// Performance note: a `q` keyword /search without agent/task_type/review_flag is a seq scan (no full-text index on summary/lesson) — fine at ~4K rows, pg_trgm/GIN recommended past 50K.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { loadCanonicalAgentKeys } from "../agents/registry.js";
import { getPrisma } from "../db.js";
import { getMonitorPort } from "../monitor-port.js";
import { loadAttributionDaily } from "../outcomes/attribution-daily.js";
import { closeOutcome, closeOutcomesByCid } from "../outcomes/close.js";
import { buildCrossAnalysisScope, loadCrossAnalysis } from "../outcomes/cross-analysis.js";
import { loadDetail } from "../outcomes/detail.js";
import {
  CHANNEL_ELIGIBILITY_DAILY_FLOOR,
  CHANNEL_ELIGIBILITY_RECENCY_DAYS,
  CHANNEL_SILENCE_HOURS,
  loadChannelLiveness,
} from "../outcomes/channel-liveness.js";
import { buildWhereClause, type ParsedFilters } from "../outcomes/filters.js";
import { loadHeatmap } from "../outcomes/heatmap.js";
import { ALLOWED_CONFIDENCES, ALLOWED_RESULTS, ALLOWED_TASK_TYPES } from "../outcomes/literals.js";
import { getSortFragment, loadSearch } from "../outcomes/search.js";
import { buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { respondDbFailure } from "../db-failure.js";
import { parseIdParam, parseOffsetParam } from "../route-params.js";
import { DAY_BUCKET_TIMEZONE } from "../timezone.js";
import type {
  AttributionDailyResponse,
  AttributionDailyWindowDays,
  ChannelLivenessResponse,
  ChannelLivenessWindowDays,
  OutcomeConfidenceLiteral,
  OutcomeCrossAnalysisFilterEcho,
  OutcomeCloseByCidResponse,
  OutcomeCloseResponse,
  OutcomeCrossAnalysisResponse,
  OutcomeDetailResponse,
  OutcomeHeatmapResponse,
  OutcomeHeatmapResultFilter,
  OutcomeResultLiteral,
  OutcomeSearchFilterEcho,
  OutcomeSearchResponse,
  OutcomeSortToken,
  OutcomesErrorBody,
  OutcomesWindowDays,
  OutcomeTaskType,
} from "../types/outcomes.js";

// allowlists

// fixed allowlist — blocks arbitrary INTERVAL injection through the query parameter · 'all' is a sentinel (the day-window clause becomes Prisma.empty, no filter).
const ALLOWED_DAYS_NUMERIC: ReadonlySet<number> = new Set<number>([7, 30, 90]);

const PRIOR_WINDOW_INVALID: OutcomesErrorBody = { error: "invalid_param", param: "prior_window", allowed: [7, 30, 90] };

const CLOSE_ROUTE = "/api/outcomes/:id/close";
const CLOSE_BY_CID_ROUTE = "/api/outcomes/close-by-cid";

// Sort token allowlist: column + direction baked into a single literal so a
// substring match cannot synthesize a new token. Maps the validated token to
// the actual SQL fragment via getSortFragment().
const ALLOWED_SORTS: ReadonlySet<OutcomeSortToken> = new Set<OutcomeSortToken>([
  "record_ts:desc",
  "record_ts:asc",
  "revision_count:desc",
]);

// Pagination caps — defensive ceilings.
const SEARCH_LIMIT_MAX = 200;
const SEARCH_LIMIT_DEFAULT = 50;
const Q_MAX_LENGTH = 200; // Truncate longer queries silently per delegation spec.

// /heatmap: integer-range days param (1-90, default 30). Diverges from the
// {7|30|90} allowlist used by /search — the FE renders the DOW×Hour grid for
// arbitrary windows.
const HEATMAP_DAYS_MIN = 1;
const HEATMAP_DAYS_MAX = 90;
const HEATMAP_DAYS_DEFAULT = 30;
const ALLOWED_HEATMAP_RESULTS: ReadonlySet<OutcomeHeatmapResultFilter> = new Set<OutcomeHeatmapResultFilter>(
  ["all", "empty", "failed", "done"],
);

// /attribution-daily: discrete days allowlist {7,30,90} (membership gate, NOT
// the /heatmap 1-90 range gate). Reuses ALLOWED_DAYS_NUMERIC's {7,30,90}
// membership but excludes /search's 'all' sentinel — a daily-series card needs
// a bounded window. Out-of-set → 400. Blocks arbitrary INTERVAL injection.
const ATTRIBUTION_DAILY_DAYS_DEFAULT = 30;

// 7d default (not /attribution-daily's 30d). The recency gate (outcomes/channel-liveness.ts), not the window
// width, is now what stops an old burst from qualifying a channel — so what the window
// still decides is the DISPLAYED peak each channel is read against, and 7d keeps that
// comparison recent enough to mean something.
const CHANNEL_LIVENESS_DAYS_DEFAULT = 7;

// DB row shapes


// query-string types

interface SearchQuerystring {
  days?: string;
  agent?: string;
  task_type?: string;
  result?: string;
  confidence?: string;
  metric_pass?: string;
  review_flag?: string;
  q?: string;
  limit?: string;
  offset?: string;
  sort?: string;
  // Exact-match filter on the raw attribution_source column (e.g.
  // attribution_source=budget-truncation). /search-only per contract.
  attribution_source?: string;
  // Exact-match filter on the delegation correlation id (cid=<id>). /search-only
  // per contract — the recorder hook's same-cid close consumer reads through it.
  cid?: string;
  // O2 forensic toggle — truthy lifts the default registry-membership gate on
  // /search so de-registered / sentinel / noise agents reappear (T7 / AC-2).
  include_all?: string;
  // Attention filter — 'true' narrows to the rows asking for an operator action.
  // /search-only per contract.
  needs_attention?: string;
  // '1'/'true' adds prior_window — the preceding `days` window's count; 400 with days=all.
  prior_window?: string;
}

interface CrossAnalysisQuerystring {
  days?: string;
  agent?: string;
  task_type?: string;
  result?: string;
  confidence?: string;
  metric_pass?: string;
  review_flag?: string;
  q?: string;
  // Mirrors /search's forensic show-all toggle (parseIncludeAll) — lifts the
  // registry-membership default so the cross-tab/by-result/grader distributions
  // (siblings of by_agent_top_10, which stays independently gated regardless of
  // this toggle) can be inspected un-scoped.
  include_all?: string;
  // '1'/'true' adds prior_window — the preceding `days` window; 400 with days=all.
  prior_window?: string;
}

// registration

export async function registerOutcomesRoutes(app: FastifyInstance): Promise<void> {
  // /cross-analysis and /heatmap registered BEFORE /:id so Fastify routes
  // them to the literal handlers, not the :id parameter handler. Route order
  // matters for parametric segments — same-prefix literals must come first.
  app.get("/api/outcomes/search", handleSearch);
  app.get("/api/outcomes/cross-analysis", handleCrossAnalysis);
  app.get("/api/outcomes/heatmap", handleHeatmap);
  app.get("/api/outcomes/attribution-daily", handleAttributionDaily);
  app.get("/api/outcomes/channel-liveness", handleChannelLiveness);
  app.patch("/api/outcomes/close-by-cid", handleCloseByCid);
  app.get("/api/outcomes/:id", handleDetail);
  app.patch<{ Params: { id: string } }>("/api/outcomes/:id/close", { onRequest: buildPageOriginHook(getPageOrigins(getMonitorPort())) }, handleClose);
}

// GET /api/outcomes/search
async function handleSearch(
  request: FastifyRequest<{ Querystring: SearchQuerystring }>,
  reply: FastifyReply,
): Promise<OutcomeSearchResponse | OutcomesErrorBody> {
  const start = Date.now();

  const filtersResult = parseFilters(request.query);
  if (filtersResult.error !== null) {
    return reply.code(400).send(filtersResult.error);
  }
  const filters = filtersResult.filters;
  const hasPriorWindow = parsePriorWindowParam(request.query.prior_window, filters.days);
  if (hasPriorWindow === null) {
    return reply.code(400).send(PRIOR_WINDOW_INVALID);
  }

  const limit = parseLimitParam(request.query.limit);
  if (limit === null) {
    return reply.code(400).send(invalidParam("limit"));
  }
  const offset = parseOffsetParam(request.query.offset);
  if (offset === null) {
    return reply.code(400).send(invalidParam("offset"));
  }
  const sort = parseSortParam(request.query.sort);
  if (sort === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "sort",
      allowed: Array.from(ALLOWED_SORTS),
    } satisfies OutcomesErrorBody);
  }

  // T7 (O2) — default-scope /search to the canonical registry so de-registered /
  // sentinel / one-off-cid noise is hidden from the record-log; a truthy
  // include_all lifts the gate for the forensic all-records view (AC-2). Keys load
  // once and gate BOTH the rows and count queries (consistent total). On an empty
  // registry loadCanonicalAgentKeys() → [] → the predicate is skipped (fail-open).
  // The two cross-analysis callers pass NO scopeAgentKeys, so buildWhereClause
  // stays behavior-unchanged there — the by-agent dimension is gated at its own
  // call site (T6), never inside the shared builder.
  const includeAll = parseIncludeAll(request.query.include_all);
  const scopeAgentKeys = includeAll ? undefined : await loadCanonicalAgentKeys();
  const whereClause = buildWhereClause(filters, { scopeAgentKeys });
  const sortFragment = getSortFragment(sort);

  const prisma = getPrisma();
  try {
    const { rows: mapped, total, priorWindow } = await loadSearch(prisma, {
      filters,
      whereClause,
      sortFragment,
      limit,
      offset,
      hasPriorWindow,
      scopeAgentKeys,
    });

    const filterEcho = toSearchFilterEcho(filters, sort, limit, offset);

    request.log.info(
      {
        route: "/api/outcomes/search",
        days: filters.days,
        rowCount: mapped.length,
        total,
        durationMs: Date.now() - start,
      },
      "outcomes query complete",
    );
    return {
      filter: filterEcho,
      total,
      rows: mapped,
      ...(priorWindow === undefined ? {} : { prior_window: priorWindow }),
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/outcomes/search", error);
  }
}

// GET /api/outcomes/:id
async function handleDetail(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<OutcomeDetailResponse | OutcomesErrorBody> {
  const start = Date.now();
  const idNumeric = parseIdParam(request.params.id);
  if (idNumeric === null) {
    return reply.code(400).send(invalidParam("id"));
  }

  const prisma = getPrisma();
  try {
    const detail = await loadDetail(prisma, idNumeric);
    if (detail === undefined) {
      reply.code(404);
      return { error: "not_found", id: idNumeric };
    }

    request.log.info(
      {
        route: "/api/outcomes/:id",
        id: idNumeric,
        durationMs: Date.now() - start,
      },
      "outcome detail query complete",
    );

    return detail;
  } catch (error) {
    return failWithDb(request, reply, "/api/outcomes/:id", error);
  }
}

// PATCH /api/outcomes/:id/close
// bodyless mutation — no user input besides the path id, so nothing more needs an allowlist.
async function handleClose(
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<OutcomeCloseResponse | OutcomesErrorBody> {
  const start = Date.now();
  const idNumeric = parseIdParam(request.params.id);
  if (idNumeric === null) {
    return reply.code(400).send(invalidParam("id"));
  }

  const prisma = getPrisma();
  try {
    const outcome = await closeOutcome(prisma, idNumeric);
    if (outcome.status === "not_found") {
      reply.code(404);
      return { error: "not_found", id: idNumeric };
    }
    if (outcome.status === "invalid_result") {
      reply.code(400);
      return { error: "invalid_result", id: idNumeric, result: outcome.result };
    }
    request.log.info(
      { route: CLOSE_ROUTE, id: idNumeric, repeat: outcome.isRepeat, durationMs: Date.now() - start },
      outcome.isRepeat ? "outcome already closed" : "outcome closed",
    );
    return {
      id: outcome.id,
      closed: true,
      closed_at: outcome.closedAt.toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, CLOSE_ROUTE, error);
  }
}

// PATCH /api/outcomes/close-by-cid?cid=<cid>
// set-operation sibling of :id/close — closes every open DWC row of the same cid in one UPDATE
// (removes the consumer-side search + per-id loop). Idempotent: a repeat call matches no rows and returns an empty list.
// an unknown cid is an empty list too, not a 404 — "no targets" is a normal result for a set operation.
async function handleCloseByCid(
  request: FastifyRequest<{ Querystring: { cid?: string } }>,
  reply: FastifyReply,
): Promise<OutcomeCloseByCidResponse | OutcomesErrorBody> {
  const start = Date.now();
  const cid = typeof request.query.cid === "string" ? request.query.cid.trim() : "";
  if (cid === "") {
    return reply.code(400).send(invalidParam("cid"));
  }

  const prisma = getPrisma();
  try {
    const closedIds = await closeOutcomesByCid(prisma, cid);
    request.log.info(
      { route: CLOSE_BY_CID_ROUTE, cid, closed: closedIds.length, durationMs: Date.now() - start },
      "outcomes closed by cid",
    );
    return { cid, closed_ids: closedIds };
  } catch (error) {
    return failWithDb(request, reply, CLOSE_BY_CID_ROUTE, error);
  }
}

// GET /api/outcomes/cross-analysis
async function handleCrossAnalysis(
  request: FastifyRequest<{ Querystring: CrossAnalysisQuerystring }>,
  reply: FastifyReply,
): Promise<OutcomeCrossAnalysisResponse | OutcomesErrorBody> {
  const start = Date.now();

  const filtersResult = parseFilters(request.query);
  if (filtersResult.error !== null) {
    return reply.code(400).send(filtersResult.error);
  }
  const filters = filtersResult.filters;
  const hasPriorWindow = parsePriorWindowParam(request.query.prior_window, filters.days);
  if (hasPriorWindow === null) {
    return reply.code(400).send(PRIOR_WINDOW_INVALID);
  }
  const includeAll = parseIncludeAll(request.query.include_all);
  const canonicalKeys = await loadCanonicalAgentKeys();
  const scope = buildCrossAnalysisScope(filters, includeAll, canonicalKeys);

  const prisma = getPrisma();
  try {
    const {
      total,
      reconstructedTotal,
      excludedPoisonedCount,
      cells,
      byResult,
      byAgentTop10,
      byAgentResult,
      graderBreakdown,
      downgradeBreakdown,
      taskTypeGraderBreakdown,
      priorWindow,
    } = await loadCrossAnalysis(prisma, filters, hasPriorWindow, scope);

    const filterEcho = toCrossAnalysisFilterEcho(filters);

    request.log.info(
      {
        route: "/api/outcomes/cross-analysis",
        days: filters.days,
        total,
        cellCount: cells.length,
        agentCount: byAgentTop10.length,
        gradedTotal: graderBreakdown.graded_total,
        notMeasured: graderBreakdown.not_measured,
        durationMs: Date.now() - start,
      },
      "outcomes query complete",
    );
    return {
      filter: filterEcho,
      total,
      reconstructed_total: reconstructedTotal,
      excluded_poisoned_count: excludedPoisonedCount,
      cells,
      by_result: byResult,
      by_agent_top_10: byAgentTop10,
      by_agent_result: byAgentResult,
      grader_breakdown: graderBreakdown,
      downgrade_breakdown: downgradeBreakdown,
      task_type_grader_breakdown: taskTypeGraderBreakdown,
      ...(priorWindow === undefined ? {} : { prior_window: priorWindow }),
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/outcomes/cross-analysis", error);
  }
}

/** `true` on '1'/'true', `false` when absent or any other value, `null` when requested on the unbounded days=all window. */
function parsePriorWindowParam(value: string | undefined, days: OutcomesWindowDays): boolean | null {
  const hasPriorWindow = value === "1" || value === "true";
  return hasPriorWindow && days === "all" ? null : hasPriorWindow;
}

// GET /api/outcomes/heatmap?days={1-90}&result={all|empty|failed|done} — DOW × Hour 7×24 grid.
async function handleHeatmap(
  request: FastifyRequest<{ Querystring: { days?: string; result?: string } }>,
  reply: FastifyReply,
): Promise<OutcomeHeatmapResponse | OutcomesErrorBody> {
  const start = Date.now();

  const days = parseHeatmapDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "days",
      allowed: [`${HEATMAP_DAYS_MIN}-${HEATMAP_DAYS_MAX}`],
    } satisfies OutcomesErrorBody);
  }

  const resultFilter = parseHeatmapResultParam(request.query.result);
  if (resultFilter === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "result",
      allowed: Array.from(ALLOWED_HEATMAP_RESULTS),
    } satisfies OutcomesErrorBody);
  }

  // Registry keys for the membership scope applied in outcomes/heatmap.ts —
  // no `agent` querystring param exists on this endpoint.
  const canonicalAgentKeys = await loadCanonicalAgentKeys();
  const now = new Date();

  const prisma = getPrisma();
  try {
    const { data, totalCount, bucketDates } = await loadHeatmap(prisma, {
      days,
      resultFilter,
      canonicalAgentKeys,
      now,
    });

    request.log.info(
      {
        route: "/api/outcomes/heatmap",
        days,
        resultFilter,
        totalCount,
        durationMs: Date.now() - start,
      },
      "outcomes query complete",
    );
    return {
      data,
      meta: {
        days,
        result: resultFilter,
        total_count: totalCount,
        period_start: bucketDates.first,
        period_end: bucketDates.last,
        timezone: DAY_BUCKET_TIMEZONE,
        bucket_dates: bucketDates,
      },
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/outcomes/heatmap", error);
  }
}

function parseHeatmapDaysParam(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    return HEATMAP_DAYS_DEFAULT;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (
    !Number.isInteger(parsed) ||
    parsed < HEATMAP_DAYS_MIN ||
    parsed > HEATMAP_DAYS_MAX
  ) {
    return null;
  }
  return parsed;
}

function parseHeatmapResultParam(raw: string | undefined): OutcomeHeatmapResultFilter | null {
  if (raw === undefined || raw === "") {
    return "all";
  }
  if (!ALLOWED_HEATMAP_RESULTS.has(raw as OutcomeHeatmapResultFilter)) {
    return null;
  }
  return raw as OutcomeHeatmapResultFilter;
}

// GET /api/outcomes/attribution-daily?days={7|30|90, default 30} — daily
// attribution-health series. Honest 4-category decomposition of
// attribution_source (healthy / attribution_loss / literal_omission /
// synthesized) over a bounded window. NULL attribution_source excluded.
async function handleAttributionDaily(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<AttributionDailyResponse | OutcomesErrorBody> {
  const start = Date.now();

  const days = parseAttributionDailyDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "days",
      allowed: Array.from(ALLOWED_DAYS_NUMERIC),
    } satisfies OutcomesErrorBody);
  }

  const prisma = getPrisma();
  try {
    const { series, totalAttributed, windowSummary } = await loadAttributionDaily(prisma, days);

    request.log.info(
      {
        route: "/api/outcomes/attribution-daily",
        days,
        activeDays: series.length,
        totalAttributed,
        durationMs: Date.now() - start,
      },
      "outcomes query complete",
    );

    return {
      fetched_at: new Date().toISOString(),
      days,
      days_series: series,
      window_summary: windowSummary,
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/outcomes/attribution-daily", error);
  }
}

function parseAttributionDailyDaysParam(raw: string | undefined): AttributionDailyWindowDays | null {
  if (raw === undefined || raw === "") {
    return ATTRIBUTION_DAILY_DAYS_DEFAULT as AttributionDailyWindowDays;
  }
  if (!/^-?\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  // Discrete membership gate {7,30,90} — NOT the /heatmap 1-90 range gate.
  if (!Number.isInteger(parsed) || !ALLOWED_DAYS_NUMERIC.has(parsed)) {
    return null;
  }
  return parsed as AttributionDailyWindowDays;
}

// GET /api/outcomes/channel-liveness?days={7|30|90, default 7} — recording-channel
// watchdog. A channel that carried most recorded outcomes once fell to zero for ~29h
// with nothing watching; this is the aggregate that would have named it.
//
// Deliberately NOT registry-scoped, unlike its /attribution-daily sibling: the
// subject is the RECORDING channel, not agent quality, so gating on the agent
// roster would let a channel read alive (or silent) for a reason having nothing to
// do with the recorder.
async function handleChannelLiveness(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<ChannelLivenessResponse | OutcomesErrorBody> {
  const start = Date.now();

  const days = parseChannelLivenessDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send({
      error: "invalid_param",
      param: "days",
      allowed: Array.from(ALLOWED_DAYS_NUMERIC),
    } satisfies OutcomesErrorBody);
  }

  const prisma = getPrisma();
  try {
    const { channels, alerting } = await loadChannelLiveness(prisma, days);

    request.log.info(
      {
        route: "/api/outcomes/channel-liveness",
        days,
        channelCount: channels.length,
        alerting,
        durationMs: Date.now() - start,
      },
      "outcomes query complete",
    );

    return {
      fetched_at: new Date().toISOString(),
      days,
      thresholds: {
        eligibility_daily_floor: CHANNEL_ELIGIBILITY_DAILY_FLOOR,
        eligibility_recency_days: CHANNEL_ELIGIBILITY_RECENCY_DAYS,
        silence_hours: CHANNEL_SILENCE_HOURS,
      },
      channels,
      alerting,
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/outcomes/channel-liveness", error);
  }
}

function parseChannelLivenessDaysParam(raw: string | undefined): ChannelLivenessWindowDays | null {
  if (raw === undefined || raw === "") {
    return CHANNEL_LIVENESS_DAYS_DEFAULT as ChannelLivenessWindowDays;
  }
  if (!/^-?\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || !ALLOWED_DAYS_NUMERIC.has(parsed)) {
    return null;
  }
  return parsed as ChannelLivenessWindowDays;
}

interface FiltersParseResult {
  filters: ParsedFilters;
  error: OutcomesErrorBody | null;
}

function parseFilters(query: SearchQuerystring | CrossAnalysisQuerystring): FiltersParseResult {
  const days = parseDaysParam(query.days);
  if (days === null) {
    return {
      filters: emptyFilters(),
      error: {
        error: "invalid_param",
        param: "days",
        allowed: [7, 30, 90, "all"],
      },
    };
  }

  const agentRaw = query.agent;
  const agent = typeof agentRaw === "string" && agentRaw.length > 0 ? agentRaw : null;

  const taskTypeRaw = query.task_type;
  let taskType: OutcomeTaskType | null = null;
  if (taskTypeRaw !== undefined && taskTypeRaw !== "") {
    if (!ALLOWED_TASK_TYPES.has(taskTypeRaw as OutcomeTaskType)) {
      return {
        filters: emptyFilters(),
        error: {
          error: "invalid_param",
          param: "task_type",
          allowed: Array.from(ALLOWED_TASK_TYPES),
        },
      };
    }
    taskType = taskTypeRaw as OutcomeTaskType;
  }

  const resultRaw = query.result;
  let resultLit: OutcomeResultLiteral | null = null;
  if (resultRaw !== undefined && resultRaw !== "") {
    if (!ALLOWED_RESULTS.has(resultRaw as OutcomeResultLiteral)) {
      return {
        filters: emptyFilters(),
        error: {
          error: "invalid_param",
          param: "result",
          allowed: Array.from(ALLOWED_RESULTS),
        },
      };
    }
    resultLit = resultRaw as OutcomeResultLiteral;
  }

  // confidence is 3-state in the wire format ('high'|'medium'|'low' / 'null' /
  // absent) and tri-state internally: literal = equality, null = IS-NULL
  // filter, undefined = no filter (same encoding as metric_pass).
  const confidenceRaw = query.confidence;
  let confidence: OutcomeConfidenceLiteral | null | undefined = undefined;
  if (confidenceRaw !== undefined && confidenceRaw !== "") {
    if (confidenceRaw === "null") {
      confidence = null;
    } else if (!ALLOWED_CONFIDENCES.has(confidenceRaw as OutcomeConfidenceLiteral)) {
      return {
        filters: emptyFilters(),
        error: {
          error: "invalid_param",
          param: "confidence",
          allowed: [...Array.from(ALLOWED_CONFIDENCES), "null"],
        },
      };
    } else {
      confidence = confidenceRaw as OutcomeConfidenceLiteral;
    }
  }

  // metric_pass is 3-state in the wire format ('true' / 'false' / 'null') and
  // 4-state internally (boolean | null IS-NULL filter | undefined no-filter).
  // Encode IS-NULL as `null` and absent-filter as `undefined`. The filter echo
  // surfaces 'unset' for the absent case so the FE can disambiguate.
  const metricPassRaw = query.metric_pass;
  let metricPass: boolean | null | undefined = undefined;
  if (metricPassRaw !== undefined && metricPassRaw !== "") {
    if (metricPassRaw === "true") metricPass = true;
    else if (metricPassRaw === "false") metricPass = false;
    else if (metricPassRaw === "null") metricPass = null;
    else {
      return {
        filters: emptyFilters(),
        error: {
          error: "invalid_param",
          param: "metric_pass",
          allowed: ["true", "false", "null"],
        },
      };
    }
  }

  const reviewFlagRaw = query.review_flag;
  let reviewFlag: boolean | null = null;
  if (reviewFlagRaw !== undefined && reviewFlagRaw !== "") {
    if (reviewFlagRaw === "true") reviewFlag = true;
    else if (reviewFlagRaw === "false") reviewFlag = false;
    else {
      return {
        filters: emptyFilters(),
        error: {
          error: "invalid_param",
          param: "review_flag",
          allowed: ["true", "false"],
        },
      };
    }
  }

  // q is unbounded user text — truncate to Q_MAX_LENGTH chars per delegation.
  const qRaw = query.q;
  const q =
    typeof qRaw === "string" && qRaw.length > 0 ? qRaw.slice(0, Q_MAX_LENGTH) : null;

  // attribution_source: exact-match equality filter, /search-only. The `in`
  // guard keeps /cross-analysis (whose querystring lacks the key) at null, so
  // that endpoint's WHERE is unchanged. Bound as a parameter in buildWhereClause.
  const attributionSourceRaw =
    "attribution_source" in query ? query.attribution_source : undefined;
  const attributionSource =
    typeof attributionSourceRaw === "string" && attributionSourceRaw.length > 0
      ? attributionSourceRaw
      : null;

  // cid: exact-match equality filter, /search-only. The same `in` guard as
  // attribution_source keeps /cross-analysis (whose querystring lacks the key)
  // at null. Bound as a parameter in buildWhereClause — no allowlist: a cid is
  // free-form delegation text, so any non-empty string is a legal exact match.
  const cidRaw = "cid" in query ? query.cid : undefined;
  const cid = typeof cidRaw === "string" && cidRaw.length > 0 ? cidRaw : null;

  // needs_attention: strict boolean literal, /search-only. Same `in` guard as the
  // two filters above keeps /cross-analysis at false. 'false' is accepted and means
  // no filter — the FE toggles the param rather than dropping it.
  const needsAttentionRaw =
    "needs_attention" in query ? query.needs_attention : undefined;
  let needsAttention = false;
  if (needsAttentionRaw !== undefined && needsAttentionRaw !== "") {
    if (needsAttentionRaw === "true") needsAttention = true;
    else if (needsAttentionRaw !== "false") {
      return {
        filters: emptyFilters(),
        error: {
          error: "invalid_param",
          param: "needs_attention",
          allowed: ["true", "false"],
        },
      };
    }
  }

  const filters: ParsedFilters = {
    days,
    agent,
    task_type: taskType,
    result: resultLit,
    confidence,
    metric_pass: metricPass,
    review_flag: reviewFlag,
    q,
    attribution_source: attributionSource,
    cid,
    needs_attention: needsAttention,
  };

  return { filters, error: null };
}

// query-param parsers

function parseDaysParam(raw: string | undefined): OutcomesWindowDays | null {
  if (raw === undefined || raw === "") {
    // Default to 'all' for the search/cross-analysis endpoints (historical-search
    // use case where the user typically lifts the time filter).
    return "all";
  }
  if (raw === "all") {
    return "all";
  }
  if (!/^-?\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || !ALLOWED_DAYS_NUMERIC.has(parsed)) {
    return null;
  }
  return parsed as OutcomesWindowDays;
}

function parseLimitParam(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    return SEARCH_LIMIT_DEFAULT;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > SEARCH_LIMIT_MAX) {
    return null;
  }
  return parsed;
}

function parseSortParam(raw: string | undefined): OutcomeSortToken | null {
  if (raw === undefined || raw === "") {
    return "record_ts:desc";
  }
  if (!ALLOWED_SORTS.has(raw as OutcomeSortToken)) {
    return null;
  }
  return raw as OutcomeSortToken;
}

// O2 show-all (forensic) toggle for /search. Lenient truthy parse — only '1' /
// 'true' lift the registry gate; any other value (absent / '0' / 'false' /
// garbage) falls back to the SAFE registry-scoped default rather than a 400 (a
// display toggle should never hard-fail a search). Pure + idempotent: no
// side-channel state (the confidence=null WeakSet delete-on-read regression is
// the anti-pattern this avoids).
function parseIncludeAll(raw: string | undefined): boolean {
  return raw === "1" || raw === "true";
}

// filter echo builders

function toSearchFilterEcho(
  filters: ParsedFilters,
  sort: OutcomeSortToken,
  limit: number,
  offset: number,
): OutcomeSearchFilterEcho {
  return {
    days: filters.days,
    agent: filters.agent,
    task_type: filters.task_type,
    result: filters.result,
    // Echo type is narrow (literal | null) with no 'unset' variant — collapse
    // the no-filter `undefined` to null, matching the pre-tri-state behavior.
    confidence: filters.confidence ?? null,
    metric_pass: filters.metric_pass === undefined ? "unset" : filters.metric_pass,
    review_flag: filters.review_flag,
    q: filters.q,
    attribution_source: filters.attribution_source,
    cid: filters.cid,
    needs_attention: filters.needs_attention,
    sort,
    limit,
    offset,
  };
}

function toCrossAnalysisFilterEcho(filters: ParsedFilters): OutcomeCrossAnalysisFilterEcho {
  return {
    days: filters.days,
    agent: filters.agent,
    task_type: filters.task_type,
    result: filters.result,
    // Echo type is narrow (literal | null) with no 'unset' variant — collapse
    // the no-filter `undefined` to null, matching the pre-tri-state behavior.
    confidence: filters.confidence ?? null,
    metric_pass: filters.metric_pass === undefined ? "unset" : filters.metric_pass,
    review_flag: filters.review_flag,
    q: filters.q,
  };
}

function emptyFilters(): ParsedFilters {
  return {
    days: "all",
    agent: null,
    task_type: null,
    result: null,
    confidence: undefined,
    metric_pass: undefined,
    review_flag: null,
    q: null,
    attribution_source: null,
    cid: null,
    needs_attention: false,
  };
}

function failWithDb(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  error: unknown,
): OutcomesErrorBody {
  return respondDbFailure(request, reply, route, error, "outcomes query failed");
}

function invalidParam(param: string): OutcomesErrorBody {
  return { error: "invalid_param", param };
}
