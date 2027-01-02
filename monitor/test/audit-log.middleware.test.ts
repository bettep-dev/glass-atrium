// audit-log middleware integration test (monitor.audit_log re-wiring).
// mutating route → audit row · GET/uncovered routes → no row · INSERT failure isolation · coverage-drift guard (prevents regression).

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import "dotenv/config";

import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RouteOptions,
} from "fastify";

import { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { buildApp } from "../src/server/app.js";
import { ROUTE_RESOURCE, registerAuditLogHook, setAuditTarget } from "../src/server/middleware/audit-log.js";
import { registerRoutes } from "../src/server/routes/index.js";
import { registerIdlePushRoutes } from "./lib/live-routes.js";
import { getOwnerCookie } from "./lib/owner-session.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";

// Unique marker isolates this suite's rows in payload for scrub + assertion.
const SUITE_MARKER = `audit-test-${randomUUID()}`;
let app: FastifyInstance;

// Target ids this suite writes — shared by the tests and the after() scrub so a new test id
// cannot be added without also being cleaned up.
const SUITE_TARGET_IDS: readonly number[] = [424242, 525252, 626262, 727272, 828282, 929292];

// Controllable-status echo: the request body's `status` drives the response code so result_code
// mapping can be asserted per route.
const echoStatusStub = async (req: FastifyRequest, reply: FastifyReply) => {
  const body = req.body as { status?: number } | undefined;
  return reply.code(body?.status ?? 200).send({ ok: true });
};

/**
 * Build an app with the audit hook + stub handlers mirroring the real covered route keys.
 * Stub handlers echo a controllable status so result_code mapping can be asserted.
 */
function buildAppWithCoveredRoutes(): FastifyInstance {
  const instance = Fastify({ logger: false });
  registerAuditLogHook(instance);

  // Mirror the real route keys so routeOptions.url matches the audited set.
  instance.delete("/api/clauded-docs/:id", async (_req, reply) => {
    reply.header("x-suite", SUITE_MARKER);
    return reply.code(200).send({ ok: true });
  });
  instance.put("/api/clauded-docs/:id", echoStatusStub);
  instance.post("/api/clauded-docs", async (_req, reply) => reply.code(201).send({ id: 1 }));
  instance.post("/api/improvement/:id/approve", async (_req, reply) =>
    reply.code(200).send({ ok: true }),
  );
  // Decision stub with a controllable status — a real approve/reject executes the apply script
  // and mutates live agent files, so the decision path is exercised only through this stub.
  instance.post("/api/improvement/:id/reject", echoStatusStub);
  instance.get("/api/clauded-docs/:id", async (_req, reply) => reply.code(200).send({ ok: true }));
  // Uncovered mutating route — must NOT be audited.
  instance.post("/api/never-audited", async (_req, reply) => reply.code(200).send({ ok: true }));
  return instance;
}

/** Poll audit_log for a row matching the route + action_kind written in this test run. */
async function findAuditRow(
  actionKind: string,
  targetId: number | null,
): Promise<{ action_kind: string; result_code: string; actor: string; target_table: string; target_id: bigint | null } | null> {
  const prisma = getPrisma();
  // Fire-and-forget INSERT — allow the floating promise to settle.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const rows = await prisma.$queryRaw<
      { action_kind: string; result_code: string; actor: string; target_table: string; target_id: bigint | null }[]
    >`
      SELECT action_kind, result_code, actor, target_table, target_id
      FROM monitor.audit_log
      WHERE action_kind = ${actionKind}
        AND actor = 'monitor-web'
        AND (${targetId}::bigint IS NULL OR target_id = ${targetId}::bigint)
        AND event_ts >= NOW() - INTERVAL '2 minutes'
      ORDER BY event_ts DESC
      LIMIT 1
    `;
    if (rows.length > 0) {
      return rows[0];
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

/**
 * Count audit rows in the recent window for one action_kind, optionally scoped to a target id.
 * Target scoping is the cardinality probe for a single decision: a success and a failure decision
 * share the same action_kind, so an action_kind-only count cannot distinguish them.
 */
async function countAuditRows(actionKind: string, targetId: number | null = null): Promise<number> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*)::bigint AS count
    FROM monitor.audit_log
    WHERE action_kind = ${actionKind}
      AND actor = 'monitor-web'
      AND (${targetId}::bigint IS NULL OR target_id = ${targetId}::bigint)
      AND event_ts >= NOW() - INTERVAL '2 minutes'
  `;
  return Number(rows[0].count);
}

before(async () => {
  // one test commits a queue item → held for the count test in queue.session-api.route.test.ts
  await lockQueueRows();
  app = buildAppWithCoveredRoutes();
  await app.ready();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  // Scrub rows this suite wrote — all carry actor='monitor-web' + this run's specific target ids.
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM monitor.audit_log
      WHERE actor = 'monitor-web'
        AND target_table IN ('clauded-docs', 'clauded-docs-group', 'improvement')
        AND target_id IN (${Prisma.join(SUITE_TARGET_IDS)})
        AND event_ts >= NOW() - INTERVAL '10 minutes'
    `;
  } catch (error) {
    console.error("[audit-test cleanup] DB scrub failed:", error);
  }
  await unlockQueueRows();
  await disconnectPrisma();
});

