// Owner queue API — the monitor's first encapsulated plugin (deliberately NOT fastify-plugin wrapped):
// its Host allowlist reaches only /api/queue/* routes, never a root route. No credential: a session route acts only on
// the session id it names; owner mutations (queue-owner.ts) additionally need the monitor page's own origin.

import os from "node:os";
import path from "node:path";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { getPrisma } from "../db.js";
import { classifyDbFailure } from "../db-failure.js";
import { insertAudit, setAuditRecorded, setAuditSession, setAuditTarget } from "../middleware/audit-log.js";
import { getMonitorPort } from "../monitor-port.js";
import { getCallerSignal } from "../page-reads.js";
import { type AnswerSettings, getAnswerSettings } from "../queue/answer-settings.js";
import { queueChanges } from "../queue/changes.js";
import { ackItem, claimPendingItems, getPendingCount, withdrawItem } from "../queue/delivery.js";
import { getQueueCliPath } from "../queue/envelope.js";
import { QueueRequestError } from "../queue/errors.js";
import { HELD_CALL_LIMIT, type OpenedCall, getCallAgentOrThrow, heldCalls } from "../queue/held-calls.js";
import { createSessionUpload, getQueueImageDir } from "../queue/images.js";
import { createItem, getClaimViews, getCount, getItemOrThrow, takeDeny, withdrawPromptItems } from "../queue/items.js";
import { getPeerSessions } from "../queue/owner-sessions.js";
import { type PendingAsk, PendingHoldService } from "../queue/pending-hold.js";
import { permissionPrompts } from "../queue/permission-prompts.js";
import { assertTextsClean, getPostTexts } from "../queue/post-scan.js";
import type { TargetDeps } from "../queue/prompt-target.js";
import { HeldCallWatchService, endAgentPrompt, endSessionPrompts } from "../queue/prompt-watch.js";
import { type RelayRefusal, createRelay, getRefusalResponse } from "../queue/relay.js";
import { getSecretScannerPath } from "../queue/relay-scan.js";
import { deregisterSession, findSessionState, putSessionName, registerSession } from "../queue/registry.js";
import { findClaudePath } from "../queue/resume-spawn.js";
import { secretRequests } from "../queue/scan-approvals.js";
import { buildHostAllowlistHook } from "../queue/request-gate.js";
import { hasBrowserSignal } from "../request-guards.js";
import { setNoStoreHeader } from "../response-headers.js";
import { putUsageFolder } from "../usage/store.js";
import {
  CALL_DIGEST_HEADER,
  ackBodySchema,
  deregisterBodySchema,
  heldCallClaimSchema,
  heldCallHeadersSchema,
  pendingBodySchema,
  pendingCountBodySchema,
  pendingHoldQuerySchema,
  postItemBodySchema,
  promptEndedBodySchema,
  promptOpenedBodySchema,
  registerRouteBodySchema,
  relayBodySchema,
  scanApprovalConsumeBodySchema,
  scanApprovalRegisterBodySchema,
  sessionBodySchema,
  sessionUploadQuerySchema,
} from "../queue/schemas.js";
import { ownerRoutesPlugin } from "./queue-owner.js";
import { type IdParams, handleItemRequest, handleParsed, handleQueueRequest, registerImageUploadRoute } from "./queue-request.js";

/** Title 200 + body 20000 + options 20000 chars at up to 4 UTF-8 bytes each, plus JSON framing. */
const POST_ROUTE_OPTIONS = { bodyLimit: 192 * 1024 } as const;
const SESSION_ONLY_ROUTE_OPTIONS = { ...POST_ROUTE_OPTIONS, onRequest: refuseBrowserRequest } as const;
/** The body is the call's own bytes, nothing around them. */
const HELD_CALL_ROUTE_OPTIONS = { bodyLimit: HELD_CALL_LIMIT.CALL_BYTES, onRequest: refuseBrowserRequest } as const;

