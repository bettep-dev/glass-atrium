// Owner routes of the queue (/api/queue/owner/*): no sign-in; every request, read or state change (message send included), must come from the monitor's own page.
// A child of the queue plugin → the Host allowlist runs before the page-origin hook, which a DNS-rebound page would pass.

import type { FastifyInstance, FastifyRequest } from "fastify";

import type { Prisma } from "../../generated/prisma/client.js";
import { type AuditChangeCarrier, type AuditTarget, insertAudit, setAuditTarget } from "../middleware/audit-log.js";
import { QueueRequestError } from "../queue/errors.js";
import { createImage, getImageFileOrThrow } from "../queue/images.js";
import { putAnswer, putLater, putRedaction, putRemoval, putReply, putResend, putSeen, putSendOn } from "../queue/owner-items.js";
import { getOwnerItemOrThrow, getOwnerItems, getOwnerOrders, getRecentResumes, getScanApprovalLinesOrThrow } from "../queue/owner-views.js";
import { createMessages, getOwnerSessions } from "../queue/owner-sessions.js";
import { type PageOriginCarrier, buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import {
  answerBodySchema,
  emptyBodySchema,
  imageServeSchema,
  imageUploadQuerySchema,
  messageBodySchema,
  ownerListQuerySchema,
  ownerOrdersQuerySchema,
  ownerSessionsQuerySchema,
  recentResumesQuerySchema,
  replyBodySchema,
  sendOnBodySchema,
} from "../queue/schemas.js";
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
// a captured line may be a real secret → no cache on the Mac, the phone or between them keeps a copy
const SCAN_APPROVAL_HEADERS = { "cache-control": "private, no-store" } as const;

type ItemTransition = (id: number, request: FastifyRequest) => Promise<void>;

export async function ownerRoutesPlugin(app: FastifyInstance, options: QueueRouteOptions): Promise<void> {
  app.addHook("onRequest", buildPageOriginHook(getPageOrigins(options.port)));
  registerReadRoutes(app, options.cliPath);
  registerScanApprovalReadRoute(app);
  registerRecentResumesRoute(app);
  registerOrderHistoryRoute(app);
  registerRelayRoutes(app);
  registerAnswerRoutes(app);
  registerSessionRoutes(app);
  await app.register(imageUploadPlugin, options);
  registerImageServeRoute(app, options.imageDir);
  registerTransitionRoute(app, "later", putLater);
  registerTransitionRoute(app, "seen", putSeen);
  registerTransitionRoute(app, "resend", putResend);
  registerTransitionRoute(app, "remove", (id, request) => putAuditedWithdrawal(request, (record) => putRemoval(id, record)));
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

function registerScanApprovalReadRoute(app: FastifyInstance): void {
  app.get<{ Params: IdParams }>("/api/queue/owner/items/:id/scan-approval", async (request, reply) => {
    // set before the id and query checks → their 400s carry it too
    reply.headers(SCAN_APPROVAL_HEADERS);
    return handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/scan-approval",
      schema: emptyBodySchema,
      input: request.query,
      work: (id) => getScanApprovalLinesOrThrow(id),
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

function registerRelayRoutes(app: FastifyInstance): void {
  // Only the id: the marker is fixed server-side → a strict empty body refuses any replacement text
  app.post<{ Params: IdParams }>("/api/queue/owner/items/:id/redact", OWNER_ROUTE_OPTIONS, async (request, reply) =>
    handleItemRequest(request, reply, {
      route: "/api/queue/owner/items/:id/redact",
      schema: emptyBodySchema,
      input: request.body,
      work: async (id) => {
        setAuditTarget(request, { signal: getPageOriginSignalOrThrow(request) });
        await withResponseAuditOnRollback(request, putRedaction(id, (tx) => insertAudit(request, { statusCode: 200 }, tx)));
        return { ok: true };
      },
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
      work: (id, body) => putAuditedWithdrawal(request, (record) => putSendOn(id, body.sessionId, record)).then(() => ({ ok: true })),
    }),
  );
}

/** Runs an owner withdrawal whose audit row names its facts and the page-origin signal; a refused or rolled-back one's row names the signal alone. */
async function putAuditedWithdrawal<Facts extends AuditTarget>(
  request: FastifyRequest,
  act: (record: (tx: Prisma.TransactionClient, facts: Facts) => Promise<void>) => Promise<void>,
): Promise<void> {
  const signal = getPageOriginSignalOrThrow(request);
  setAuditTarget(request, { signal });
  const withdrawal = act((tx, facts) => {
    setAuditTarget(request, { ...facts, signal });
    return insertAudit(request, { statusCode: 200 }, tx);
  });
  await withResponseAuditOnRollback(request, withdrawal).catch((error: unknown) => {
    setAuditTarget(request, { signal });
    throw error;
  });
}

/** For an act whose audit row is written in its own transaction: that row rolls back with a failed act → the response's own row stands in. */
async function withResponseAuditOnRollback(request: FastifyRequest, act: Promise<void>): Promise<void> {
  try {
    await act;
  } catch (error) {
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