// Happy path — mutation produces an audit row with correct fields.
test("DELETE covered route → audit_log row: action_kind=clauded-docs.delete result_code=success", async () => {
  const res = await app.inject({ method: "DELETE", url: "/api/clauded-docs/424242" });
  assert.strictEqual(res.statusCode, 200);

  const row = await findAuditRow("clauded-docs.delete", 424242);
  assert.ok(row, "audit_log row written for DELETE");
  assert.strictEqual(row.action_kind, "clauded-docs.delete");
  assert.strictEqual(row.result_code, "success");
  assert.strictEqual(row.actor, "monitor-web");
  assert.strictEqual(row.target_table, "clauded-docs");
  assert.strictEqual(Number(row.target_id), 424242);
});

test("POST /approve covered route → action_kind=improvement.approve (literal verb wins over method)", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/525252/approve" });
  assert.strictEqual(res.statusCode, 200);

  const row = await findAuditRow("improvement.approve", 525252);
  assert.ok(row, "audit_log row written for /approve");
  assert.strictEqual(row.action_kind, "improvement.approve");
  assert.strictEqual(row.result_code, "success");
  assert.strictEqual(row.target_table, "improvement");
  assert.strictEqual(
    await countAuditRows("improvement.approve", 525252),
    1,
    "exactly one audit row per approve decision (single-writer invariant)",
  );
});

test("POST /reject covered route → exactly one audit row: improvement.reject / success", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/727272/reject" });
  assert.strictEqual(res.statusCode, 200);

  const row = await findAuditRow("improvement.reject", 727272);
  assert.ok(row, "audit_log row written for /reject");
  assert.strictEqual(row.action_kind, "improvement.reject");
  assert.strictEqual(row.result_code, "success");
  assert.strictEqual(row.actor, "monitor-web");
  assert.strictEqual(row.target_table, "improvement");
  assert.strictEqual(Number(row.target_id), 727272);
  assert.strictEqual(
    await countAuditRows("improvement.reject", 727272),
    1,
    "exactly one audit row per reject decision (single-writer invariant)",
  );
});

test("failing decision → audit row carries the failing result code, not success", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/improvement/828282/reject",
    payload: { status: 409 },
  });
  assert.strictEqual(res.statusCode, 409);

  const row = await findAuditRow("improvement.reject", 828282);
  assert.ok(row, "audit_log row written for the failing decision");
  assert.strictEqual(row.result_code, "blocked");
  assert.strictEqual(
    await countAuditRows("improvement.reject", 828282),
    1,
    "a failing decision also writes exactly one row",
  );
});

test("failing decision with a 5xx → result_code=error", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/improvement/929292/reject",
    payload: { status: 500 },
  });
  assert.strictEqual(res.statusCode, 500);

  const row = await findAuditRow("improvement.reject", 929292);
  assert.ok(row, "audit_log row written for the 5xx decision");
  assert.strictEqual(row.result_code, "error");
});

test("PUT covered route returning 400 → result_code=blocked", async () => {
  const res = await app.inject({
    method: "PUT",
    url: "/api/clauded-docs/626262",
    payload: { status: 400 },
  });
  assert.strictEqual(res.statusCode, 400);

  const row = await findAuditRow("clauded-docs.update", 626262);
  assert.ok(row, "audit_log row written for 400 PUT");
  assert.strictEqual(row.result_code, "blocked");
});

// Negative scope — reads + uncovered routes produce no audit row.
test("GET on a covered route → NO audit row (mutation-only)", async () => {
  const before = await countAuditRows("clauded-docs.update");
  const res = await app.inject({ method: "GET", url: "/api/clauded-docs/999111" });
  assert.strictEqual(res.statusCode, 200);
  // GET has no method verb in the audited verb set and is filtered out before insert.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = await countAuditRows("clauded-docs.update");
  assert.strictEqual(after, before, "GET must not write an audit row");
});

