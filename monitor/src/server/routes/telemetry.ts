// Telemetry API — agent activation distribution (orchestrator selected vs unselected, SoT = core.skill_activations).
// selected=false rows are the false-positive activation baseline.
// POST body is validated in the route layer for allowlist/length/type (no Zod) · trigger_phrase capped at 500 chars (PII bound).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getPrisma } from "../db.js";
import { insertActivation, type ActivationInsertValues } from "../telemetry/activation-insert.js";
import { buildActivationListScope, loadActivationList } from "../telemetry/activation-list.js";
import { bigintToNumber } from "../telemetry/values.js";
import type {
  ActivationSource,
  CreateActivationResponse,
  ListActivationsQuery,
  ListActivationsResponse,
  TelemetryErrorBody,
} from "../types/telemetry.js";

// allowlists

const ALLOWED_SOURCES: ReadonlySet<ActivationSource> = new Set<ActivationSource>([
  "orchestrator",
  "subagent",
  "hook",
  "manual",
]);

// Time window — 1-90 range (same as outcomes / agents).
const DAYS_MIN = 1;
const DAYS_MAX = 90;
const DAYS_DEFAULT = 7;

// Pagination caps.
const LIST_LIMIT_MAX = 500;
const LIST_LIMIT_DEFAULT = 100;
const LIST_OFFSET_MAX = 100_000;

// Input length guards — synced with DB column limits.
const SOURCE_MAX_LENGTH = 32;
const AGENT_NAME_MAX_LENGTH = 64;
const TRIGGER_PHRASE_MAX_LENGTH = 500;
const CID_MAX_LENGTH = 96;

// match_score precision — Decimal(4,3) mapping.
const MATCH_SCORE_MIN = 0;
const MATCH_SCORE_MAX = 1;

// helpers

/** trims the input string + length guard · empty string → null (optional-field meaning) · narrow with `'error' in result`. */
type NormalizeStringResult =
  | { value: string | null }
  | { error: "too_long" | "wrong_type" };

function normalizeOptionalString(value: unknown, maxLength: number): NormalizeStringResult {
  if (value === null || value === undefined) {
    return { value: null };
  }
  if (typeof value !== "string") {
    return { error: "wrong_type" };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { value: null };
  }
  if (trimmed.length > maxLength) {
    return { error: "too_long" };
  }
  return { value: trimmed };
}

type ParsedBody = ActivationInsertValues;

/**
 * Parses + validates the POST body · on failure returns the first violating field name.
 * - source: 4-token allowlist
 * - agent_name: required (empty string rejected)
 * - match_score: 0.0 ~ 1.0 (Decimal(4,3))
 * - selected: explicit boolean — false is valid too (false-positive measurement)
 */
function parseBody(body: unknown): ParsedBody | { error: string; field: string } {
  if (body === null || typeof body !== "object") {
    return { error: "invalid_body", field: "body" };
  }
  const raw = body as Record<string, unknown>;

  // source — allowlist enforced.
  if (typeof raw.source !== "string" || raw.source.length === 0) {
    return { error: "invalid_body", field: "source" };
  }
  if (raw.source.length > SOURCE_MAX_LENGTH || !ALLOWED_SOURCES.has(raw.source as ActivationSource)) {
    return { error: "invalid_body", field: "source" };
  }
  const source = raw.source as ActivationSource;

  // selected — explicit boolean.
  if (typeof raw.selected !== "boolean") {
    return { error: "invalid_body", field: "selected" };
  }

  // agent_name — required non-empty string (null → missing, error → format/length violation).
  const agentName = normalizeOptionalString(raw.agent_name, AGENT_NAME_MAX_LENGTH);
  if ("error" in agentName || agentName.value === null) {
    return { error: "invalid_body", field: "agent_name" };
  }

  // trigger_phrase — PII length guard.
  const triggerPhrase = normalizeOptionalString(raw.trigger_phrase, TRIGGER_PHRASE_MAX_LENGTH);
  if ("error" in triggerPhrase) {
    return { error: "invalid_body", field: "trigger_phrase" };
  }

  // cid — no format validation (format may change).
  const cid = normalizeOptionalString(raw.cid, CID_MAX_LENGTH);
  if ("error" in cid) {
    return { error: "invalid_body", field: "cid" };
  }

  // match_score — Decimal(4,3) range.
  let matchScore: number | null = null;
  if (raw.match_score !== null && raw.match_score !== undefined) {
    if (typeof raw.match_score !== "number" || !Number.isFinite(raw.match_score)) {
      return { error: "invalid_body", field: "match_score" };
    }
    if (raw.match_score < MATCH_SCORE_MIN || raw.match_score > MATCH_SCORE_MAX) {
      return { error: "invalid_body", field: "match_score" };
    }
    matchScore = raw.match_score;
  }

  // metadata — object or null.
  let metadata: Record<string, unknown> | null = null;
  if (raw.metadata !== null && raw.metadata !== undefined) {
    if (typeof raw.metadata !== "object" || Array.isArray(raw.metadata)) {
      return { error: "invalid_body", field: "metadata" };
    }
    metadata = raw.metadata as Record<string, unknown>;
  }

  return {
    source,
    agent_name: agentName.value,
    trigger_phrase: triggerPhrase.value,
    selected: raw.selected,
    match_score: matchScore,
    cid: cid.value,
    metadata,
  };
}

interface ParsedListQuery {
  days: number;
  agent: string | null;
  selected: boolean | null;
  limit: number;
  offset: number;
}

