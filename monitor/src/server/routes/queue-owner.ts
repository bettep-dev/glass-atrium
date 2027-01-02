// Owner routes of the queue (/api/queue/owner/*): no sign-in; every request, read or state change (message send included), must come from the monitor's own page.
// A child of the queue plugin → the Host allowlist runs before the page-origin hook, which a DNS-rebound page would pass.

import type { Readable } from "node:stream";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { isLoopbackHost } from "../host-guard.js";
import { resolveAtriumRoot } from "../install-root.js";
import { type AuditChangeCarrier, type AuditTarget, insertAudit, setAuditTarget } from "../middleware/audit-log.js";
import { type AnswerSettings, getAnswerSettings } from "../queue/answer-settings.js";
import { ChangeStreamService } from "../queue/change-stream.js";
import { queueChanges } from "../queue/changes.js";
import { QueueRequestError } from "../queue/errors.js";
import { createImage, getImageFileOrThrow } from "../queue/images.js";
import { type ActRecord, putAnswer, putLater, putPress, putRedaction, putRemoval, putReply, putResend, putSeen, putSendOn } from "../queue/owner-items.js";
import { getCallViewOrThrow, getOwnerItemOrThrow, getOwnerItems, getOwnerOrders, getRecentResumes, getScanApprovalLinesOrThrow } from "../queue/owner-views.js";
import { createMessages, getOwnerSessions } from "../queue/owner-sessions.js";
import { type PageOriginCarrier, buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import {
  answerBodySchema,
  emptyBodySchema,
  heldCallPressSchema,
  heldCallViewSchema,
  imageServeSchema,
  imageUploadQuerySchema,
  lineRaiseBodySchema,
  messageBodySchema,
  ownerListQuerySchema,
  ownerOrdersQuerySchema,
  ownerSessionsQuerySchema,
  recentResumesQuerySchema,
  replyBodySchema,
  sendOnBodySchema,
} from "../queue/schemas.js";
import { WaitingLineProvider, getWaitScriptPath } from "../queue/waiting-line.js";
import { WorkPanelProvider, getDevicePanel, getMachineScriptPath } from "../queue/work-panel.js";
import { getAdmittedDevice } from "../remote/gate.js";
import type { PageOriginSignal } from "../request-guards.js";
import { getAttachmentDisposition } from "../response-headers.js";
import type { QueueRouteOptions } from "./queue.js";
import { type IdParams, handleItemRequest, handleParsed, registerImageUploadRoute } from "./queue-request.js";

/** Answer, reply or message text 20000 chars at up to 4 UTF-8 bytes each, plus 20 session ids and JSON framing. */
const OWNER_ROUTE_OPTIONS = { bodyLimit: 96 * 1024 } as const;
// An image is shown by the page's <img> or saved as a file, a session's file only saved: never sniffed into a document, never run, never embedded by another site
const IMAGE_SERVE_HEADERS = {
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'none'; sandbox",
  "cache-control": "private, max-age=31536000, immutable",
} as const;
// a captured line or a held call may hold a real secret, the machine's waiting line and work panel a client's folder name → no cache on the Mac, the phone or between them keeps a copy
const NO_COPY_HEADERS = { "cache-control": "private, no-store" } as const;

type ItemTransition = (id: number, request: FastifyRequest) => Promise<void>;

export async function ownerRoutesPlugin(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  app.addHook("onRequest", buildPageOriginHook(getPageOrigins(options.port)));
  registerReadRoutes(app, options.cliPath);
  registerChangeStreamRoute(app);
  registerScanApprovalReadRoute(app);
  registerCallViewRoute(app, options.scannerPath);
  registerPressRoute(app, options.getAnswerSettings ?? getAnswerSettings);
  registerRecentResumesRoute(app);
  registerOrderHistoryRoute(app);
  // one for both routes → a raise drops the answer the read keeps
  const line = new WaitingLineProvider(getWaitScriptPath(resolveAtriumRoot()));
  registerLineRoute(app, line);
  registerLineRaiseRoute(app, line);
  registerWorkPanelRoute(app);
  registerRelayRoutes(app);
  registerAnswerRoutes(app);
  registerSessionRoutes(app);
  await app.register(imageUploadPlugin, options);
  registerImageServeRoute(app, options.imageDir);
  registerTransitionRoute(app, "later", putLater);
  registerTransitionRoute(app, "seen", putSeen);
  registerTransitionRoute(app, "resend", putResend);
  registerTransitionRoute(app, "remove", (id, request) => putAuditedAct(request, (record) => putRemoval(id, record)));
  registerSendOnRoute(app);
}

function registerReadRoutes(app: FastifyInstance, cliPath: string): void {
  app.get("/api/queue/owner/items", async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/owner/items",
      schema: ownerListQuerySchema,
      input: request.query,
      work: async (query) => ({ ...(await getOwnerItems(query)), cliPath }),
    }),
  );
  app.get<{ Params: IdParams }>("/api/queue/owner/items/:id", async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id",
      schema: emptyBodySchema,
      input: request.query,
      work: (id) => getOwnerItemOrThrow(id),
    }),
  );
}

