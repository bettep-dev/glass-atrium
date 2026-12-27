// Request-level guards for every mutation route: a Sec-Fetch/Origin gate (CSRF defence), a
// form content-type refusal, and an explicit body limit. Registered once from buildApp before the
// routes, so a route added later is covered without touching it.
//
// The gate evaluates the Sec-Fetch rules BEFORE the Origin rules. A browser mutation passes only as
// `same-origin` (the monitor page itself): `none` is a typed address or bookmark, which never sends a
// POST/PUT/PATCH/DELETE, so a request claiming it is not the page. With no fetch metadata (an older
// browser), an Origin passes only when it is one of the monitor's own page origins — its loopback
// names at its own port — so a page another local server serves on another port is refused.
//
// Header absence (neither sec-fetch-site nor origin) is ALLOWED: curl, hooks and every agent path
// in this system call the API that way, so rejecting absence would break the tooling the monitor
// exists to serve. Forging those headers requires local code execution, which is already outside
// the CSRF threat model.

import type { IncomingHttpHeaders } from "node:http";

import type { FastifyInstance, FastifyRequest } from "fastify";

import { getMonitorPort } from "./monitor-port.js";

/**
 * The methods the gate judges. Exported because the audit hook must observe exactly the set
 * judged here — two private copies would be free to drift apart.
 */
export const MUTATION_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// same-origin = the monitor UI itself; a mutation is never an address-bar / bookmark entry (none).
const ALLOWED_MUTATION_FETCH_SITES: ReadonlySet<string> = new Set(["same-origin"]);
// same-origin = the page's own fetch · none = a typed address or bookmark, which reads only.
const ALLOWED_FETCH_SITES: ReadonlySet<string> = new Set(["same-origin", "none"]);
const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"] as const;
// the approval page stands at a new one-time name per opening, one label below the fixed part, and nowhere else
const APPROVAL = {
  ORIGIN: {
    ANY: /(?:\/\/|\.)queue-answer\.localhost\.?(?::\d+)?$/,
    // the shape alone, no proof that the name was issued → the page's route itself must match the exact issued, unused name
    ONE_TIME: /^http:\/\/[a-z0-9-]+\.queue-answer\.localhost(?=:|$)/,
  },
  // route patterns served at one-time names only, and the only ones those names reach; empty → the names are refused everywhere
  ROUTES: new Set<string>(),
} as const;
const BROWSER_HEADERS = ["origin", "referer", "cookie"] as const;
const FETCH_METADATA_PREFIX = "sec-fetch-";

/** Fastify 5 default, restated so the ceiling is a stated decision rather than an inherited one. */
export const BODY_LIMIT_BYTES = 1024 * 1024;

// API reads: a page on another site (or another port of this host) never reads or triggers one; the monitor page's own
// fetches send dest "empty", a typed address or a download "document", and only the queue image route is an <img> target.
export const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
export const API_PREFIX = "/api/";
// the page files' one route (app.ts → registerSurface) → a GET or HEAD no other route claims lands here, an /api/ one included
const STATIC_WILDCARD = "/*";
const ALLOWED_READ_DESTS: ReadonlySet<string> = new Set(["empty", "document"]);
const IMAGE_READ_PREFIXES: readonly string[] = ["/api/queue/owner/images/"];

// the only types a document's form can send → a same-origin form, field-less included, never reaches a handler
const FORM_MEDIA_TYPES: ReadonlySet<string> = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);

const HTTP_FORBIDDEN = 403;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;

/** Origins the monitor page is served from: every allowlisted loopback name at `port`, plain http. */
export function getLoopbackPageOrigins(port: number): ReadonlySet<string> {
  return new Set(LOOPBACK_HOSTNAMES.map((hostname) => `http://${hostname}:${port}`));
}

/**
 * Attaches the request guards to `app`. MUST run before the routes are registered — the
 * body-limit leg rides an onRoute hook, which only sees routes added after it.
 * @param pageOrigins - the origins the monitor page is served from; an Origin-only browser request
 *   (no fetch metadata) passes only from one of them. Defaults to the loopback names at the monitor port.
 * @param approvalRoutes - route patterns served at one-time approval names only; a request at such a name has only that name as its page origin
 */
