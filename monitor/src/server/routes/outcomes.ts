// Outcomes API — query endpoints for the Outcome explorer detail screen + two close mutations (PATCH /:id/close single · PATCH /close-by-cid set) (Prisma 7 driver-adapter, raw SQL only via the $queryRaw template tag · single table, no joins).
// WHERE collects a Prisma.Sql fragment per active filter → Prisma.join — no string concatenation, every user value crosses the parameter-binding boundary (blocks SQL injection).
// Performance note: a `q` keyword /search without agent/task_type/review_flag is a seq scan (no full-text index on summary/lesson) — fine at ~4K rows, pg_trgm/GIN recommended past 50K.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { loadCanonicalAgentKeys } from "../agents/registry.js";
import { getPrisma } from "../db.js";
import { bigintToNumber } from "../db-values.js";
import { getMonitorPort } from "../monitor-port.js";
import { loadAttributionDaily } from "../outcomes/attribution-daily.js";
import { buildCrossAnalysisScope, loadCrossAnalysis } from "../outcomes/cross-analysis.js";
import {
  CHANNEL_ELIGIBILITY_DAILY_FLOOR,
  CHANNEL_ELIGIBILITY_RECENCY_DAYS,
  CHANNEL_SILENCE_HOURS,
  loadChannelLiveness,
} from "../outcomes/channel-liveness.js";
import { buildWhereClause, getPriorPeriod, getRowCount, type ParsedFilters } from "../outcomes/filters.js";
import { loadHeatmap } from "../outcomes/heatmap.js";
import {
  ALLOWED_RESULTS,
  CLOSABLE_RESULT,
  normalizeDowngradeOrigin,
  normalizeGraderVerdict,
} from "../outcomes/literals.js";
import { buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { respondDbFailure } from "../db-failure.js";
import { parseIdParam, parseOffsetParam } from "../route-params.js";
import { DAY_BUCKET_TIMEZONE } from "../timezone.js";
import { TASK_TYPES } from "../task-types.js";
import type {
  AttributionDailyResponse,
  AttributionDailyWindowDays,
  ChannelLivenessResponse,
  ChannelLivenessWindowDays,
  OutcomeConfidenceLiteral,
  OutcomeCrossAnalysisFilterEcho,
  OutcomeSearchPriorWindow,
  OutcomeCloseByCidResponse,
  OutcomeCloseResponse,
  OutcomeCrossAnalysisResponse,
  OutcomeDetailResponse,
  OutcomeHeatmapResponse,
  OutcomeHeatmapResultFilter,
  OutcomeResultLiteral,
  OutcomeSearchFilterEcho,
  OutcomeSearchResponse,
  OutcomeSearchRow,
  OutcomeSortToken,
  OutcomesErrorBody,
  OutcomesWindowDays,
  OutcomeTaskType,
} from "../types/outcomes.js";

// allowlists

// fixed allowlist — blocks arbitrary INTERVAL injection through the query parameter · 'all' is a sentinel (the day-window clause becomes Prisma.empty, no filter).
const ALLOWED_DAYS_NUMERIC: ReadonlySet<number> = new Set<number>([7, 30, 90]);

// 9-type canonical set — shared TASK_TYPES SoT (task-types.ts · mirrors rules/core-outcome-record.md). The 4 non-code types (review/diagnosis/doc/cleanup) MUST be members or the defensive flatMap guard in handleSearch / handleDetail / handleCrossAnalysis silently drops those rows off the registered surface.
const ALLOWED_TASK_TYPES: ReadonlySet<OutcomeTaskType> = new Set<OutcomeTaskType>(TASK_TYPES);

const PRIOR_WINDOW_INVALID: OutcomesErrorBody = { error: "invalid_param", param: "prior_window", allowed: [7, 30, 90] };

const CLOSE_ROUTE = "/api/outcomes/:id/close";
const CLOSE_BY_CID_ROUTE = "/api/outcomes/close-by-cid";

const ALLOWED_CONFIDENCES: ReadonlySet<OutcomeConfidenceLiteral> =
  new Set<OutcomeConfidenceLiteral>(["high", "medium", "low"]);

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
const LESSON_TRUNCATE_LENGTH = 200;
const CONCERNS_PREVIEW_LIMIT = 5;
const FILES_PREVIEW_LIMIT = 5;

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

interface OutcomeSearchDbRow {
  id: bigint;
  record_ts: Date;
  agent: string;
  task_type: string;
  result: string;
  confidence: string | null;
  metric_pass: boolean | null;
  // ::text-cast enum columns — null for legacy un-graded rows.
  grader_verdict: string | null;
  downgrade_origin: string | null;
  revision_count: number;
  review_flag: boolean;
  // TEXT[] NOT NULL DEFAULT '{}' — legacy rows read as the empty array, never null.
  review_flag_reasons: string[];
  summary: string;
  lesson: string | null;
  concerns: string[];
  files_modified: string[];
  cid: string | null;
  has_body_md: boolean;
  poisoned_window: boolean;
  // Raw attribution_source, selected verbatim (no ::text cast — column is text).
  attribution_source: string | null;
  // Raw qa_score text (shape cov=N,ins=N,instr=N,clar=N); NULL for non-QA rows.
  qa_score: string | null;
  // NULL = open row (legacy included).
  closed_at: Date | null;
}

interface OutcomeDetailDbRow {
  id: bigint;
  record_ts: Date;
  agent: string;
  task_type: string;
  result: string;
  confidence: string | null;
  metric_pass: boolean | null;
  // ::text-cast enum columns — null for legacy un-graded rows.
  grader_verdict: string | null;
  downgrade_origin: string | null;
  metric_type: string | null;
  revision_count: number;
  evaluative_signal: number | null;
  directive_hint: string | null;
  lesson: string | null;
  concerns: string[];
  files_modified: string[];
  correlation_id: string | null;
  cid: string | null;
  summary: string;
  review_flag: boolean;
  // TEXT[] NOT NULL DEFAULT '{}' — legacy rows read as the empty array, never null.
  review_flag_reasons: string[];
  // Raw qa_score text (shape cov=N,ins=N,instr=N,clar=N); NULL for non-QA rows.
  qa_score: string | null;
  body_md: string | null;
  // NULL = open row (legacy included).
  closed_at: Date | null;
  inserted_at: Date;
}

// RETURNING row — closed_at is non-null since it was just stamped.
interface OutcomeClosedDbRow {
  id: bigint;
  closed_at: Date;
}

// classification read that tells apart the three causes of a 0-row UPDATE (missing / non-DWC / already closed).
interface OutcomeCloseProbeDbRow {
  id: bigint;
  result: string;
  closed_at: Date | null;
}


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
    // Parallel queries: paginated rows + total count for pagination disclosure (+ opt-in prior-window count).
    const [rows, total, priorWindow] = await Promise.all([
      prisma.$queryRaw<OutcomeSearchDbRow[]>`
        SELECT
          id,
          record_ts,
          agent,
          task_type::text                AS task_type,
          result::text                   AS result,
          confidence::text               AS confidence,
          metric_pass,
          grader_verdict::text           AS grader_verdict,
          downgrade_origin::text         AS downgrade_origin,
          revision_count,
          review_flag,
          review_flag_reasons,
          summary,
          lesson,
          concerns,
          files_modified,
          cid,
          (body_md IS NOT NULL)          AS has_body_md,
          poisoned_window,
          attribution_source,
          qa_score,
          closed_at
        FROM core.outcomes
        ${whereClause}
        ${sortFragment}
        LIMIT ${limit}
        OFFSET ${offset}
      `,
      getRowCount(prisma, whereClause),
      hasPriorWindow && filters.days !== "all"
        ? getSearchPriorWindow(prisma, { ...filters, days: filters.days }, scopeAgentKeys)
        : Promise.resolve(undefined),
    ]);

    // Defensive: skip rows whose enum text drifted off the registered surface.
    // Should never happen given PG enum constraint, but a future migration could
    // add a value the FE doesn't know about.
    const mapped: OutcomeSearchRow[] = rows.flatMap((row) => {
      if (!ALLOWED_TASK_TYPES.has(row.task_type as OutcomeTaskType)) return [];
      if (!ALLOWED_RESULTS.has(row.result as OutcomeResultLiteral)) return [];
      const confidence = row.confidence;
      if (confidence !== null && !ALLOWED_CONFIDENCES.has(confidence as OutcomeConfidenceLiteral)) {
        return [];
      }
      return [
        {
          id: bigintToNumber(row.id),
          record_ts: row.record_ts.toISOString(),
          agent: row.agent,
          task_type: row.task_type as OutcomeTaskType,
          result: row.result as OutcomeResultLiteral,
          confidence: confidence === null ? null : (confidence as OutcomeConfidenceLiteral),
          metric_pass: row.metric_pass,
          grader_verdict: normalizeGraderVerdict(row.grader_verdict),
          downgrade_origin: normalizeDowngradeOrigin(row.downgrade_origin),
          revision_count: row.revision_count,
          review_flag: row.review_flag,
          review_flag_reasons: row.review_flag_reasons,
          summary: row.summary,
          lesson: truncateLesson(row.lesson),
          concerns: row.concerns.slice(0, CONCERNS_PREVIEW_LIMIT),
          files_modified: row.files_modified.slice(0, FILES_PREVIEW_LIMIT),
          cid: row.cid,
          has_body_md: row.has_body_md,
          poisoned_window: row.poisoned_window,
          attribution_source: row.attribution_source,
          qa_score: row.qa_score,
          closed_at: row.closed_at === null ? null : row.closed_at.toISOString(),
        },
      ];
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
  // BigInt because core.outcomes.id is bigint (the Prisma model column type);
  // ids above Number.MAX_SAFE_INTEGER are already rejected by parseIdParam.
  const idBigint = BigInt(idNumeric);

  const prisma = getPrisma();
  try {
    const rows = await prisma.$queryRaw<OutcomeDetailDbRow[]>`
      SELECT
        id,
        record_ts,
        agent,
        task_type::text       AS task_type,
        result::text          AS result,
        confidence::text      AS confidence,
        metric_pass,
        grader_verdict::text  AS grader_verdict,
        downgrade_origin::text AS downgrade_origin,
        metric_type,
        revision_count,
        evaluative_signal,
        directive_hint,
        lesson,
        concerns,
        files_modified,
        correlation_id,
        cid,
        summary,
        review_flag,
        review_flag_reasons,
        qa_score,
        body_md,
        closed_at,
        inserted_at
      FROM core.outcomes
      WHERE id = ${idBigint}
      LIMIT 1
    `;

    const row = rows[0];
    if (row === undefined) {
      reply.code(404);
      return { error: "not_found", id: idNumeric };
    }

    // Drop rows with unrecognized enum text (defensive; see /search).
    if (
      !ALLOWED_TASK_TYPES.has(row.task_type as OutcomeTaskType) ||
      !ALLOWED_RESULTS.has(row.result as OutcomeResultLiteral) ||
      (row.confidence !== null &&
        !ALLOWED_CONFIDENCES.has(row.confidence as OutcomeConfidenceLiteral))
    ) {
      throw new Error(`outcome ${idNumeric} has unrecognized enum value`);
    }

    request.log.info(
      {
        route: "/api/outcomes/:id",
        id: idNumeric,
        durationMs: Date.now() - start,
      },
      "outcome detail query complete",
    );

    const confidence = row.confidence;
    return {
      id: bigintToNumber(row.id),
      record_ts: row.record_ts.toISOString(),
      agent: row.agent,
      task_type: row.task_type as OutcomeTaskType,
      result: row.result as OutcomeResultLiteral,
      confidence: confidence === null ? null : (confidence as OutcomeConfidenceLiteral),
      metric_pass: row.metric_pass,
      grader_verdict: normalizeGraderVerdict(row.grader_verdict),
      downgrade_origin: normalizeDowngradeOrigin(row.downgrade_origin),
      metric_type: row.metric_type,
      revision_count: row.revision_count,
      evaluative_signal: row.evaluative_signal,
      directive_hint: row.directive_hint,
      lesson: row.lesson,
      summary: row.summary,
      concerns: row.concerns,
      files_modified: row.files_modified,
      correlation_id: row.correlation_id,
      cid: row.cid,
      review_flag: row.review_flag,
      review_flag_reasons: row.review_flag_reasons,
      qa_score: row.qa_score,
      body_md: row.body_md,
      closed_at: row.closed_at === null ? null : row.closed_at.toISOString(),
      inserted_at: row.inserted_at.toISOString(),
    };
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
  const idBigint = BigInt(idNumeric);

  const prisma = getPrisma();
  try {
    // Why RETURNING: an affected-count of 0 from a bare UPDATE cannot tell missing / non-DWC / already-closed
    // apart. 1 row confirms the first close; 0 rows go to the classification read below to find the cause.
    const closedRows = await prisma.$queryRaw<OutcomeClosedDbRow[]>`
      UPDATE core.outcomes
      SET closed_at = now()
      WHERE id = ${idBigint}
        AND result::text = ${CLOSABLE_RESULT}
        AND closed_at IS NULL
      RETURNING id, closed_at
    `;

    const stamped = closedRows[0];
    if (stamped !== undefined) {
      request.log.info(
        { route: CLOSE_ROUTE, id: idNumeric, repeat: false, durationMs: Date.now() - start },
        "outcome closed",
      );
      return {
        id: bigintToNumber(stamped.id),
        closed: true,
        closed_at: stamped.closed_at.toISOString(),
      };
    }

    const probeRows = await prisma.$queryRaw<OutcomeCloseProbeDbRow[]>`
      SELECT id, result::text AS result, closed_at
      FROM core.outcomes
      WHERE id = ${idBigint}
      LIMIT 1
    `;
    const probe = probeRows[0];
    if (probe === undefined) {
      reply.code(404);
      return { error: "not_found", id: idNumeric };
    }
    if (probe.result !== CLOSABLE_RESULT) {
      // enum text outside the registered surface is defensively an exception (same convention as the query handlers).
      if (!ALLOWED_RESULTS.has(probe.result as OutcomeResultLiteral)) {
        throw new Error(`outcome ${idNumeric} has unrecognized result value`);
      }
      reply.code(400);
      return { error: "invalid_result", id: idNumeric, result: probe.result as OutcomeResultLiteral };
    }
    if (probe.closed_at === null) {
      // DWC + not closed yet the UPDATE missed it = only when a concurrent session just closed it and cleared it again.
      throw new Error(`outcome ${idNumeric} close did not converge`);
    }

    // repeat call — echoes the stored timestamp as is, no re-stamp (idempotent).
    request.log.info(
      { route: CLOSE_ROUTE, id: idNumeric, repeat: true, durationMs: Date.now() - start },
      "outcome already closed",
    );
    return {
      id: bigintToNumber(probe.id),
      closed: true,
      closed_at: probe.closed_at.toISOString(),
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
    // RETURNING collects only the ids this call actually stamped — rows already closed drop out in WHERE, so
    // the list is exactly the set of rows closed this time.
    const closedRows = await prisma.$queryRaw<{ id: bigint }[]>`
      UPDATE core.outcomes
      SET closed_at = now()
      WHERE cid = ${cid}
        AND result::text = ${CLOSABLE_RESULT}
        AND closed_at IS NULL
      RETURNING id
    `;
    const closedIds = closedRows.map((row) => bigintToNumber(row.id));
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

/** Matching-row count for the `days` window just before the current one, under /search's own filters and scope. */
async function getSearchPriorWindow(
  prisma: PrismaClient,
  filters: ParsedFilters & { days: number },
  scopeAgentKeys: string[] | undefined,
): Promise<OutcomeSearchPriorWindow> {
  const priorWhere = buildWhereClause(filters, { scopeAgentKeys, isPriorWindow: true });
  const total = await getRowCount(prisma, priorWhere);
  return { ...getPriorPeriod(filters.days), total };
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

function getSortFragment(sort: OutcomeSortToken): Prisma.Sql {
  // Each branch hard-codes the validated literal — no user input reaches the
  // raw fragment. The id tiebreaker ensures pagination stability when the
  // primary sort key has duplicates.
  switch (sort) {
    case "record_ts:desc":
      return Prisma.raw("ORDER BY record_ts DESC, id DESC");
    case "record_ts:asc":
      return Prisma.raw("ORDER BY record_ts ASC, id ASC");
    case "revision_count:desc":
      return Prisma.raw("ORDER BY revision_count DESC, record_ts DESC, id DESC");
  }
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

function truncateLesson(lesson: string | null): string | null {
  if (lesson === null) return null;
  if (lesson.length <= LESSON_TRUNCATE_LENGTH) return lesson;
  // Append ellipsis sentinel so the FE can render "show full" affordance.
  return `${lesson.slice(0, LESSON_TRUNCATE_LENGTH)}…`;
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
