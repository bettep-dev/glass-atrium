// Fastify server entry — the login-free app binds the loopback addresses ONLY (never 0.0.0.0 / ::); the opt-in remote listener is remote/start.ts.
// Static public/ at /, API at /api/*; graceful shutdown on SIGINT/SIGTERM → shutdown.ts.

import "dotenv/config";

import { once } from "node:events";
import { type Server, createServer } from "node:net";

import type { FastifyInstance } from "fastify";

import { buildApp, warmHotRoutes } from "./app.js";
import { logger } from "./logger.js";
import { assertSessionTimezoneIsUtc, disconnectPrisma, getPrisma } from "./db.js";
import { getErrorFacts } from "./errno.js";
import { probeBrowserLaunch, SANDBOX_FAIL_REASON } from "./clauded-docs/browser-pool.js";
import { auditHtmlRootAtBoot } from "./maintenance/html-root-audit.js";
import { isLoopbackHost } from "./host-guard.js";
import { getMonitorPort } from "./monitor-port.js";
import { PUSH_KEY } from "./queue/push-key.js";
import { PushSender, getPushSenderDeps } from "./queue/push-sender.js";
import { clearRefusedNames } from "./queue/registry.js";
import { type QueueScheduler, getSweepDeps, startQueueScheduler } from "./queue/scheduler.js";
import { DeviceConnections } from "./remote/connections.js";
import { listActiveDevices, revokeAllDevices, revokeDevice } from "./remote/devices.js";
import { buildRemoteAuditWriter } from "./middleware/audit-log.js";
import { getRemotePushParts } from "./remote/push-routes.js";
import { RegistrationCodes } from "./remote/registration-code.js";
import { getRemoteSettings } from "./remote/settings.js";
import { buildRemoteAccessSwitch } from "./remote/start.js";
import { getPushRouteDeps } from "./routes/queue-push.js";
import { attachShutdown } from "./shutdown.js";

const HOST = process.env.ATRIUM_MONITOR_HOST ?? "127.0.0.1";
const PORT = getMonitorPort();
// Reject a non-bindable port loudly — never silently bind a wrong port.
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  logger.error(
    { port: process.env.ATRIUM_MONITOR_PORT ?? process.env.PORT, resolved: PORT },
    "invalid ATRIUM_MONITOR_PORT/PORT — must be an integer 1-65535",
  );
  process.exit(1);
}
// Fail closed: the entire API is unauthenticated, so a non-loopback bind exposes it wholesale.
// Refuse fatally unless HOST is loopback (127.0.0.0/8 / ::1) — no non-loopback opt-in without an auth layer.
if (!isLoopbackHost(HOST)) {
  logger.error(
    { host: HOST, envVar: "ATRIUM_MONITOR_HOST" },
    "refusing to bind a non-loopback HOST — the monitor API is unauthenticated; only loopback (127.0.0.0/8 / ::1) is permitted",
  );
  process.exit(1);
}
// every name below localhost leads to both → one left free lets another program answer at it in the monitor's place
const LOCALHOST_ADDRESS = { V4: "127.0.0.1", V6: "::1" } as const;
// a socket bound to an IPv4 address in its IPv6 form holds the IPv4 address
const IPV4_MAPPED_PREFIX = /^::ffff:(?=\d+\.)/;
let queueScheduler: QueueScheduler | null = null;
// one owner → the remote gate tracks device sockets here and a cut-off closes them
const deviceConnections = new DeviceConnections();
// one owner → the Mac's loopback page opens the code the remote code POST consumes
const registrationCodes = new RegistrationCodes();
// a clock of its own → a slow push service never holds up the queue sweep
// typed → the sender asks the switch below for its state, and the switch hands the sender to its device routes
const pushSender: PushSender = new PushSender(getPushSenderDeps(() => remoteAccess.state));
// one owner of the feature state → the boot record, the listener, the Mac page's view and its acts agree
const remoteAccess = buildRemoteAccessSwitch({
  settings: getRemoteSettings(process.env, PORT),
  monitorPort: PORT,
  connections: deviceConnections,
  codes: registrationCodes,
  log: logger,
  push: getRemotePushParts(pushSender, PUSH_KEY.DIR),
});

