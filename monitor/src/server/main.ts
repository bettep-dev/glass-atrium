// Fastify server entry — the login-free app binds 127.0.0.1 ONLY (never 0.0.0.0 / ::); the opt-in remote listener is remote/start.ts.
// Static public/ at /, API at /api/*; graceful shutdown SIGINT/SIGTERM -> queue scheduler stop, app.close() + prisma.$disconnect().

import "dotenv/config";

import type { FastifyInstance } from "fastify";

import { buildApp, warmHotRoutes } from "./app.js";
import { logger } from "./logger.js";
import { assertSessionTimezoneIsUtc, disconnectPrisma, getPrisma } from "./db.js";
import { getErrorFacts } from "./errno.js";
import { probeBrowserLaunch } from "./clauded-docs/browser-pool.js";
import { auditHtmlRootAtBoot } from "./maintenance/html-root-audit.js";
import { isLoopbackHost } from "./host-guard.js";
import { getMonitorPort } from "./monitor-port.js";
import { clearRefusedNames } from "./queue/registry.js";
import { type QueueScheduler, getSweepDeps, startQueueScheduler } from "./queue/scheduler.js";
import { DeviceConnections } from "./remote/connections.js";
import { listActiveDevices, revokeAllDevices, revokeDevice } from "./remote/devices.js";
import { buildRemoteAuditWriter } from "./middleware/audit-log.js";
import { RegistrationCodes } from "./remote/registration-code.js";
import { getRemoteSettings } from "./remote/settings.js";
import { buildRemoteAccessSwitch } from "./remote/start.js";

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
let queueScheduler: QueueScheduler | null = null;
// one owner → the remote gate tracks device sockets here and a cut-off closes them
const deviceConnections = new DeviceConnections();
// one owner → the Mac's loopback page opens the code the remote code POST consumes
const registrationCodes = new RegistrationCodes();
// one owner of the feature state → the boot record, the listener, the Mac page's view and its acts agree
const remoteAccess = buildRemoteAccessSwitch({
  settings: getRemoteSettings(process.env, PORT),
  monitorPort: PORT,
  connections: deviceConnections,
  codes: registrationCodes,
  log: logger,
});

function attachShutdown(app: FastifyInstance): void {
  let shuttingDown = false;
  const handle = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, "received shutdown signal");
    void shutdown(app, signal);
  };
  process.once("SIGINT", handle);
  process.once("SIGTERM", handle);
}

async function shutdown(app: FastifyInstance, signal: NodeJS.Signals): Promise<void> {
  try {
    await queueScheduler?.stop();
    await remoteAccess.stop();
    await app.close();
    await disconnectPrisma();
    app.log.info({ signal }, "graceful shutdown complete");
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error, signal }, "graceful shutdown failed");
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const app = await buildApp(PORT, {
    admin: {
      codes: registrationCodes,
      devices: { list: () => listActiveDevices(getPrisma()), revoke: (id) => revokeDevice(getPrisma(), id), revokeAll: () => revokeAllDevices(getPrisma()) },
      connections: deviceConnections,
      audit: buildRemoteAuditWriter(),
      access: remoteAccess,
    },
  });
  attachShutdown(app);
  // Top-level handlers — log + exit so launchd respawns cleanly.
  process.on("unhandledRejection", (reason) => {
    app.log.error({ err: reason }, "unhandledRejection");
    process.exit(1);
  });
  process.on("uncaughtException", (error) => {
    app.log.error({ err: error }, "uncaughtException");
    process.exit(1);
  });

  // pg session timezone UTC 검증을 app.listen 이전 실행 = DB gate: DB unavailable 이면 :16145 bind 전 fatal exit(1) → launchd respawn.
  // db.ts connectionTimeoutMillis:5000 이 pre-listen connect 를 5s bound → bootstrap early-liveness probe 통과; UTC 아니어도 fatal exit → drift 무음 지속 차단.
  try {
    await assertSessionTimezoneIsUtc();
    app.log.info("pg session timezone verification passed (UTC)");
  } catch (error) {
    app.log.error({ err: error }, "pg session timezone verification failed — fatal");
    process.exit(1);
  }

  // boot-stage pool pre-warm — cold-start latency 제거 (app.listen 이전, DB gate 직후).
  // db.ts idleTimeoutMillis:0 + min:1 은 reactive only → 여기서 첫 커넥션 생성; Prisma 7 per-query-shape JS compile 을 미리 지불해 실제 첫 요청은 무비용.
  await prewarmPool(app);

  // before listen → no queue route serves a session name the name rule refuses; fatal like the DB gate, never served unchecked
  try {
    app.log.info({ clearedCount: await clearRefusedNames() }, "session name go-live pass done");
  } catch (error) {
    // a query error's message may render the names it read → class and code only
    app.log.error(getErrorFacts(error), "session name go-live pass failed — fatal");
    process.exit(1);
  }

  // DB gate + pre-warm 통과 후에만 포트 bind — DB unavailable 은 여기 도달 전 exit
  await app.listen({ host: HOST, port: PORT });
  app.log.info(`listening on http://${HOST}:${PORT}`);

  // after listen → a DB gate failure above exits before any sweep runs
  queueScheduler = startQueueScheduler(getSweepDeps());

  // after the loopback listener → a remote failure never takes the Mac's own page down
  try {
    await remoteAccess.boot();
  } catch (error) {
    app.log.error({ err: error }, "remote access start failed — remote listener stays closed");
  }

  // boot-stage chromium launch probe — playwright 업그레이드 후 브라우저 바이너리 드리프트를 부팅 시점에 loud 표면화 (/api/health browser 필드 + health 카드).
  await probeStartupBrowser(app);

  // boot-stage html_path ↔ document-root 정합 감사 — root 이동 후 잔존 행을 기동 시점에 loud 표면화 (비치명)
  await auditHtmlRootAtBoot(app);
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
  app.log.error(
    { reason: health.reason },
    "chromium launch probe FAILED — html export is broken; run `npx playwright install chromium` then restart the monitor",
  );
}

/**
 * Boot-time pool pre-warm — creates 1 connection + runs hot-route query shapes once in advance
 * so the first user request does not pay cold-connect + per-query-shape JS compile.
 * Not fatal on failure — handled best-effort since the health route lazily retries.
 */
async function prewarmPool(app: FastifyInstance): Promise<void> {
  try {
    // 1) 커넥션 생성 + SELECT 1 shape compile (min:1 floor 가 유지할 첫 커넥션 확보)
    await getPrisma().$queryRaw`SELECT 1`;
    // 2) hot-route self-call — app.inject = 외부 TCP/port 노출 없이 in-process handler 실행 · 한 route 실패가 다른 warmup 미차단
    const unwarmed = await warmHotRoutes(app, PORT);
    if (unwarmed.length > 0) {
      app.log.warn({ unwarmed }, "pool pre-warm incomplete — these hot routes did not answer 2xx");
      return;
    }
    app.log.info("pool pre-warm complete");
  } catch (error) {
    // log+continue: pre-warm 은 성능 최적화일 뿐 정합성 요건 아님 → 실패해도 boot 진행
    app.log.warn({ err: error }, "pool pre-warm failed — cold-start optimization not applied (normal operation preserved)");
  }
}

main().catch((error: unknown) => {
  logger.error({ err: error }, "server bootstrap failed");
  process.exit(1);
});