/** integer range validation helper · undefined → default, out of range → error. */
type IntRangeResult = { value: number } | { error: "invalid_param"; field: string };

function parseIntInRange(
  raw: string | undefined,
  field: string,
  min: number,
  max: number,
  defaultValue: number,
): IntRangeResult {
  if (raw === undefined) {
    return { value: defaultValue };
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { error: "invalid_param", field };
  }
  return { value: parsed };
}

function parseListQuery(query: ListActivationsQuery): ParsedListQuery | { error: string; field: string } {
  // days — integer 1..90, default 7.
  const daysResult = parseIntInRange(query.days, "days", DAYS_MIN, DAYS_MAX, DAYS_DEFAULT);
  if ("error" in daysResult) {
    return daysResult;
  }

  // agent — exact match (not LIKE substring). Length guard.
  let agent: string | null = null;
  if (query.agent !== undefined && query.agent.length > 0) {
    if (query.agent.length > AGENT_NAME_MAX_LENGTH) {
      return { error: "invalid_param", field: "agent" };
    }
    agent = query.agent;
  }

  // selected — only 'true' / 'false' accepted, else rejected.
  let selected: boolean | null = null;
  if (query.selected !== undefined) {
    if (query.selected === "true") {
      selected = true;
    } else if (query.selected === "false") {
      selected = false;
    } else {
      return { error: "invalid_param", field: "selected" };
    }
  }

  // limit — 1..LIST_LIMIT_MAX, default LIST_LIMIT_DEFAULT.
  const limitResult = parseIntInRange(query.limit, "limit", 1, LIST_LIMIT_MAX, LIST_LIMIT_DEFAULT);
  if ("error" in limitResult) {
    return limitResult;
  }

  // offset — 0..LIST_OFFSET_MAX, default 0.
  const offsetResult = parseIntInRange(query.offset, "offset", 0, LIST_OFFSET_MAX, 0);
  if ("error" in offsetResult) {
    return offsetResult;
  }

  return {
    days: daysResult.value,
    agent,
    selected,
    limit: limitResult.value,
    offset: offsetResult.value,
  };
}

// registration

export async function registerTelemetryRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/telemetry/activation", handleCreate);
  app.get("/api/telemetry/activations", handleList);
}

// POST /api/telemetry/activation

async function handleCreate(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<CreateActivationResponse | TelemetryErrorBody> {
  const start = Date.now();

  const parsed = parseBody(request.body);
  if ("error" in parsed) {
    return reply.code(400).send({
      error: "invalid_body",
      field: parsed.field,
      allowed: parsed.field === "source" ? Array.from(ALLOWED_SOURCES) : undefined,
    } satisfies TelemetryErrorBody);
  }

  const prisma = getPrisma();
  try {
    const row = await insertActivation(prisma, parsed);
    if (row === undefined) {
      // Empty RETURNING means a PG/Prisma-level anomaly — surface as 5xx.
      request.log.error(
        { route: "/api/telemetry/activation" },
        "INSERT core.skill_activations returned no row",
      );
      return reply.code(500).send({
        error: "internal_error",
        message: "insert returned no row",
      } satisfies TelemetryErrorBody);
    }
    request.log.info(
      {
        route: "/api/telemetry/activation",
        durationMs: Date.now() - start,
        id: row.id.toString(),
        source: parsed.source,
        selected: parsed.selected,
      },
      "skill activation recorded",
    );
    reply.code(201);
    return {
      id: bigintToNumber(row.id),
      occurred_at: row.occurred_at.toISOString(),
    };
  } catch (error) {
    request.log.error(
      { err: error, route: "/api/telemetry/activation" },
      "skill activation INSERT failed",
    );
    return reply.code(503).send({
      error: "database_unavailable",
    } satisfies TelemetryErrorBody);
  }
}

// GET /api/telemetry/activations

async function handleList(
  request: FastifyRequest<{ Querystring: ListActivationsQuery }>,
  reply: FastifyReply,
): Promise<ListActivationsResponse | TelemetryErrorBody> {
  const start = Date.now();

  const parsed = parseListQuery(request.query);
  if ("error" in parsed) {
    return reply.code(400).send({
      error: "invalid_param",
      field: parsed.field,
    } satisfies TelemetryErrorBody);
  }

  const scope = await buildActivationListScope(parsed);

  const prisma = getPrisma();
  try {
    const {
      rows,
      summaryTotal,
      summarySelected,
      summaryUnselected,
      overallFpRate,
      falsePositiveRows,
    } = await loadActivationList(prisma, scope, parsed.limit, parsed.offset);
    // total == summaryTotal (COUNT(*) over the same WHERE).
    const total = summaryTotal;

    request.log.info(
      {
        route: "/api/telemetry/activations",
        durationMs: Date.now() - start,
        days: parsed.days,
        total,
        returned: rows.length,
      },
      "skill activations list complete",
    );

    return {
      total,
      rows,
      summary: {
        total_activations: summaryTotal,
        selected_count: summarySelected,
        unselected_count: summaryUnselected,
        overall_false_positive_rate: overallFpRate,
        false_positive_by_dimension: falsePositiveRows,
      },
      filter: {
        days: parsed.days,
        agent: parsed.agent,
        selected: parsed.selected,
        limit: parsed.limit,
        offset: parsed.offset,
      },
      fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    request.log.error(
      { err: error, route: "/api/telemetry/activations" },
      "skill activations list failed",
    );
    return reply.code(503).send({
      error: "database_unavailable",
    } satisfies TelemetryErrorBody);
  }
}
