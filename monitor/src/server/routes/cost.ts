// Cost API: read-only endpoints feeding the cost·token detail screen over
// core.cost_events. The queries live in ../cost/ (one file per read), all via
// Prisma $queryRaw template-tag (parameter binding → no injection).
// cost-timeseries lives in dashboard.ts, not here — the frontend consumes both
// files together.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { loadCostByModel } from "../cost/by-model.js";
import { loadCacheHitDaily } from "../cost/cache-hit.js";
import { loadCostKpi } from "../cost/kpi.js";
import { loadParseErrorDaily } from "../cost/parse-errors.js";
import {
  loadSessionDistribution,
  SESSION_DISTRIBUTION_LIMIT,
} from "../cost/session-distribution.js";
import { loadTurnStats } from "../cost/turn-stats.js";
import { getPrisma } from "../db.js";
import { respondDbFailure } from "../db-failure.js";
import { buildDayWindow, computeBucketTzToday, DAY_BUCKET_TIMEZONE } from "../timezone.js";
import type {
  CacheHitResponse,
  CostByModelResponse,
  CostErrorBody,
  CostKpiResponse,
  CostWindowDays,
  ParseErrorResponse,
  SessionDistributionResponse,
  TurnStatsResponse,
} from "../types/cost.js";

// Why fixed allowlist: prevents arbitrary INTERVAL injection through query param.
// Mirrors the dashboard.ts pattern (ALLOWED_TIMESERIES_DAYS).
const ALLOWED_DAYS: ReadonlyArray<CostWindowDays> = [7, 30, 90];
const ALLOWED_DAYS_SET: ReadonlySet<number> = new Set<number>(ALLOWED_DAYS);

export async function registerCostRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/cost/by-model", handleByModel);
  app.get("/api/cost/cache-hit", handleCacheHit);
  app.get("/api/cost/session-distribution", handleSessionDistribution);
  app.get("/api/cost/parse-errors", handleParseErrors);
  app.get("/api/cost/turn-stats", handleTurnStats);
  app.get("/api/cost/kpi", handleCostKpi);
}

// GET /api/cost/by-model?days={7|30|90}
async function handleByModel(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<CostByModelResponse | CostErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadCostByModel(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/cost/by-model",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "cost query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/cost/by-model", error);
  }
}

// GET /api/cost/cache-hit?days={7|30|90}
async function handleCacheHit(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<CacheHitResponse | CostErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadCacheHitDaily(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/cost/cache-hit",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "cost query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/cost/cache-hit", error);
  }
}

// GET /api/cost/session-distribution?days={7|30|90}
async function handleSessionDistribution(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<SessionDistributionResponse | CostErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const {
      rows: mapped,
      sessionCount: { total: totalSessionCount, noLlm: noLlmSessionCount },
    } = await loadSessionDistribution(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/cost/session-distribution",
        days,
        rowCount: mapped.length,
        totalSessionCount,
        truncated: totalSessionCount > SESSION_DISTRIBUTION_LIMIT,
        durationMs: Date.now() - start,
      },
      "cost query complete",
    );
    return {
      days,
      rows: mapped,
      truncated: totalSessionCount > SESSION_DISTRIBUTION_LIMIT,
      total_session_count: totalSessionCount,
      no_llm_session_count: noLlmSessionCount,
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/cost/session-distribution", error);
  }
}

// GET /api/cost/parse-errors?days={7|30|90}
async function handleParseErrors(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<ParseErrorResponse | CostErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const mapped = await loadParseErrorDaily(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/cost/parse-errors",
        days,
        rowCount: mapped.length,
        durationMs: Date.now() - start,
      },
      "cost query complete",
    );
    return { days, rows: mapped, fetched_at: new Date().toISOString() };
  } catch (error) {
    return failWithDb(request, reply, "/api/cost/parse-errors", error);
  }
}

// GET /api/cost/turn-stats?days={7|30|90}
async function handleTurnStats(
  request: FastifyRequest<{ Querystring: { days?: string } }>,
  reply: FastifyReply,
): Promise<TurnStatsResponse | CostErrorBody> {
  const start = Date.now();
  const days = parseDaysParam(request.query.days);
  if (days === null) {
    return reply.code(400).send(invalidDays());
  }

  const dayWindow = buildDayWindow(computeBucketTzToday(new Date()), days);
  const prisma = getPrisma();
  try {
    const { stopReasons, stopReasonSessionCount, turns } = await loadTurnStats(prisma, dayWindow);

    request.log.info(
      {
        route: "/api/cost/turn-stats",
        days,
        stopReasonCount: stopReasons.length,
        turnEventCount: turns.turn_event_count,
        durationMs: Date.now() - start,
      },
      "cost query complete",
    );
    return {
      days,
      stop_reasons: stopReasons,
      stop_reason_session_count: stopReasonSessionCount,
      turns,
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return failWithDb(request, reply, "/api/cost/turn-stats", error);
  }
}

// GET /api/cost/kpi — top KPI band (today's cost · 7-day cost · 3h burn · cost per successful task).
async function handleCostKpi(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<CostKpiResponse | CostErrorBody> {
  const start = Date.now();
  const prisma = getPrisma();
  try {
    const figures = await loadCostKpi(prisma);
    const body: CostKpiResponse = {
      ...figures,
      day_bucket_timezone: DAY_BUCKET_TIMEZONE,
      fetched_at: new Date().toISOString(),
    };

    request.log.info(
      { route: "/api/cost/kpi", durationMs: Date.now() - start },
      "cost query complete",
    );
    return body;
  } catch (error) {
    return failWithDb(request, reply, "/api/cost/kpi", error);
  }
}

// helpers

function parseDaysParam(raw: string | undefined): CostWindowDays | null {
  // Days is required for all 4 cost endpoints (no fallback) — empty value rejected.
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
  return parsed as CostWindowDays;
}

function failWithDb(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  error: unknown,
): CostErrorBody {
  return respondDbFailure(request, reply, route, error, "cost query failed");
}

function invalidDays(): CostErrorBody {
  return { error: "invalid_days", allowed: ALLOWED_DAYS };
}
