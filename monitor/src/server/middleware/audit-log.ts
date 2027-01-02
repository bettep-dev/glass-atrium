// Audit-log middleware: fire-and-forget monitor.audit_log INSERT for every mutating /api/* response.
// Registered in app.ts (buildApp) after registerRoutes(), before main.ts calls app.listen(); covers the ROUTE_RESOURCE routes.
// Safety bar: INSERT is not awaited (zero added latency); a failed/slow audit must NEVER block/delay/fail the mutation.
// Hook failure = silent log only. Scope: mutating methods (POST/PUT/PATCH/DELETE) on covered routes only (reads/other routes ignored).
// Exception: a handler whose row is itself the record (insertAudit) awaits it, and the hook then skips that response.
// Exception: an AWAITED_INTENT_ROUTES route gets its row awaited before the handler (no row → 503, handler never runs), closed on response.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Prisma } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { logger } from "../logger.js";
import type { RemoteAuditWriter } from "../remote/gate.js";
// Shared with the request gate — this hook must observe exactly the set the gate judges.
import { MUTATION_METHODS } from "../request-guards.js";

// The monitor page's actor: every covered route the page drives (the owner routes admit only its origin).
export const AUDIT_ACTOR = "monitor-web";

// An act of the monitor itself, which no request's own row records.
const MONITOR_ACTOR = "monitor";

const HELD_CALL_RESOURCE = "queue-held-call";

// audit_log.actor is VarChar(64); a session id is a 36-char UUID, so the cap only guards a malformed caller.
const ACTOR_MAX_LENGTH = 64;
// A session-side row whose input named no session (refused before or at the parse) → the session is unknown, still not the page.
const UNKNOWN_SESSION = "-";

// VarChar64 defensive cap on action_kind — resource+verb never reaches it, but a malformed/oversized route key must not throw a length error into the path.
const ACTION_KIND_MAX = 64;

// Covered mutation routes → resource label (route key = Fastify routeOptions.url, :id/:rootId preserved).
// Hand-maintained superset: a new mutation route unregistered here goes silently un-audited.
// The coverage-drift guard test introspects the production route barrel, so it fails when a
// registered mutating route is in neither this map nor the test's NON_AUDITED_MUTATIONS allowlist
// — the allowlist is the sanctioned way to declare a mutation route deliberately un-audited.
export const ROUTE_RESOURCE: ReadonlyMap<string, string> = new Map([
  ["/api/clauded-docs", "clauded-docs"],
  ["/api/clauded-docs/:id", "clauded-docs"],
  ["/api/clauded-docs/group", "clauded-docs-group"],
  ["/api/clauded-docs/ungroup", "clauded-docs-group"],
  ["/api/clauded-docs/group/:rootId/reorder", "clauded-docs-group"],
  ["/api/improvement/:id/approve", "improvement"],
  ["/api/improvement/:id/reject", "improvement"],
  ["/api/model-config", "model-config"],
  // Agent model and effort lines: the row names each agent and its old → new pin and level, never the request body
  ["/api/model-config/agents", "model-config"],
  // Registry mutation — the agent roster is the exact class the audit log exists for.
  // target_id stays null (:name is not numeric); the handler attaches the name via AuditChangeCarrier.
  ["/api/agents/:name", "agents"],
  // Self-update control plane — applies a release to the live install (irreversible, host-wide).
  ["/api/dashboard/update", "self-update"],
  // Owner queue: every owner decision on an item; the body (answer text) is never recorded.
  ["/api/queue/owner/items/:id/answer", "queue-item"],
  ["/api/queue/owner/items/:id/later", "queue-item"],
  ["/api/queue/owner/items/:id/seen", "queue-item"],
  ["/api/queue/owner/items/:id/reply", "queue-item"],
  ["/api/queue/owner/items/:id/resend", "queue-item"],
  ["/api/queue/owner/items/:id/remove", "queue-item"],
  ["/api/queue/owner/items/:id/send-on", "queue-item"],
  // Owner message send: one row per send; the handler attaches the send's item ids and whether this request created them, never the text.
  ["/api/queue/owner/messages/send", "queue-message"],
  ["/api/queue/relay", "queue-relay"],
  // Owner redaction of a relay's text: the row names the relay (target id) and the page-origin signal that admitted it
  ["/api/queue/owner/items/:id/redact", "queue-relay"],
  // Secret-scan approvals, session-only as the relay: the store is process memory → this row is the one durable trace; session + request id, never a line or hash
  ["/api/queue/scan-approvals", "queue-scan-approval"],
  ["/api/queue/scan-approvals/consume", "queue-scan-approval"],
  // Permission-prompt reports, session-only: the row names the session and the report, never a tool, an agent or a target
  ["/api/queue/permission-prompts", "queue-permission-prompt"],
  ["/api/queue/permission-prompts/end", "queue-permission-prompt"],
  // A held permission call, session-only: this row is the start of the hold and insertHeldCallEnd writes its end → the hook's polls
  // between them (ask, collect) are not covered, as each would add a row every few seconds
  ["/api/queue/held-calls/open", HELD_CALL_RESOURCE],
  // The owner's press on one: the row names the call, the door and a device's id, never the one-time value or its hash
  ["/api/queue/owner/held-calls/:id/press", HELD_CALL_RESOURCE],
  // The owner's raise of a waiting call: the row names its lock and its entry, never the project
  ["/api/queue/owner/line/raise", "queue-line"],
  // Session image upload: the row's change names the uploading session and the stored image id, never the bytes or the name
  ["/api/queue/attachments", "queue-image"],
  // Session lifecycle (SessionStart / SessionEnd and a name update): one row per call, naming the session, never its paths or name
  ["/api/queue/sessions/register", "queue-session"],
  ["/api/queue/sessions/deregister", "queue-session"],
  // Browser notifications on and off: the row names the subscription's number, a fixed refusal code or the counts of an "off in all", never an address or a key
  ["/api/queue/owner/push/subscribe", "queue-push"],
  ["/api/queue/owner/push/unsubscribe", "queue-push"],
]);