export function registerRequestGuards(
  app: FastifyInstance,
  pageOrigins: ReadonlySet<string> = getLoopbackPageOrigins(getMonitorPort()),
  approvalRoutes: ReadonlySet<string> = APPROVAL.ROUTES,
): void {
  // first → the rules below judge an approval name only on a route that admits it
  registerApprovalNameGuard(app, pageOrigins, approvalRoutes);

  app.addHook("onRequest", async (request, reply) => {
    if (isAllowedRequest(request.method, request.headers, getOwnOrigins(request.headers.host, pageOrigins))) {
      return;
    }
    request.log.warn(
      {
        route: request.routeOptions?.url ?? request.url,
        method: request.method,
        secFetchSite: getHeader(request.headers, "sec-fetch-site"),
        origin: getHeader(request.headers, "origin"),
      },
      "cross-origin mutation blocked by the request gate",
    );
    await reply.code(HTTP_FORBIDDEN).send({ error: "cross_origin_blocked" });
  });

  // API reads: a cross-site page's <img> or fetch, or a stored document's image tag pointed at an expensive read, is refused
  app.addHook("onRequest", async (request, reply) => {
    if (isAllowedRead(request, getOwnOrigins(request.headers.host, pageOrigins))) {
      return;
    }
    request.log.warn(
      {
        route: request.routeOptions?.url ?? request.url,
        method: request.method,
        secFetchSite: getHeader(request.headers, "sec-fetch-site"),
        secFetchDest: getHeader(request.headers, "sec-fetch-dest"),
      },
      "API read refused by the request gate: not from the monitor page",
    );
    await reply.code(HTTP_FORBIDDEN).send({ error: "cross_origin_read_blocked" });
  });

  // after the gate → a cross-site form keeps its 403; runs before routing, so no handler and no parser sees the body
  app.addHook("onRequest", async (request, reply) => {
    if (!MUTATION_METHODS.has(request.method.toUpperCase()) || !isFormContentType(request.headers)) {
      return;
    }
    request.log.warn({ route: request.routeOptions?.url ?? request.url, method: request.method }, "form content type refused by the request guard");
    await reply.code(HTTP_UNSUPPORTED_MEDIA_TYPE).send({ error: "form_content_type" });
  });

  // Fastify 5 ships a text/plain parser → dropped, so a method the guards do not judge never gets a CORS-simple body parsed
  app.removeContentTypeParser("text/plain");

  app.addHook("onRoute", (routeOptions) => {
    routeOptions.bodyLimit ??= BODY_LIMIT_BYTES;
  });

  // The 415 comes from Fastify's own parser lookup, so surface it here rather than letting a
  // rejected request pass unlogged. Body is never logged.
  app.addHook("onError", async (request, _reply, error) => {
    if (error.statusCode !== HTTP_UNSUPPORTED_MEDIA_TYPE) {
      return;
    }
    request.log.warn(
      {
        route: request.routeOptions?.url ?? request.url,
        method: request.method,
        contentType: getHeader(request.headers, "content-type"),
      },
      "unsupported content type rejected by the parser guard",
    );
  });
}

/**
 * Refuses the approval names outside `approvalRoutes`, and those routes at every other name. In the monitor the Host allowlist
 * (queue/request-gate.ts) runs before this and admits no approval name at all → a declared route is served only once that allowlist
 * lets one-time names through to it as well.
 */
function registerApprovalNameGuard(app: FastifyInstance, pageOrigins: ReadonlySet<string>, approvalRoutes: ReadonlySet<string>): void {
  app.addHook("onRequest", async (request, reply) => {
    const { host } = request.headers;
    const route = request.routeOptions?.url;
    const isApprovalRoute = route !== undefined && approvalRoutes.has(route);
    if (isApprovalRoute ? getApprovalOrigin(host, pageOrigins) !== null : !isApprovalName(host)) {
      return;
    }
    request.log.warn({ route: route ?? request.url, method: request.method, isApprovalRoute }, "Host refused: one-time approval names and approval routes admit only each other");
    await reply.code(HTTP_FORBIDDEN).send({ error: "host_not_allowed" });
  });
}

