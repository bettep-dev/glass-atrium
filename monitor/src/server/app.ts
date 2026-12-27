// App assembly — the production Fastify wiring (guards → static → routes → audit hook → browser shutdown), importable
// with no side effect: no listen, no timer, no process.exit, no DB connection (Prisma stays lazy). main.ts owns those.

import { fileURLToPath } from "node:url";
import { dirname, relative, resolve } from "node:path";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";

import { logger } from "./logger.js";
import { registerRoutes } from "./routes/index.js";
import { registerBrowserShutdownHook } from "./clauded-docs/browser-pool.js";
import { registerAuditLogHook } from "./middleware/audit-log.js";
import { registerRequestGuards } from "./request-guards.js";
import { getStaticHeaders } from "./response-headers.js";
import { getMonitorPort } from "./monitor-port.js";
import { setDisplayZone } from "./display-zone.js";
import { createOwnerSession, setOwnerSession, setOwnerSessionGuardedElsewhere } from "./owner-session.js";
import { type ListenerContext, buildHostAllowlistHook, getPageOrigins, setListenerContext } from "./queue/request-gate.js";
import { type RemoteAdminDeps, registerRemoteAdminRoutes } from "./remote/admin-routes.js";
import { registerRemoteCliRoutes } from "./remote/cli-routes.js";
import { type RemoteGateDeps, registerRemoteGate } from "./remote/gate.js";
import { buildRefusalLog } from "./remote/limits.js";
import { type RemoteTls, getRemoteServerOptions, setRemoteSocketLimits } from "./remote/listener.js";
import { type RemoteDeviceDeps, type RemoteRegistrationDeps, registerRemoteDeviceRoutes } from "./remote/routes.js";
import type { QueueRouteOptions } from "./routes/queue.js";
import { type PushRouteDeps, registerPushRoutes } from "./routes/queue-push.js";
import { DAY_BUCKET_TIMEZONE } from "./timezone.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "..", "public");

export interface LoopbackAppOptions {
  /** the Mac page's remote-access admin routes and the CLI's remote-cli routes; absent → neither registered (tests building the bare surface) */
  readonly admin?: RemoteAdminDeps;
  /** the page's notification switch; absent → its routes are not registered */
  readonly push?: PushRouteDeps;
}

export async function buildApp(port: number = getMonitorPort(), options: LoopbackAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ loggerInstance: logger, disableRequestLogging: false });

  // a tunnel, proxy or rebound page reaching 127.0.0.1 carries its own Host → refused before any route, login-free API included
  app.addHook("onRequest", buildHostAllowlistHook(port));

  // Before every route → the queue plugin copies the parsers the guards leave (text/plain removed) at its load
  // an Origin-only browser request passes only from the page's own origins at this port
  registerRequestGuards(app, getPageOrigins(port));

  // before the routes → every owner route below asks for the session the shell document sets; new on each start
  setOwnerSession(app, createOwnerSession(port), getPageOrigins(port));

  await registerSurface(app);
  if (options.admin !== undefined) {
    await registerRemoteAdminRoutes(app, options.admin);
    await registerRemoteCliRoutes(app, options.admin);
  }
  if (options.push !== undefined) await registerPushRoutes(app, options.push);

  // audit-trail hook — records mutating writes to monitor.audit_log fire-and-forget (never blocks the mutation)
  registerAuditLogHook(app);

  // close chromium in onClose → no zombie chromium left behind on SIGTERM
  registerBrowserShutdownHook(app);

  return app;
}

const HOT_ROUTES = ["/api/improvement", "/api/clauded-docs"] as const;

/**
 * Boot pre-warm self-calls (in-process, no socket) → pays each hot route's first query-shape compile before a real request.
 * @returns the URLs that did not answer 2xx → main.ts logs them; an empty list means every route warmed
 */
export async function warmHotRoutes(app: FastifyInstance, port: number): Promise<string[]> {
  const host = `127.0.0.1:${port}`;
  const responses = await Promise.allSettled(HOT_ROUTES.map((url) => app.inject({ method: "GET", url, headers: { host } })));
  return HOT_ROUTES.filter((_url, index) => {
    const response = responses[index];
    return response?.status !== "fulfilled" || response.value.statusCode < 200 || response.value.statusCode >= 300;
  });
}

// every remote mutation but two with their own route limit: the image upload, and the document PUT (BODY_LIMIT_BYTES)
const REMOTE_BODY_LIMIT_BYTES = 96 * 1024;

export interface RemoteAppOptions {
  readonly tls: RemoteTls;
  readonly listener: ListenerContext;
  readonly gate: RemoteGateDeps;
  readonly registration: RemoteRegistrationDeps;
  readonly device: RemoteDeviceDeps;
  readonly queue?: QueueRouteOptions;
}

/**
 * The remote listener's app: the same surface behind the remote gate, which replaces the loopback request guards
 * (they admit `none`, absent headers and loopback origins only).
 * Owns no shared resource → no browser shutdown hook, no queue scheduler; closing it leaves the loopback app untouched.
 */
export async function buildRemoteApp(options: RemoteAppOptions): Promise<FastifyInstance> {
  const logRefusal = buildRefusalLog();
  const app = Fastify({ loggerInstance: logger, bodyLimit: REMOTE_BODY_LIMIT_BYTES, ...getRemoteServerOptions(options.tls, logRefusal) });
  setRemoteSocketLimits(app, logRefusal);
  setListenerContext(app, options.listener);
  await registerRemoteGate(app, options.gate);
  // the gate above admits no request without a device session → the owner routes below ask for no page session of their own
  setOwnerSessionGuardedElsewhere(app);
  // same parser set as loopback → a cross-origin text/plain simple request gets 415
  app.removeContentTypeParser("text/plain");
  await registerSurface(app, options.queue);
  const { audit, connections, now, preAuthRoutes } = options.gate;
  await registerRemoteDeviceRoutes(app, {
    preAuthRoutes,
    registration: options.registration,
    device: options.device,
    audit,
    connections,
    ...(now === undefined ? {} : { now }),
  });
  return app;
}

/** The page and API surface (static shell + every route) → the remote route classes are checked against this set. */
export async function registerSurface(app: FastifyInstance, queue?: QueueRouteOptions): Promise<void> {
  // the zone /api/health reports, sent with the shell → the page's first render is already in it
  setDisplayZone(app, DAY_BUCKET_TIMEZONE);
  await registerStaticFiles(app);
  await registerRoutes(app, queue);
}

/** @param root - the folder served at `/`; a test names one of its own */
export async function registerStaticFiles(app: FastifyInstance, root: string = PUBLIC_ROOT): Promise<void> {
  await app.register(fastifyStatic, {
    root,
    prefix: "/",
    index: ["index.html"],
    setHeaders: (reply, file) => {
      reply.headers(getStaticHeaders(relative(root, file)));
    },
  });
}