// Covered routes a session calls, never the page: the row's actor is `session:<id>` of the session the parsed input names.
export const SESSION_ACTOR_ROUTES: ReadonlySet<string> = new Set([
  "/api/queue/sessions/register",
  "/api/queue/sessions/deregister",
  "/api/queue/relay",
  "/api/queue/scan-approvals",
  "/api/queue/scan-approvals/consume",
  "/api/queue/permission-prompts",
  "/api/queue/permission-prompts/end",
  "/api/queue/held-calls/open",
  "/api/queue/attachments",
]);

// Routes whose effect no later rollback takes back → the trail must hold the attempt first: the files a handler writes with no transaction
// (the agent files, a raise in the machine's waiting line), and the messages a new push subscription makes the monitor send.
// Turning notifications off is no such route → it runs even when no row can be written.
export const AWAITED_INTENT_ROUTES: ReadonlySet<string> = new Set([
  "/api/model-config/agents",
  "/api/queue/owner/line/raise",
  "/api/queue/owner/push/subscribe",
]);

/** Curated identifiers of what a mutation acted on (ids, names, changed field names) → never a body or credential value. */
export type AuditTarget = Readonly<Record<string, unknown>>;

// Single-writer enrichment seam: a handler may attach a curated old→new diff or target — never the raw request body (PII/secret guard).
// Loopback: the middleware merges it as `change` for covered routes and stays the ONLY audit-row writer for the route
// (model-config AC-9: exactly 1 row per PUT). Remote: the gate records it as the row's `target` with the outcome, every route.
export interface AuditChangeCarrier {
  auditChange?: AuditTarget;
  /** Set by insertAudit once its row is written → the onResponse hook writes no second row for the response. */
  isAuditWritten?: boolean;
  /** The awaited intent row of an AWAITED_INTENT_ROUTES request → the onResponse hook closes it in place of an INSERT. */
  auditIntentId?: bigint;
  /** The session a SESSION_ACTOR_ROUTES request's parsed input names → the row's actor. */
  auditSessionId?: string;
}

export function setAuditTarget(request: FastifyRequest, target: AuditTarget): void {
  (request as FastifyRequest & AuditChangeCarrier).auditChange = target;
}

/** Record the session a request's validated input names; only a SESSION_ACTOR_ROUTES row reads it as its actor. */
export function setAuditSession(request: FastifyRequest, sessionId: string): void {
  (request as FastifyRequest & AuditChangeCarrier).auditSessionId = sessionId;
}