/** The fixed part itself or any name below it, whatever its case, root dot or port. */
function isApprovalName(host: string | undefined): boolean {
  return APPROVAL.ORIGIN.ANY.test(getSerializedOrigin(`http://${host ?? ""}`) ?? "");
}

/** The origin of a request at a one-time name on the monitor page's own port, else null. */
function getApprovalOrigin(host: string | undefined, pageOrigins: ReadonlySet<string>): string | null {
  const origin = getSerializedOrigin(`http://${host ?? ""}`);
  if (origin === null || !APPROVAL.ORIGIN.ONE_TIME.test(origin)) {
    return null;
  }
  return pageOrigins.has(origin.replace(APPROVAL.ORIGIN.ONE_TIME, "http://localhost")) ? origin : null;
}

/** At a one-time name only that name is the request's own page → no other opening and no monitor page passes for it. */
function getOwnOrigins(host: string | undefined, pageOrigins: ReadonlySet<string>): ReadonlySet<string> {
  const origin = getApprovalOrigin(host, pageOrigins);
  return origin === null ? pageOrigins : new Set([origin]);
}

/**
 * Decision table for the gate; non-mutation methods are never evaluated.
 * @param pageOrigins - the monitor page's own origins: an Origin with no fetch metadata must be one of them
 */
export function isAllowedRequest(method: string, headers: IncomingHttpHeaders, pageOrigins: ReadonlySet<string>): boolean {
  if (!MUTATION_METHODS.has(method.toUpperCase())) {
    return true;
  }
  const site = getHeader(headers, "sec-fetch-site");
  if (site !== undefined) {
    return ALLOWED_MUTATION_FETCH_SITES.has(site.trim().toLowerCase());
  }
  const origin = getHeader(headers, "origin");
  if (origin === undefined) {
    return true;
  }
  return isPageOrigin(origin, pageOrigins);
}

/**
 * Whether the router took the request for an API path, however its address was spelled: judged on the matched route, or where
 * only the static wildcard or no route took it, on the path the router decoded.
 */
export function isApiRequest(request: FastifyRequest): boolean {
  return getMatchedPath(request).startsWith(API_PREFIX);
}

function getMatchedPath(request: FastifyRequest): string {
  const route = getClaimingRoute(request);
  if (route !== null) {
    return route;
  }
  // the router's own shape: "*" holds the decoded rest under a wildcard; absent on a not-found "/", null on an address it rejects
  const rest = (request.params as { "*"?: string } | null)?.["*"];
  return rest === undefined ? request.url : `/${rest}`;
}

/** The matched route that names the request's path → null where no route matched, or only the static wildcard. */
export function getClaimingRoute(request: FastifyRequest): string | null {
  const route = request.routeOptions.url;
  return route === undefined || route === STATIC_WILDCARD ? null : route;
}

/**
 * Decision table for API reads (GET/HEAD under /api/). Header absence is allowed, as for mutations: curl, hooks and agents
 * send no fetch metadata. A browser always does → its site must be same-origin or none, and its destination one the page uses.
 * An older browser sends an Origin on a cross-origin fetch and no fetch metadata → that Origin must be a page origin.
 * @param pageOrigins - the monitor page's own origins
 */
export function isAllowedRead(request: FastifyRequest, pageOrigins: ReadonlySet<string>): boolean {
  if (!READ_METHODS.has(request.method.toUpperCase()) || !isApiRequest(request)) {
    return true;
  }
  const { headers } = request;
  const site = getHeader(headers, "sec-fetch-site");
  if (site !== undefined && !ALLOWED_FETCH_SITES.has(site.trim().toLowerCase())) {
    return false;
  }
  const origin = getHeader(headers, "origin");
  if (site === undefined && origin !== undefined && !isPageOrigin(origin, pageOrigins)) {
    return false;
  }
  const dest = getHeader(headers, "sec-fetch-dest")?.trim().toLowerCase();
  if (dest === undefined || ALLOWED_READ_DESTS.has(dest)) {
    return true;
  }
  // an exception, so it takes both: the image route matched, at its plain address → another spelling stays refused
  return dest === "image" && IMAGE_READ_PREFIXES.some((prefix) => getMatchedPath(request).startsWith(prefix) && request.url.startsWith(prefix));
}