export interface QueueRouteOptions {
  /** Port the Host allowlist and the page-origin leg pin (`127.0.0.1:<port>` · `localhost:<port>` · `[::1]:<port>`). */
  port: number;
  /** Home whose `.claude` / `.claude-<name>` directories are the only accepted config dirs. */
  homeDir: string;
  /** Installed queue CLI → the owner page's pull command names the real path on a non-default install. */
  cliPath: string;
  /** Queue image folder: the owner's and the sessions' uploads land here, the serve route and the session-side read name files in it. */
  imageDir: string;
  /** The install's secret scanner the relay and post routes run, fixed here so no request can name another. */
  scannerPath: string;
  /** The `claude` whose session listing the held calls are checked against, fixed here; null → no listing is ever read. */
  hostProgramPath: string | null;
  /** For a suite alone, which reads its own source; absent → getAnswerSettings, by its fixed path. */
  getAnswerSettings?: () => Promise<AnswerSettings>;
}

/** Defaults resolved at registration time (never import time) → a GA_ROOT set after import still wins. */
export function resolveQueueRouteOptions(): QueueRouteOptions {
  const gaRoot = process.env.GA_ROOT || path.join(os.homedir(), ".glass-atrium");
  return {
    port: getMonitorPort(),
    homeDir: os.homedir(),
    cliPath: getQueueCliPath(gaRoot),
    imageDir: getQueueImageDir(gaRoot),
    scannerPath: getSecretScannerPath(gaRoot),
    hostProgramPath: findClaudePath(),
  };
}

export async function registerQueueRoutes(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  await app.register(queuePlugin, options);
}

async function queuePlugin(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  app.addHook("onRequest", buildHostAllowlistHook(options.port));
  app.get("/api/queue/count", async (request, reply) =>
    handleQueueRequest(request, reply, { route: "/api/queue/count", work: () => getCount() }),
  );
  registerSessionRoutes(app, options.homeDir);
  registerItemRoutes(app, options.imageDir, options.scannerPath);
  registerPendingRoutes(app);
  registerAckRoute(app);
  registerWithdrawRoute(app);
  registerPeerRoute(app);
  registerRelayRoute(app, options.scannerPath);
  registerScanApprovalRoutes(app);
  registerPermissionPromptRoutes(app, options);
  await app.register(heldCallPlugin, options);
  await app.register(sessionUploadPlugin, options);
  await app.register(ownerRoutesPlugin, options);
}

function registerSessionRoutes(app: FastifyInstance, homeDir: string): void {
  app.post("/api/queue/sessions/register", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/sessions/register",
      schema: registerRouteBodySchema,
      input: request.body,
      work: (body): Promise<object> => {
        const isRegister = "cwd" in body;
        setAuditTarget(request, { sessionId: body.sessionId, kind: isRegister ? "register" : "name" });
        if (!isRegister) return putSessionName(body).then(() => ({ ok: true }));
        // ahead of the registration's own folder check, which refuses folders this list takes · not awaited → a store that fails or hangs changes no answer
        void putSessionFolder(request, body.configDir ?? null);
        return registerSession(body, homeDir);
      },
    }),
  );
  app.post("/api/queue/sessions/deregister", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/sessions/deregister",
      schema: deregisterBodySchema,
      input: request.body,
      work: async (body) => {
        setAuditTarget(request, { sessionId: body.sessionId });
        const result = await deregisterSession(body);
        if (result.isEnded) await endSessionPrompts(body.sessionId);
        return { ok: true, ...result };
      },
    }),
  );
}

/** Never rejects. The error stays out of the log: its text can name the folder, a path of the user. */
async function putSessionFolder(request: FastifyRequest, configDir: string | null): Promise<void> {
  try {
    const isListed = await getPrisma().$transaction((tx) => putUsageFolder(tx, configDir));
    if (!isListed) request.log.info("session's config folder not listed for the usage display: the list is full");
  } catch (error) {
    const { kind, sqlState } = classifyDbFailure(error);
    request.log.warn({ sqlstate: sqlState, db_failure_kind: kind }, "session's config folder not listed for the usage display: the store failed; its next start tries again");
  }
}