/** `session:<id | ->` → the actor of a row a session's call writes. */
export function getSessionActor(sessionId: string | undefined): string {
  return `session:${sessionId ?? UNKNOWN_SESSION}`.slice(0, ACTOR_MAX_LENGTH);
}

// HTTP method → coarse verb. The route's literal suffix (e.g. 'approve', 'reorder') is a
// more specific verb when present and takes precedence (see deriveActionKind).
const METHOD_VERB: Readonly<Record<string, string>> = {
  POST: "create",
  PUT: "update",
  PATCH: "update",
  DELETE: "delete",
};

type AuditResultCode = "success" | "blocked" | "error";

/** A response's status, and the result it records when the status alone does not decide it (a 503 refusal is blocked). */
export interface AuditOutcome {
  statusCode: number;
  resultCode?: AuditResultCode;
}

interface AuditSnapshot {
  actor: string;
  actionKind: string;
  resultCode: AuditResultCode;
  targetTable: string;
  targetId: bigint | null;
  payload: Record<string, unknown> | null;
}

/**
 * Extract the Fastify v5 route key (pattern URL with :id segments preserved).
 * Returns null when route matching failed — an unmatched route is not audited
 * (audit cardinality stays bounded to the known mutation routes).
 */
function extractRouteKey(request: FastifyRequest): string | null {
  const routeUrl = request.routeOptions?.url;
  return typeof routeUrl === "string" && routeUrl.length > 0 ? routeUrl : null;
}

/**
 * Map an HTTP status to the AuditResultCode enum.
 *   2xx → success · 4xx → blocked (validation / not-found / forbidden) · 5xx → error.
 *   1xx/3xx fall through to success (no mutation rejection occurred).
 */
export function deriveResultCode(statusCode: number): AuditResultCode {
  if (statusCode >= 500) {
    return "error";
  }
  if (statusCode >= 400) {
    return "blocked";
  }
  return "success";
}

/**
 * Derive action_kind as '<resource>.<verb>'.
 * The route's trailing literal segment (approve / reject / ungroup / reorder)
 * is a more meaningful verb than the bare HTTP method, so it wins when the last path segment
 * is a non-parameter literal; otherwise the method verb (create/update/delete) is used.
 */
function deriveActionKind(routeKey: string, method: string, resource: string): string {
  const segments = routeKey.split("/").filter((s) => s.length > 0);
  const last = segments[segments.length - 1] ?? "";
  // A literal trailing segment (not a :param, not the resource root) is the specific verb.
  // Root check compares against the entry's resource label — a collection-root route (/api/model-config) falls through to the method verb.
  const literalVerb =
    last.length > 0 && !last.startsWith(":") && last !== resource ? last : null;
  const verb = literalVerb ?? METHOD_VERB[method] ?? method.toLowerCase();
  const kind = `${resource}.${verb}`;
  return kind.length > ACTION_KIND_MAX ? kind.slice(0, ACTION_KIND_MAX) : kind;
}

/**
 * Extract the numeric target id from route params (:id or :rootId), when present.
 * Returns null on absence or non-numeric value — target_id is a nullable column.
 */
export function extractTargetId(request: FastifyRequest): bigint | null {
  const params = request.params as Record<string, unknown> | undefined;
  if (!params) {
    return null;
  }
  const raw = params.id ?? params.rootId;
  if (typeof raw !== "string" && typeof raw !== "number") {
    return null;
  }
  const asString = String(raw);
  // BigInt() throws on non-integer text — guard with a digit check first (silent on miss).
  if (!/^\d+$/.test(asString)) {
    return null;
  }
  try {
    return BigInt(asString);
  } catch {
    return null;
  }
}

/**
 * Build a minimal, PII-free payload — only structural identifiers (method, matched route key, status).
 * The request body is NOT included (document content / user data = PII + secrets risk). A handler-attached
 * AuditChangeCarrier diff (curated, never the raw body) merges under `change`.
 */
function buildPayload(
  method: string,
  routeKey: string,
  statusCode: number,
  change: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const base: Record<string, unknown> = { method, route: routeKey, status_code: statusCode };
  return change === undefined ? base : { ...base, change };
}

