// Page reads share the connection pool with the queue: they never take its reserved share, and one whose caller left runs no query.
// A waiting session's held ask takes none of it.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/db-pool.page-reads.test.ts
// A page read is held by a lock this file takes on its own connection, never by a sleep → no assertion depends on how fast the machine is.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";

import { PAGE_READ_CONNECTIONS_MAX, POOL_MAX_CONNECTIONS, disconnectPrisma, getPrisma } from "../src/server/db.js";
import { respondDbFailure } from "../src/server/db-failure.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { queueChanges } from "../src/server/queue/changes.js";
import { PENDING_HOLD, isAskHeld } from "../src/server/queue/pending-hold.js";
import { registerRoutes } from "../src/server/routes/index.js";
import { recordQueries } from "./lib/query-recorder.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const PORT = 16145;
const HEADERS = { host: `127.0.0.1:${PORT}` };
// arbitrary; the test/lib lock helpers use the keys before it
const HOLD_KEY = 771113404;
const QUERIES_PER_READ = 3;
const QUICK_QUERY = "SELECT 'quick page read' AS probe";
const WAIT_LIMIT_MS = 20_000;

const suiteStart = new Date();
const fixtureRoot = mkdtempSync(path.join(tmpdir(), "page-reads-"));
const trackedSessionIds: string[] = [];
const arrivedCallers = new Set<string>();
const closedCallers = new Set<string>();
const settledReads = new Map<string, "answered" | "refused">();
const lockHolder = new pg.Client({ connectionString: process.env.DATABASE_URL });
let app: FastifyInstance;

before(async () => {
  await lockQueueRows();
  await lockHolder.connect();
  app = Fastify({ logger: false });
  await registerRoutes(app, {
    port: PORT,
    homeDir: fixtureRoot,
    cliPath: "/opt/atrium-test/scripts/atrium-queue.sh",
    imageDir: path.join(fixtureRoot, "images"),
    scannerPath: REPO_SECRET_SCANNER_PATH,
    hostProgramPath: null,
  });
  registerAuditLogHook(app);
  // a page read that starts several queries at once, as the dashboard does, each held until releaseReads
  app.get("/api/probe/held", async (request, reply) => {
    return Promise.all(startHeldQueries(QUERIES_PER_READ)).catch((error: unknown) => respondDbFailure(request, reply, "/api/probe/held", error, "held read failed"));
  });
  app.get<{ Querystring: { caller: string } }>("/api/probe/quick", async (request, reply) => {
    const { caller } = request.query;
    arrivedCallers.add(caller);
    reply.raw.once("close", () => closedCallers.add(caller));
    try {
      const rows = await getPrisma().$queryRawUnsafe(QUICK_QUERY);
      settledReads.set(caller, "answered");
      return rows;
    } catch (error) {
      settledReads.set(caller, "refused");
      return respondDbFailure(request, reply, "/api/probe/quick", error, "quick read failed");
    }
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
});

after(async () => {
  await app.close();
  const prisma = getPrisma();
  await prisma.auditLog.deleteMany({ where: { eventTs: { gte: suiteStart }, actor: { in: trackedSessionIds.map((id) => `session:${id}`) } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  await lockHolder.end();
  deleteDirectory(fixtureRoot);
});

async function seedSession(): Promise<{ sessionId: string; pid: number }> {
  const sessionId = randomUUID();
  const pid = 700_000 + Math.floor(Math.random() * 100_000);
  trackedSessionIds.push(sessionId);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      pid,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: fixtureRoot,
      processStartTime: "Mon Nov  9 08:01:12 2026",
      state: "live",
      lastSeenAt: new Date(),
    },
  });
  return { sessionId, pid };
}

async function waitUntil(isDone: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!(await isDone())) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${WAIT_LIMIT_MS} ms`);
    await delay(20);
  }
}

/** Queries on the caller's client, each keeping its connection until the hold is released. */
function startHeldQueries(count: number): Promise<unknown>[] {
  const prisma = getPrisma();
  return Array.from({ length: count }, () => prisma.$queryRaw`SELECT pg_advisory_xact_lock_shared(${HOLD_KEY}::bigint)::text`);
}

/** Connections held queries keep busy right now, as the server sees them; pg_locks lists every database's locks → this one's alone. */
async function getHeldCount(): Promise<number> {
  const { rows } = await lockHolder.query<{ held: number }>(
    `SELECT count(*)::int AS held FROM pg_locks
     WHERE locktype = 'advisory' AND objid = $1 AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    [HOLD_KEY],
  );
  return rows[0]?.held ?? 0;
}

/** Sends `reads` held page reads and runs `work` once they hold every connection they can get; releases them after it. */
function withHeldReads<T>(reads: number, work: () => Promise<T>): Promise<T> {
  const start = () => Array.from({ length: reads }, () => app.inject({ method: "GET", url: "/api/probe/held", headers: HEADERS }));
  return withHeld(start, PAGE_READ_CONNECTIONS_MAX, work);
}

/** Runs `work` while work that is no page read holds every connection of the pool. */
function withHeldPool<T>(work: () => Promise<T>): Promise<T> {
  return withHeld(() => startHeldQueries(POOL_MAX_CONNECTIONS), POOL_MAX_CONNECTIONS, work);
}