async function main(): Promise<void> {
  const app = await buildApp(PORT, {
    admin: {
      codes: registrationCodes,
      devices: { list: () => listActiveDevices(getPrisma()), revoke: (id) => revokeDevice(getPrisma(), id), revokeAll: () => revokeAllDevices(getPrisma()) },
      connections: deviceConnections,
      audit: buildRemoteAuditWriter(),
      access: remoteAccess,
    },
    push: getPushRouteDeps(pushSender, PUSH_KEY.DIR),
  });
  const localhostListeners = buildLocalhostListeners(app);
  attachShutdown(app, {
    stopQueue: async () => {
      await Promise.all([queueScheduler?.stop(), pushSender.stop()]);
    },
    stopRemote: () => remoteAccess.stop(),
    disconnect: () => disconnectPrisma(),
  });
  // Top-level handlers — log + exit so launchd respawns cleanly.
  process.on("unhandledRejection", (reason) => {
    app.log.error({ err: reason }, "unhandledRejection");
    process.exit(1);
  });
  process.on("uncaughtException", (error) => {
    app.log.error({ err: error }, "uncaughtException");
    process.exit(1);
  });

  // Verify the pg session timezone is UTC before app.listen = DB gate: if the DB is unavailable, fatal exit(1) before binding :16145 → launchd respawn.
  // db.ts connectionTimeoutMillis:5000 bounds the pre-listen connect to 5s → passes the bootstrap early-liveness probe; a non-UTC session also exits fatally → drift never persists silently.
  try {
    await assertSessionTimezoneIsUtc();
    app.log.info("pg session timezone verification passed (UTC)");
  } catch (error) {
    app.log.error({ err: error }, "pg session timezone verification failed — fatal");
    process.exit(1);
  }

  // boot-stage pool pre-warm — removes cold-start latency (before app.listen, right after the DB gate).
  // db.ts idleTimeoutMillis:0 + min:1 is reactive only → the first connection is created here; the Prisma 7 per-query-shape JS compile is paid up front so the real first request costs nothing.
  await prewarmPool(app);

  // before listen → no queue route serves a session name the name rule refuses; fatal like the DB gate, never served unchecked
  try {
    app.log.info({ clearedCount: await clearRefusedNames() }, "session name go-live pass done");
  } catch (error) {
    // a query error's message may render the names it read → class and code only
    app.log.error(getErrorFacts(error), "session name go-live pass failed — fatal");
    process.exit(1);
  }

  // bind the port only after the DB gate + pre-warm pass — an unavailable DB exits before reaching here
  await app.listen({ host: HOST, port: PORT });
  app.log.info(`listening on http://${HOST}:${PORT}`);
  await localhostListeners.open();

  // after listen → a DB gate failure above exits before any sweep runs
  queueScheduler = startQueueScheduler(getSweepDeps());

  // after the loopback listener → a remote failure never takes the Mac's own page down
  const remoteBoot = remoteAccess.boot();
  void pushSender.start(remoteBoot);
  try {
    await remoteBoot;
  } catch (error) {
    app.log.error({ err: error }, "remote access start failed — remote listener stays closed");
  }

  // boot-stage chromium launch probe — surfaces browser binary drift after a playwright upgrade loudly at boot (/api/health browser field + health card).
  await probeStartupBrowser(app);

  // boot-stage html_path ↔ document-root consistency audit — surfaces rows left behind after a root move loudly at startup (non-fatal)
  await auditHtmlRootAtBoot(app);
}

/**
 * Holds the localhost addresses HOST leaves out. Their connections run through the app's own HTTP server → the same guards,
 * timeouts and close as at HOST. Built before the pre-warm: its in-process requests start the app, and a started app takes no close hook.
 */