/** Media type only: parameters and case never let a form type through. */
function isFormContentType(headers: IncomingHttpHeaders): boolean {
  const mediaType = getHeader(headers, "content-type")?.split(";")[0]?.trim().toLowerCase();
  return mediaType !== undefined && FORM_MEDIA_TYPES.has(mediaType);
}

/**
 * Session-only routes (relay, peers): no page calls them and their callers send none of these headers, so an Origin,
 * Referer, Cookie or any fetch metadata header marks a browser request, refused even where the mutation gate would
 * admit it (the page's own Origin with no fetch metadata).
 */
export function hasBrowserSignal(headers: IncomingHttpHeaders): boolean {
  return BROWSER_HEADERS.some((name) => headers[name] !== undefined) || Object.keys(headers).some((name) => name.startsWith(FETCH_METADATA_PREFIX));
}

/** Which page-origin signal admitted an owner mutation; the answer record stores it. */
export type PageOriginSignal = "fetch_metadata" | "origin";

/**
 * Stricter variant of the gate for owner mutations: the request must come from the monitor's own page.
 * Sec-Fetch-Site decides when present (same-origin only); otherwise the Origin must be one of `allowedOrigins`.
 * Neither header → null, so curl, hooks and a session's own scripts are refused.
 * @param allowedOrigins - serialized origins (`http://127.0.0.1:<port>`) the monitor page is served from
 * @returns the signal that admitted the request, or null when it is not from the monitor page
 */
export function getPageOriginSignal(headers: IncomingHttpHeaders, allowedOrigins: ReadonlySet<string>): PageOriginSignal | null {
  const site = getHeader(headers, "sec-fetch-site");
  if (site !== undefined) {
    return site.trim().toLowerCase() === "same-origin" ? "fetch_metadata" : null;
  }
  const origin = getHeader(headers, "origin");
  if (origin === undefined) {
    return null;
  }
  const parsed = getSerializedOrigin(origin);
  return parsed !== null && allowedOrigins.has(parsed) ? "origin" : null;
}

// same-origin = the page's own fetch, <img> or link · none = a typed address or bookmark, which no other page and no script can produce
const PAGE_READ_SITES: ReadonlySet<string> = new Set(["same-origin", "none"]);

/**
 * Read-side twin of getPageOriginSignal for owner reads: the request must come from the monitor's own page.
 * Sec-Fetch-Site decides when present; otherwise an Origin, or with none a Referer, must name one of `allowedOrigins`
 * (a same-origin GET carries no Origin). None of the three → false, so a header-less caller reads nothing.
 * @param allowedOrigins - serialized origins (`http://127.0.0.1:<port>`) the monitor page is served from
 */
export function isPageRead(headers: IncomingHttpHeaders, allowedOrigins: ReadonlySet<string>): boolean {
  const site = getHeader(headers, "sec-fetch-site");
  if (site !== undefined) {
    return PAGE_READ_SITES.has(site.trim().toLowerCase());
  }
  const source = getHeader(headers, "origin") ?? getHeader(headers, "referer");
  if (source === undefined) {
    return false;
  }
  const parsed = getSerializedOrigin(source);
  return parsed !== null && allowedOrigins.has(parsed);
}

/** A duplicated header arrives as an array — the first value decides, so a second copy cannot slip the check. */
function getHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Whether an Origin is one of the monitor page's own (scheme, host and port). `Origin: null` is the
 * literal opaque-origin string (sandboxed iframe, some redirect chains) and is unparseable, as is any
 * malformed value — both fall through to false so a URL parse error can never escape as a 500.
 */
function isPageOrigin(origin: string, pageOrigins: ReadonlySet<string>): boolean {
  const parsed = getSerializedOrigin(origin);
  return parsed !== null && pageOrigins.has(parsed);
}

/** `new URL().origin` normalizes case and default ports; `null` and malformed values → null, never a throw. */
function getSerializedOrigin(origin: string): string | null {
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}