async function withHeld<T>(start: () => Promise<unknown>[], connections: number, work: () => Promise<T>): Promise<T> {
  await lockHolder.query("SELECT pg_advisory_lock($1)", [HOLD_KEY]);
  // Prisma sends a query only once it is awaited → Promise.all starts them
  const held = Promise.all(start());
  try {
    await waitUntil(async () => (await getHeldCount()) >= connections, `${connections} connections to be held`);
    return await work();
  } finally {
    await lockHolder.query("SELECT pg_advisory_unlock($1)", [HOLD_KEY]);
    await held;
  }
}

test("while page reads hold every connection they may take, a session polls, posts, reads and deregisters, and its audit rows land", async () => {
  const [poller, leaver] = [await seedSession(), await seedSession()];
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: HEADERS, payload });

  await withHeldReads(POOL_MAX_CONNECTIONS * 2, async () => {
    const replies = await Promise.all([
      post("/api/queue/pending", { ...poller, wait: true }),
      post("/api/queue/pending/count", poller),
      post("/api/queue/items", { sessionId: poller.sessionId, kind: "report", title: "Build finished", body: "All suites green." }),
      post("/api/queue/sessions/deregister", leaver),
      // refused, and its audit row is written before the reply
      post("/api/queue/relay", { sessionId: poller.sessionId, recipients: ["no-such-peer"], text: "The build is green." }),
    ]);
    assert.deepEqual(replies.map((reply) => reply.statusCode), [200, 200, 201, 200, 404], replies.map((reply) => reply.body).join("\n"));

    const itemId = replies[2]?.json<{ id: number }>().id;
    const read = await app.inject({ method: "GET", url: `/api/queue/items/${itemId}?sessionId=${poller.sessionId}`, headers: HEADERS });
    assert.equal(read.statusCode, 200, read.body);

    const actors = [`session:${poller.sessionId}`, `session:${leaver.sessionId}`];
    // asked for on the file's own connection → the check itself takes nothing from the pool under test
    await waitUntil(async () => {
      const { rows } = await lockHolder.query("SELECT DISTINCT actor FROM monitor.audit_log WHERE actor = ANY($1)", [actors]);
      return rows.length === actors.length;
    }, "the relay refusal's and the deregister's audit rows");
    assert.equal(await getHeldCount(), PAGE_READ_CONNECTIONS_MAX, "page reads hold their share and no more");
  });
});

test("more held asks than the pool has connections keep none of them, and one change answers them all", async () => {
  const askers = await Promise.all(Array.from({ length: POOL_MAX_CONNECTIONS * 2 }, seedSession));
  const url = `/api/queue/pending/count?holdS=${PENDING_HOLD.MAX_MS / 1_000}`;
  const replies = Promise.all(askers.map((payload) => app.inject({ method: "POST", url, headers: HEADERS, payload })));
  await waitUntil(() => askers.every(({ sessionId }) => isAskHeld(sessionId)), "every ask to be held");

  // reached only once other work holds every connection of the pool
  await withHeldPool(async () => assert.ok(askers.every(({ sessionId }) => isAskHeld(sessionId))));
  const answer = { status: "answered", answerText: "Merge it.", answeredAt: new Date(), answerRoute: "reply", answerSignal: "fetch_metadata" } as const;
  await getPrisma().queueItem.createMany({ data: askers.map(({ sessionId }) => ({ sessionId, kind: "report" as const, title: "Build finished", body: "All suites green.", ...answer })) });
  queueChanges.publish();

  assert.deepEqual((await replies).map((reply) => reply.json<{ answeredWaiting: number }>().answeredWaiting), askers.map(() => 1));
});

describe("a page read whose caller left while it waited never runs its query, and one whose caller stayed does", () => {
  // connects: how many connections the shared pool is asked for once the read is in the wait the row names
  const rows = [
    { name: "waiting for a place in the page reads' share", hold: (work: () => Promise<void>) => withHeldReads(POOL_MAX_CONNECTIONS, work), connects: 0 },
    { name: "holding a place, waiting for a connection other work keeps", hold: withHeldPool<void>, connects: 1 },
  ];
  for (const [index, row] of rows.entries()) {
    test(row.name, async (t) => {
      const { port } = app.server.address() as AddressInfo;
      const read = (caller: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${port}/api/probe/quick?caller=${caller}`, { signal });
      const caller = { left: `left-${index}`, stayed: `stayed-${index}` };
      const gone = new AbortController();

      const { queries } = await recordQueries(async () => {
        let kept: Promise<Response> | undefined;
        await row.hold(async () => {
          const connect = t.mock.method(pg.Pool.prototype, "connect");
          const left = read(caller.left, gone.signal).catch(() => null);
          await waitUntil(() => arrivedCallers.has(caller.left) && connect.mock.callCount() >= row.connects, "the read to reach its wait");
          gone.abort();
          await left;
          await waitUntil(() => closedCallers.has(caller.left), "the server to see its caller leave");
          kept = read(caller.stayed);
          await waitUntil(() => arrivedCallers.has(caller.stayed), "the second read to reach the server");
        });
        assert.equal((await kept)?.status, 200, "a caller that stayed gets its turn");
        await waitUntil(() => settledReads.has(caller.left) && settledReads.has(caller.stayed), "both reads to settle");
      });

      assert.deepEqual([settledReads.get(caller.left), settledReads.get(caller.stayed)], ["refused", "answered"]);
      assert.equal(queries.filter((query) => query === QUICK_QUERY).length, 1, "only the caller that stayed ran the query");
    });
  }
});