function buildLocalhostListeners(app: FastifyInstance): { readonly open: () => Promise<void> } {
  const servers: Server[] = [];
  let closed: Promise<unknown> = Promise.resolve();
  app.addHook("preClose", async () => {
    closed = Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });
  // the app's own server has closed the idle connections by now → only open requests are waited for
  app.addHook("onClose", async () => {
    await closed;
  });
  return {
    open: async () => {
      const held = new Set(app.addresses().map((bound) => (typeof bound === "string" ? bound : bound.address.replace(IPV4_MAPPED_PREFIX, ""))));
      for (const address of Object.values(LOCALHOST_ADDRESS).filter((candidate) => !held.has(candidate))) {
        const server = await openListener(app, address);
        if (server !== null) servers.push(server);
      }
    },
  };
}

/**
 * Binds one further address. 127.0.0.1 not held → fatal, as HOST's own failed bind: the hooks and scripts ask it whatever HOST is,
 * and an exit lets the service manager start the monitor again. ::1 not held (another holder, a host without it) → logged only.
 * @returns null when ::1 is not held
 */
async function openListener(app: FastifyInstance, address: string): Promise<Server | null> {
  // the two options are the ones node:http gives its own listening socket
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    app.server.emit("connection", socket);
  });
  server.listen({ host: address, port: PORT });
  try {
    await once(server, "listening");
  } catch (error) {
    if (address === LOCALHOST_ADDRESS.V4) throw error;
    app.log.error({ err: error, address, port: PORT }, "localhost address not held");
    return null;
  }
  app.log.info(`listening on the further localhost address ${address}, port ${PORT}`);
  return server;
}

/**
 * Boot-time chromium launch probe. Launch failure (e.g. browser binary missing
 * after a playwright upgrade) is loud-failed via error log + /api/health
 * `browser:"failed"` — non-fatal so the monitor's non-export surfaces stay up.
 */
async function probeStartupBrowser(app: FastifyInstance): Promise<void> {
  const health = await probeBrowserLaunch();
  if (health.status === "ok") {
    app.log.info("chromium launch probe passed");
    return;
  }
  // a reinstall does not mend a start the sandbox stopped
  const advice =
    health.reason === SANDBOX_FAIL_REASON
      ? 'this system does not allow the browser its sandbox, see "HTML export on Linux" in the Glass Atrium README'
      : "run `npx playwright install chromium` then restart the monitor";
  app.log.error({ reason: health.reason }, `chromium launch probe FAILED — html export is broken; ${advice}`);
}

/**
 * Boot-time pool pre-warm — creates 1 connection + runs hot-route query shapes once in advance
 * so the first user request does not pay cold-connect + per-query-shape JS compile.
 * Not fatal on failure — handled best-effort since the health route lazily retries.
 */
async function prewarmPool(app: FastifyInstance): Promise<void> {
  try {
    // 1) create the connection + compile the SELECT 1 shape (secures the first connection the min:1 floor will keep)
    await getPrisma().$queryRaw`SELECT 1`;
    // 2) hot-route self-call — app.inject = runs the handler in-process with no external TCP/port exposure · one route failing does not block the other warmups
    const unwarmed = await warmHotRoutes(app, PORT);
    if (unwarmed.length > 0) {
      app.log.warn({ unwarmed }, "pool pre-warm incomplete — these hot routes did not answer 2xx");
      return;
    }
    app.log.info("pool pre-warm complete");
  } catch (error) {
    // log+continue: pre-warm is only a performance optimization, not a correctness requirement → boot proceeds even if it fails
    app.log.warn({ err: error }, "pool pre-warm failed — cold-start optimization not applied (normal operation preserved)");
  }
}

main().catch((error: unknown) => {
  logger.error({ err: error }, "server bootstrap failed");
  process.exit(1);
});