function registerItemRoutes(app: FastifyInstance, imageDir: string, scannerPath: string): void {
  app.post("/api/queue/items", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/items",
      schema: postItemBodySchema,
      input: request.body,
      // scanned before any lock or row; 201 only once the row exists → a failed post keeps its own error status
      work: async (body) => {
        await assertTextsClean(scannerPath, getPostTexts(body), "the post's text");
        const created = await createItem(body);
        reply.code(201);
        return created;
      },
    }),
  );
  app.get<{ Params: IdParams }>("/api/queue/items/:id", async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/items/:id",
      schema: sessionBodySchema,
      input: request.query,
      work: (id, query) => getItemOrThrow(id, query.sessionId, imageDir),
    }),
  );
}

// A session's upload (an image, a text file or a PDF) in its own encapsulated plugin; the session id is an accounting and claim
// partition, not a credential (images.ts → createSessionUpload)
async function sessionUploadPlugin(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  registerImageUploadRoute(app, {
    route: "/api/queue/attachments",
    schema: sessionUploadQuerySchema,
    onRequest: refuseBrowserRequest,
    getUploader: (query) => query.sessionId,
    store: (bytes, query) => createSessionUpload(options.imageDir, bytes, query.name, query.sessionId, options.scannerPath),
  });
}

// The two asks of a waiting session: the wait's, which claims, and the listener's, which only counts; one service → one stop ends the held asks of both
function registerPendingRoutes(app: FastifyInstance): void {
  const holds = new PendingHoldService(queueChanges);
  // before the server waits for its open connections, which a held ask would keep to the end of its hold
  app.addHook("preClose", async () => holds.stop());
  registerPendingRoute(app, holds);
  registerPendingCountRoute(app, holds);
}

function registerPendingRoute(app: FastifyInstance, holds: PendingHoldService): void {
  app.post("/api/queue/pending", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/pending",
      schema: pendingBodySchema,
      input: request.body,
      work: async ({ sessionId, pid }) => {
        // a plain pull names no process to check again before a later claim → never held
        if (pid === undefined) return { items: await getClaimViews(await claimPendingItems(sessionId)) };
        const wish = getHoldWish(request, reply);
        const look = () => claimPendingItems(sessionId, { pid, caller: wish.caller });
        return { items: await getClaimViews(await holds.getAnswer({ ...wish, sessionId, look, hasAny: (claims) => claims.length > 0 })) };
      },
    }),
  );
}

function registerPendingCountRoute(app: FastifyInstance, holds: PendingHoldService): void {
  app.post("/api/queue/pending/count", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/pending/count",
      schema: pendingCountBodySchema,
      input: request.body,
      work: ({ sessionId, pid }) =>
        holds.getAnswer({ ...getHoldWish(request, reply), sessionId, look: () => getPendingCount(sessionId, { pid }), hasAny: (count) => count.answeredWaiting > 0 }),
    }),
  );
}

function getHoldWish(request: FastifyRequest, reply: FastifyReply): Pick<PendingAsk<unknown>, "holdMs" | "caller"> {
  const holdMs = pendingHoldQuerySchema.parse(request.query).holdS * 1_000;
  // the connection closes with its hold → one that a stop ended never keeps the closing listener until the keep-alive timeout
  if (holdMs > 0) reply.header("connection", "close");
  return { holdMs, caller: getCallerSignal(reply) };
}

function registerAckRoute(app: FastifyInstance): void {
  app.post<{ Params: IdParams }>("/api/queue/items/:id/ack", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/items/:id/ack",
      schema: ackBodySchema,
      input: request.body,
      work: async (id, body) => ({ result: await ackItem(id, body.sessionId, body.msgId) }),
    }),
  );
}