/**
 * Register the audit-log hooks. Called by app.ts (buildApp) after registerRoutes(), before main.ts calls app.listen().
 * preHandler: an AWAITED_INTENT_ROUTES mutation awaits its intent row (`error`) → a failed INSERT answers 503 before the handler.
 * onResponse (post-send, zero latency) → skip non-mutating/uncovered routes and responses insertAudit recorded → fire-and-forget
 * INSERT, or the close of the request's intent row (not awaited) → failure = silent log + swallow (the mutation already completed).
 */
export function registerAuditLogHook(app: FastifyInstance): void {
  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const snapshot = getAuditSnapshot(request, { statusCode: reply.statusCode, resultCode: "error" });
    if (snapshot === null || !AWAITED_INTENT_ROUTES.has(request.routeOptions.url ?? "")) {
      return undefined;
    }
    try {
      (request as FastifyRequest & AuditChangeCarrier).auditIntentId = await insertAuditIntent(getPrisma(), snapshot);
    } catch (error) {
      request.log.error({ err: error, actionKind: snapshot.actionKind }, "audit-log middleware: intent row not written, mutation refused");
      return reply.code(503).send({ error: "audit_unavailable" });
    }
    return undefined;
  });
  app.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const snapshot = getAuditSnapshot(request, { statusCode: reply.statusCode });
      const carrier = request as FastifyRequest & AuditChangeCarrier;
      if (snapshot === null || carrier.isAuditWritten === true) {
        return;
      }
      const write = carrier.auditIntentId === undefined ? writeAuditRow(getPrisma(), snapshot) : updateAuditRow(getPrisma(), carrier.auditIntentId, snapshot);
      // Fire-and-forget — not awaited; void marks the intentionally floating promise.
      void write.catch((error: unknown) => {
        // Silent — the response was already sent, so no user impact.
        app.log.warn({ err: error, actionKind: snapshot.actionKind }, "audit-log middleware: INSERT failed (continuing in degraded mode)");
      });
    } catch (error) {
      // Must not affect response handling — silent log.
      app.log.warn(
        { err: error, url: request.url },
        "audit-log middleware: snapshot capture failed",
      );
    }
  });
}

/**
 * Awaited row for a response its handler records itself (a relay refusal, an owner's redaction, removal or send to another session), in place of the hook's.
 * @param outcome - the status the handler is about to answer with
 * @param db - a transaction client → the row commits or rolls back with the handler's own write
 * @throws on an uncovered route or a failed INSERT → no row stands, so the hook writes the response's own row
 */
export async function insertAudit(request: FastifyRequest, outcome: AuditOutcome, db: Prisma.TransactionClient = getPrisma()): Promise<void> {
  const snapshot = getAuditSnapshot(request, outcome);
  if (snapshot === null) {
    throw new Error(`audit-log: ${request.method} ${request.routeOptions.url} is no audited mutation route`);
  }
  await writeAuditRow(db, snapshot);
  setAuditRecorded(request);
}

/** The response is already covered by a written row (its own, or a refusal window's one counted row) → the hook writes none. */
export function setAuditRecorded(request: FastifyRequest): void {
  (request as FastifyRequest & AuditChangeCarrier).isAuditWritten = true;
}

/**
 * The end of one held permission call, its start being the row of its `open` request: never a tool, an agent or call text.
 * Never rejects: a failed INSERT is logged and the call stays closed. Calls held when the monitor stops leave no end row.
 */
export async function insertHeldCallEnd(call: { id: string; sessionId: string }, reason: string): Promise<void> {
  const change = { sessionId: call.sessionId, callId: call.id, reason };
  try {
    await writeAuditRow(getPrisma(), {
      actor: MONITOR_ACTOR,
      actionKind: `${HELD_CALL_RESOURCE}.close`,
      resultCode: "success",
      targetTable: HELD_CALL_RESOURCE,
      targetId: null,
      payload: { change },
    });
  } catch (error) {
    logger.warn({ err: error, ...change }, "audit row of a held call's end not written");
  }
}