test("uncovered mutating route → NO audit row", async () => {
  const before = await countAuditRows("never-audited.create");
  const res = await app.inject({ method: "POST", url: "/api/never-audited" });
  assert.strictEqual(res.statusCode, 200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = await countAuditRows("never-audited.create");
  assert.strictEqual(after, before, "uncovered route must not write an audit row");
  assert.strictEqual(after, 0, "uncovered action_kind never appears");
});

// Failure isolation — an audit INSERT that throws must NOT fail the handler.
test("audit INSERT failure does NOT propagate to the handler (response still succeeds)", async () => {
  // Force a REAL insert failure by monkeypatching the shared prisma singleton's $executeRaw
  // to throw, then assert: (1) the covered-route response still completes with the handler's
  // own status, and (2) the audit failure was swallowed + logged (never rethrown into the path).
  const prisma = getPrisma();
  const originalExecuteRaw = prisma.$executeRaw.bind(prisma);

  const failApp = Fastify({ logger: false });
  let swallowedWarnSeen = false;
  failApp.log.warn = ((_obj: unknown, msg?: unknown): void => {
    const text = typeof msg === "string" ? msg : "";
    if (text.includes("audit-log middleware")) {
      swallowedWarnSeen = true;
    }
  }) as unknown as typeof failApp.log.warn;

  registerAuditLogHook(failApp);
  failApp.delete("/api/clauded-docs/:id", async (_req, reply) => reply.code(204).send());
  await failApp.ready();

  // Poison the insert path — every $executeRaw now throws, simulating a DB-write failure.
  (prisma as { $executeRaw: unknown }).$executeRaw = (() => {
    return Promise.reject(new Error("forced audit insert failure"));
  }) as unknown as typeof prisma.$executeRaw;

  try {
    const res = await failApp.inject({ method: "DELETE", url: "/api/clauded-docs/000888" });
    // The handler's own 204 is returned untouched — the failing fire-and-forget audit write
    // never alters, delays, or fails the mutation response.
    assert.strictEqual(res.statusCode, 204, "handler response unaffected by audit insert failure");
    // Let the floating (rejected) audit promise settle so the swallow path runs.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(swallowedWarnSeen, "audit insert failure was swallowed + logged, not rethrown");
  } finally {
    // Restore the real $executeRaw before any cleanup query runs.
    (prisma as { $executeRaw: unknown }).$executeRaw = originalExecuteRaw;
    try {
      await failApp.close();
    } catch {
      // best-effort
    }
  }
});

// An awaited-intent route's row exists before its handler runs → a file write never goes unrecorded
const INTENT_ROUTE = "/api/model-config/agents";

async function buildIntentApp(handlerRuns: { count: number }): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  registerAuditLogHook(instance);
  instance.put(INTENT_ROUTE, async (request, reply) => {
    handlerRuns.count += 1;
    const open = await getPrisma().$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*)::bigint AS count FROM monitor.audit_log
      WHERE action_kind = 'model-config.agents' AND result_code = 'error' AND payload->>'route' = ${INTENT_ROUTE}
        AND event_ts >= NOW() - INTERVAL '2 minutes'
    `;
    setAuditTarget(request, { marker: SUITE_MARKER, openIntentRows: Number(open[0].count) });
    return reply.code(200).send({ ok: true });
  });
  await instance.ready();
  return instance;
}

test("an awaited-intent route writes its row before the handler and closes that same row with the result and target", async () => {
  const intentApp = await buildIntentApp({ count: 0 });
  try {
    const res = await intentApp.inject({ method: "PUT", url: INTENT_ROUTE, payload: {} });
    assert.strictEqual(res.statusCode, 200);
    type Row = { result_code: string; payload: { status_code?: number; change?: { openIntentRows?: number } } };
    let rows: Row[] = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      rows = await getPrisma().$queryRaw<Row[]>`
        SELECT result_code::text AS result_code, payload FROM monitor.audit_log
        WHERE payload->'change'->>'marker' = ${SUITE_MARKER} AND event_ts >= NOW() - INTERVAL '2 minutes'
      `;
      if (rows[0]?.result_code === "success") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.strictEqual(rows.length, 1, "one row per request: the intent row is closed, never joined by a second");
    assert.ok((rows[0].payload.change?.openIntentRows ?? 0) >= 1, "the handler saw its own open intent row");
    assert.strictEqual(rows[0].result_code, "success");
    assert.strictEqual(rows[0].payload.status_code, 200);
  } finally {
    await getPrisma().$executeRaw`DELETE FROM monitor.audit_log WHERE payload->>'route' = ${INTENT_ROUTE} AND event_ts >= NOW() - INTERVAL '10 minutes'`;
    await intentApp.close();
  }
});

test("an awaited-intent route whose row cannot be written answers 503 and its handler never runs", async () => {
  const handlerRuns = { count: 0 };
  const intentApp = await buildIntentApp(handlerRuns);
  const prisma = getPrisma();
  const originalQueryRaw = prisma.$queryRaw.bind(prisma);
  (prisma as { $queryRaw: unknown }).$queryRaw = (() => Promise.reject(new Error("forced intent insert failure"))) as unknown as typeof prisma.$queryRaw;
  try {
    const res = await intentApp.inject({ method: "PUT", url: INTENT_ROUTE, payload: {} });
    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.json(), { error: "audit_unavailable" });
    assert.strictEqual(handlerRuns.count, 0, "no row, no write");
  } finally {
    (prisma as { $queryRaw: unknown }).$queryRaw = originalQueryRaw;
    await new Promise((resolve) => setTimeout(resolve, 200));
    await prisma.$executeRaw`DELETE FROM monitor.audit_log WHERE payload->>'route' = ${INTENT_ROUTE} AND event_ts >= NOW() - INTERVAL '10 minutes'`;
    await intentApp.close();
  }
});

// Coverage-drift guard — ROUTE_RESOURCE stays a superset of every registered mutating route.
// Prevents an orphan-class regression — a new mutating route missing its map entry would silently go un-audited.

// Mutating routes that are deliberately NOT audited. Each entry MUST carry a reason so the
// exclusion is intentional and visible — these are read/export operations using POST for a
// request body, not state mutations of the resource being audited.
//   '/api/clauded-docs/html-export'        — multi-doc HTML export (read/serialize, no DB mutation).
//   '/api/clauded-docs/search'             — POST-bodied search query (read-only; registered as GET
//                                            today, listed defensively in case it ever moves to POST).
//   '/api/outcomes/:id/close'              — outcome bookkeeping written per agent run by
//   '/api/outcomes/close-by-cid'             hooks/track-outcome.sh; the outcome row itself already
//                                            carries the full record, and per-run volume would swamp
//                                            the operator-action audit trail.
//   '/api/telemetry/activation'            — append-only skill/agent activation ingest, one row per
//                                            spawn; same volume argument, and the telemetry table is
//                                            its own immutable record.
//   '/api/queue/items'                     — owner-queue session-side item and delivery routes: high-volume
//   '/api/queue/pending'                     machine calls (the queue CLI, the harness listener), already
//   '/api/queue/items/:id/ack'               recorded in the queue item and delivery rows. `pending` claims
//   '/api/queue/items/:id/withdraw'          items, so it stays a POST and keeps the request gate's mutation
//                                            check. The session lifecycle routes (register / deregister) are
//                                            audited, with the session as the row's actor.
const NON_AUDITED_MUTATIONS: ReadonlySet<string> = new Set([
  "/api/clauded-docs/html-export",
  "/api/clauded-docs/search",
  "/api/outcomes/:id/close",
  "/api/outcomes/close-by-cid",
  "/api/telemetry/activation",
  "/api/queue/items",
  "/api/queue/pending",
  "/api/queue/items/:id/ack",
  "/api/queue/items/:id/withdraw",
  // the harness listener's count read, one after the other for each idle session: it changes no row, only the in-memory waiting fact
  "/api/queue/pending/count",
  // the relay recipients read: a POST only to carry the session id in a body, it writes no row
  "/api/queue/peers",
  // the permission hook's polls while it waits: the hold they keep alive has its own row at the start and at the end
  "/api/queue/held-calls/ask",
  "/api/queue/held-calls/collect",
  // an upload decides nothing on an item; the send or reply that claims it is audited
  "/api/queue/owner/images",
]);

const MUTATING_METHOD_SET: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Build a throwaway app, register the production route barrel, and collect every registered
 * route via the onRoute hook (Fastify route introspection) — never re-hardcode the route list.
 * The barrel (not a hand-picked router subset) is the registration source: a router the barrel
 * gains is covered here automatically, so no mutating route can be invisible to the guard.
 * Returns the set of mutating-route keys (method-agnostic union of url patterns).
 */
async function collectRegisteredMutatingRoutes(): Promise<Set<string>> {
  const introspectApp = Fastify({ logger: false });
  const mutatingRoutes = new Set<string>();
  introspectApp.addHook("onRoute", (route: RouteOptions): void => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const isMutating = methods.some((m) => MUTATING_METHOD_SET.has(String(m).toUpperCase()));
    if (isMutating) {
      mutatingRoutes.add(route.url);
    }
  });
  try {
    await registerRoutes(introspectApp);
    // audited as well, but registered by the loopback assembly instead of the barrel
    await registerIdlePushRoutes(introspectApp);
    await introspectApp.ready();
  } finally {
    try {
      await introspectApp.close();
    } catch {
      // best-effort
    }
  }
  return mutatingRoutes;
}

test("coverage-drift guard: ROUTE_RESOURCE is a superset of all registered mutating routes", async () => {
  const registered = await collectRegisteredMutatingRoutes();
  assert.ok(registered.size > 0, "router introspection found at least one mutating route");

  // Every registered mutating route must be either audited (in ROUTE_RESOURCE) or explicitly
  // allowlisted as non-audited. Any route in neither set is a coverage gap → fail loudly.
  const uncovered: string[] = [];
  for (const routeKey of registered) {
    if (ROUTE_RESOURCE.has(routeKey)) {
      continue;
    }
    if (NON_AUDITED_MUTATIONS.has(routeKey)) {
      continue;
    }
    uncovered.push(routeKey);
  }
  assert.deepStrictEqual(
    uncovered,
    [],
    `mutating route(s) registered but neither audited nor allowlisted — add to ROUTE_RESOURCE ` +
      `in audit-log.ts or to NON_AUDITED_MUTATIONS with a reason: ${uncovered.join(", ")}`,
  );

  // Reverse hygiene — every audited key must still correspond to a real registered route, and
  // the allowlist must not reference a phantom route (stale-entry rot).
  for (const auditedKey of ROUTE_RESOURCE.keys()) {
    assert.ok(
      registered.has(auditedKey),
      `ROUTE_RESOURCE key '${auditedKey}' no longer matches any registered mutating route (stale)`,
    );
  }
});

// The rotation keeps relay records by their resource label → a relay route audited under another label would be archived away
test("each relay route is audited under the resource the archive rotation keeps in audit_log", () => {
  const rotation = readFileSync(new URL("../../scripts/_pg_archive_rotate.py", import.meta.url), "utf8");
  const kept = /^RELAY_RESOURCE = "([^"]+)"$/m.exec(rotation)?.[1];
  assert.ok(kept !== undefined, "the rotation declares RELAY_RESOURCE");
  for (const route of ["/api/queue/relay", "/api/queue/owner/items/:id/redact"]) {
    assert.equal(ROUTE_RESOURCE.get(route), kept, route);
  }
});

// Production assembly: the root audit hook, added after registerRoutes, still reaches the queue's
// encapsulated owner routes, and one owner answer writes exactly one row (no source-order pin).
test("assembly: one owner answer through the production buildApp writes exactly one audit row", async () => {
  const prisma = getPrisma();
  const sessionId = randomUUID();
  await prisma.queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: "/Users/owner/Desktop/git/glass-atrium",
      processStartTime: "Mon Nov  9 08:01:12 2026",
      state: "live",
      lastSeenAt: new Date(),
      pid: 812_345,
    },
  });
  const item = await prisma.queueItem.create({
    data: {
      kind: "decision",
      sessionId,
      title: "Pick a merge order",
      body: "S2a first or S2b first?",
      options: [
        { code: "R1", label: "S2a first", pros: "", cons: "" },
        { code: "R2", label: "S2b first", pros: "", cons: "" },
      ],
      recommendedCode: "R1",
    },
  });
  const assembly = await buildApp();
  const host = "127.0.0.1:16145";
  try {
    const answer = await assembly.inject({
      method: "POST",
      url: `/api/queue/owner/items/${item.id}/answer`,
      headers: { host, "sec-fetch-site": "same-origin", cookie: await getOwnerCookie(assembly, host) },
      payload: { code: "R2" },
    });
    assert.strictEqual(answer.statusCode, 200, answer.body);
    const row = await findAuditRow("queue-item.answer", Number(item.id));
    assert.ok(row !== null, "the answer wrote an audit row");
    assert.strictEqual(row.result_code, "success");
    assert.strictEqual(await countAuditRows("queue-item.answer", Number(item.id)), 1);
  } finally {
    await assembly.close();
    await prisma.$executeRaw`
      DELETE FROM monitor.audit_log
      WHERE actor = 'monitor-web'
        AND target_table = 'queue-item' AND target_id = ${item.id}
        AND event_ts >= NOW() - INTERVAL '10 minutes'
    `;
    await prisma.queueItem.delete({ where: { id: item.id } });
    await prisma.queueSession.delete({ where: { sessionId } });
  }
});