// logLevel: a page opens a new stream every few minutes → no request line for each, while a refusal's warning stays
function registerChangeStreamRoute(app: FastifyInstance): void {
  const streams = new ChangeStreamService(queueChanges);
  // before the server waits for its open connections, which a stream would hold to the end of its life
  app.addHook("preClose", async () => streams.stop());
  app.get("/api/queue/owner/changes", { logLevel: "warn" }, async (request, reply) => {
    // set before the query check → its 400 carries it too
    reply.headers(NO_COPY_HEADERS);
    return handleParsed(request, reply, {
      route: "/api/queue/owner/changes",
      schema: emptyBodySchema,
      input: request.query,
      work: async () => createStreamReplyOrThrow(streams, request, reply),
    });
  });
}

function createStreamReplyOrThrow(streams: ChangeStreamService, request: FastifyRequest, reply: FastifyReply): Readable | "" {
  // the reply to a HEAD has no body → no stream is opened for it
  const stream = request.method === "HEAD" ? "" : streams.createStreamOrThrow(getAdmittedDevice(request)?.id ?? null);
  // the connection closes with its stream → an ended stream never holds a closing listener until the keep-alive timeout
  reply.headers({ "content-type": "text/event-stream; charset=utf-8", connection: "close" });
  return stream;
}

function registerScanApprovalReadRoute(app: FastifyInstance): void {
  app.get<{ Params: IdParams }>("/api/queue/owner/items/:id/scan-approval", async (request, reply) => {
    // set before the id and query checks → their 400s carry it too
    reply.headers(NO_COPY_HEADERS);
    return handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/scan-approval",
      schema: emptyBodySchema,
      input: request.query,
      work: (id) => getScanApprovalLinesOrThrow(id),
    });
  });
}

// The page on this Mac alone: the remote gate refuses the route's class to a registered device
function registerCallViewRoute(app: FastifyInstance, scannerPath: string): void {
  app.get("/api/queue/owner/held-calls/:id", async (request, reply) => {
    // set before the id and query checks → their 400s carry it too
    reply.headers(NO_COPY_HEADERS);
    return handleParsed(request, reply, {
      route: "/api/queue/owner/held-calls/:id",
      schema: heldCallViewSchema,
      input: { params: request.params, query: request.query },
      work: ({ params }) => getCallViewOrThrow(params.id, scannerPath),
    });
  });
}

// The page on this Mac and a registered device send it alike; the device the gate admitted, never the body, says which one pressed
function registerPressRoute(app: FastifyInstance, getSettings: () => Promise<AnswerSettings>): void {
  app.post("/api/queue/owner/held-calls/:id/press", async (request, reply) => {
    // set before the id and body checks → their 400s carry it too
    reply.headers(NO_COPY_HEADERS);
    return handleParsed(request, reply, {
      route: "/api/queue/owner/held-calls/:id/press",
      schema: heldCallPressSchema,
      input: { params: request.params, body: request.body },
      work: async ({ params: { id }, body }) => {
        const device = getAdmittedDevice(request);
        const source = device === null ? ({ door: "local", deviceId: null } as const) : ({ door: "device", deviceId: device.id } as const);
        setAuditTarget(request, { callId: id, door: source.door, ...(device === null ? {} : { deviceId: String(device.id) }) });
        if ((await getSettings()).level === "off") throw new QueueRequestError(409, "answering_off", "answering from this page is off; answer in the session's terminal");
        return { ok: true, state: await putPress({ id, ...body }, source) };
      },
    });
  });
}