/** Row a mutating covered route's response records; null for a read, an unmatched or an uncovered route. */
function getAuditSnapshot(request: FastifyRequest, { statusCode, resultCode }: AuditOutcome): AuditSnapshot | null {
  const method = request.method.toUpperCase();
  const routeKey = extractRouteKey(request);
  const resource = routeKey === null ? undefined : ROUTE_RESOURCE.get(routeKey);
  if (!MUTATION_METHODS.has(method) || routeKey === null || resource === undefined) {
    return null;
  }
  return {
    actor: SESSION_ACTOR_ROUTES.has(routeKey) ? getSessionActor((request as FastifyRequest & AuditChangeCarrier).auditSessionId) : AUDIT_ACTOR,
    actionKind: deriveActionKind(routeKey, method, resource),
    resultCode: resultCode ?? deriveResultCode(statusCode),
    targetTable: resource,
    targetId: extractTargetId(request),
    payload: buildPayload(method, routeKey, statusCode, (request as FastifyRequest & AuditChangeCarrier).auditChange),
  };
}

/** Server-side NOW() for event_ts (avoids adapter-pg Date serialization). */
async function writeAuditRow(db: Prisma.TransactionClient, snapshot: AuditSnapshot): Promise<void> {
  const payloadJson = snapshot.payload === null ? null : JSON.stringify(snapshot.payload);
  await db.$executeRaw`
    INSERT INTO monitor.audit_log
      (event_ts, actor, action_kind, target_table, target_id, payload, result_code)
    VALUES (
      NOW(),
      ${snapshot.actor},
      ${snapshot.actionKind},
      ${snapshot.targetTable},
      ${snapshot.targetId},
      ${payloadJson}::jsonb,
      ${snapshot.resultCode}::monitor."AuditResultCode"
    )
  `;
}

// Intent payload names the attempt only → the status and target land with the close
async function insertAuditIntent(db: Prisma.TransactionClient, snapshot: AuditSnapshot): Promise<bigint> {
  const intent = JSON.stringify({ method: snapshot.payload?.method, route: snapshot.payload?.route });
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    INSERT INTO monitor.audit_log
      (event_ts, actor, action_kind, target_table, target_id, payload, result_code)
    VALUES (NOW(), ${snapshot.actor}, ${snapshot.actionKind}, ${snapshot.targetTable}, ${snapshot.targetId}, ${intent}::jsonb, 'error'::monitor."AuditResultCode")
    RETURNING id
  `;
  const id = rows[0]?.id;
  if (id === undefined) {
    throw new Error(`audit-log: intent INSERT returned no id (${snapshot.actionKind})`);
  }
  return id;
}

async function updateAuditRow(db: Prisma.TransactionClient, id: bigint, snapshot: AuditSnapshot): Promise<void> {
  const payloadJson = snapshot.payload === null ? null : JSON.stringify(snapshot.payload);
  await db.$executeRaw`
    UPDATE monitor.audit_log
    SET payload = ${payloadJson}::jsonb, result_code = ${snapshot.resultCode}::monitor."AuditResultCode"
    WHERE id = ${id}
  `;
}

/**
 * Remote listener audit rows, awaited by the remote gate before the handler (unlike the loopback hook above).
 * Intent row inserted as `error` → a crash mid-handler stays recorded as not succeeded; the result follows.
 */
export function buildRemoteAuditWriter(db: Prisma.TransactionClient = getPrisma()): RemoteAuditWriter {
  return {
    insertIntent: async ({ actor, method, route, targetId }) => {
      const row = await db.auditLog.create({
        data: {
          eventTs: new Date(),
          actor,
          actionKind: "remote.mutation",
          targetTable: ROUTE_RESOURCE.get(route) ?? null,
          targetId: targetId ?? null,
          payload: { method, route },
          resultCode: "error",
        },
        select: { id: true },
      });
      return row.id;
    },
    setResult: async (id, result, target) => {
      if (target === undefined) {
        await db.auditLog.update({ where: { id }, data: { resultCode: result } });
        return;
      }
      // one statement → the target lands with the outcome, beside the intent's method and route
      await db.$executeRaw`
        UPDATE monitor.audit_log
        SET result_code = ${result}::monitor."AuditResultCode",
            payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('target', ${JSON.stringify(target)}::jsonb)
        WHERE id = ${id}
      `;
    },
    insertEvent: async ({ actor, actionKind, result, payload, targetId }) => {
      await db.auditLog.create({
        data: {
          eventTs: new Date(),
          actor,
          actionKind,
          targetTable: targetId === undefined ? null : "remote_devices",
          targetId: targetId ?? null,
          payload: payload === undefined ? undefined : { ...payload },
          resultCode: result,
        },
      });
    },
  };
}
