// Shared request pipeline of the queue route files: id param → Zod parse → work → error mapping.

import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from "fastify";
import type { z } from "zod";

import { respondDbFailure } from "../db-failure.js";
import { setAuditSession, setAuditTarget } from "../middleware/audit-log.js";
import { PushKeyError, QueueEnvironmentError, QueueRequestError } from "../queue/errors.js";
import { IMAGE_BYTES_MAX, type ImageView, UPLOAD_CONTENT_TYPES } from "../queue/images.js";
import { parseIdParam } from "../route-params.js";

export type IdParams = { id: string };

/** One upload route: its path, its query schema, its own request guard, the uploader its query names (null = the owner) and how it stores. */
export interface ImageUploadSpec<S extends z.ZodType<{ name: string }>> {
  route: string;
  schema: S;
  onRequest?: RouteShorthandOptions["onRequest"];
  getUploader: (query: z.infer<S>) => string | null;
  /** images.ts → createImage for the owner, createSessionUpload for a session (its images and files). */
  store: (bytes: Buffer, query: z.infer<S>) => Promise<ImageView>;
}

/** One queue route call: route label (logs), the schema its raw input must pass, and the work it then runs. */
export interface RequestSpec<S extends z.ZodType, W> {
  route: string;
  schema: S;
  input: unknown;
  work: W;
}

export type RouteWork<R> = Pick<RequestSpec<z.ZodType, () => Promise<R>>, "route" | "work">;

/**
 * Upload: one image (or a session's file) as the raw body, never a path. Call it inside the route's own encapsulated plugin → the image parsers
 * reach that route alone, and no CORS-simple type (text/plain, form, multipart) is ever parsed.
 */
export function registerImageUploadRoute<S extends z.ZodType<{ name: string }>>(app: FastifyInstance, spec: ImageUploadSpec<S>): void {
  app.addContentTypeParser(UPLOAD_CONTENT_TYPES, { parseAs: "buffer" }, (_request, body, done) => done(null, body));
  app.post(spec.route, { bodyLimit: IMAGE_BYTES_MAX, onRequest: spec.onRequest }, async (request, reply) =>
    handleParsed(request, reply, {
      route: spec.route,
      schema: spec.schema,
      input: request.query,
      work: async (query) => {
        const uploader = spec.getUploader(query);
        const created = await spec.store(Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0), query);
        setAuditTarget(request, uploader === null ? { imageId: created.id } : { sessionId: uploader, imageId: created.id });
        reply.code(201);
        return created;
      },
    }),
  );
}

export async function handleItemRequest<S extends z.ZodType, R>(
  request: FastifyRequest<{ Params: IdParams }>,
  reply: FastifyReply,
  spec: RequestSpec<S, (id: number, parsed: z.infer<S>) => Promise<R>>,
): Promise<R | object> {
  const id = parseIdParam(request.params.id);
  if (id === null) return reply.code(400).send({ error: "invalid_id" });
  return handleParsed(request, reply, { ...spec, work: (parsed) => spec.work(id, parsed) });
}

// Issue paths + messages only → a rejected value is never echoed back
export async function handleParsed<S extends z.ZodType, R>(
  request: FastifyRequest,
  reply: FastifyReply,
  spec: RequestSpec<S, (parsed: z.infer<S>) => Promise<R>>,
): Promise<R | object> {
  const parsed = spec.schema.safeParse(spec.input ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: getIssueMessage(issue) }));
    return reply.code(400).send({ error: "invalid_input", issues });
  }
  setParsedSession(request, parsed.data);
  return handleQueueRequest(request, reply, { route: spec.route, work: () => spec.work(parsed.data) });
}

// The session a validated input names (a session-side body or query) → the audit row's actor on a session route
function setParsedSession(request: FastifyRequest, data: unknown): void {
  const sessionId: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "sessionId") : undefined;
  if (typeof sessionId === "string") setAuditSession(request, sessionId);
}

// Zod names an unknown key in its message, and a key name may be caller text (a captured line) → never repeated
function getIssueMessage(issue: z.core.$ZodIssue): string {
  return issue.code === "unrecognized_keys" ? "unrecognized key" : issue.message;
}

export async function handleQueueRequest<R>(request: FastifyRequest, reply: FastifyReply, spec: RouteWork<R>): Promise<R | object> {
  try {
    return await spec.work();
  } catch (error) {
    if (error instanceof QueueRequestError) {
      reply.code(error.statusCode);
      return { ...error.facts, error: error.code, reason: error.message };
    }
    if (error instanceof QueueEnvironmentError) {
      request.log.error({ err: error, route: spec.route }, "queue environment read failed");
      reply.code(500);
      return { error: "queue_environment_failure" };
    }
    if (error instanceof PushKeyError) {
      request.log.error({ err: error, route: spec.route }, "push key file not made");
      reply.code(503);
      return { error: "key_not_made" };
    }
    return respondDbFailure(request, reply, spec.route, error, "queue request failed");
  }
}
