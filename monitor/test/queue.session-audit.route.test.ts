// Audit rows of the session lifecycle routes (/api/queue/sessions/register, /deregister): one row per call, the session as its actor.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.session-audit.route.test.ts
// Own app with the audit hook → every row these tests read is written by a request of this file, told apart by its session id.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { AUDIT_ACTOR, ROUTE_RESOURCE, SESSION_ACTOR_ROUTES, getSessionActor, registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { registerRequestGuards } from "../src/server/request-guards.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";

const PORT = 16147;
const HOST = `127.0.0.1:${PORT}`;
const REGISTER = "/api/queue/sessions/register";
const DEREGISTER = "/api/queue/sessions/deregister";

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "queue-session-audit-"));
const homeDir = path.join(fixtureRoot, "home");
const suiteStart = new Date();
const trackedSessionIds: string[] = [];
let app: FastifyInstance;

interface AuditRow {
  actor: string;
  actionKind: string;
  targetTable: string | null;
  resultCode: string;
  payload: unknown;
}

before(async () => {
  await lockQueueRows();
  mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  app = Fastify({ logger: false });
  registerRequestGuards(app);
  await registerQueueRoutes(app, {
    port: PORT,
    homeDir,
    cliPath: "/opt/atrium-test/scripts/atrium-queue.sh",
    imageDir: path.join(fixtureRoot, "images"),
    scannerPath: "/opt/atrium-test/scripts/lib/secret-scan.sh",
    hostProgramPath: null,
  });
  registerAuditLogHook(app);
  await app.ready();
});

after(async () => {
  await app.close();
  const prisma = getPrisma();
  await prisma.auditLog.deleteMany({ where: { targetTable: "queue-session", eventTs: { gte: suiteStart } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

function trackSessionId(): string {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  return sessionId;
}

function post(url: string, body: object): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url, headers: { host: HOST }, payload: body });
}

function makeCwd(): string {
  const cwd = path.join(homeDir, `work-${randomUUID()}`);
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

async function seedSession(): Promise<{ sessionId: string; pid: number }> {
  const sessionId = trackSessionId();
  const pid = 700_000 + Math.floor(Math.random() * 100_000);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      pid,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: "/Users/owner/Desktop/git/glass-atrium",
      worktreeRoot: "/Users/owner/Desktop/git/glass-atrium",
      processStartTime: "Mon Nov  9 08:01:12 2026",
      socketPath: `/private/tmp/cc-socks/${pid}.sock`,
      state: "live",
      lastSeenAt: new Date(),
    },
  });
  return { sessionId, pid };
}

/** This file's rows for one route and status, once one has landed → the hook writes after the reply, unawaited. */
async function findAuditRows(route: string, statusCode: number, actor: string): Promise<AuditRow[]> {
  const where = {
    actor,
    eventTs: { gte: suiteStart },
    payload: { path: ["route"], equals: route },
    AND: { payload: { path: ["status_code"], equals: statusCode } },
  };
  for (let attempt = 0; attempt < 40 && (await getPrisma().auditLog.count({ where })) === 0; attempt += 1) await delay(25);
  return getPrisma().auditLog.findMany({ where, select: { actor: true, actionKind: true, targetTable: true, resultCode: true, payload: true } });
}

describe("session lifecycle audit", () => {
  test("every session-actor route is an audited route", () => {
    for (const route of SESSION_ACTOR_ROUTES) assert.ok(ROUTE_RESOURCE.has(route), `${route} has a session actor but no audit row`);
  });

  test("a session actor names the session, and an unknown one never reads as the page", () => {
    const sessionId = randomUUID();
    assert.equal(getSessionActor(sessionId), `session:${sessionId}`);
    assert.equal(getSessionActor(undefined), "session:-");
    assert.notEqual(getSessionActor(undefined), AUDIT_ACTOR);
  });

  test("a register writes one row by the registering session, naming it and never its paths", async () => {
    const sessionId = trackSessionId();
    const cwd = makeCwd();
    const response = await post(REGISTER, { sessionId, pid: process.pid, cwd });
    assert.equal(response.statusCode, 200, response.body);
    const rows = await findAuditRows(REGISTER, 200, `session:${sessionId}`);
    assert.deepEqual(rows, [
      {
        actor: `session:${sessionId}`,
        actionKind: "queue-session.register",
        targetTable: "queue-session",
        resultCode: "success",
        payload: { method: "POST", route: REGISTER, status_code: 200, change: { sessionId, kind: "register" } },
      },
    ]);
    assert.ok(!JSON.stringify(rows).includes(cwd), "the row carries no path");
  });

  test("a name update for a session never registered writes one blocked row by that session", async () => {
    const sessionId = trackSessionId();
    const response = await post(REGISTER, { sessionId, pid: process.pid, derivedName: "harbor-review" });
    assert.equal(response.statusCode, 404, response.body);
    const rows = await findAuditRows(REGISTER, 404, `session:${sessionId}`);
    assert.deepEqual(rows, [
      {
        actor: `session:${sessionId}`,
        actionKind: "queue-session.register",
        targetTable: "queue-session",
        resultCode: "blocked",
        payload: { method: "POST", route: REGISTER, status_code: 404, change: { sessionId, kind: "name" } },
      },
    ]);
    assert.ok(!JSON.stringify(rows).includes("harbor-review"), "the row carries no name");
  });

  test("a deregister writes one row by the ending session", async () => {
    const { sessionId, pid } = await seedSession();
    const response = await post(DEREGISTER, { sessionId, pid });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(await findAuditRows(DEREGISTER, 200, `session:${sessionId}`), [
      {
        actor: `session:${sessionId}`,
        actionKind: "queue-session.deregister",
        targetTable: "queue-session",
        resultCode: "success",
        payload: { method: "POST", route: DEREGISTER, status_code: 200, change: { sessionId } },
      },
    ]);
  });

  test("a body naming no valid session writes a blocked row by the unknown session, not the page", async () => {
    const before = await getPrisma().auditLog.count({ where: { actor: AUDIT_ACTOR, targetTable: "queue-session", eventTs: { gte: suiteStart } } });
    const response = await post(DEREGISTER, { sessionId: "not-a-uuid" });
    assert.equal(response.statusCode, 400, response.body);
    assert.deepEqual(await findAuditRows(DEREGISTER, 400, "session:-"), [
      {
        actor: "session:-",
        actionKind: "queue-session.deregister",
        targetTable: "queue-session",
        resultCode: "blocked",
        payload: { method: "POST", route: DEREGISTER, status_code: 400 },
      },
    ]);
    assert.equal(await getPrisma().auditLog.count({ where: { actor: AUDIT_ACTOR, targetTable: "queue-session", eventTs: { gte: suiteStart } } }), before);
  });
});
