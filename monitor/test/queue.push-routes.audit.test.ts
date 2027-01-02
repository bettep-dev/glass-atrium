// The audit rows of the notification switch through the whole loopback app: what a row holds, that nothing is turned on
// without one, and that turning off works even then. The subscription store and the sender are stand-ins.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.push-routes.audit.test.ts

import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import "dotenv/config";

import type { FastifyInstance } from "fastify";

import { buildApp } from "../src/server/app.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { MAC_PAGE_HEADER } from "../src/server/remote/admin-routes.js";
import { PUSH_PATH, type PushRouteDeps } from "../src/server/routes/queue-push.js";
import { getOwnerCookie } from "./lib/owner-session.js";
import { buildBrowserKeys, buildPushInput } from "./lib/push-fixtures.js";

const PORT = 16199;
const HOST = `127.0.0.1:${PORT}`;
const BROWSER = buildPushInput(1);
// no other suite's row names this number
const SUBSCRIPTION_ID = randomInt(2 ** 31, 2 ** 40);

let app: FastifyInstance;
let headers: Record<string, string>;
let startedAt: Date;
const calls: string[] = [];

const ready = async () => ({ state: "ready", key: buildBrowserKeys(9).p256dh }) as const;
const deps: PushRouteDeps = {
  sender: { requestTest: () => void calls.push("test"), getTrouble: () => null },
  key: { get: ready, create: ready },
  store: {
    getOverview: async () => ({ count: { all: 0, device: 0 }, browsers: [] }),
    put: async () => {
      calls.push("put");
      return { outcome: "stored", id: BigInt(SUBSCRIPTION_ID) };
    },
    delete: async () => {
      calls.push("delete");
      return BigInt(SUBSCRIPTION_ID);
    },
    deleteAll: async () => ({ all: 0, device: 0 }),
  },
};

before(async () => {
  startedAt = new Date(Date.now() - 1000);
  app = await buildApp(PORT, { push: deps });
  headers = { host: HOST, "sec-fetch-site": "same-origin", [MAC_PAGE_HEADER.NAME]: MAC_PAGE_HEADER.VALUE, cookie: await getOwnerCookie(app, HOST) };
});

beforeEach(() => {
  calls.length = 0;
});

after(async () => {
  await app.close();
  await getPrisma().auditLog.deleteMany({ where: { targetTable: "queue-push", eventTs: { gte: startedAt } } });
  await disconnectPrisma();
});

function post(url: string, payload: object) {
  return app.inject({ method: "POST", url, headers, payload });
}

interface AuditRow {
  readonly result_code: string;
  readonly payload: object;
}

/** The rows of one act that name the stand-in's subscription, once the write that follows the reply has landed. */
async function findRows(actionKind: string): Promise<AuditRow[]> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const rows = await getPrisma().$queryRaw<AuditRow[]>`
      SELECT result_code::text AS result_code, payload FROM monitor.audit_log
      WHERE action_kind = ${actionKind} AND payload->'change'->>'subscriptionId' = ${String(SUBSCRIPTION_ID)}
    `;
    if (rows.length > 0) return rows;
    await sleep(100);
  }
  return [];
}

/** Fails one raw method of the shared client while `work` runs. */
async function withFailing<T>(method: "$queryRaw" | "$executeRaw", work: () => Promise<T>): Promise<T> {
  // the client types its raw methods as generics, which no stand-in can satisfy
  const prisma = getPrisma() as unknown as Record<typeof method, unknown>;
  const original = prisma[method];
  prisma[method] = () => Promise.reject(new Error("forced audit failure"));
  try {
    return await work();
  } finally {
    prisma[method] = original;
  }
}

describe("each switch leaves one row that names the subscription by number alone", () => {
  const switches = [
    { name: "subscribe", url: PUSH_PATH.SUBSCRIBE, body: BROWSER, actionKind: "queue-push.subscribe" },
    { name: "unsubscribe", url: PUSH_PATH.UNSUBSCRIBE, body: { address: BROWSER.address }, actionKind: "queue-push.unsubscribe" },
  ];
  for (const { name, url, body, actionKind } of switches) {
    test(name, async () => {
      assert.equal((await post(url, body)).statusCode, 200);
      const payload = { method: "POST", route: url, status_code: 200, change: { signal: "fetch_metadata", subscriptionId: SUBSCRIPTION_ID } };
      assert.deepEqual(await findRows(actionKind), [{ result_code: "success", payload }]);
    });
  }
});

test("a subscribe whose row cannot be written is refused and stores nothing", async () => {
  const response = await withFailing("$queryRaw", () => post(PUSH_PATH.SUBSCRIBE, BROWSER));
  assert.deepEqual([response.statusCode, response.json(), calls], [503, { error: "audit_unavailable" }, []]);
});

test("an unsubscribe runs although its row cannot be written", async () => {
  const response = await withFailing("$executeRaw", async () => {
    const answered = await post(PUSH_PATH.UNSUBSCRIBE, { address: BROWSER.address });
    // the write starts after the reply, so the client stays broken until it has failed
    await sleep(200);
    return answered;
  });
  assert.deepEqual([response.statusCode, response.json(), calls], [200, { ok: true }, ["delete"]]);
});
