// Queue request gate: the Host allowlist (DNS-rebinding block) on every queue route, the page-origin leg on owner routes.

import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from "fastify";

import { OWNER_SESSION_ERROR, hasOwnerSession } from "../owner-session.js";
import { MUTATION_METHODS, type PageOriginSignal, getLoopbackPageOrigins, getPageOriginSignal, isPageRead } from "../request-guards.js";

const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"] as const;

// module-private key → only setListenerContext can mark an instance remote; no header or config reaches it
const LISTENER_CONTEXT = Symbol("listenerContext");

/** The accepting instance's own Host set and page origins; read per request so an address change applies at once. */
export interface ListenerContext {
  readonly kind: "remote";
  readonly getHosts: () => ReadonlySet<string>;
  readonly getPageOrigins: () => ReadonlySet<string>;
}

/** Marks a root instance as the remote listener's; call before its routes register so every child inherits it. */
export function setListenerContext(app: FastifyInstance, context: ListenerContext): void {
  app.decorate(LISTENER_CONTEXT, context);
}

/** Stamped by the page-origin hook on every owner mutation it admits → the handler records it with the answer. */
export interface PageOriginCarrier {
  pageOriginSignal?: PageOriginSignal;
}

export function buildHostAllowlistHook(port: number): onRequestAsyncHookHandler {
  const allowedHosts = new Set(LOOPBACK_HOSTNAMES.map((hostname) => `${hostname}:${port}`));
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const hosts = getListenerContext(request)?.getHosts() ?? allowedHosts;
    if (!hosts.has((request.headers.host ?? "").toLowerCase())) {
      return reply.code(403).send({ error: "host_not_allowed" });
    }
  };
}

/**
 * Owner-route hook: 403 unless the request carries the monitor page's own origin signal, reads included.
 * An owner read returns every session's full id, the owner's answers and the lines a secret scan held back,
 * so a caller that sends no page signal gets none of it.
 * Safe only behind the Host allowlist — a DNS-rebound page sends same-origin fetch metadata and is stopped by the Host check.
 * On the loopback instance the request must also carry this start's page session (owner-session.ts): 403 owner_session without it.
 */
export function buildPageOriginHook(pageOrigins: ReadonlySet<string>): onRequestAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const origins = getListenerContext(request)?.getPageOrigins() ?? pageOrigins;
    if (!MUTATION_METHODS.has(request.method)) {
      if (!isPageRead(request.headers, origins)) {
        request.log.warn({ route: request.routeOptions?.url ?? request.url, method: request.method }, "owner read refused: not from the monitor page");
        return reply.code(403).send({ error: "not_page_origin" });
      }
      return refuseWithoutSession(request, reply);
    }
    const signal = getPageOriginSignal(request.headers, origins);
    if (signal === null) {
      request.log.warn({ route: request.routeOptions?.url ?? request.url, method: request.method }, "owner mutation refused: not from the monitor page");
      return reply.code(403).send({ error: "not_page_origin" });
    }
    const refusal = refuseWithoutSession(request, reply);
    if (refusal !== undefined) return refusal;
    // carrier field, not a Fastify decoration → same shape as AuditChangeCarrier; read only by the owner handlers
    (request as FastifyRequest & PageOriginCarrier).pageOriginSignal = signal;
  };
}

// info, not warn → a tab left open across a monitor restart sends one such request, then renews and retries
function refuseWithoutSession(request: FastifyRequest, reply: FastifyReply): FastifyReply | undefined {
  if (hasOwnerSession(request)) return undefined;
  request.log.info({ route: request.routeOptions?.url ?? request.url, method: request.method }, "owner request refused: no page session from this start");
  return reply.code(403).send({ error: OWNER_SESSION_ERROR });
}

/** Origins the monitor page is served from: every allowlisted loopback name at the monitor port, plain http. */
export function getPageOrigins(port: number): ReadonlySet<string> {
  return getLoopbackPageOrigins(port);
}

// no context → the loopback instance, today's sets unchanged
function getListenerContext(request: FastifyRequest): ListenerContext | null {
  const context: unknown = Reflect.get(request.server, LISTENER_CONTEXT);
  // only setListenerContext writes the private symbol, so a present value is a ListenerContext
  return typeof context === "object" && context !== null ? (context as ListenerContext) : null;
}