function registerWithdrawRoute(app: FastifyInstance): void {
  app.post<{ Params: IdParams }>("/api/queue/items/:id/withdraw", POST_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/items/:id/withdraw",
      schema: sessionBodySchema,
      input: request.body,
      work: (id, body) => withdrawItem(id, body.sessionId).then(() => ({ ok: true })),
    }),
  );
}

function registerPeerRoute(app: FastifyInstance): void {
  app.post("/api/queue/peers", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/peers",
      schema: sessionBodySchema,
      input: request.body,
      work: (body) => getPeerSessions(body.sessionId),
    }),
  );
}

function registerRelayRoute(app: FastifyInstance, scannerPath: string): void {
  app.post("/api/queue/relay", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/relay",
      schema: relayBodySchema,
      input: request.body,
      work: async (body) => {
        const outcome = await createRelay(body, scannerPath);
        if ("relay" in outcome) {
          reply.code(201);
          return outcome.relay;
        }
        const refusal = getRefusalResponse(body.sessionId, outcome.refusal);
        await recordRelayRefusal(request, outcome.refusal, refusal);
        reply.code(refusal.statusCode);
        return refusal.body;
      },
    }),
  );
}

// The secret-scan hook's two calls; every reply carries ids only, never a line or a hash
function registerScanApprovalRoutes(app: FastifyInstance): void {
  app.post("/api/queue/scan-approvals", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/scan-approvals",
      schema: scanApprovalRegisterBodySchema,
      input: request.body,
      work: async (body) => {
        const requestId = secretRequests.create(body);
        setAuditTarget(request, { sessionId: body.sessionId, requestId });
        request.log.info({ requestId }, "scan approval request registered");
        return { requestId };
      },
    }),
  );
  app.post("/api/queue/scan-approvals/consume", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/scan-approvals/consume",
      schema: scanApprovalConsumeBodySchema,
      input: request.body,
      work: async (body) => {
        const requestId = secretRequests.consume(body);
        setAuditTarget(request, requestId === null ? { sessionId: body.sessionId } : { sessionId: body.sessionId, requestId });
        if (requestId === null) {
          reply.code(409);
          return { error: "scan_approval_refused", decision: "refuse" };
        }
        request.log.info({ requestId }, "scan approval consumed — the write it covers passes once");
        return { decision: "pass", requestId };
      },
    }),
  );
}

// The permission-prompt hook's two calls: an unauthenticated claim, for display only; neither decides, allows, denies or answers a prompt
function registerPermissionPromptRoutes(app: FastifyInstance, targetDeps: TargetDeps): void {
  app.post("/api/queue/permission-prompts", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/permission-prompts",
      schema: promptOpenedBodySchema,
      input: request.body,
      work: async (body) => {
        const opened = await permissionPrompts.open(body, targetDeps);
        // the agent opened a prompt in a later turn → its earlier one is over
        if (opened.replacedId !== null) await withdrawPromptItems({ promptReportId: opened.replacedId });
        return getPromptReply(request, body.sessionId, opened.id);
      },
    }),
  );
  app.post("/api/queue/permission-prompts/end", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/permission-prompts/end",
      schema: promptEndedBodySchema,
      input: request.body,
      work: async (body) => getPromptReply(request, body.sessionId, await endAgentPrompt(body.sessionId, body.agentId)),
    }),
  );
}

// The reply and the audit row name the same report; null = the end touched none
function getPromptReply(request: FastifyRequest, sessionId: string, reportId: string | null): { reportId: string | null } {
  setAuditTarget(request, { sessionId, reportId });
  return { reportId };
}

// The permission hook's three calls for the one it waits on: hand it in, keep asking, take the owner's deny; nothing here makes one.
// Its own encapsulated plugin → the raw-bytes parser and the no-store mark reach these three alone
async function heldCallPlugin(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  app.addHook("onSend", setNoStoreHeader);
  registerHeldCallOpenRoute(app, options);
  registerHeldCallClaimRoutes(app);
}