// page-level record: reads Delivery rows, not the owner list → a resume of a delivered item stays listed
function registerRecentResumesRoute(app: FastifyInstance): void {
  app.get("/api/queue/owner/resumes", async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/owner/resumes",
      schema: recentResumesQuerySchema,
      input: request.query,
      work: (query) => getRecentResumes(query),
    }),
  );
}

// every status, unlike the owner list → an order stays readable after its session receives it
function registerOrderHistoryRoute(app: FastifyInstance): void {
  app.get("/api/queue/owner/orders", async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/owner/orders",
      schema: ownerOrdersQuerySchema,
      input: request.query,
      work: (query) => getOwnerOrders(query),
    }),
  );
}

function registerLineRoute(app: FastifyInstance, provider: WaitingLineProvider): void {
  app.get("/api/queue/owner/line", async (request, reply) => {
    // set before the query check → its 400 carries it too
    reply.headers(NO_COPY_HEADERS);
    return handleParsed(request, reply, {
      route: "/api/queue/owner/line",
      schema: emptyBodySchema,
      input: request.query,
      work: () => provider.getLineOrThrow(),
    });
  });
}

// The page origin and the refusal of agent commands (hooks/block-owner-impersonation.sh) keep out a session that keeps to the rules, not a local program that forges the page
function registerLineRaiseRoute(app: FastifyInstance, provider: WaitingLineProvider): void {
  app.post("/api/queue/owner/line/raise", OWNER_ROUTE_OPTIONS, async (request, reply) => {
    // set before the body check → its 400 carries it too
    reply.headers(NO_COPY_HEADERS);
    return handleParsed(request, reply, {
      route: "/api/queue/owner/line/raise",
      schema: lineRaiseBodySchema,
      input: request.body,
      work: async (target) => {
        const signal = getPageOriginSignalOrThrow(request);
        // a refused or failed raise leaves a row too, which names the signal alone
        setAuditTarget(request, { signal });
        setAuditTarget(request, { ...(await provider.putRaise(target)), signal });
        return { ok: true };
      },
    });
  });
}

function registerWorkPanelRoute(app: FastifyInstance): void {
  const provider = new WorkPanelProvider(getMachineScriptPath(resolveAtriumRoot()));
  app.get("/api/queue/owner/work", async (request, reply) => {
    // set before the query check → its 400 carries it too
    reply.headers(NO_COPY_HEADERS);
    return handleParsed(request, reply, {
      route: "/api/queue/owner/work",
      schema: emptyBodySchema,
      input: request.query,
      work: async () => {
        const panel = await provider.getPanel();
        return isFromThisMac(request) ? panel : getDevicePanel(panel);
      },
    });
  });
}

/** By the connection itself: no admitted device alone would also hold for a request the remote gate failed to mark. */
function isFromThisMac(request: FastifyRequest): boolean {
  return isLoopbackHost(request.socket.remoteAddress ?? "") && getAdmittedDevice(request) === null;
}

function registerRelayRoutes(app: FastifyInstance): void {
  // Only the id: the marker is fixed server-side → a strict empty body refuses any replacement text
  app.post<{ Params: IdParams }>("/api/queue/owner/items/:id/redact", OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/redact",
      schema: emptyBodySchema,
      input: request.body,
      work: (id) => putAuditedAct(request, (record) => putRedaction(id, (tx) => record(tx, {}))).then(() => ({ ok: true })),
    }),
  );
}

function registerAnswerRoutes(app: FastifyInstance): void {
  app.post<{ Params: IdParams }>("/api/queue/owner/items/:id/answer", OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/answer",
      schema: answerBodySchema,
      input: request.body,
      work: (id, body) => putAnswer(id, body, getPageOriginSignalOrThrow(request)).then(() => ({ ok: true })),
    }),
  );
  app.post<{ Params: IdParams }>("/api/queue/owner/items/:id/reply", OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/reply",
      schema: replyBodySchema,
      input: request.body,
      work: (id, body) => putReply(id, body, getPageOriginSignalOrThrow(request)).then(() => ({ ok: true })),
    }),
  );
}

