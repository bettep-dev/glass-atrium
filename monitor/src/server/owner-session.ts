// The loopback page's own session: one value per monitor start, set on the shell document and asked of every owner route.
// A caller that never loaded the shell holds no value, so an owner route answers it 403 owner_session.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { isPageRead } from "./request-guards.js";

// module-private key → only setOwnerSession can give an instance a session; no header or config reaches it
const OWNER_SESSION = Symbol("ownerSession");

/** The body an owner route answers with when the page's session is absent or from an earlier start → the page renews it and retries once. */
export const OWNER_SESSION_ERROR = "owner_session";

const SHELL_PATHS: ReadonlySet<string> = new Set(["/", "/index.html"]);
const VALUE_BYTES = 32;

export interface OwnerSession {
  /** carries the port → two monitors on one loopback name never overwrite each other's cookie */
  readonly cookieName: string;
  readonly value: string;
}

/** A fresh session for one monitor start; nothing is stored, so a restart ends every earlier one. */
export function createOwnerSession(port: number): OwnerSession {
  return { cookieName: `ga_owner_${port}`, value: randomBytes(VALUE_BYTES).toString("base64url") };
}

/**
 * Gives a root instance its page session: every owner route registered on it then asks for the cookie, and a shell
 * read from the page (typed address, bookmark, reload or the page's own re-read) sets it. Call before the routes register.
 * @param pageOrigins - the monitor page's own origins, as the request guards hold them
 */
export function setOwnerSession(app: FastifyInstance, session: OwnerSession, pageOrigins: ReadonlySet<string>): void {
  app.decorate(OWNER_SESSION, session);
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method !== "GET" || !isShellPath(request.url)) return;
    if (!isPageRead(request.headers, pageOrigins)) return;
    // session cookie, HttpOnly → no page script reads it; Strict → sent on the page's own requests and a typed address only
    reply.header("set-cookie", `${session.cookieName}=${session.value}; Path=/; HttpOnly; SameSite=Strict`);
  });
}

/** Whether the URL names the shell document. */
export function isShellPath(url: string): boolean {
  return SHELL_PATHS.has(getPath(url));
}

/** Whether the request carries this start's page session. An instance given none (the remote listener, which has its own device session) asks for none. */
export function hasOwnerSession(request: FastifyRequest): boolean {
  const session = getOwnerSession(request);
  if (session === null) return true;
  const presented = getCookieValue(request.headers.cookie, session.cookieName);
  if (presented === undefined) return false;
  // equal-length digests → timingSafeEqual never throws
  return timingSafeEqual(getDigest(presented), getDigest(session.value));
}

function getOwnerSession(request: FastifyRequest): OwnerSession | null {
  const session: unknown = Reflect.get(request.server, OWNER_SESSION);
  // only setOwnerSession writes the private symbol, so a present value is an OwnerSession
  return typeof session === "object" && session !== null ? (session as OwnerSession) : null;
}

function getPath(url: string): string {
  const queryStart = url.indexOf("?");
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

/** The first cookie of that name decides, so a second copy cannot slip the check. */
function getCookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator !== -1 && pair.slice(0, separator).trim() === name) return pair.slice(separator + 1).trim();
  }
  return undefined;
}

function getDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