function registerHeldCallOpenRoute(app: FastifyInstance, options: QueueRouteOptions): void {
  const readSettings = options.getAnswerSettings ?? getAnswerSettings;
  const watcher = new HeldCallWatchService(options.hostProgramPath);
  app.addHook("onClose", () => watcher.stop());
  app.post("/api/queue/held-calls/open", HELD_CALL_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/held-calls/open",
      schema: heldCallHeadersSchema,
      input: request.headers,
      work: async ({ [CALL_DIGEST_HEADER]: digest }) => {
        const opened = await openHeldCall(request, digest, readSettings);
        watcher.watch(opened.id);
        // not awaited → the hook's hold waits for no scan; its card shows no program until then
        void heldCalls.putProgram(opened.id, options).catch((error: unknown) => request.log.warn({ err: error, callId: opened.id }, "held call's program not searched — its card shows the tool alone"));
        reply.code(201);
        return opened;
      },
    }),
  );
}

function registerHeldCallClaimRoutes(app: FastifyInstance): void {
  // No look at the session here: a reported end would otherwise end the hold, as its hook could no longer ask
  app.post("/api/queue/held-calls/ask", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/held-calls/ask",
      schema: heldCallClaimSchema,
      input: request.body,
      work: async ({ id, nonce }) => ({ isHeld: heldCalls.ask(id, nonce), hasAnswer: heldCalls.hasAnswer(id, nonce) }),
    }),
  );
  // Nothing to collect reads alike for an unknown call, a wrong value, a deny already taken and a call never pressed
  app.post("/api/queue/held-calls/collect", SESSION_ONLY_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/held-calls/collect",
      schema: heldCallClaimSchema,
      input: request.body,
      work: async ({ id, nonce }) => takeDeny(id, nonce) ?? { answer: null },
    }),
  );
}

/** Every check before the store's own leaves each held call as it was, whoever's call this claims to be. */
async function openHeldCall(request: FastifyRequest, digest: string, readSettings: () => Promise<AnswerSettings>): Promise<OpenedCall> {
  // a body of another type was parsed, so its bytes are gone → empty, which the store's own check refuses
  const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
  const { sessionId } = getCallAgentOrThrow(bytes);
  setAuditSession(request, sessionId);
  if ((await readSettings()).level === "off") {
    throw new QueueRequestError(409, "answering_off", "answering from the Queue page is off, so no call is held");
  }
  await assertSessionLive(sessionId);
  const opened = heldCalls.open(bytes, digest);
  setAuditTarget(request, { sessionId, callId: opened.id });
  request.log.info({ callId: opened.id }, "permission call held");
  return opened;
}

async function assertSessionLive(sessionId: string): Promise<void> {
  const state = await findSessionState(sessionId);
  if (state === null) throw new QueueRequestError(404, "unknown_session", "session not registered");
  if (state !== "live") throw new QueueRequestError(409, "session_not_live", "the session is not live, so its call is not held");
}

async function recordRelayRefusal(request: FastifyRequest, outcome: RelayRefusal, refusal: ReturnType<typeof getRefusalResponse>): Promise<void> {
  if (outcome.isRecorded === false) {
    setAuditRecorded(request);
    return;
  }
  setAuditTarget(request, refusal.record);
  await insertAudit(request, { statusCode: refusal.statusCode, resultCode: "blocked" }).catch((error: unknown) => {
    request.log.error({ err: error, route: "/api/queue/relay", reason: outcome.reason }, "relay refusal audit row not written — the refusal is still returned");
  });
}

async function refuseBrowserRequest(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!hasBrowserSignal(request.headers)) return;
  request.log.warn({ route: request.routeOptions.url, method: request.method }, "browser request refused on a session-only queue route");
  await reply.code(403).send({ error: "browser_request_refused" });
}