function registerSessionRoutes(app: FastifyInstance): void {
  app.get("/api/queue/owner/sessions", async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/owner/sessions",
      schema: ownerSessionsQuerySchema,
      input: request.query,
      work: (query) => getOwnerSessions(query),
    }),
  );
  app.post("/api/queue/owner/messages/send", OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/owner/messages/send",
      schema: messageBodySchema,
      input: request.body,
      work: async (body) => {
        const { isCreated, ...created } = await createMessages(body, getPageOriginSignalOrThrow(request));
        // a keyed repeat answers as the first send did, but its row says this request inserted nothing
        setAuditTarget(request, { itemIds: created.items.map((item) => item.id), isCreated });
        reply.code(201);
        return created;
      },
    }),
  );
}

// The owner's upload in its own encapsulated plugin; the parent's page-origin hook still runs first
async function imageUploadPlugin(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  registerImageUploadRoute(app, {
    route: "/api/queue/owner/images",
    schema: imageUploadQuerySchema,
    getUploader: () => null,
    store: (bytes, query) => createImage(options.imageDir, bytes, query.name, null),
  });
}

function registerImageServeRoute(app: FastifyInstance, imageDir: string): void {
  app.get("/api/queue/owner/images/:id", async (request, reply) =>
    handleParsed(request, reply, {
      route: "/api/queue/owner/images/:id",
      schema: imageServeSchema,
      input: { params: request.params, query: request.query },
      work: async ({ params, query }) => {
        const file = await getImageFileOrThrow(imageDir, params.id);
        // a session's text or PDF file is never shown inline, whatever the flag
        const isInline = query.download === undefined && file.isDrawn;
        const disposition = isInline ? `inline; filename="${file.fileName}"` : getAttachmentDisposition(file.downloadName, file.fileName);
        reply.headers({ ...IMAGE_SERVE_HEADERS, "content-type": file.mime, "content-disposition": disposition });
        return file.bytes;
      },
    }),
  );
}

function registerTransitionRoute(app: FastifyInstance, action: "later" | "seen" | "resend" | "remove", transition: ItemTransition): void {
  const route = `/api/queue/owner/items/:id/${action}`;
  app.post<{ Params: IdParams }>(route, OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route,
      schema: emptyBodySchema,
      input: request.body,
      work: (id) => transition(id, request).then(() => ({ ok: true })),
    }),
  );
}

// One receiving session is the only input → its own route beside the empty-body transitions
function registerSendOnRoute(app: FastifyInstance): void {
  app.post<{ Params: IdParams }>("/api/queue/owner/items/:id/send-on", OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/send-on",
      schema: sendOnBodySchema,
      input: request.body,
      work: (id, body) => putAuditedAct(request, (record) => putSendOn(id, body.sessionId, record)).then(() => ({ ok: true })),
    }),
  );
}

/**
 * Runs an owner act that writes its audit row in its own transaction: the row names what the act names and the page-origin signal.
 * A refused or rolled-back act leaves no such row → the response's own row stands in and names the signal alone.
 */
async function putAuditedAct(request: FastifyRequest, act: (record: ActRecord<AuditTarget>) => Promise<void>): Promise<void> {
  const signal = getPageOriginSignalOrThrow(request);
  try {
    await act((tx, target) => {
      setAuditTarget(request, { ...target, signal });
      return insertAudit(request, { statusCode: 200 }, tx);
    });
  } catch (error) {
    setAuditTarget(request, { signal });
    (request as FastifyRequest & AuditChangeCarrier).isAuditWritten = false;
    throw error;
  }
}

// The page-origin hook stamps every mutation it admits → no stamp is a wiring fault, still refused, never recorded
function getPageOriginSignalOrThrow(request: FastifyRequest): PageOriginSignal {
  const signal = (request as FastifyRequest & PageOriginCarrier).pageOriginSignal;
  if (signal === undefined) throw new QueueRequestError(403, "not_page_origin", "the request is not from the monitor page");
  return signal;
}
