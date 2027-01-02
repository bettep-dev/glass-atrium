// Owner queue API (/api/queue/owner/*): page-origin leg, list and item detail, answer, later, seen, reply, resend, remove, send to another session, raise of a waiting call.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.owner-api.route.test.ts

import test, { type TestContext, after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { Client } from "pg";

import type { Prisma, QueueItem, QueueItemStatus } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { logger } from "../src/server/logger.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { PULL } from "../src/server/queue/delivery.js";
import { QueueEnvironmentError } from "../src/server/queue/errors.js";
import { SECRET_APPROVAL_CODE, putPromptItem, withdrawPromptItems } from "../src/server/queue/items.js";
import { getNameKey } from "../src/server/queue/name-key.js";
import { RELAY_REDACTION_MARKER } from "../src/server/queue/owner-items.js";
import { PROMPT_CONFIRMED_MS } from "../src/server/queue/owner-views.js";
import { PermissionPromptRepository, type PromptAgent, type PromptReport, type PromptReportInput } from "../src/server/queue/permission-prompts.js";
import { claimResume, putSpawnAborted } from "../src/server/queue/resume-claim.js";
import { SECRET_REQUEST_LIMIT, getLineHash, secretRequests } from "../src/server/queue/scan-approvals.js";
import { SWEEP_INTERVAL_MS } from "../src/server/queue/scheduler.js";
import { runSweepPass } from "../src/server/queue/sweep.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { lockQueueRows, unlockQueueRows, withQueueRowsExclusive } from "./lib/queue-rows-lock.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

const PORT = 16145;
const CLI_PATH = "/opt/atrium-test/scripts/atrium-queue.sh";
const HOST = `127.0.0.1:${PORT}`;
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" } as const;
const ACK_DEADLINE_MS = 120_000;

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "queue-owner-api-"));
const trackedSessionIds: string[] = [];
const trackedImageIds: string[] = [];
const suiteStart = new Date();
let app: FastifyInstance;

before(async () => {
  await lockQueueRows();
  app = await buildApp();
});

after(async () => {
  await app.close();
  const prisma = getPrisma();
  await prisma.queueDelivery.deleteMany({ where: { item: { sessionId: { in: trackedSessionIds } } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueImage.deleteMany({ where: { id: { in: trackedImageIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.auditLog.deleteMany({ where: { actionKind: { in: ["queue-relay.relay", "queue-relay.redact", "queue-message.send", "queue-item.remove", "queue-item.send-on", "queue-line.raise"] }, eventTs: { gte: suiteStart } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

async function buildApp(isAudited = false): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  askForNoOwnerSession(instance);
  await registerQueueRoutes(instance, { port: PORT, homeDir: path.join(fixtureRoot, "home"), cliPath: CLI_PATH, imageDir: path.join(fixtureRoot, "images"), scannerPath: REPO_SECRET_SCANNER_PATH, hostProgramPath: null });
  if (isAudited) registerAuditLogHook(instance);
  await instance.ready();
  return instance;
}

interface SendOptions {
  host?: string;
  /** Replaces the default same-origin fetch metadata; `{}` sends neither page-origin header. */
  headers?: Record<string, string>;
}

function send(method: "GET" | "POST", url: string, body?: object, options: SendOptions = {}): Promise<LightMyRequestResponse> {
  const headers = { host: options.host ?? HOST, ...(options.headers ?? SAME_ORIGIN) };
  return app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body }) });
}

async function seedSession(overrides: Partial<Prisma.QueueSessionUncheckedCreateInput> = {}): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  const pid = 700_000 + Math.floor(Math.random() * 100_000);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: "/Users/owner/Desktop/git/glass-atrium/monitor",
      worktreeRoot: `/Users/owner/Desktop/git/wt-${sessionId.slice(0, 8)}`,
      processStartTime: "Mon Nov  9 08:01:12 2026",
      socketPath: null,
      state: "live",
      lastSeenAt: new Date(),
      pid,
      ...overrides,
    },
  });
  return sessionId;
}

const DECISION_OPTIONS = [
  { code: "R1", label: "Keep the index", pros: "fast reads", cons: "slower writes" },
  { code: "R2", label: "Drop the index", pros: "fast writes", cons: "slow reads" },
];

async function seedItem(sessionId: string, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
  const item = await getPrisma().queueItem.create({
    data: { kind: "report", sessionId, title: "Build finished", body: "All 12 suites green.", ...overrides },
  });
  return item.id;
}

function seedDecision(sessionId: string, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
  return seedItem(sessionId, { kind: "decision", options: DECISION_OPTIONS, recommendedCode: "R1", ...overrides });
}

type ResumeRowFields = Pick<Prisma.QueueDeliveryUncheckedCreateInput, "result" | "abortReason">;

async function seedResumeDelivery(itemId: bigint, attempt: number, bgId: string | null = null, fields: ResumeRowFields = { result: "sent" }): Promise<void> {
  const sentAt = new Date();
  await getPrisma().queueDelivery.create({
    data: { msgId: randomUUID(), itemId, route: "resume", attempt, sentAt, ackDeadlineAt: new Date(sentAt.getTime() + ACK_DEADLINE_MS), bgId, ...fields },
  });
}

async function getItemRow(itemId: bigint) {
  return getPrisma().queueItem.findUniqueOrThrow({ where: { id: itemId } });
}

async function countDeliveries(itemId: bigint): Promise<number> {
  return getPrisma().queueDelivery.count({ where: { itemId } });
}

/** Fire-and-forget rows → polled until `count` land; none within the bound → [], which fails the caller's own assertion. */
async function getLandedAuditRows(where: Prisma.AuditLogWhereInput, count: number) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const rows = await getPrisma().auditLog.findMany({ where });
    if (rows.length >= count) return rows;
    await delay(25);
  }
  return [];
}

/** One owner act on an audited app, its transaction rolled back after every write in it, the audit row included; resolves once the response's own error row has landed. */
async function sendRolledBack(itemId: bigint, action: string, body: object = {}): Promise<LightMyRequestResponse> {
  const prisma = getPrisma();
  const originalTransaction = prisma.$transaction.bind(prisma);
  (prisma as { $transaction: unknown }).$transaction = ((work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    originalTransaction(async (tx) => { await work(tx); throw new Error("forced rollback after the audit row"); })) as unknown as typeof prisma.$transaction;
  const audited = await buildApp(true);
  try {
    const response = await audited.inject({ method: "POST", url: `/api/queue/owner/items/${itemId}/${action}`, headers: { host: HOST, ...SAME_ORIGIN }, payload: body });
    await getLandedAuditRows({ targetId: itemId, resultCode: "error" }, 1);
    return response;
  } finally {
    (prisma as { $transaction: unknown }).$transaction = originalTransaction;
    await audited.close();
  }
}

describe("page origin", () => {
  test("an owner mutation is accepted only from the monitor's own page", async () => {
    const sessionId = await seedSession();
    const rows: Array<{ name: string; headers: Record<string, string>; status: number }> = [
      { name: "fetch metadata same-origin", headers: { "sec-fetch-site": "same-origin" }, status: 200 },
      { name: "Origin only, 127.0.0.1 at the monitor port", headers: { origin: `http://127.0.0.1:${PORT}` }, status: 200 },
      { name: "Origin only, localhost at the monitor port", headers: { origin: `http://localhost:${PORT}` }, status: 200 },
      { name: "Origin only, [::1] at the monitor port", headers: { origin: `http://[::1]:${PORT}` }, status: 200 },
      { name: "neither header", headers: {}, status: 403 },
      { name: "fetch metadata cross-site", headers: { "sec-fetch-site": "cross-site" }, status: 403 },
      { name: "fetch metadata same-site", headers: { "sec-fetch-site": "same-site" }, status: 403 },
      { name: "fetch metadata none (address bar)", headers: { "sec-fetch-site": "none" }, status: 403 },
      { name: "a foreign Origin", headers: { origin: "https://evil.example" }, status: 403 },
      { name: "a loopback Origin on another port", headers: { origin: `http://127.0.0.1:${PORT + 1}` }, status: 403 },
      { name: "a loopback Origin over https", headers: { origin: `https://127.0.0.1:${PORT}` }, status: 403 },
      { name: "the opaque Origin null", headers: { origin: "null" }, status: 403 },
    ];
    for (const row of rows) {
      const itemId = await seedDecision(sessionId);
      const response = await send("POST", `/api/queue/owner/items/${itemId}/answer`, { code: "R1" }, { headers: row.headers });
      assert.equal(response.statusCode, row.status, `${row.name}: ${response.body}`);
      assert.equal((await getItemRow(itemId)).status, row.status === 200 ? "answered" : "open", row.name);
    }
  });

  test("every owner mutation route refuses a request with neither page-origin header", async () => {
    const sessionId = await seedSession({ state: "exited", exitReason: "dead" });
    const rows = [
      { action: "answer", itemId: await seedDecision(sessionId), body: { code: "R1" } },
      { action: "reply", itemId: await seedItem(sessionId), body: { text: "merge it" } },
      { action: "seen", itemId: await seedItem(sessionId), body: undefined },
      { action: "later", itemId: await seedItem(sessionId), body: undefined },
      { action: "resend", itemId: await seedDecision(sessionId, { status: "unacked", answerCode: "R1", answeredAt: new Date() }), body: undefined },
      { action: "remove", itemId: await seedDecision(sessionId, { status: "unacked", answerCode: "R1", answeredAt: new Date() }), body: undefined },
      { action: "send-on", itemId: await seedItem(sessionId, { ...DECISION_ANSWER, status: "unacked" }), body: { sessionId: await seedSession() } },
    ];
    for (const row of rows) {
      const before = await getItemRow(row.itemId);
      const response = await send("POST", `/api/queue/owner/items/${row.itemId}/${row.action}`, row.body, { headers: {} });
      assert.equal(response.statusCode, 403, `${row.action}: ${response.body}`);
      const item = await getItemRow(row.itemId);
      assert.deepEqual([item.status, item.queuePosition, item.nextAttempt], [before.status, before.queuePosition, before.nextAttempt], row.action);
    }
  });

  test("an owner read needs no sign-in, and is answered only to the monitor's own page", async () => {
    const itemId = await seedDecision(await seedSession());
    const rows: Array<{ name: string; headers: Record<string, string>; status: number }> = [
      { name: "fetch metadata same-origin", headers: { "sec-fetch-site": "same-origin" }, status: 200 },
      { name: "fetch metadata none (address bar)", headers: { "sec-fetch-site": "none" }, status: 200 },
      { name: "Referer only, the page at the monitor port", headers: { referer: `http://127.0.0.1:${PORT}/` }, status: 200 },
      { name: "Origin only, localhost at the monitor port", headers: { origin: `http://localhost:${PORT}` }, status: 200 },
      { name: "no page signal at all", headers: {}, status: 403 },
      { name: "fetch metadata cross-site", headers: { "sec-fetch-site": "cross-site" }, status: 403 },
      { name: "fetch metadata same-site", headers: { "sec-fetch-site": "same-site" }, status: 403 },
      { name: "a Referer on another port", headers: { referer: `http://127.0.0.1:${PORT + 1}/` }, status: 403 },
      { name: "a foreign Origin beside the page's Referer", headers: { origin: "https://evil.example", referer: `http://127.0.0.1:${PORT}/` }, status: 403 },
    ];
    const urls = ["/api/queue/owner/items?limit=1", `/api/queue/owner/items/${itemId}`, `/api/queue/owner/items/${itemId}/scan-approval`, "/api/queue/owner/sessions", "/api/queue/owner/resumes", "/api/queue/owner/orders?kind=item"];
    for (const row of rows) {
      for (const url of urls) {
        const response = await send("GET", url, undefined, { headers: row.headers });
        // an admitted read may still answer 4xx of its own (an item with no scan request); only the gate answers not_page_origin
        assert.equal(response.statusCode === 403 && response.json().error === "not_page_origin", row.status === 403, `${row.name} ${url}: ${response.statusCode} ${response.body}`);
      }
    }
  });

  test("a foreign Host is refused on owner and session routes even with same-origin fetch metadata", async () => {
    const itemId = await seedDecision(await seedSession());
    const rows = [
      { name: "owner mutation", method: "POST" as const, url: `/api/queue/owner/items/${itemId}/answer`, body: { code: "R1" } },
      { name: "owner read", method: "GET" as const, url: "/api/queue/owner/items", body: undefined },
      { name: "session route", method: "POST" as const, url: "/api/queue/pending", body: { sessionId: randomUUID() } },
    ];
    for (const row of rows) {
      const response = await send(row.method, row.url, row.body, { host: `evil.example:${PORT}` });
      assert.equal(response.statusCode, 403, `${row.name}: ${response.body}`);
    }
    assert.equal((await getItemRow(itemId)).status, "open");
  });

  test("the sign-in routes no longer exist", async () => {
    const rows = [
      { method: "POST" as const, url: "/api/queue/owner/login", body: { passphrase: "owner passphrase" } },
      { method: "POST" as const, url: "/api/queue/owner/logout", body: {} },
      { method: "GET" as const, url: "/api/queue/owner/session", body: undefined },
    ];
    for (const row of rows) {
      assert.equal((await send(row.method, row.url, row.body)).statusCode, 404, row.url);
    }
  });
});

describe("request validation", () => {
  // a key name may be text the caller wrote → a refusal never repeats it
  test("every owner route answers an unknown key without its name", async () => {
    const itemId = await seedDecision(await seedSession());
    const key = `unknownkey${randomUUID().replaceAll("-", "")}`;
    const rows = [
      { route: `GET /api/queue/owner/items?${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/items/${itemId}?${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/items/${itemId}/scan-approval?${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/resumes?${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/orders?kind=item&${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/sessions?${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/line?${key}=1`, body: undefined },
      { route: `GET /api/queue/owner/work?${key}=1`, body: undefined },
      { route: `POST /api/queue/owner/items/${itemId}/redact`, body: {} },
      { route: `POST /api/queue/owner/items/${itemId}/answer`, body: { code: "R1" } },
      { route: `POST /api/queue/owner/items/${itemId}/reply`, body: { text: "Hold it." } },
      { route: `POST /api/queue/owner/items/${itemId}/later`, body: {} },
      { route: `POST /api/queue/owner/items/${itemId}/seen`, body: {} },
      { route: `POST /api/queue/owner/items/${itemId}/resend`, body: {} },
      { route: `POST /api/queue/owner/items/${itemId}/remove`, body: {} },
      { route: `POST /api/queue/owner/items/${itemId}/send-on`, body: { sessionId: randomUUID() } },
      { route: "POST /api/queue/owner/line/raise", body: { lock: "heavy", project: "harbor", since: "2026-12-29T05:10:00Z" } },
      { route: "POST /api/queue/owner/messages/send", body: { sessionIds: [randomUUID()], text: "Rebase onto main." } },
      { route: `POST /api/queue/owner/images?name=shot.png&${key}=1`, body: {} },
      { route: `GET /api/queue/owner/images/${randomUUID()}?${key}=1`, body: undefined },
    ];
    const replies = [];
    for (const row of rows) {
      const [method, url] = row.route.split(" ") as ["GET" | "POST", string];
      const isQueryKey = url.includes(key);
      const response = await send(method, url, row.body === undefined || isQueryKey ? row.body : { ...row.body, [key]: 1 });
      replies.push([row.route, response.statusCode, response.json().error, response.body.includes(key)]);
    }
    assert.deepEqual(replies, rows.map((row) => [row.route, 400, "invalid_input", false]));
    assert.equal((await getItemRow(itemId)).status, "open");
  });
});

describe("answer record", () => {
  test("an answer and a reply stamp the route and the page-origin signal in the same write as the answer", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "answer, fetch metadata", itemId: await seedDecision(sessionId), action: "answer", body: { code: "R1" }, headers: SAME_ORIGIN, route: "answer", signal: "fetch_metadata" },
      { name: "answer, Origin only", itemId: await seedDecision(sessionId), action: "answer", body: { code: "R2" }, headers: { origin: `http://localhost:${PORT}` }, route: "answer", signal: "origin" },
      { name: "reply, fetch metadata", itemId: await seedItem(sessionId), action: "reply", body: { text: "merge it" }, headers: SAME_ORIGIN, route: "reply", signal: "fetch_metadata" },
      { name: "reply, Origin only", itemId: await seedItem(sessionId), action: "reply", body: { text: "hold it" }, headers: { origin: `http://127.0.0.1:${PORT}` }, route: "reply", signal: "origin" },
    ];
    for (const row of rows) {
      const response = await send("POST", `/api/queue/owner/items/${row.itemId}/${row.action}`, row.body, { headers: row.headers });
      assert.equal(response.statusCode, 200, `${row.name}: ${response.body}`);
      const item = await getItemRow(row.itemId);
      assert.deepEqual([item.status, item.answerRoute, item.answerSignal], ["answered", row.route, row.signal], row.name);
      assert.ok(item.answeredAt !== null, `${row.name}: answered time set`);
    }
  });

  test("a refused answer leaves no stamp", async () => {
    const itemId = await seedDecision(await seedSession());
    await send("POST", `/api/queue/owner/items/${itemId}/answer`, { code: "R9" });
    const item = await getItemRow(itemId);
    assert.deepEqual([item.status, item.answerRoute, item.answerSignal], ["open", null, null]);
  });

  test("the item view carries the record and flags an answered item with no stamp as answered outside the Queue page", async () => {
    const sessionId = await seedSession({ state: "exited", exitReason: "dead" });
    const answeredAt = new Date("2026-11-12T04:05:06.789Z");
    const stamped = { answerCode: "R1", answeredAt, answerRoute: "answer" as const, answerSignal: "fetch_metadata" as const };
    const unstamped = { answerCode: "R1", answeredAt };
    const rows = [
      { name: "stamped answered", seed: { status: "answered" as const, ...stamped }, record: { route: "answer", signal: "fetch_metadata" }, isOutside: false },
      { name: "backfilled before the record", seed: { status: "unacked" as const, ...stamped, answerSignal: "before_record" as const }, record: { route: "answer", signal: "before_record" }, isOutside: false },
      ...(["answered", "delivering", "unacked", "held", "expired", "resume_pending", "delivered"] as const).map((status) => (
        { name: `unstamped ${status}`, seed: { status, ...unstamped }, record: null, isOutside: true }
      )),
      { name: "open, never answered", seed: { status: "open" as const }, record: null, isOutside: false },
      { name: "withdrawn by its session", seed: { status: "withdrawn" as const }, record: null, isOutside: false },
    ];
    for (const row of rows) {
      const itemId = await seedDecision(sessionId, row.seed);
      const detail = (await send("GET", `/api/queue/owner/items/${itemId}`)).json();
      assert.deepEqual([detail.answerRecord, detail.isAnsweredOutside], [row.record, row.isOutside], row.name);
    }
  });

  test("a relay, answered by its sender on insert, is never flagged as answered outside in any state", async () => {
    const [recipient, sender] = [await seedSession(), await seedSession()];
    for (const status of ["answered", "delivering", "unacked", "held", "expired", "delivered", "withdrawn"] as const) {
      const relayId = await seedItem(recipient, {
        kind: "relay", fromSessionId: sender, relayHop: 0, sendId: randomUUID(), title: "Rebased feature/queue-mcp onto main", body: "The relay suite is green.",
        status, relayClosedAt: status === "withdrawn" ? new Date() : null,
      });
      const detail = (await send("GET", `/api/queue/owner/items/${relayId}`)).json();
      assert.deepEqual([detail.answerRecord, detail.isAnsweredOutside], [null, false], status);
    }
  });

  test("a report closed with Seen carries no answer and is never flagged as answered outside", async () => {
    const itemId = await seedItem(await seedSession());
    await send("POST", `/api/queue/owner/items/${itemId}/seen`);
    const detail = (await send("GET", `/api/queue/owner/items/${itemId}`)).json();
    assert.deepEqual([detail.status, detail.answerRecord, detail.isAnsweredOutside], ["seen", null, false]);
  });
});

describe("answer, reply, seen", () => {
  test("an answer is accepted only as the item allows it", async () => {
    const sessionId = await seedSession();
    const unanswered = { code: null, text: null };
    const rows = [
      { name: "an option code", seed: {}, body: { code: "R2" }, status: 200, after: { status: "answered", answer: { code: "R2", text: null } } },
      { name: "a code and free text", seed: {}, body: { code: "R1", text: "and keep it partial" }, status: 200, after: { status: "answered", answer: { code: "R1", text: "and keep it partial" } } },
      { name: "a code that is not an option", seed: {}, body: { code: "R3" }, status: 400, after: { status: "open", answer: unanswered } },
      { name: "free text alone", seed: {}, body: { text: "my own idea" }, status: 200, after: { status: "answered", answer: { code: null, text: "my own idea" } } },
      { name: "free text on an approval-class decision", seed: { isApprovalClass: true }, body: { text: "not yet" }, status: 200, after: { status: "answered", answer: { code: null, text: "not yet" } } },
      { name: "neither code nor text", seed: {}, body: {}, status: 400, after: { status: "open", answer: unanswered } },
      { name: "an unknown key", seed: {}, body: { code: "R1", sessionId }, status: 400, after: { status: "open", answer: unanswered } },
      { name: "an item already answered", seed: { status: "answered" as const }, body: { code: "R1" }, status: 409, after: { status: "answered", answer: unanswered } },
    ];
    for (const row of rows) {
      const itemId = await seedDecision(sessionId, row.seed);
      const response = await send("POST", `/api/queue/owner/items/${itemId}/answer`, row.body);
      assert.equal(response.statusCode, row.status, `${row.name}: ${response.body}`);
      const item = await getItemRow(itemId);
      assert.deepEqual({ status: item.status, answer: { code: item.answerCode, text: item.answerText } }, row.after, row.name);
      assert.equal(item.answeredAt !== null, row.status === 200, `${row.name}: answeredAt set only on acceptance`);
    }
  });

  test("an answer to a report and a reply to a decision are refused", async () => {
    const sessionId = await seedSession();
    const report = await seedItem(sessionId);
    const decision = await seedDecision(sessionId);
    const answer = await send("POST", `/api/queue/owner/items/${report}/answer`, { text: "ok" });
    const reply = await send("POST", `/api/queue/owner/items/${decision}/reply`, { text: "ok" });
    assert.equal(answer.statusCode, 409, answer.body);
    assert.equal(reply.statusCode, 409, reply.body);
    assert.equal((await getItemRow(report)).status, "open");
    assert.equal((await getItemRow(decision)).status, "open");
  });

  test("a reply answers an open report with its text, Seen closes it, and neither works twice", async () => {
    const sessionId = await seedSession();
    const replied = await seedItem(sessionId);
    const seen = await seedItem(sessionId);
    assert.equal((await send("POST", `/api/queue/owner/items/${replied}/reply`, { text: "Thanks, merge it." })).statusCode, 200);
    assert.equal((await send("POST", `/api/queue/owner/items/${seen}/seen`)).statusCode, 200);
    const repliedRow = await getItemRow(replied);
    assert.deepEqual([repliedRow.status, repliedRow.answerText], ["answered", "Thanks, merge it."]);
    assert.equal((await getItemRow(seen)).status, "seen");
    assert.equal((await send("POST", `/api/queue/owner/items/${replied}/reply`, { text: "again" })).statusCode, 409);
    assert.equal((await send("POST", `/api/queue/owner/items/${seen}/seen`)).statusCode, 409);
  });

  test("an unknown item id answers 404 and a malformed one 400", async () => {
    assert.equal((await send("POST", "/api/queue/owner/items/999999999999/seen")).statusCode, 404);
    assert.equal((await send("POST", "/api/queue/owner/items/abc/seen")).statusCode, 400);
    assert.equal((await send("GET", "/api/queue/owner/items/999999999999")).statusCode, 404);
  });
});

describe("scan-approval answer and withdraw", () => {
  interface PostedApproval {
    sessionId: string;
    requestId: string;
    itemId: number;
    /** The captured line's text, unique per request → its absence from a response is checkable. */
    line: string;
  }

  const writePath = "/Users/owner/Desktop/git/glass-atrium/monitor/src/server/config.ts";

  /** A request as the hook registers it, and its item as the session's secret-approval post creates it. */
  const postApproval = async (): Promise<PostedApproval> => {
    const sessionId = await seedSession();
    const line = `sentinel_${randomUUID().replaceAll("-", "")} = 3`;
    const requestId = secretRequests.create({
      sessionId,
      agent: { id: "a3f9c2d17b4e8f05", type: "glass-atrium-dev-node" },
      path: writePath,
      rule: "SEC-013",
      lines: [{ text: line, hash: getLineHash(line) }],
    });
    const posted = await send("POST", "/api/queue/items", { kind: "secret-approval", sessionId, requestId }, { headers: {} });
    assert.equal(posted.statusCode, 201, posted.body);
    return { sessionId, requestId, itemId: posted.json().id, line };
  };
  const answer = (itemId: number, code: string) => send("POST", `/api/queue/owner/items/${itemId}/answer`, { code });
  /** The hook's retry of the refused write: same session, path and rule, the captured line's hash. */
  const consumeWrite = (posted: PostedApproval) => secretRequests.consume({ sessionId: posted.sessionId, path: writePath, rule: "SEC-013", hashes: [getLineHash(posted.line)] });

  /** An approve answered while another connection holds the item row; `whileWaiting` runs once the answer waits on it. */
  const approveAgainstHeldRow = async (itemId: number, whileWaiting: (blocker: Client) => Promise<void>): Promise<LightMyRequestResponse> => {
    const blocker = new Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(`SELECT 1 FROM "monitor"."queue_items" WHERE "id" = $1 FOR UPDATE`, [itemId]);
      const answering = answer(itemId, SECRET_APPROVAL_CODE.APPROVE);
      await waitForBlockedBackend(blocker);
      await whileWaiting(blocker);
      await blocker.query("COMMIT");
      return await answering;
    } finally {
      await blocker.end();
    }
  };

  test("free text beside or instead of a code is refused with the option-code-only reason and decides nothing", async () => {
    const rows = [
      { name: "an approve with a note", body: { code: SECRET_APPROVAL_CODE.APPROVE, text: "approve it" } },
      { name: "text alone", body: { text: "approve it" } },
    ];
    for (const row of rows) {
      const posted = await postApproval();
      const response = await send("POST", `/api/queue/owner/items/${posted.itemId}/answer`, row.body);
      assert.deepEqual([response.statusCode, response.json().error, response.json().reason], [400, "free_text_not_allowed", "this item takes an option code only"], row.name);
      const item = await getItemRow(BigInt(posted.itemId));
      assert.deepEqual([item.status, item.answerCode, item.answerText], ["open", null, null], row.name);
      assert.equal(secretRequests.find(posted.requestId)?.state, "pending", row.name);
    }
  });

  test("the owner's approve turns the request approved for exactly ten minutes from the recorded yes, its line removed and its hash kept", async () => {
    const { requestId, itemId, line } = await postApproval();
    const response = await answer(itemId, SECRET_APPROVAL_CODE.APPROVE);
    const item = await getItemRow(BigInt(itemId));
    const request = secretRequests.find(requestId);
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(item.answeredAt !== null && request !== null, "approve recorded no answer or kept no request");
    assert.deepEqual([item.answerCode, request.state, request.hashes, secretRequests.findLines(requestId)], [SECRET_APPROVAL_CODE.APPROVE, "approved", [getLineHash(line)], null]);
    assert.equal(request.expiresAt.getTime() - item.answeredAt.getTime(), SECRET_REQUEST_LIMIT.APPROVED_MS);
    assert.ok(!response.body.includes(line), "the approve response echoes the captured line");
  });

  test("a write retried while the approve's answer waits on the item row is refused; once the answer commits it passes", async () => {
    const posted = await postApproval();
    let waitingConsume: string | null = "not run";
    const response = await approveAgainstHeldRow(posted.itemId, async () => {
      waitingConsume = consumeWrite(posted);
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual([waitingConsume, consumeWrite(posted)], [null, posted.requestId]);
  });

  test("a request that leaves the store while the approve's answer waits keeps the recorded answer and approves nothing", async () => {
    const posted = await postApproval();
    const response = await approveAgainstHeldRow(posted.itemId, async () => {
      secretRequests.delete(posted.requestId);
    });
    const item = await getItemRow(BigInt(posted.itemId));
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual([item.status, item.answerCode, secretRequests.find(posted.requestId), consumeWrite(posted)], ["answered", SECRET_APPROVAL_CODE.APPROVE, null, null]);
  });

  test("the owner's decline records the answer and removes the request", async () => {
    const { requestId, itemId } = await postApproval();
    const response = await answer(itemId, SECRET_APPROVAL_CODE.DECLINE);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual([(await getItemRow(BigInt(itemId))).answerCode, secretRequests.find(requestId)], [SECRET_APPROVAL_CODE.DECLINE, null]);
  });

  test("an approve of a request no longer in the store is a conflict that records no answer and carries ids only; the item still takes a decline", async () => {
    const { requestId, itemId, line } = await postApproval();
    secretRequests.delete(requestId);
    const refused = await answer(itemId, SECRET_APPROVAL_CODE.APPROVE);
    const item = await getItemRow(BigInt(itemId));
    assert.deepEqual([refused.statusCode, refused.json().error, item.status, item.answerCode], [409, "secret_request_gone", "open", null]);
    assert.ok(!refused.body.includes(line), "the conflict response echoes the captured line");
    assert.equal((await answer(itemId, SECRET_APPROVAL_CODE.DECLINE)).statusCode, 200);
  });

  test("an approve whose answer write loses to a concurrent close approves nothing: the request stays pending", async () => {
    const { requestId, itemId } = await postApproval();
    const response = await approveAgainstHeldRow(itemId, async (blocker) => {
      await blocker.query(`UPDATE "monitor"."queue_items" SET "status" = 'withdrawn' WHERE "id" = $1`, [itemId]);
    });
    assert.deepEqual([response.statusCode, response.json().error, secretRequests.find(requestId)?.state], [409, "not_open", "pending"]);
  });

  describe("the owner's answer and the monitor's withdrawal of an item whose request is gone, sent at the same moment", () => {
    /** A sweep pass over this session alone, its row kept live → only the withdrawal step can move the item. */
    const sweepSession = async (sessionId: string): Promise<void> => {
      const { processStartTime } = await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId }, select: { processStartTime: true } });
      await runSweepPass({ readStartTime: async () => processStartTime, now: () => new Date(), cliPath: CLI_PATH, tokenDir: fixtureRoot, imageDir: fixtureRoot, scope: { sessionIds: [sessionId] } });
    };

    test("the sweep first: the item is withdrawn by the monitor and the owner's answer is refused 409 not_open, no answer recorded", async () => {
      const { sessionId, requestId, itemId } = await postApproval();
      secretRequests.delete(requestId);

      const [, response] = await raceOnHeldRow(itemId, () => sweepSession(sessionId), () => answer(itemId, SECRET_APPROVAL_CODE.DECLINE));

      const item = await getItemRow(BigInt(itemId));
      assert.deepEqual([response.statusCode, response.json().error, response.json().withdrawReason], [409, "not_open", "monitor_request_gone"], response.body);
      assert.deepEqual([item.status, item.withdrawReason, item.answerCode, item.answeredAt], ["withdrawn", "monitor_request_gone", null, null]);
    });

    test("the owner first: the answer stands and the sweep's update matches no row, so no monitor withdrawal is recorded or sent", async () => {
      const { sessionId, requestId, itemId } = await postApproval();
      secretRequests.delete(requestId);

      const [response] = await raceOnHeldRow(itemId, () => answer(itemId, SECRET_APPROVAL_CODE.DECLINE), () => sweepSession(sessionId));

      const item = await getItemRow(BigInt(itemId));
      const pulled = await send("POST", "/api/queue/pending", { sessionId }, { headers: {} });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual([item.status, item.answerCode, item.withdrawReason], ["answered", SECRET_APPROVAL_CODE.DECLINE, null]);
      assert.deepEqual(pulled.json().items.map((claim: { id: { item: number }; source: string }) => [claim.id.item, claim.source]), [[itemId, "owner"]]);
    });
  });

  test("the owner list, done thread and item detail carry a scan approval's path, rule, agent type and request id while the store holds it, all null once gone; never a line, a hash, the session id or the agent id", async () => {
    const pending = await postApproval();
    const approved = await postApproval();
    await answer(approved.itemId, SECRET_APPROVAL_CODE.APPROVE);
    const gone = await postApproval();
    await answer(gone.itemId, SECRET_APPROVAL_CODE.APPROVE);
    assert.equal(consumeWrite(gone), gone.requestId);
    const plainSessionId = await seedSession();
    const plainItemId = Number(await seedDecision(plainSessionId));
    const getHeldFacts = (posted: PostedApproval, state: string) => ({
      state,
      lineCount: 1,
      expiresAt: secretRequests.find(posted.requestId)?.expiresAt.toISOString(),
      path: writePath,
      rule: "SEC-013",
      agentType: "glass-atrium-dev-node",
      requestId: posted.requestId,
    });
    const rows = [
      { name: "pending", itemId: pending.itemId, sessionId: pending.sessionId, facts: getHeldFacts(pending, "pending") },
      { name: "approved", itemId: approved.itemId, sessionId: approved.sessionId, facts: getHeldFacts(approved, "approved") },
      { name: "gone after its consume", itemId: gone.itemId, sessionId: gone.sessionId, facts: { state: "gone", lineCount: null, expiresAt: null, path: null, rule: null, agentType: null, requestId: null } },
      { name: "not a scan approval", itemId: plainItemId, sessionId: plainSessionId, facts: null },
    ];
    const capturedTexts = [pending, approved, gone].flatMap((posted) => [posted.line, getLineHash(posted.line)]).concat("a3f9c2d17b4e8f05");
    const forbiddenKeys = ["hash", "hashes", "lines", "sessionId", "agentId", "agent", "id"];
    for (const row of rows) {
      const payloads = [
        await send("GET", `/api/queue/owner/items?sessionId=${row.sessionId}`),
        await send("GET", `/api/queue/owner/orders?kind=item&sessionIds=${row.sessionId}`),
        await send("GET", `/api/queue/owner/items/${row.itemId}`),
      ];
      const [listed, done, detail] = payloads.map((response) => response.json());
      const views = [...listed.items, ...done.items].filter((item: { id: number }) => item.id === row.itemId).concat(detail);
      const facts = views.map((view: { scanApproval: Record<string, unknown> | null }) => view.scanApproval);
      assert.ok(views.length >= 2, `${row.name}: the item is in neither owner list`);
      assert.deepEqual(facts, views.map(() => row.facts), row.name);
      assert.deepEqual(facts.flatMap((fact) => Object.keys(fact ?? {}).filter((key) => forbiddenKeys.includes(key))), [], row.name);
      assert.deepEqual(payloads.map((response) => capturedTexts.filter((text) => response.body.includes(text))), payloads.map(() => []), row.name);
    }
  });

  // the row's facts are the item's own: the store is never read for it, so a dropped or re-filled store changes nothing on it
  test("an item the monitor withdrew leaves the owner list and reads in Done with its reason and no request fact, built without reading the store", async (t) => {
    const { sessionId, requestId, itemId } = await postApproval();
    secretRequests.delete(requestId);
    const { processStartTime } = await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId }, select: { processStartTime: true } });
    await runSweepPass({ readStartTime: async () => processStartTime, now: () => new Date(), cliPath: CLI_PATH, tokenDir: fixtureRoot, imageDir: fixtureRoot, scope: { sessionIds: [sessionId] } });
    t.mock.method(secretRequests, "find", () => {
      throw new Error("the owner views read the store for a monitor-withdrawn item");
    });

    const [listed, done, detail] = await Promise.all([
      send("GET", `/api/queue/owner/items?sessionId=${sessionId}`),
      send("GET", `/api/queue/owner/orders?kind=item&sessionIds=${sessionId}`),
      send("GET", `/api/queue/owner/items/${itemId}`),
    ]);

    const views = [...done.json().items.filter((item: { id: number }) => item.id === itemId), detail.json()];
    assert.deepEqual(listed.json().items.map((item: { id: number }) => item.id), [], listed.body);
    assert.deepEqual(
      views.map((view: { status: string; withdrawReason: string | null; scanApproval: unknown }) => [view.status, view.withdrawReason, view.scanApproval]),
      views.map(() => ["withdrawn", "monitor_request_gone", { state: "gone", lineCount: null, expiresAt: null, path: null, rule: null, agentType: null, requestId: null }]),
      done.body,
    );
  });

  test("the session's withdraw removes its item's request, pending or approved; a refused withdraw keeps it", async () => {
    const rows = [
      { name: "open item, pending request", prepare: async (_: PostedApproval) => {}, status: 200, isKept: false },
      { name: "approved, not yet acked", prepare: async (posted: PostedApproval) => void (await answer(posted.itemId, SECRET_APPROVAL_CODE.APPROVE)), status: 200, isKept: false },
      {
        name: "delivering, not withdrawable",
        prepare: async (posted: PostedApproval) => void (await getPrisma().queueItem.update({ where: { id: BigInt(posted.itemId) }, data: { status: "delivering" } })),
        status: 409,
        isKept: true,
      },
    ];
    for (const row of rows) {
      const posted = await postApproval();
      await row.prepare(posted);
      const response = await send("POST", `/api/queue/items/${posted.itemId}/withdraw`, { sessionId: posted.sessionId }, { headers: {} });
      assert.deepEqual([response.statusCode, secretRequests.find(posted.requestId) !== null], [row.status, row.isKept], `${row.name}: ${response.body}`);
    }
  });
});

/** Resolves once `count` other backends wait behind `blocker`, directly or behind an earlier waiter; bounded, so a request that never blocks fails the test. */
async function waitForBlockedBackend(blocker: Client, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    // the blocker's open transaction keeps its first pg_stat_activity reading → a waiter on a newer connection would never show
    await blocker.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await blocker.query(
      `WITH RECURSIVE chain(pid) AS (SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid)))
       SELECT (count(*) - 1)::int AS n FROM chain`,
    );
    if (rows[0].n >= count) return;
    await delay(25);
  }
  throw new Error("the act never waited on the held item row");
}

/** Both writes queue on the held item row, `first` ahead; the row is released once both wait → the first in line commits first. */
async function raceOnHeldRow<First, Second>(itemId: bigint | number, first: () => Promise<First>, second: () => Promise<Second>): Promise<[First, Second]> {
  const blocker = new Client({ connectionString: process.env.DATABASE_URL });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query(`SELECT 1 FROM "monitor"."queue_items" WHERE "id" = $1 FOR UPDATE`, [itemId]);
    const firstInLine = first();
    await waitForBlockedBackend(blocker, 1);
    const secondInLine = second();
    await waitForBlockedBackend(blocker, 2);
    await blocker.query("COMMIT");
    return await Promise.all([firstInLine, secondInLine]);
  } finally {
    await blocker.end();
  }
}

describe("permission prompt item", () => {
  const SUBAGENT = { id: "a0bb1d717c379c9b5", type: "general-purpose" };
  const TEAMMATE = { id: "aprobe-mate-d50d755b7e5b94a9", type: "probe-mate" };
  const TOKEN = { lead: ["gh", "p_"].join(""), tail: "c3".repeat(18) };
  const CREDENTIAL = `${TOKEN.lead}${TOKEN.tail}`;
  type ReportedCall = Pick<PromptReportInput, "tool" | "target">;
  const COMMAND: ReportedCall = { tool: "Bash", target: "npm" };

  /** One agent's report as the store holds it after these calls of one turn; no call → one only the host's listing showed. */
  const buildReport = async (sessionId: string, calls: ReportedCall[] = [COMMAND], agent: PromptAgent | null = null): Promise<PromptReport> => {
    const store = new PermissionPromptRepository();
    const turn = { sessionId, promptId: randomUUID() };
    if (calls.length === 0) store.openListed(sessionId, new Date());
    for (const call of calls) await store.open({ ...turn, agent, ...call }, { scannerPath: REPO_SECRET_SCANNER_PATH, homeDir: "/Users/owner" });
    const [report] = store.findAll();
    assert.ok(report !== undefined, "the store holds no report");
    return report;
  };
  const raise = async (report: PromptReport, confirmedAt: Date | null = new Date()): Promise<number> => {
    const item = await putPromptItem(report, confirmedAt);
    assert.ok(item !== null, "no item was raised");
    return item.id;
  };
  const getOpenIds = async (sessionId: string): Promise<number[]> =>
    (await send("GET", `/api/queue/owner/items?sessionId=${sessionId}`)).json().items.map((item: { id: number }) => item.id);
  const getView = async (id: number) => (await send("GET", `/api/queue/owner/items/${id}`)).json();

  describe("says who waits and for what, in every form", () => {
    const main = { kind: "main" };
    const rows: Array<{ name: string; calls: ReportedCall[]; agent?: PromptAgent; asker: object; shown: Array<[string, string | null, boolean]> }> = [
      { name: "a command of the main session, by its program name", calls: [COMMAND], asker: main, shown: [["Bash", "npm", false]] },
      {
        name: "a subagent's file, its path under the home directory cut to two parts",
        calls: [{ tool: "Write", target: "/Users/owner/work/harbor/src/server.ts" }],
        agent: SUBAGENT,
        asker: { kind: "agent", type: "general-purpose", idTail: "c379c9b5" },
        shown: [["Write", "~/…/src/server.ts", false]],
      },
      {
        name: "a teammate by its own name, its command withheld",
        calls: [{ tool: "Bash", target: undefined }],
        agent: TEAMMATE,
        asker: { kind: "agent", type: "probe-mate", idTail: "7e5b94a9" },
        shown: [["Bash", null, true]],
      },
      { name: "an agent whose type nothing reported", calls: [COMMAND], agent: { ...SUBAGENT, type: "" }, asker: { kind: "agent", type: null, idTail: "c379c9b5" }, shown: [["Bash", "npm", false]] },
      { name: "a question", calls: [{ tool: "AskUserQuestion", target: "Which cache backend?" }], asker: main, shown: [["AskUserQuestion", "Which cache backend?", false]] },
      { name: "a plan approval, in fixed words", calls: [{ tool: "ExitPlanMode", target: undefined }], asker: main, shown: [["ExitPlanMode", "wants a plan approved", false]] },
      { name: "any other tool, by its name alone", calls: [{ tool: "Skill", target: "deploy the harbor service" }], asker: main, shown: [["Skill", null, false]] },
      {
        name: "several calls of one turn, oldest first",
        calls: [COMMAND, { tool: "WebFetch", target: "https://example.com/docs" }],
        asker: main,
        shown: [["Bash", "npm", false], ["WebFetch", "https://example.com/docs", false]],
      },
      { name: "a prompt whose tool nothing reported, its agent unknown and never called the main session", calls: [], asker: { kind: "unknown" }, shown: [] },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const sessionId = await seedSession();
        const report = await buildReport(sessionId, row.calls, row.agent);

        const id = await raise(report);

        const listed = (await send("GET", `/api/queue/owner/items?sessionId=${sessionId}`)).json().items;
        const detail = await getView(id);
        assert.deepEqual(listed, [detail]);
        const { asker, calls } = detail.prompt;
        assert.deepEqual([asker, calls.map((call: { tool: string; summary: string | null; isWithheld: boolean }) => [call.tool, call.summary, call.isWithheld])], [row.asker, row.shown]);
        assert.deepEqual([detail.askedAt, calls.map((call: { reportedAt: string }) => call.reportedAt)], [report.openedAt.toISOString(), report.calls.map((call) => call.reportedAt.toISOString())]);
        assert.deepEqual(
          [detail.kind, detail.status, detail.title, detail.body],
          ["report", "open", "Waiting at a permission prompt", "Reported by a program on this computer, not verified. Answer it in the session's terminal; this page cannot."],
        );
      });
    }
  });

  describe("says when the host last confirmed the wait, and is not confirmed once no recent listing did", () => {
    const rows: Array<{ name: string; ageMs: number | null; isConfirmed: boolean }> = [
      { name: "confirmed by the latest listing", ageMs: 0, isConfirmed: true },
      { name: "confirmed once, then by no listing inside the window", ageMs: PROMPT_CONFIRMED_MS + 1_000, isConfirmed: false },
      { name: "never confirmed", ageMs: null, isConfirmed: false },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const confirmedAt = row.ageMs === null ? null : new Date(Date.now() - row.ageMs);
        const id = await raise(await buildReport(await seedSession()), confirmedAt);
        const { prompt } = await getView(id);
        assert.deepEqual([prompt.isConfirmed, prompt.confirmedAt], [row.isConfirmed, confirmedAt?.toISOString() ?? null]);
      });
    }

    test("the window spans three sweep passes, so one slow or skipped listing leaves a wait confirmed", () => {
      assert.equal(PROMPT_CONFIRMED_MS, 3 * SWEEP_INTERVAL_MS);
    });
  });

  test("no other item carries prompt facts", async () => {
    const view = await getView(Number(await seedItem(await seedSession())));
    assert.equal(view.prompt, null);
  });

  test("an item the owner marked as read, or one already withdrawn, is neither raised again nor changed", async () => {
    const closes: Array<{ name: string; close: (id: number, report: PromptReport) => Promise<unknown> }> = [
      { name: "read", close: (id) => send("POST", `/api/queue/owner/items/${id}/seen`, {}) },
      { name: "withdrawn", close: (_id, report) => withdrawPromptItems({ promptReportId: report.id }) },
    ];
    for (const row of closes) {
      const sessionId = await seedSession();
      const report = await buildReport(sessionId);
      const id = await raise(report);
      await row.close(id, report);
      const closed = await getItemRow(BigInt(id));

      const again = await putPromptItem(report, new Date());
      await withdrawPromptItems({ sessionId });

      const items = await getPrisma().queueItem.findMany({ where: { sessionId } });
      assert.notEqual(closed.status, "open", row.name);
      assert.deepEqual([again, items], [null, [closed]], row.name);
    }
  });

  test("a session the registry does not hold, or holds as ended, gets no item", async () => {
    const exited = await seedSession({ state: "exited", exitReason: "ended" });
    const unregistered = randomUUID();
    for (const sessionId of [exited, unregistered]) assert.equal(await putPromptItem(await buildReport(sessionId), new Date()), null);
    assert.equal(await getPrisma().queueItem.count({ where: { sessionId: { in: [exited, unregistered] } } }), 0);
  });

  test("a reply is refused with words that point to the terminal and leaves the item as it was; marking it as read is taken", async () => {
    const id = await raise(await buildReport(await seedSession()));
    const raised = await getItemRow(BigInt(id));

    const reply = await send("POST", `/api/queue/owner/items/${id}/reply`, { text: "allow" });
    const untouched = await getItemRow(BigInt(id));
    const seen = await send("POST", `/api/queue/owner/items/${id}/seen`, {});

    assert.deepEqual([reply.statusCode, reply.json().error], [409, "not_replyable"], reply.body);
    assert.equal(reply.json().reason, "a permission prompt is answered in the session's terminal; this page cannot answer it");
    assert.deepEqual(untouched, raised);
    assert.deepEqual([seen.statusCode, (await getItemRow(BigInt(id))).status], [200, "seen"]);
  });

  describe("an open item is neither removed nor sent on, and the view offers neither", () => {
    const rows: Array<{ name: string; session: Partial<Prisma.QueueSessionUncheckedCreateInput>; sendOnError: string }> = [
      { name: "while its session runs", session: { state: "live" }, sendOnError: "send_on_session_running" },
      { name: "once its session ended, before a pass closed it", session: { state: "exited", exitReason: "ended" }, sendOnError: "send_on_unanswered" },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const [sessionId, receiver] = [await seedSession(), await seedSession()];
        const id = await raise(await buildReport(sessionId));
        await getPrisma().queueSession.update({ where: { sessionId }, data: row.session });
        const [raised, view] = [await getItemRow(BigInt(id)), await getView(id)];

        const removal = await send("POST", `/api/queue/owner/items/${id}/remove`, {});
        const sendOn = await send("POST", `/api/queue/owner/items/${id}/send-on`, { sessionId: receiver });

        assert.deepEqual([removal, sendOn].map((response) => [response.statusCode, response.json().error]), [[409, "not_removable"], [409, row.sendOnError]]);
        assert.deepEqual([view.canRemove, view.canSendOn], [false, false]);
        assert.deepEqual(await getPrisma().queueItem.findMany({ where: { sessionId: { in: [sessionId, receiver] } } }), [raised]);
      });
    }
  });

  describe("a withdrawal closes the open items it names and no other", () => {
    type Asker = "main" | "subagent" | "unnamed";
    type Raised = { sessionId: string; reports: Record<Asker, PromptReport> };
    const rows: Array<{ name: string; target: (raised: Raised) => Parameters<typeof withdrawPromptItems>[0]; left: Asker[] }> = [
      { name: "one report's", target: ({ reports }) => ({ promptReportId: reports.subagent.id }), left: ["main", "unnamed"] },
      { name: "one agent's", target: ({ sessionId }) => ({ sessionId, promptAgentId: SUBAGENT.id, hasCall: true }), left: ["main", "unnamed"] },
      { name: "the main session's own", target: ({ sessionId }) => ({ sessionId, promptAgentId: null, hasCall: true }), left: ["subagent", "unnamed"] },
      { name: "an unnamed agent's", target: ({ sessionId }) => ({ sessionId, promptAgentId: null, hasCall: false }), left: ["main", "subagent"] },
      { name: "a whole session's", target: ({ sessionId }) => ({ sessionId }), left: [] },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const [sessionId, bystander] = [await seedSession(), await seedSession()];
        const reports = { main: await buildReport(sessionId), subagent: await buildReport(sessionId, [COMMAND], SUBAGENT), unnamed: await buildReport(sessionId, []) };
        const ids = { main: await raise(reports.main), subagent: await raise(reports.subagent), unnamed: await raise(reports.unnamed) };
        const ownReport = Number(await seedItem(sessionId));
        const bystanderId = await raise(await buildReport(bystander, [COMMAND], SUBAGENT));

        const count = await withdrawPromptItems(row.target({ sessionId, reports }));

        assert.equal(count, 3 - row.left.length);
        assert.deepEqual(await getOpenIds(sessionId), [...row.left.map((asker) => ids[asker]), ownReport]);
        assert.deepEqual(await getOpenIds(bystander), [bystanderId]);
      });
    }
  });

  test("a withdrawn prompt leaves the owner list and reads in Done as closed; a late act on it names that reason", async () => {
    const sessionId = await seedSession();
    const id = await raise(await buildReport(sessionId, [COMMAND], SUBAGENT));

    await withdrawPromptItems({ sessionId, promptAgentId: SUBAGENT.id, hasCall: true });

    const done = (await send("GET", `/api/queue/owner/orders?kind=item&sessionIds=${sessionId}`)).json().items;
    const late = await send("POST", `/api/queue/owner/items/${id}/seen`, {});
    assert.deepEqual(await getOpenIds(sessionId), []);
    assert.deepEqual(
      done.map((item: { id: number; status: string; withdrawReason: string; closedAt: string | null; prompt: { isConfirmed: boolean } }) => [
        item.id, item.status, item.withdrawReason, item.closedAt !== null, item.prompt.isConfirmed,
      ]),
      [[id, "withdrawn", "prompt_closed", true, false]],
    );
    assert.deepEqual([late.statusCode, late.json().error, late.json().withdrawReason], [409, "not_open", "prompt_closed"]);
    assert.equal(late.json().reason, "the monitor withdrew this item because its permission prompt was reported closed; the queue allowed and denied nothing");
  });

  describe("a closed item keeps what each call was, in order, and drops the target of every one", () => {
    const calls: ReportedCall[] = [COMMAND, { tool: "Skill", target: undefined }, { tool: "Read", target: undefined }, { tool: "WebFetch", target: "https://example.com/docs" }];
    const closes: Array<{ name: string; close: (id: number, report: PromptReport) => Promise<unknown> }> = [
      { name: "marked as read", close: (id) => send("POST", `/api/queue/owner/items/${id}/seen`, {}) },
      { name: "withdrawn", close: (_id, report) => withdrawPromptItems({ promptReportId: report.id }) },
      { name: "replaced by the agent's next prompt", close: async (_id, report) => raise(await buildReport(report.sessionId, [{ tool: "Bash", target: "make" }])) },
    ];
    for (const row of closes) {
      test(row.name, async () => {
        const report = await buildReport(await seedSession(), calls);
        const id = await raise(report);
        const open = await getItemRow(BigInt(id));

        await row.close(id, report);

        const closed = await getItemRow(BigInt(id));
        const buildStored = (hasTarget: boolean) =>
          report.calls.map(({ tool, target, isWithheld, reportedAt }) => ({ tool, target: hasTarget ? target : null, isWithheld, reportedAt: reportedAt.toISOString() }));
        assert.notEqual(closed.status, "open");
        assert.deepEqual([open.promptCalls, closed.promptCalls], [buildStored(true), buildStored(false)]);
      });
    }
  });

  test("a credential in a call reaches no stored row and no read, while the item says the text is withheld", async () => {
    const sessionId = await seedSession();
    const id = await raise(await buildReport(sessionId, [{ tool: "AskUserQuestion", target: `curl -H "Authorization: Bearer ${CREDENTIAL}" https://example.com` }, { tool: "Skill", target: CREDENTIAL }]));
    const { prompt } = await getView(id);
    const readAll = async (): Promise<string[]> => {
      const rows = await getPrisma().$queryRaw<Array<{ row: string }>>`SELECT i::text AS "row" FROM "monitor"."queue_items" i WHERE i."session_id" = ${sessionId}::uuid`;
      const reads = [
        await send("GET", `/api/queue/owner/items?sessionId=${sessionId}`),
        await send("GET", `/api/queue/owner/orders?kind=item&sessionIds=${sessionId}`),
        await send("GET", `/api/queue/owner/items/${id}`),
        await send("GET", `/api/queue/items/${id}?sessionId=${sessionId}`, undefined, { headers: {} }),
      ];
      return [...rows.map((row) => row.row), ...reads.map((response) => response.body)];
    };

    const open = await readAll();
    await withdrawPromptItems({ sessionId });
    const closed = await readAll();

    assert.deepEqual(prompt.calls.map((call: { tool: string; summary: string | null; isWithheld: boolean }) => [call.tool, call.summary, call.isWithheld]), [["AskUserQuestion", null, true], ["Skill", null, false]]);
    assert.deepEqual([open.length, closed.length], [5, 5]);
    assert.deepEqual([...open, ...closed].filter((text) => text.includes(TOKEN.tail)), []);
  });
});

describe("close time", () => {
  test("an owner act that leaves open closes the item, at the answer time when it answers; one that stays open does not", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "answer", itemId: await seedDecision(sessionId), action: "answer", body: { code: "R1" }, closedAt: "answer" },
      { name: "reply", itemId: await seedItem(sessionId), action: "reply", body: { text: "Merge it after the review." }, closedAt: "answer" },
      { name: "Seen", itemId: await seedItem(sessionId), action: "seen", body: undefined, closedAt: "write" },
      { name: "Later", itemId: await seedItem(sessionId), action: "later", body: undefined, closedAt: null },
      { name: "a refused answer", itemId: await seedDecision(sessionId), action: "answer", body: { code: "R9" }, closedAt: null },
    ] as const;
    for (const row of rows) {
      const sentAt = new Date();
      await send("POST", `/api/queue/owner/items/${row.itemId}/${row.action}`, row.body);
      const { closedAt, answeredAt } = await getItemRow(row.itemId);
      const isAnswerTime = closedAt !== null && closedAt.getTime() === answeredAt?.getTime();
      const isWriteTime = closedAt !== null && closedAt >= sentAt && closedAt <= new Date();
      assert.deepEqual([isAnswerTime, isWriteTime], [row.closedAt === "answer", row.closedAt !== null], row.name);
    }
  });
});

describe("later", () => {
  test("Later moves an open report to the end of the queue and counts the deferral", async () => {
    const sessionId = await seedSession();
    const report = await seedItem(sessionId);
    const newer = await seedDecision(sessionId);
    const response = await send("POST", `/api/queue/owner/items/${report}/later`);
    assert.equal(response.statusCode, 200, response.body);
    const [reportRow, newerRow] = [await getItemRow(report), await getItemRow(newer)];
    assert.ok(reportRow.queuePosition > newerRow.queuePosition, "moved behind an item posted after it");
    assert.equal(reportRow.deferCount, 1);
    assert.equal(reportRow.status, "open");
  });

  test("two concurrent Later clicks get distinct positions behind every earlier item", async () => {
    const sessionId = await seedSession();
    const [first, second] = [await seedDecision(sessionId), await seedItem(sessionId)];
    const marker = await seedItem(sessionId);
    const responses = await Promise.all([first, second].map((id) => send("POST", `/api/queue/owner/items/${id}/later`)));
    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
    const positions = [(await getItemRow(first)).queuePosition, (await getItemRow(second)).queuePosition];
    const markerPosition = (await getItemRow(marker)).queuePosition;
    assert.notEqual(positions[0], positions[1]);
    assert.ok(positions.every((position) => position > markerPosition), "both behind the last earlier item");
  });

  test("Later on an item that is no longer open is refused", async () => {
    const itemId = await seedDecision(await seedSession(), { status: "answered" });
    assert.equal((await send("POST", `/api/queue/owner/items/${itemId}/later`)).statusCode, 409);
  });
});

describe("resend", () => {
  test("Resend moves an unacked, expired or used resume-pending item to answered with the next attempt and no Delivery row", async () => {
    const sessionId = await seedSession({ state: "exited", exitReason: "dead" });
    const rows = [
      { name: "unacked", status: "unacked" as const, resumeAttempt: null },
      { name: "expired", status: "expired" as const, resumeAttempt: null },
      { name: "resume-pending with a resume row for its current attempt", status: "resume_pending" as const, resumeAttempt: 2 },
    ];
    for (const row of rows) {
      const itemId = await seedDecision(sessionId, { status: row.status, nextAttempt: 2, answerCode: "R1", answeredAt: new Date() });
      if (row.resumeAttempt !== null) await seedResumeDelivery(itemId, row.resumeAttempt);
      const before = await countDeliveries(itemId);
      const response = await send("POST", `/api/queue/owner/items/${itemId}/resend`);
      assert.equal(response.statusCode, 200, `${row.name}: ${response.body}`);
      const item = await getItemRow(itemId);
      assert.deepEqual([item.status, item.nextAttempt], ["answered", 3], row.name);
      assert.equal(await countDeliveries(itemId), before, `${row.name}: no Delivery row`);
    }
  });

  test("Resend is refused with a conflict and changes nothing when its conditions do not hold", async () => {
    const rows = [
      { name: "resume-pending with no resume row for the current attempt", marked: false, status: "resume_pending" as const, resumeAttempt: 1 },
      { name: "marked session, resume-pending with a used attempt", marked: true, status: "resume_pending" as const, resumeAttempt: 2 },
      { name: "marked session, unacked", marked: true, status: "unacked" as const, resumeAttempt: null },
      { name: "an answered item", marked: false, status: "answered" as const, resumeAttempt: null },
    ];
    for (const row of rows) {
      const sessionId = await seedSession({ state: "exited", exitReason: "dead", resumeAwaitingRegisterAt: row.marked ? new Date() : null });
      const itemId = await seedDecision(sessionId, { status: row.status, nextAttempt: 2, answerCode: "R1", answeredAt: new Date() });
      if (row.resumeAttempt !== null) await seedResumeDelivery(itemId, row.resumeAttempt);
      const before = { item: await getItemRow(itemId), deliveries: await countDeliveries(itemId) };
      const response = await send("POST", `/api/queue/owner/items/${itemId}/resend`);
      assert.equal(response.statusCode, 409, `${row.name}: ${response.body}`);
      const item = await getItemRow(itemId);
      assert.deepEqual([item.status, item.nextAttempt], [before.item.status, before.item.nextAttempt], row.name);
      assert.equal(await countDeliveries(itemId), before.deliveries, row.name);
    }
  });
});

// The owner's two acts on a stuck item share these seeds: how a session stands, and one item of each kind
type SessionSeed = Partial<Prisma.QueueSessionUncheckedCreateInput>;
type ItemSeed = Partial<Prisma.QueueItemUncheckedCreateInput>;
type RuleRow = { name: string; sessions: SessionSeed[]; items: ItemSeed[] };

const ENDED: SessionSeed[] = (["ended", "dead", "replaced"] as const).map((exitReason) => ({ state: "exited", exitReason }));
const RUNNING: SessionSeed[] = [{ state: "live" }, { state: "stale" }];
const ANSWERED_AT = new Date("2026-11-19T05:41:07.318Z");
const DECISION: ItemSeed = { kind: "decision", options: DECISION_OPTIONS, recommendedCode: "R1" };
const DECISION_ANSWER: ItemSeed = { ...DECISION, answerCode: "R1", answeredAt: ANSWERED_AT, answerRoute: "answer", answerSignal: "fetch_metadata" };
const REPLY: ItemSeed = { kind: "report", answerText: "Ship it after the rebase.", answeredAt: ANSWERED_AT, answerRoute: "reply", answerSignal: "fetch_metadata" };
const ORDER: ItemSeed = { kind: "message", title: "Rebase onto main.", body: "Rebase onto main.", answeredAt: ANSWERED_AT, answerRoute: "message", answerSignal: "fetch_metadata" };
const RELAY: ItemSeed = { kind: "relay", relayHop: 0, title: "The relay suite is green", body: "The relay suite is green." };

const inStates = (seeds: ItemSeed[], ...statuses: QueueItemStatus[]): ItemSeed[] => statuses.flatMap((status) => seeds.map((seed) => ({ ...seed, status })));
const getView = async (itemId: bigint) => (await send("GET", `/api/queue/owner/items/${itemId}`)).json();
/** An answer or order whose ended session never took it. */
const seedStranded = async (seed: ItemSeed = DECISION_ANSWER) => seedItem(await seedSession({ state: "exited", exitReason: "ended" }), { ...seed, status: "resume_pending" });

describe("remove", () => {
  type Outcome = { label: string; canRemove: boolean; response: LightMyRequestResponse; before: QueueItem; after: QueueItem };

  const removable: RuleRow[] = [
    { name: "an unanswered decision of an ended or replaced session", sessions: ENDED, items: [{ ...DECISION, status: "open" }] },
    {
      name: "an answer or order an ended or replaced session never took",
      sessions: ENDED,
      items: inStates([DECISION_ANSWER, REPLY, ORDER], "answered", "unacked", "held", "expired", "resume_pending"),
    },
    { name: "an unacked or expired answer or order of a running session", sessions: RUNNING, items: inStates([DECISION_ANSWER, REPLY, ORDER], "unacked", "expired") },
    { name: "an answer with no record of how the owner gave it", sessions: ENDED, items: [{ ...DECISION, answerCode: "R1", answeredAt: ANSWERED_AT, status: "resume_pending" }] },
  ];
  const refused: RuleRow[] = [
    { name: "a delivery in progress, in any session state", sessions: [...ENDED, ...RUNNING], items: inStates([DECISION_ANSWER, REPLY, ORDER], "delivering") },
    { name: "an unanswered item a running session waits on", sessions: RUNNING, items: [{ ...DECISION, status: "open" }, { kind: "report", status: "open" }] },
    { name: "an answer or order a running session takes at its next turn, or holds", sessions: RUNNING, items: inStates([DECISION_ANSWER, REPLY, ORDER], "answered", "held") },
    { name: "an unanswered report, which Mark as read ends", sessions: ENDED, items: [{ kind: "report", status: "open" }] },
    {
      name: "a relay in any state",
      sessions: [...ENDED, ...RUNNING],
      items: [...inStates([RELAY], "answered", "delivering", "unacked", "held", "expired", "delivered"), { ...RELAY, status: "withdrawn", relayClosedAt: ANSWERED_AT }],
    },
    {
      name: "an item already delivered, seen or withdrawn",
      sessions: [...ENDED, ...RUNNING],
      items: [...inStates([DECISION_ANSWER, REPLY, ORDER], "delivered"), { kind: "report", status: "seen" }, ...inStates([DECISION, REPLY], "withdrawn")],
    },
  ];

  const remove = (itemId: bigint, body?: object, options: SendOptions = {}) => send("POST", `/api/queue/owner/items/${itemId}/remove`, body, options);
  const findAuditRows = (itemId: bigint) => getPrisma().auditLog.findMany({ where: { actionKind: "queue-item.remove", targetId: itemId } });

  /** Removes each item of the row on each of its sessions: what the owner's view allowed before, the reply, and the row before and after. */
  async function removeEach(row: RuleRow, check: (outcome: Outcome) => void): Promise<void> {
    const sender = await seedSession();
    for (const session of row.sessions) {
      const sessionId = await seedSession(session);
      for (const seed of row.items) {
        const itemId = await seedItem(sessionId, seed.kind === "relay" ? { ...seed, fromSessionId: sender } : seed);
        const [before, { canRemove }] = [await getItemRow(itemId), await getView(itemId)];
        const response = await remove(itemId);
        check({ label: `${seed.kind} ${seed.status}, session ${session.exitReason ?? session.state}: ${response.body}`, canRemove, response, before, after: await getItemRow(itemId) });
      }
    }
  }

  // what the act writes, taken out → the rest of the row, the owner's answer and its time included, must stand
  const getKept = ({ status, withdrawReason, ownerWithdrawnAt, nextAttempt, closedAt, updatedAt, ...kept }: QueueItem) => kept;

  for (const row of removable) {
    test(`ends ${row.name} as withdrawn by the owner at the time of the act, and the view allowed it`, async () => {
      const start = new Date();
      await removeEach(row, ({ label, canRemove, response, before, after }) => {
        assert.deepEqual([canRemove, response.statusCode, after.status, after.withdrawReason], [true, 200, "withdrawn", "owner_removed"], label);
        assert.ok(after.ownerWithdrawnAt !== null && after.ownerWithdrawnAt >= start, label);
        assert.deepEqual(getKept(after), getKept(before), label);
      });
    });
  }

  for (const row of refused) {
    test(`refuses ${row.name}, and the view did not allow it`, async () => {
      await removeEach(row, ({ label, canRemove, response, before, after }) => {
        assert.deepEqual([canRemove, response.statusCode, response.json().error], [false, 409, "not_removable"], label);
        assert.deepEqual(after, before, label);
      });
    });
  }

  test("two presses at the same moment remove the item once, and a later press keeps that removal as it was", async () => {
    const itemId = await seedStranded();

    const responses = await Promise.all([remove(itemId), remove(itemId)]);
    const first = await getItemRow(itemId);
    const later = await remove(itemId);

    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
    assert.deepEqual([later.statusCode, later.json().error], [409, "not_removable"]);
    assert.deepEqual(await getItemRow(itemId), first);
    assert.equal((await findAuditRows(itemId)).length, 1);
  });

  test("an answer that commits between the removal's read and its write stands: the removal is refused and records nothing", async () => {
    const itemId = await seedDecision(await seedSession({ state: "exited", exitReason: "ended" }));

    const [answered, removed] = await raceOnHeldRow(itemId, () => send("POST", `/api/queue/owner/items/${itemId}/answer`, { code: "R1" }), () => remove(itemId));

    assert.deepEqual([answered.statusCode, removed.statusCode, removed.json().error], [200, 409, "not_removable"], removed.body);
    const { status, answerCode, withdrawReason, ownerWithdrawnAt } = await getItemRow(itemId);
    assert.deepEqual([status, answerCode, withdrawReason, ownerWithdrawnAt], ["answered", "R1", null, null]);
    assert.deepEqual(await findAuditRows(itemId), []);
  });

  test("takes no input: a reason, a text, an answer or further ids are refused and end nothing", async () => {
    const [itemId, otherId] = [await seedStranded(), await seedStranded()];
    const before = [await getItemRow(itemId), await getItemRow(otherId)];
    for (const body of [{ reason: "owner_sent_on" }, { text: "Drop it." }, { code: "R1" }, { ids: [Number(itemId), Number(otherId)] }, [Number(otherId)]]) {
      const response = await remove(itemId, body);
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], JSON.stringify(body));
    }
    assert.deepEqual([await getItemRow(itemId), await getItemRow(otherId)], before);
  });

  test("an id that names no item is unknown", async () => {
    const response = await remove(9_000_000_000_000n);
    assert.deepEqual([response.statusCode, response.json().error], [404, "unknown_item"]);
  });

  test("writes its audit row before it answers: the item, its former state and the page-origin signal, never a text, an answer or a session name", async () => {
    const itemId = await seedItem(await seedSession({ state: "exited", exitReason: "dead", name: "orchard-sync" }), { ...REPLY, status: "held" });

    const response = await remove(itemId, undefined, { headers: { origin: `http://127.0.0.1:${PORT}` } });

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(
      (await findAuditRows(itemId)).map((row) => [row.resultCode, row.targetTable, row.payload]),
      [["success", "queue-item", { method: "POST", route: "/api/queue/owner/items/:id/remove", status_code: 200, change: { itemId: Number(itemId), formerStatus: "held", signal: "origin" } }]],
    );
  });

  test("a removal whose transaction rolls back after its audit row is written changes nothing and leaves the response's own error row", async () => {
    const itemId = await seedStranded();
    const before = await getItemRow(itemId);

    const response = await sendRolledBack(itemId, "remove");

    assert.equal(response.statusCode, 503, response.body);
    assert.deepEqual(await getItemRow(itemId), before);
    assert.deepEqual((await findAuditRows(itemId)).map((row) => row.resultCode), ["error"]);
  });

  test("a removed item leaves the owner list and stays in its history thread with the act, its time and, for the owner, its text and answer", async () => {
    const threads = [
      { kind: "item", seed: DECISION_ANSWER, answer: { code: "R1", text: null } },
      { kind: "order", seed: { ...ORDER, sendId: randomUUID() }, answer: { code: null, text: null } },
    ];
    for (const { kind, seed, answer } of threads) {
      const itemId = await seedStranded(seed);
      const { sessionId, title } = await getItemRow(itemId);
      await remove(itemId);

      const listed = (await send("GET", `/api/queue/owner/items?sessionId=${sessionId}`)).json().items;
      const [entry] = (await send("GET", `/api/queue/owner/orders?kind=${kind}&sessionIds=${sessionId}`)).json().items;

      const { ownerWithdrawnAt } = await getItemRow(itemId);
      assert.deepEqual(listed, [], kind);
      assert.deepEqual(
        [entry.id, entry.status, entry.withdrawReason, entry.ownerWithdrawnAt, entry.title, entry.answer],
        [Number(itemId), "withdrawn", "owner_removed", ownerWithdrawnAt?.toISOString(), title, answer],
        kind,
      );
    }
  });

  test("an item's session says how it ended, and nothing while it runs", async () => {
    for (const session of [...ENDED, ...RUNNING]) {
      const view = await getView(await seedDecision(await seedSession(session)));
      assert.deepEqual([view.session.state, view.session.exitReason], [session.state, session.exitReason ?? null]);
    }
  });
});

describe("an item its session missed a delivery of", () => {
  /** `msgIds` and `deadlines`: each pull of the item, in order, and when its ack window closes. */
  type Stage = { sessionId: string; itemId: bigint; msgIds: string[]; deadlines: Date[] };
  type Step = (stage: Stage, t: TestContext) => Promise<unknown>;

  const pull: Step = async ({ sessionId, msgIds, deadlines }) => {
    const reply = await send("POST", "/api/queue/pending", { sessionId }, { headers: {} });
    msgIds.push(reply.json().items[0].id.msg);
    deadlines.push(new Date(Date.now() + PULL.ACK_WINDOW_MS));
  };
  const lapse: Step = async (_stage, t) => t.mock.timers.tick(PULL.ACK_WINDOW_MS);
  const sweep: Step = ({ sessionId }) =>
    runSweepPass({ readStartTime: async () => "Mon Nov  9 08:01:12 2026", now: () => new Date(), cliPath: CLI_PATH, tokenDir: fixtureRoot, imageDir: fixtureRoot, scope: { sessionIds: [sessionId] } });
  const end: Step = ({ sessionId }) => getPrisma().queueSession.update({ where: { sessionId }, data: { state: "exited", exitReason: "ended" } });
  const restart: Step = ({ sessionId }) => claimResume(sessionId, new Date());
  /** The session is back before its restart starts a process; the resume row's own window then runs out. */
  const returnAheadOfRestart: Step = async ({ sessionId }, t) => {
    const claim = await claimResume(sessionId, new Date());
    assert.ok(claim !== null, "the resume claimed the answer");
    await getPrisma().queueSession.update({ where: { sessionId }, data: { state: "live", exitReason: null } });
    await putSpawnAborted(claim, "session_returned");
    t.mock.timers.tick(60 * 60_000);
  };
  const resend: Step = ({ itemId }) => send("POST", `/api/queue/owner/items/${itemId}/resend`);
  const ack: Step = ({ sessionId, itemId, msgIds }) => send("POST", `/api/queue/items/${itemId}/ack`, { sessionId, msgId: msgIds.at(-1) }, { headers: {} });
  const miss = [pull, lapse, sweep];

  const rows: Array<{ name: string; seed?: ItemSeed; steps: Step[]; status: QueueItemStatus; missCount: number; isWindowOpen: boolean; isRemovable: boolean }> = [
    { name: "in its first delivery", steps: [pull], status: "delivering", missCount: 0, isWindowOpen: true, isRemovable: false },
    { name: "missed once and waiting for the next try", steps: miss, status: "answered", missCount: 1, isWindowOpen: false, isRemovable: true },
    { name: "missed once and being delivered again", steps: [...miss, pull], status: "delivering", missCount: 1, isWindowOpen: true, isRemovable: true },
    { name: "missed three times", steps: [...miss, ...miss, ...miss], status: "unacked", missCount: 3, isWindowOpen: false, isRemovable: true },
    { name: "missed three times, then resent by the owner", steps: [...miss, ...miss, ...miss, resend], status: "answered", missCount: 0, isWindowOpen: false, isRemovable: false },
    { name: "missed once and never settled by a pass", steps: [pull, lapse], status: "delivering", missCount: 1, isWindowOpen: false, isRemovable: true },
    { name: "missed once and never settled by a pass, its session ended", steps: [pull, lapse, end], status: "delivering", missCount: 1, isWindowOpen: false, isRemovable: true },
    { name: "missed once, its ended session being restarted with it", steps: [...miss, end, sweep, restart], status: "delivering", missCount: 1, isWindowOpen: true, isRemovable: false },
    { name: "handed to a restart that never started, its session back", steps: [end, sweep, returnAheadOfRestart], status: "answered", missCount: 0, isWindowOpen: false, isRemovable: false },
    { name: "missed once and acknowledged on its second delivery", steps: [...miss, pull, ack], status: "delivered", missCount: 1, isWindowOpen: false, isRemovable: false },
    { name: "a relay missed once", seed: RELAY, steps: miss, status: "answered", missCount: 1, isWindowOpen: false, isRemovable: false },
    { name: "a relay missed once and never settled by a pass, its session ended", seed: RELAY, steps: [pull, lapse, end], status: "delivering", missCount: 1, isWindowOpen: false, isRemovable: false },
  ];
  for (const row of rows) {
    test(`shows its misses with the time of the last and whether a delivery still runs, and Remove acts as the view says: ${row.name}`, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const sessionId = await seedSession({ worktreeRoot: null });
      const fields = row.seed === undefined ? DECISION_ANSWER : { ...row.seed, fromSessionId: await seedSession() };
      const stage: Stage = { sessionId, itemId: await seedItem(sessionId, { ...fields, status: "answered" }), msgIds: [], deadlines: [] };
      for (const step of row.steps) await step(stage, t);

      const { status, misses, isDeliveryWindowOpen, canRemove } = await getView(stage.itemId);
      const removal = await send("POST", `/api/queue/owner/items/${stage.itemId}/remove`);

      const lastAt = row.missCount === 0 ? null : stage.deadlines[row.missCount - 1]?.toISOString();
      assert.deepEqual([status, misses, isDeliveryWindowOpen, canRemove], [row.status, { count: row.missCount, lastAt }, row.isWindowOpen, row.isRemovable]);
      const refused = { status: 409, itemStatus: row.status };
      assert.deepEqual({ status: removal.statusCode, itemStatus: (await getItemRow(stage.itemId)).status }, row.isRemovable ? { status: 200, itemStatus: "withdrawn" } : refused, removal.body);
    });
  }
});

describe("send to another session", () => {
  const sendOn = (itemId: bigint, body: object, options: SendOptions = {}) => send("POST", `/api/queue/owner/items/${itemId}/send-on`, body, options);
  const findSentOn = (itemId: bigint) => getPrisma().queueItem.findMany({ where: { sentOnFromId: itemId } });
  const findAuditRows = (itemId: bigint) => getPrisma().auditLog.findMany({ where: { actionKind: "queue-item.send-on", targetId: itemId } });
  // the question, the owner's answer and its record: the same on the item sent on and on the new one
  const getCarried = ({ kind, title, body, linkedDocIds, options, recommendedCode, isApprovalClass, askedAt, answerCode, answerText, answeredAt, answerRoute, answerSignal }: QueueItem) =>
    ({ kind, title, body, linkedDocIds, options, recommendedCode, isApprovalClass, askedAt, answerCode, answerText, answeredAt, answerRoute, answerSignal });

  const APPROVAL: ItemSeed = { ...DECISION_ANSWER, isApprovalClass: true, linkedDocIds: [4101n, 4102n], answerText: "Once, after the backup.", askedAt: new Date("2026-11-19T05:12:44.092Z") };
  const STRANDED_STATES = ["answered", "unacked", "held", "expired", "resume_pending"] as const satisfies readonly QueueItemStatus[];

  const refused: Array<RuleRow & { code: string }> = [
    { name: "a delivery in progress", code: "send_on_delivering", sessions: [...ENDED, ...RUNNING], items: inStates([DECISION_ANSWER, REPLY], "delivering") },
    { name: "an answer whose session still runs", code: "send_on_session_running", sessions: RUNNING, items: inStates([DECISION_ANSWER, REPLY], "answered", "unacked", "held", "expired") },
    { name: "an item the owner has not answered", code: "send_on_unanswered", sessions: ENDED, items: [{ ...DECISION, status: "open" }, { kind: "report", status: "open" }] },
    { name: "an owner order", code: "send_on_order", sessions: ENDED, items: inStates([ORDER], ...STRANDED_STATES) },
    { name: "a relay", code: "send_on_relay", sessions: ENDED, items: inStates([RELAY], "answered", "unacked") },
    { name: "a secret approval", code: "send_on_secret_approval", sessions: ENDED.slice(0, 1), items: [{ ...APPROVAL, secretRequestId: randomUUID(), status: "resume_pending" }] },
    { name: "an answer with no record of how the owner gave it", code: "send_on_unrecorded", sessions: ENDED, items: [{ ...DECISION, answerCode: "R1", answeredAt: ANSWERED_AT, status: "resume_pending" }] },
    { name: "an item already delivered, seen or withdrawn", code: "send_on_closed", sessions: ENDED, items: [...inStates([DECISION_ANSWER, REPLY], "delivered", "withdrawn"), { kind: "report", status: "seen" }] },
  ];

  test("hands every answer an ended or replaced session never took to the other session as stored, ends the original at the time of the act, and the view allowed it", async () => {
    const receiver = await seedSession();
    for (const session of ENDED) {
      const sessionId = await seedSession(session);
      for (const seed of inStates([APPROVAL, REPLY], ...STRANDED_STATES)) {
        const itemId = await seedItem(sessionId, seed);
        const label = `${seed.kind} ${seed.status}, session ${session.exitReason}`;
        const [start, before, { canSendOn }] = [new Date(), await getItemRow(itemId), await getView(itemId)];

        const response = await sendOn(itemId, { sessionId: receiver });

        const [original, sent] = [await getItemRow(itemId), await findSentOn(itemId)];
        assert.deepEqual([canSendOn, response.statusCode, original.status, original.withdrawReason], [true, 200, "withdrawn", "owner_sent_on"], `${label}: ${response.body}`);
        assert.ok(original.ownerWithdrawnAt !== null && original.ownerWithdrawnAt >= start, label);
        assert.deepEqual(sent.map((item) => [item.sessionId, item.status, item.nextAttempt, item.sendId]), [[receiver, "answered", 1, null]], label);
        assert.deepEqual([original, ...sent].map(getCarried), [getCarried(before), getCarried(before)], label);
      }
    }
  });

  for (const row of refused) {
    test(`refuses ${row.name} under its own code, creates nothing, and the view did not allow it`, async () => {
      const [sender, receiver] = [await seedSession(), await seedSession()];
      for (const session of row.sessions) {
        const sessionId = await seedSession(session);
        for (const seed of row.items) {
          const itemId = await seedItem(sessionId, seed.kind === "relay" ? { ...seed, fromSessionId: sender } : seed);
          const [before, { canSendOn }] = [await getItemRow(itemId), await getView(itemId)];
          const response = await sendOn(itemId, { sessionId: receiver });
          const label = `${seed.kind} ${seed.status}, session ${session.exitReason ?? session.state}: ${response.body}`;
          assert.deepEqual([canSendOn, response.statusCode, response.json().error], [false, 409, row.code], label);
          assert.deepEqual([await getItemRow(itemId), await findSentOn(itemId)], [before, []], label);
        }
      }
      assert.equal(await getPrisma().queueItem.count({ where: { sessionId: receiver } }), 0);
    });
  }

  test("two sends to two sessions at the same moment make one new item, and a later send says the item was sent on already", async () => {
    const itemId = await seedStranded();
    const receivers = [await seedSession(), await seedSession()];

    const responses = await Promise.all(receivers.map((sessionId) => sendOn(itemId, { sessionId })));
    const [first, sent] = [await getItemRow(itemId), await findSentOn(itemId)];
    const later = await sendOn(itemId, { sessionId: receivers[1] });

    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
    const refusals = [...responses.filter((response) => response.statusCode === 409), later];
    assert.deepEqual(refusals.map((response) => response.json().error), ["send_on_repeated", "send_on_repeated"]);
    assert.deepEqual([sent.length, await getItemRow(itemId), await findSentOn(itemId)], [1, first, sent]);
    assert.equal((await findAuditRows(itemId)).length, 1);
  });

  test("a sent-on answer whose receiver ended too can be sent on from there", async () => {
    const [itemId, first, second] = [await seedStranded(REPLY), await seedSession(), await seedSession()];
    await sendOn(itemId, { sessionId: first });
    const [copy] = await findSentOn(itemId);
    assert.ok(copy !== undefined, "the first send made its item");
    await getPrisma().queueSession.update({ where: { sessionId: first }, data: { state: "exited", exitReason: "dead" } });

    const response = await sendOn(copy.id, { sessionId: second });

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual((await findSentOn(copy.id)).map((item) => [item.sessionId, item.answerText]), [[second, REPLY.answerText]]);
  });

  test("the receiver must be another live, listed session that is no probe; the same item then goes to one, its id in any letter case", async () => {
    const itemId = await seedStranded();
    const before = await getItemRow(itemId);
    const receivers = [
      { name: "the item's own session", sessionId: before.sessionId },
      { name: "an ended session", sessionId: await seedSession({ state: "exited", exitReason: "ended" }) },
      { name: "a replaced session", sessionId: await seedSession({ state: "exited", exitReason: "replaced" }) },
      { name: "a stale session", sessionId: await seedSession({ state: "stale" }) },
      { name: "a probe", sessionId: await seedSession({ isProbe: true }) },
      { name: "a session the list hides as unused", sessionId: await seedSession({ transcriptPath: path.join(fixtureRoot, "projects", "no-such-transcript.jsonl") }) },
      { name: "an id that names no session", sessionId: randomUUID() },
    ];
    for (const { name, sessionId } of receivers) {
      const response = await sendOn(itemId, { sessionId });
      assert.deepEqual([response.statusCode, response.json().error], [409, "send_on_receiver"], name);
      assert.deepEqual([await getItemRow(itemId), await findSentOn(itemId)], [before, []], name);
    }

    const live = await seedSession();
    const response = await sendOn(itemId, { sessionId: live.toUpperCase() });
    assert.deepEqual([response.statusCode, (await findSentOn(itemId)).map((item) => item.sessionId)], [200, [live]], response.body);
  });

  test("takes exactly one receiving session id: a text, a reason, an answer, an image, further ids or no id are refused and send nothing", async () => {
    const [itemId, sessionId, other] = [await seedStranded(), await seedSession(), await seedSession()];
    const before = await getItemRow(itemId);
    const bodies = [
      {}, [sessionId], { sessionId: null }, { sessionId: "orchard-sync" }, { sessionId: [sessionId] }, { sessionId: [sessionId, other] }, { sessionIds: [sessionId] },
      { sessionId, sessionIds: [other] }, { sessionId, text: "Ship it." }, { sessionId, reason: "owner_removed" }, { sessionId, code: "R2" }, { sessionId, attachmentIds: [] },
      { sessionId, ids: [Number(itemId)] },
    ];
    for (const body of bodies) {
      const response = await sendOn(itemId, body);
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], JSON.stringify(body));
    }
    assert.deepEqual([await getItemRow(itemId), await findSentOn(itemId)], [before, []]);
  });

  test("an id that names no item is unknown", async () => {
    const response = await sendOn(9_000_000_000_000n, { sessionId: await seedSession() });
    assert.deepEqual([response.statusCode, response.json().error], [404, "unknown_item"]);
  });

  test("writes its audit row before it answers: both items, both sessions, the former state and the page-origin signal, never a text, an answer or a session name", async () => {
    const sessionId = await seedSession({ state: "exited", exitReason: "dead", name: "orchard-sync" });
    const [itemId, receiver] = [await seedItem(sessionId, { ...REPLY, status: "held" }), await seedSession({ name: "orchard-next" })];

    const response = await sendOn(itemId, { sessionId: receiver }, { headers: { origin: `http://127.0.0.1:${PORT}` } });

    assert.equal(response.statusCode, 200, response.body);
    const [copy] = await findSentOn(itemId);
    const change = { itemId: Number(itemId), sessionId, formerStatus: "held", sentOn: { itemId: Number(copy?.id), sessionId: receiver }, signal: "origin" };
    // the body names the receiver → the act is still the owner's, never a session's
    assert.deepEqual(
      (await findAuditRows(itemId)).map((row) => [row.actor.startsWith("session:"), row.resultCode, row.targetTable, row.payload]),
      [[false, "success", "queue-item", { method: "POST", route: "/api/queue/owner/items/:id/send-on", status_code: 200, change }]],
    );
  });

  test("a send whose transaction rolls back after its audit row is written leaves no new item, the original as it was, and an error row naming no new item", async () => {
    const [itemId, sessionId] = [await seedStranded(), await seedSession()];
    const before = await getItemRow(itemId);

    const response = await sendRolledBack(itemId, "send-on", { sessionId });

    assert.equal(response.statusCode, 503, response.body);
    assert.deepEqual([await getItemRow(itemId), await findSentOn(itemId)], [before, []]);
    const payload = { method: "POST", route: "/api/queue/owner/items/:id/send-on", status_code: 503, change: { signal: "fetch_metadata" } };
    assert.deepEqual((await findAuditRows(itemId)).map((row) => [row.resultCode, row.payload]), [["error", payload]]);
  });

  test("the owner reads where a sent-on answer went and where it came from; the original leaves the list and keeps its answer in its history thread", async () => {
    const receiver = await seedSession();
    for (const { kind, seed } of [{ kind: "item", seed: DECISION_ANSWER }, { kind: "order", seed: REPLY }]) {
      const itemId = await seedStranded(seed);
      const { sessionId } = await getItemRow(itemId);
      await sendOn(itemId, { sessionId: receiver });
      const [copy] = await findSentOn(itemId);
      const copyId = Number(copy?.id);

      const listed = (await send("GET", `/api/queue/owner/items?sessionId=${sessionId}`)).json().items;
      const received = (await send("GET", `/api/queue/owner/items?sessionId=${receiver}`)).json().items.find((item: { id: number }) => item.id === copyId);
      const [entry] = (await send("GET", `/api/queue/owner/orders?kind=${kind}&sessionIds=${sessionId}`)).json().items;

      const { ownerWithdrawnAt } = await getItemRow(itemId);
      assert.deepEqual([listed, received?.sentOn], [[], { fromId: Number(itemId), toId: null }], kind);
      assert.deepEqual(
        [entry.id, entry.withdrawReason, entry.ownerWithdrawnAt, entry.sentOn, entry.answer],
        [Number(itemId), "owner_sent_on", ownerWithdrawnAt?.toISOString(), { fromId: null, toId: copyId }, { code: seed.answerCode ?? null, text: seed.answerText ?? null }],
        kind,
      );
    }
  });
});

describe("raise of a waiting call", () => {
  const SINCE = "2026-12-29T05:10:00Z";
  const former = { ATRIUM_ROOT: process.env.ATRIUM_ROOT, HOME: process.env.HOME };
  let audited: FastifyInstance;

  // an install whose script lists one waiting call, and a home folder with an empty line → the machine's own line is neither read nor written
  before(async () => {
    const root = path.join(fixtureRoot, "raise-install");
    const home = path.join(fixtureRoot, "raise-home");
    const scriptPath = path.join(root, "scripts", "ga-wait.sh");
    mkdirSync(path.dirname(scriptPath), { recursive: true });
    mkdirSync(path.join(home, ".glass-atrium", "data", "ga-waiting-line", "entries"), { recursive: true });
    const record = `state=waiting\nlock=heavy\nplace=1\nraised=0\nentry=0000000007-811\nproject=harbor\nsince=${SINCE}\nprocess=811\nstart=Tue_Dec_29_14:10:00_2026`;
    writeFileSync(scriptPath, `#!/bin/sh\ncat <<'LISTING'\n${record}\n\nLISTING\n`);
    chmodSync(scriptPath, 0o755);
    Object.assign(process.env, { ATRIUM_ROOT: root, HOME: home });
    audited = await buildApp(true);
  });
  after(async () => {
    await audited.close();
    for (const [name, value] of Object.entries(former)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("leaves one audit row with its lock, its entry and the page signal; a refused one leaves a row with the signal alone", async () => {
    const url = "/api/queue/owner/line/raise";
    // a refused raise's row names no item, session or call, and neighbour suites press this route too → no neighbour runs meanwhile, and only later rows are read
    await withQueueRowsExclusive(async () => {
      const newest = await getPrisma().auditLog.aggregate({ _max: { id: true } });
      const statuses: number[] = [];
      for (const since of [SINCE, "2026-12-29T05:11:00Z"]) {
        const response = await audited.inject({ method: "POST", url, headers: { host: HOST, ...SAME_ORIGIN }, payload: { lock: "heavy", project: "harbor", since } });
        statuses.push(response.statusCode);
      }
      assert.deepEqual(statuses, [200, 409]);

      const where = { actionKind: "queue-line.raise", id: { gt: newest._max.id ?? 0n } };
      await getLandedAuditRows({ ...where, resultCode: { in: ["success", "blocked"] } }, 2);
      const rows = await getPrisma().auditLog.findMany({ where, orderBy: { id: "asc" } });
      assert.deepEqual(rows.map(({ actor, targetTable, resultCode, payload }) => [actor, targetTable, resultCode, payload]), [
        ["monitor-web", "queue-line", "success", { method: "POST", route: url, status_code: 200, change: { lock: "heavy", entry: "0000000007-811", signal: "fetch_metadata" } }],
        ["monitor-web", "queue-line", "blocked", { method: "POST", route: url, status_code: 409, change: { signal: "fetch_metadata" } }],
      ]);
    });
  });
});

describe("list and item detail", () => {
  test("the list carries awaiting items in queue order with account, session and the canResend flag, filtered by account", async () => {
    const profileLabel = `.claude-p${randomUUID().slice(0, 6)}`;
    const sessionId = await seedSession({ profileLabel, isConfigDirSet: true, configDir: `/Users/owner/${profileLabel}`, launchHint: "accept_wrapper" });
    const first = await seedItem(sessionId);
    const second = await seedDecision(sessionId, { status: "unacked", answerCode: "R1", answeredAt: new Date() });
    await seedItem(sessionId, { status: "delivered" });
    const response = await send("GET", `/api/queue/owner/items?profile=${encodeURIComponent(profileLabel)}`);
    assert.equal(response.statusCode, 200, response.body);
    const items = response.json().items as Array<Record<string, any>>;
    assert.deepEqual(items.map((item) => item.id), [Number(first), Number(second)], "non-terminal items only, queue order");
    assert.deepEqual(items[0]?.session, {
      id: sessionId,
      sessionIdPrefix: sessionId.slice(0, 8),
      name: "monitor",
      isNameRegistered: false,
      profileLabel,
      cwd: "/Users/owner/Desktop/git/glass-atrium/monitor",
      cwdTail: "glass-atrium/monitor",
      configDir: `/Users/owner/${profileLabel}`,
      state: "live",
      exitReason: null,
      isWaiting: false,
      permissionHint: null,
      marker: null,
      key: { name: getNameKey("monitor"), directory: getNameKey("monitor"), idPrefix: getNameKey(sessionId.slice(0, 8)) },
    });
    assert.deepEqual(items.map((item) => [item.deviation, item.canResend]), [[null, false], ["unacked", true]]);
  });

  test("the list filters by session id and rejects unknown filters", async () => {
    const [mine, other] = [await seedSession(), await seedSession()];
    const itemId = await seedItem(mine);
    await seedItem(other);
    const response = await send("GET", `/api/queue/owner/items?sessionId=${mine}`);
    assert.deepEqual((response.json().items as Array<{ id: number }>).map((item) => item.id), [Number(itemId)]);
    assert.equal((await send("GET", "/api/queue/owner/items?colour=red")).statusCode, 400);
  });

  test("the list carries a relay while it is on its way to its recipient, never once delivered, lapsed or redacted", async () => {
    const [recipient, sender] = [await seedSession(), await seedSession({ name: "relay sender" })];
    const sentAt = new Date(Date.now() - 60_000);
    const seedRelay = (overrides: Partial<Prisma.QueueItemUncheckedCreateInput>) => seedItem(recipient, {
      kind: "relay", fromSessionId: sender, relayHop: 0, sendId: randomUUID(), title: "Rebased feature/queue-mcp onto main", body: "The relay suite is green.",
      status: "answered", askedAt: sentAt, ...overrides,
    });
    const orderId = await seedItem(recipient);
    const onItsWay = { notFetched: await seedRelay({}), unackedFetched: await seedRelay({ status: "unacked", relayFetchedAt: sentAt }) };
    await seedRelay({ status: "delivered", deliveredAt: sentAt, relayFetchedAt: sentAt });
    await seedRelay({ status: "withdrawn", relayClosedAt: sentAt });
    await seedRelay({ relayRedactedAt: sentAt, relayRedactedLength: 25, title: RELAY_REDACTION_MARKER, body: RELAY_REDACTION_MARKER });

    const items = (await send("GET", `/api/queue/owner/items?sessionId=${recipient}`)).json().items as Array<{ id: number; relay: { sender: { sessionIdPrefix: string } } | null }>;

    assert.deepEqual(items.map((item) => item.id), [orderId, onItsWay.notFetched, onItsWay.unackedFetched].map(Number));
    assert.deepEqual(items.map((item) => item.relay?.sender.sessionIdPrefix ?? null), [null, sender.slice(0, 8), sender.slice(0, 8)], "listed in the relay's own view");
  });

  test("paging with nextCursor returns every awaiting item exactly once, in queue order", async () => {
    const profileLabel = `.claude-page${randomUUID().slice(0, 6)}`;
    const sessionId = await seedSession({ profileLabel });
    const seeded = [await seedItem(sessionId), await seedItem(sessionId), await seedItem(sessionId)].map(Number);
    const listUrl = `/api/queue/owner/items?profile=${encodeURIComponent(profileLabel)}&limit=2`;
    const first = (await send("GET", listUrl)).json() as { items: Array<{ id: number }>; nextCursor: number | null };
    assert.ok(first.nextCursor !== null, "a full page announces a next page");
    const second = (await send("GET", `${listUrl}&after=${first.nextCursor}`)).json() as { items: Array<{ id: number }>; nextCursor: number | null };
    assert.deepEqual([...first.items, ...second.items].map((item) => item.id), seeded);
    assert.equal(second.nextCursor, null, "the last page announces none");
  });

  test("an answered item carries no deviation", async () => {
    const itemId = await seedDecision(await seedSession(), { status: "answered", answerCode: "R1", answeredAt: new Date() });

    const detail = (await send("GET", `/api/queue/owner/items/${itemId}`)).json();

    assert.equal(detail.deviation, null);
  });

  test("an item's session carries the same name and registered flag as its session-list row", async () => {
    const profileLabel = `.claude-name-${randomUUID().slice(0, 8)}`;
    const ids = [await seedSession({ profileLabel, name: "harbor" }), await seedSession({ profileLabel, cwd: "/Users/owner/Desktop/git/orchard" })];
    const itemIds = await Promise.all(ids.map((sessionId) => seedItem(sessionId)));

    const listed = (await send("GET", `/api/queue/owner/sessions?profile=${profileLabel}`)).json().sessions as Array<Record<string, unknown>>;
    const details = await Promise.all(itemIds.map(async (itemId) => (await send("GET", `/api/queue/owner/items/${itemId}`)).json()));

    const nameById = new Map(listed.map((row) => [row.id, [row.name, row.isNameRegistered]]));
    assert.deepEqual(
      details.map((detail) => [detail.session.name, detail.session.isNameRegistered]),
      ids.map((id) => nameById.get(id)),
    );
    assert.deepEqual(nameById.get(ids[0]), ["harbor", true], "a registered name outranks the start directory");
  });

  test("an item's session and the session list carry the session's waiting fact", async () => {
    const profileLabel = `.claude-wait-${randomUUID().slice(0, 8)}`;
    const pid = 700_000 + Math.floor(Math.random() * 100_000);
    const id = { waiting: await seedSession({ profileLabel, pid }), idle: await seedSession({ profileLabel }) };
    const itemIds = { waiting: await seedItem(id.waiting), idle: await seedItem(id.idle) };

    const pull = await send("POST", "/api/queue/pending", { sessionId: id.waiting, pid, wait: true }, { headers: {} });
    const listed = (await send("GET", `/api/queue/owner/sessions?profile=${profileLabel}`)).json().sessions;
    const details = await Promise.all([itemIds.waiting, itemIds.idle].map(async (itemId) => (await send("GET", `/api/queue/owner/items/${itemId}`)).json()));

    assert.equal(pull.statusCode, 200, pull.body);
    const isWaitingById = new Map(listed.map((row: { id: string; isWaiting: boolean }) => [row.id, row.isWaiting]));
    assert.deepEqual([isWaitingById.get(id.waiting), isWaitingById.get(id.idle)], [true, false]);
    assert.deepEqual(details.map((detail) => detail.session.isWaiting), [true, false]);
  });

  test("a resume-pending item carries its resume rows and the first skip reason by card precedence", async () => {
    const root = `/Users/owner/Desktop/git/wt-skip-${randomUUID().slice(0, 8)}`;
    const exited = { state: "exited" as const, exitReason: "dead" as const };
    const marked = { ...exited, resumeAwaitingRegisterAt: new Date() };
    const cases = [
      { name: "marker set beats a used attempt", session: marked, item: {}, used: true, hasOccupant: false, hasResumeInFlight: false, kind: "marker" },
      { name: "an approval-class item with a used attempt asks for Resend like any other", session: exited, item: { isApprovalClass: true }, used: true, hasOccupant: false, hasResumeInFlight: false, kind: "resume_used" },
      { name: "an approval-class item with nothing blocking has no skip reason", session: exited, item: { isApprovalClass: true }, used: false, hasOccupant: false, hasResumeInFlight: false, kind: null },
      { name: "a used attempt beats a shared worktree", session: exited, item: {}, used: true, hasOccupant: true, hasResumeInFlight: false, kind: "resume_used" },
      { name: "a shared worktree beats a resume in flight", session: exited, item: {}, used: false, hasOccupant: true, hasResumeInFlight: true, kind: "shared_worktree" },
      { name: "a resume in flight for another item of the session", session: exited, item: {}, used: false, hasOccupant: false, hasResumeInFlight: true, kind: "in_flight" },
      { name: "nothing blocks the next sweep", session: exited, item: {}, used: false, hasOccupant: false, hasResumeInFlight: false, kind: null },
    ];
    for (const [index, row] of cases.entries()) {
      const worktreeRoot = `${root}-${index}`;
      const sessionId = await seedSession({ ...row.session, worktreeRoot });
      if (row.hasOccupant) await seedSession({ state: "live", worktreeRoot });
      if (row.hasResumeInFlight) await seedResumeDelivery(await seedDecision(sessionId, { status: "delivering", answerCode: "R2", answeredAt: new Date() }), 1);
      const itemId = await seedDecision(sessionId, { status: "resume_pending", answerCode: "R1", answeredAt: new Date(), ...row.item });
      // a missed pull of the same attempt is no resume → neither listed among them nor a used attempt
      await getPrisma().queueDelivery.create({ data: { msgId: randomUUID(), itemId, route: "pull", attempt: 1, result: "sent", sentAt: ANSWERED_AT, ackDeadlineAt: new Date(ANSWERED_AT.getTime() + PULL.ACK_WINDOW_MS) } });
      if (row.used) await seedResumeDelivery(itemId, 1, "bg42");
      const detail = (await send("GET", `/api/queue/owner/items/${itemId}`)).json();
      assert.equal(detail.skipReason?.kind ?? null, row.kind, row.name);
      assert.deepEqual(detail.resumes.map((resume: { attempt: number; result: string }) => [resume.attempt, resume.result]), row.used ? [[1, "sent"]] : [], row.name);
    }
  });

  test("a shared-worktree skip names each marked occupant and flags the unmarked ones", async () => {
    const root = `/Users/owner/Desktop/git/wt-shared-${randomUUID().slice(0, 8)}`;
    const waiting = await seedSession({ state: "exited", exitReason: "dead", worktreeRoot: root });
    const marked = await seedSession({ state: "exited", exitReason: "dead", worktreeRoot: root, profileLabel: ".claude-work", cwd: `${root}/hooks`, resumeAwaitingRegisterAt: new Date() });
    const itemId = await seedDecision(waiting, { status: "resume_pending", answerCode: "R1", answeredAt: new Date() });
    const markedOnly = (await send("GET", `/api/queue/owner/items/${itemId}`)).json();
    assert.deepEqual(markedOnly.skipReason, {
      kind: "shared_worktree",
      markedOccupants: [{ profileLabel: ".claude-work", cwdTail: `${path.basename(root)}/hooks`, sessionIdPrefix: marked.slice(0, 8) }],
      hasUnmarkedOccupant: false,
    });
    await seedSession({ state: "live", worktreeRoot: root });
    const mixed = (await send("GET", `/api/queue/owner/items/${itemId}`)).json();
    assert.equal(mixed.skipReason.markedOccupants.length, 1);
    assert.equal(mixed.skipReason.hasUnmarkedOccupant, true);
  });

  test("the list names the installed queue CLI the pull command runs", async () => {
    assert.equal((await send("GET", "/api/queue/owner/items?limit=1")).json().cliPath, CLI_PATH);
  });

  test("the CLI path, the image folder and the secret scanner follow GA_ROOT, so a non-default install uses its own", () => {
    const saved = process.env.GA_ROOT;
    process.env.GA_ROOT = "/Volumes/tools/atrium";
    try {
      const options = resolveQueueRouteOptions();
      assert.equal(options.cliPath, "/Volumes/tools/atrium/scripts/atrium-queue.sh");
      assert.equal(options.imageDir, "/Volumes/tools/atrium/data/queue/images");
      assert.equal(options.scannerPath, "/Volumes/tools/atrium/scripts/lib/secret-scan.sh");
    } finally {
      if (saved === undefined) delete process.env.GA_ROOT;
      else process.env.GA_ROOT = saved;
    }
  });

  test("the held calls are checked against the claude the monitor's own PATH names", (t) => {
    const saved = process.env.PATH;
    t.after(() => { process.env.PATH = saved; });
    const binDir = path.join(fixtureRoot, "bin");
    mkdirSync(binDir);
    writeFileSync(path.join(binDir, "claude"), "#!/bin/sh\n", { mode: 0o755 });

    process.env.PATH = binDir;

    assert.equal(resolveQueueRouteOptions().hostProgramPath, path.join(binDir, "claude"));
  });

  test("an item of a marked session carries the marker with the bg id of the spawn that set it", async () => {
    const sessionId = await seedSession({ state: "exited", exitReason: "dead", resumeAwaitingRegisterAt: new Date() });
    const resumed = await seedDecision(sessionId, { status: "delivering", answerCode: "R1", answeredAt: new Date() });
    await seedResumeDelivery(resumed, 1, "abc123");
    const unacked = await seedDecision(sessionId, { status: "unacked", answerCode: "R2", answeredAt: new Date() });
    const detail = (await send("GET", `/api/queue/owner/items/${unacked}`)).json();
    assert.equal(detail.session.marker.bgId, "abc123");
    assert.equal(detail.canResend, false, "no Resend while the marker is set");
  });
});

describe("probe sessions in the item list", () => {
  test("a probe session's items are left out of the owner item list", async () => {
    const profileLabel = `.claude-probe-${randomUUID().slice(0, 8)}`;
    const id = { probe: await seedSession({ profileLabel, isProbe: true }), plain: await seedSession({ profileLabel }) };
    await seedItem(id.probe);
    const plainItemId = await seedItem(id.plain);

    const response = await send("GET", `/api/queue/owner/items?profile=${encodeURIComponent(profileLabel)}`);

    assert.deepEqual(response.json().items.map((item: { id: number }) => item.id), [Number(plainItemId)]);
  });
});

describe("recent automatic resumes", () => {
  test("lists resume rows newest first with item and account, keeping a resume whose item was delivered", async () => {
    const sessionId = await seedSession({ state: "exited", exitReason: "dead", profileLabel: ".claude-work", cwd: "/Users/owner/Desktop/git/atrium/hooks" });
    const delivered = await seedDecision(sessionId, { title: "Pick the index", status: "delivered", answerCode: "R1", answeredAt: new Date(), deliveredAt: new Date() });
    await seedResumeDelivery(delivered, 1, "bg-41", { result: "acked" });
    const pending = await seedDecision(sessionId, { title: "Pick the lock order", status: "resume_pending", answerCode: "R2", answeredAt: new Date() });
    await seedResumeDelivery(pending, 1, null, { result: "aborted", abortReason: "session_returned" });
    // the resume suite writes resume rows in parallel under the same shared lock → read a window, keep this test's rows
    const response = await send("GET", "/api/queue/owner/resumes?limit=50");
    assert.equal(response.statusCode, 200, response.body);
    const session = { profileLabel: ".claude-work", cwdTail: "atrium/hooks" };
    const ownIds = new Set([Number(pending), Number(delivered)]);
    const resumes = (response.json().resumes as Array<{ sentAt: string; item: { id: number } }>)
      .filter((resume) => ownIds.has(resume.item.id))
      .map(({ sentAt: _sentAt, ...rest }) => rest);
    assert.deepEqual(resumes, [
      { attempt: 1, result: "aborted", abortReason: "session_returned", bgId: null, item: { id: Number(pending), title: "Pick the lock order" }, session },
      { attempt: 1, result: "acked", abortReason: null, bgId: "bg-41", item: { id: Number(delivered), title: "Pick the index" }, session },
    ]);
  });

  test("socket and pull rows stay off the resume record", async () => {
    const itemId = await seedDecision(await seedSession(), { status: "unacked", answerCode: "R1", answeredAt: new Date() });
    const sentAt = new Date();
    await getPrisma().queueDelivery.create({
      data: { msgId: randomUUID(), itemId, route: "socket", attempt: 1, result: "expired", sentAt, ackDeadlineAt: new Date(sentAt.getTime() + ACK_DEADLINE_MS) },
    });
    const items = (await send("GET", "/api/queue/owner/resumes?limit=50")).json().resumes as Array<{ item: { id: number } }>;
    assert.equal(items.some((resume) => resume.item.id === Number(itemId)), false);
  });

  test("the record takes a bounded limit", async () => {
    assert.equal((await send("GET", "/api/queue/owner/resumes?limit=51")).statusCode, 400);
  });
});

describe("session list", () => {
  test("lists live, stale and item-owning exited sessions of an account, live first then by last activity, with name, state and counts", async () => {
    const profileLabel = `.claude-list-${randomUUID().slice(0, 8)}`;
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const id = {
      liveOld: await seedSession({ profileLabel, name: "queue-sessions M2", lastSeenAt: minutesAgo(30) }),
      liveNew: await seedSession({ profileLabel, cwd: "/Users/owner/Desktop/git/orchard", lastSeenAt: minutesAgo(1) }),
      stale: await seedSession({ profileLabel, state: "stale", lastSeenAt: minutesAgo(5) }),
      exitedWithItems: await seedSession({ profileLabel, state: "exited", exitReason: "ended", lastSeenAt: minutesAgo(60), resumeAwaitingRegisterAt: minutesAgo(2) }),
      replaced: await seedSession({ profileLabel, state: "exited", exitReason: "replaced", lastSeenAt: minutesAgo(70) }),
      exitedBare: await seedSession({ profileLabel, state: "exited", exitReason: "dead", lastSeenAt: minutesAgo(3) }),
    };
    await seedItem(id.liveOld, { status: "open", askedAt: minutesAgo(40) });
    await seedDecision(id.liveOld, { status: "unacked", answerCode: "R1", answeredAt: minutesAgo(35), askedAt: minutesAgo(40) });
    await seedItem(id.exitedWithItems, { status: "delivered", askedAt: minutesAgo(10) });
    await seedItem(id.replaced, { status: "open", askedAt: minutesAgo(70) });
    await seedSession({ name: "another account" });

    const response = await send("GET", `/api/queue/owner/sessions?profile=${profileLabel}`);

    assert.equal(response.statusCode, 200, response.body);
    const { sessions, hasMore } = response.json();
    assert.equal(hasMore, false);
    assert.deepEqual(
      sessions.map((row: { id: string }) => row.id),
      [id.liveNew, id.liveOld, id.stale, id.exitedWithItems, id.replaced],
      "exited without items left out; live first, then newest activity",
    );
    const [liveNew, liveOld, , exitedWithItems, replaced] = sessions;
    assert.deepEqual([liveNew.name, liveNew.isNameRegistered], ["orchard", false], "start-directory fallback");
    assert.deepEqual([liveOld.name, liveOld.isNameRegistered], ["queue-sessions M2", true]);
    assert.deepEqual(liveOld.count, { awaiting: 1, inDelivery: 1 });
    assert.deepEqual([liveOld.profileLabel, liveOld.cwdTail, liveOld.sessionIdPrefix], [profileLabel, "glass-atrium/monitor", id.liveOld.slice(0, 8)]);
    assert.equal(exitedWithItems.lastActivityAt, new Date(exitedWithItems.lastActivityAt).toISOString());
    assert.ok(new Date(exitedWithItems.lastActivityAt) > minutesAgo(11), "an item asked after the last register counts as activity");
    assert.deepEqual([exitedWithItems.state, exitedWithItems.exitReason, exitedWithItems.isSelectable], ["exited", "ended", true]);
    assert.ok(exitedWithItems.markerSetAt !== null, "the resume-marker note");
    assert.deepEqual([replaced.exitReason, replaced.isSelectable], ["replaced", false]);
  });

  test("hides probe rows and item-less rows whose transcript file is missing; the include-hidden option lists them flagged", async () => {
    const profileLabel = `.claude-hidden-${randomUUID().slice(0, 8)}`;
    const transcript = { missing: path.join(fixtureRoot, `${randomUUID()}.jsonl`), present: path.join(fixtureRoot, `${randomUUID()}.jsonl`) };
    writeFileSync(transcript.present, "{}\n");
    const id = {
      probe: await seedSession({ profileLabel, isProbe: true }),
      probeWithItem: await seedSession({ profileLabel, isProbe: true }),
      unused: await seedSession({ profileLabel, transcriptPath: transcript.missing }),
      unusedWithItem: await seedSession({ profileLabel, transcriptPath: transcript.missing }),
      started: await seedSession({ profileLabel, transcriptPath: transcript.present }),
      noPath: await seedSession({ profileLabel }),
    };
    await seedItem(id.probeWithItem);
    await seedItem(id.unusedWithItem);

    const read = async (query: string) => {
      const response = await send("GET", `/api/queue/owner/sessions?profile=${profileLabel}${query}`);
      assert.equal(response.statusCode, 200, response.body);
      return new Map((response.json().sessions as Array<{ id: string; isHidden: boolean }>).map((row) => [row.id, row.isHidden]));
    };
    const [listed, all] = [await read(""), await read("&includeHidden=true")];

    assert.deepEqual([...listed.keys()].sort(), [id.unusedWithItem, id.started, id.noPath].sort());
    assert.deepEqual(
      Object.entries(id).map(([name, sessionId]) => [name, all.get(sessionId)]),
      [["probe", true], ["probeWithItem", true], ["unused", true], ["unusedWithItem", false], ["started", false], ["noPath", false]],
    );
  });

  test("rejects an unknown query key", async () => {
    const response = await send("GET", "/api/queue/owner/sessions?state=live");
    assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"]);
  });
});

describe("a session whose process start time cannot be read", () => {
  const processStartTime = "Mon Nov  9 08:01:12 2026";

  /** One sweep pass per entry over this session alone; `false` → the start-time read fails in that pass. */
  const runPasses = async (sessionId: string, reads: boolean[]): Promise<void> => {
    for (const isReadable of reads) {
      const readStartTime = async (): Promise<string> => {
        if (!isReadable) throw new QueueEnvironmentError("ps start-time read failed", { cause: new Error("spawn /bin/ps EAGAIN") });
        return processStartTime;
      };
      await runSweepPass({ readStartTime, now: () => new Date(), cliPath: CLI_PATH, tokenDir: fixtureRoot, imageDir: fixtureRoot, scope: { sessionIds: [sessionId] } });
    }
  };
  const getFailedReads = (count: number): boolean[] => Array.from({ length: count }, () => false);
  const seedWatched = async (): Promise<{ sessionId: string; pid: number; getShownStates: () => Promise<string[]> }> => {
    const pid = 800_000 + Math.floor(Math.random() * 100_000);
    const profileLabel = `.claude-unread-${randomUUID().slice(0, 8)}`;
    const sessionId = await seedSession({ profileLabel, processStartTime, pid });
    const itemId = await seedItem(sessionId);
    const getShownStates = async (): Promise<string[]> => {
      const [listed, detail] = [await send("GET", `/api/queue/owner/sessions?profile=${profileLabel}`), await send("GET", `/api/queue/owner/items/${itemId}`)];
      return [...listed.json().sessions.map((row: { state: string }) => row.state), detail.json().session.state];
    };
    return { sessionId, pid, getShownStates };
  };

  const rows = [
    { name: "19 failed passes in a row change nothing", reads: getFailedReads(19), shown: "live" },
    { name: "the 20th failed pass in a row reads as stale", reads: getFailedReads(20), shown: "stale" },
    { name: "one readable pass clears it", reads: [...getFailedReads(20), true], shown: "live" },
    { name: "failed passes on both sides of a readable one are not in a row", reads: [...getFailedReads(19), true, ...getFailedReads(19)], shown: "live" },
  ];
  for (const row of rows) {
    test(`the session list and the item's session agree, and the stored state stays live: ${row.name}`, async (t) => {
      t.mock.method(logger, "warn", () => undefined);
      const { sessionId, getShownStates } = await seedWatched();

      await runPasses(sessionId, row.reads);

      const stored = await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId }, select: { state: true } });
      assert.deepEqual([await getShownStates(), stored.state], [[row.shown, row.shown], "live"], row.name);
    });
  }

  test("a session the owner views report stale still has its own wait accepted and stays a live peer", async (t) => {
    t.mock.method(logger, "warn", () => undefined);
    const { sessionId, pid } = await seedWatched();
    const caller = await seedSession();
    await runPasses(sessionId, getFailedReads(20));

    const wait = await send("POST", "/api/queue/pending", { sessionId, wait: true, pid }, { headers: {} });
    const peers = await send("POST", "/api/queue/peers", { sessionId: caller }, { headers: {} });

    const peer = peers.json().peers.find((row: { sessionIdPrefix: string }) => row.sessionIdPrefix === sessionId.slice(0, 8));
    assert.equal(wait.statusCode, 200, wait.body);
    assert.equal(peer?.state, "live", peers.body);
  });

  test("a session that ends after its failed passes reads as ended, not stale", async (t) => {
    t.mock.method(logger, "warn", () => undefined);
    const { sessionId, getShownStates } = await seedWatched();
    await runPasses(sessionId, getFailedReads(20));

    await getPrisma().queueSession.update({ where: { sessionId }, data: { state: "exited", exitReason: "ended" } });

    assert.deepEqual(await getShownStates(), ["exited", "exited"]);
  });
});

describe("owner message send", () => {
  const getMessages = (sessionIds: string[]) =>
    getPrisma().queueItem.findMany({ where: { sessionId: { in: sessionIds }, kind: "message" }, orderBy: { id: "asc" } });

  test("one send puts one answered message item per target, stamped with the send route and the page-origin signal", async () => {
    const targets = [await seedSession(), await seedSession({ state: "exited", exitReason: "ended" }), await seedSession({ state: "stale" })];
    const firstLine = "Rebase onto main before the review " + "x".repeat(200);
    const text = `\n   \n  ${firstLine}  \nthen rerun the suite.`;
    const rows = [
      { name: "fetch metadata", headers: SAME_ORIGIN as Record<string, string>, signal: "fetch_metadata" },
      { name: "Origin only", headers: { origin: `http://localhost:${PORT}` }, signal: "origin" },
    ];
    for (const row of rows) {
      const before = (await getMessages(targets)).length;
      const response = await send("POST", "/api/queue/owner/messages/send", { sessionIds: targets, text }, { headers: row.headers });
      assert.equal(response.statusCode, 201, `${row.name}: ${response.body}`);
      const created = (await getMessages(targets)).slice(before);
      assert.deepEqual(created.map((item) => item.sessionId).sort(), [...targets].sort(), row.name);
      assert.deepEqual(response.json().items.map((item: { id: number }) => item.id).sort(), created.map((item) => Number(item.id)).sort(), row.name);
      for (const item of created) {
        assert.deepEqual(
          [item.status, item.answerRoute, item.answerSignal, item.body, item.title, item.answeredAt !== null],
          ["answered", "message", row.signal, text, firstLine.trim().slice(0, 200), true],
          row.name,
        );
      }
    }
  });

  test("the copies of one send share one send id that no other send carries, returned by the send and the item view", async () => {
    const targets = [await seedSession(), await seedSession()];
    const sends = [];
    for (const text of ["Rebase onto main.", "Rebase onto main."]) {
      sends.push((await send("POST", "/api/queue/owner/messages/send", { sessionIds: targets, text })).json());
    }

    const views = await Promise.all(sends.flatMap((sent) => sent.items.map(async (item: { id: number }) => (await send("GET", `/api/queue/owner/items/${item.id}`)).json())));

    const [first, second] = sends.map((sent) => sent.sendId);
    assert.match(String(first), /^[0-9a-f-]{36}$/);
    assert.notEqual(first, second, "an equal text sent again is another send");
    assert.deepEqual(views.map((view) => view.sendId), [first, first, second, second]);
  });

  test("an item no send created carries no send id", async () => {
    const detail = (await send("GET", `/api/queue/owner/items/${await seedItem(await seedSession())}`)).json();

    assert.equal(detail.sendId, null);
  });

  test("a send outside the body rules is refused and creates nothing", async () => {
    const target = await seedSession();
    const tooMany = [target, ...Array.from({ length: 20 }, () => randomUUID())];
    const rows = [
      { name: "no target", body: { sessionIds: [], text: "Rebase onto main." } },
      { name: "21 targets", body: { sessionIds: tooMany, text: "Rebase onto main." } },
      { name: "a repeated id", body: { sessionIds: [target, target], text: "Rebase onto main." } },
      { name: "one id repeated in another letter case", body: { sessionIds: [target, target.toUpperCase()], text: "Rebase onto main." } },
      { name: "blank text", body: { sessionIds: [target], text: " \n " } },
      { name: "text past 20000 characters", body: { sessionIds: [target], text: "t".repeat(20_001) } },
      { name: "an unknown key", body: { sessionIds: [target], text: "Rebase onto main.", isApprovalClass: true } },
      { name: "a send key that is no uuid", body: { sessionIds: [target], text: "Rebase onto main.", sendKey: "order-1" } },
    ];
    for (const row of rows) {
      const response = await send("POST", "/api/queue/owner/messages/send", row.body);
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], row.name);
    }
    assert.equal((await getMessages([target])).length, 0);
  });

  test("one unknown, replaced or probe target refuses the whole send", async () => {
    const live = await seedSession();
    const replaced = await seedSession({ state: "exited", exitReason: "replaced" });
    const probe = await seedSession({ isProbe: true });
    const rows = [
      { name: "an unknown session id", sessionIds: [live, randomUUID()], status: 404, error: "unknown_session" },
      { name: "a replaced session", sessionIds: [live, replaced], status: 409, error: "session_replaced" },
      { name: "a probe session", sessionIds: [live, probe], status: 409, error: "session_probe" },
    ];
    for (const row of rows) {
      const response = await send("POST", "/api/queue/owner/messages/send", { sessionIds: row.sessionIds, text: "Rebase onto main." });
      assert.deepEqual([response.statusCode, response.json().error], [row.status, row.error], row.name);
    }
    assert.equal((await getMessages([live, replaced, probe])).length, 0);
  });

  test("a send without the monitor page's origin is refused and creates nothing", async () => {
    const target = await seedSession();
    const refused: Array<Record<string, string>> = [{}, { "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }];
    for (const headers of refused) {
      const response = await send("POST", "/api/queue/owner/messages/send", { sessionIds: [target], text: "Rebase onto main." }, { headers });
      assert.equal(response.statusCode, 403, JSON.stringify(headers));
    }
    assert.equal((await getMessages([target])).length, 0);
  });

  test("a sent message reaches its session through pending, get and ack, and no other session can read it", async () => {
    const target = await seedSession();
    const other = await seedSession();
    const sent = await send("POST", "/api/queue/owner/messages/send", { sessionIds: [target], text: "Rebase onto main." });
    const [item] = sent.json().items;

    const pending = await send("POST", "/api/queue/pending", { sessionId: target }, { headers: {} });
    const [claim] = pending.json().items;
    const fetched = await send("GET", `/api/queue/items/${item.id}?sessionId=${target}`, undefined, { headers: {} });
    const foreign = await send("GET", `/api/queue/items/${item.id}?sessionId=${other}`, undefined, { headers: {} });
    const ack = await send("POST", `/api/queue/items/${item.id}/ack`, { sessionId: target, msgId: claim.id.msg }, { headers: {} });

    assert.equal(claim.id.item, item.id);
    assert.deepEqual([fetched.statusCode, fetched.json().kind, fetched.json().body], [200, "message", "Rebase onto main."]);
    assert.equal(foreign.statusCode, 404);
    assert.deepEqual(ack.json(), { result: "first" });
    assert.equal((await getItemRow(BigInt(item.id))).status, "delivered");
  });

  // a send cut off after it landed is sent again with its key → the first order stands alone
  describe("send key", () => {
    const sendOrder = (body: object) => send("POST", "/api/queue/owner/messages/send", body);

    // Rows as an upload leaves them; a send claims rows only, never reads a file
    async function seedImages(count: number): Promise<string[]> {
      const ids = Array.from({ length: count }, () => randomUUID());
      trackedImageIds.push(...ids);
      await getPrisma().queueImage.createMany({ data: ids.map((id) => ({ id, name: "shot.png", type: "png", bytes: 1024, width: 3, height: 2 })) });
      return ids;
    }

    async function getSendAuditChanges(itemIds: number[], count: number): Promise<unknown[]> {
      const rows = await getLandedAuditRows({ actionKind: "queue-message.send", payload: { path: ["change", "itemIds"], equals: itemIds } }, count);
      return rows.map((row) => (row.payload as { change: unknown }).change);
    }

    test("a repeat with the same key, text, recipients and images answers with the first order and creates nothing", async () => {
      const targets = [await seedSession(), await seedSession()];
      const attachmentIds = await seedImages(2);
      const sendKey = randomUUID();
      const first = await sendOrder({ sessionIds: targets, text: "Rebase onto main.", attachmentIds, sendKey });
      const rows = [
        { name: "the same body", sessionIds: targets, attachmentIds },
        { name: "the recipients in another order and letter case", sessionIds: [targets[1]!.toUpperCase(), targets[0]!], attachmentIds },
        { name: "the image ids in another letter case", sessionIds: targets, attachmentIds: attachmentIds.map((id) => id.toUpperCase()) },
      ];
      for (const row of rows) {
        const again = await sendOrder({ sessionIds: row.sessionIds, text: "Rebase onto main.", attachmentIds: row.attachmentIds, sendKey });
        assert.deepEqual([again.statusCode, again.json()], [201, first.json()], row.name);
      }
      assert.equal(first.statusCode, 201, first.body);
      assert.equal((await getMessages(targets)).length, 2);
    });

    test("the audit row of a repeat names the first order's items and says the request created nothing", async () => {
      const audited = await buildApp(true);
      const body = { sessionIds: [await seedSession()], text: "Rebase onto main.", sendKey: randomUUID() };
      const post = () => audited.inject({ method: "POST", url: "/api/queue/owner/messages/send", headers: { host: HOST, ...SAME_ORIGIN }, payload: body });
      try {
        const first = await post();
        await post();
        const itemIds = (first.json().items as Array<{ id: number }>).map((item) => item.id);

        const changes = await getSendAuditChanges(itemIds, 2);

        const getSorted = (list: unknown[]) => list.map((change) => JSON.stringify(change)).sort();
        assert.deepEqual(getSorted(changes), getSorted([{ itemIds, isCreated: true }, { itemIds, isCreated: false }]));
      } finally {
        await audited.close();
      }
    });

    test("two sends with one key at the same moment create one order and get the same answer", async () => {
      const targets = [await seedSession(), await seedSession()];
      const body = { sessionIds: targets, text: "Rebase onto main.", sendKey: randomUUID() };

      const answers = await Promise.all([sendOrder(body), sendOrder(body)]);

      assert.deepEqual(answers.map((answer) => answer.statusCode), [201, 201]);
      assert.deepEqual(answers[1]!.json(), answers[0]!.json());
      assert.equal((await getMessages(targets)).length, 2);
    });

    test("two sends with one key to different sessions at the same moment create one order and refuse the other", async () => {
      const [harbor, meadow] = [await seedSession(), await seedSession()];
      const sendKey = randomUUID();

      const answers = await Promise.all([
        sendOrder({ sessionIds: [harbor], text: "Rebase onto main.", sendKey }),
        sendOrder({ sessionIds: [meadow], text: "Rebase onto main.", sendKey }),
      ]);

      assert.deepEqual(answers.map((answer) => answer.statusCode).sort(), [201, 409]);
      assert.equal((await getMessages([harbor, meadow])).length, 1);
    });

    test("a different key is another order", async () => {
      const target = await seedSession();
      const sends = [];
      for (const sendKey of [randomUUID(), randomUUID()]) sends.push((await sendOrder({ sessionIds: [target], text: "Rebase onto main.", sendKey })).json());

      assert.notEqual(sends[0].sendId, sends[1].sendId);
      assert.equal((await getMessages([target])).length, 2);
    });

    test("a repeat with the same key but another text, recipient set or image list is refused without its text and creates nothing", async () => {
      const [harbor, meadow] = [await seedSession(), await seedSession()];
      const [lighthouse, pier, dune] = await seedImages(3);
      const sendKey = randomUUID();
      const sent = await sendOrder({ sessionIds: [harbor], text: "Rebase onto main.", attachmentIds: [lighthouse, pier], sendKey });
      assert.equal(sent.statusCode, 201, sent.body);
      const otherText = `Ship lumen ${randomUUID()}`;
      const rows = [
        { name: "another text", sessionIds: [harbor], text: otherText, attachmentIds: [lighthouse, pier] },
        { name: "an added recipient", sessionIds: [harbor, meadow], text: "Rebase onto main.", attachmentIds: [lighthouse, pier] },
        { name: "another recipient", sessionIds: [meadow], text: "Rebase onto main.", attachmentIds: [lighthouse, pier] },
        { name: "another image", sessionIds: [harbor], text: "Rebase onto main.", attachmentIds: [lighthouse, dune] },
        { name: "the images in another order", sessionIds: [harbor], text: "Rebase onto main.", attachmentIds: [pier, lighthouse] },
        { name: "no image", sessionIds: [harbor], text: "Rebase onto main.", attachmentIds: [] },
      ];
      for (const row of rows) {
        const response = await sendOrder({ sessionIds: row.sessionIds, text: row.text, attachmentIds: row.attachmentIds, sendKey });
        assert.deepEqual([response.statusCode, response.json().error, response.body.includes(otherText)], [409, "send_key_reused", false], row.name);
      }
      assert.equal((await getMessages([harbor, meadow])).length, 1);
    });

    test("a repeat with the same key matches the stored order inside the replay window and is refused after it", async () => {
      const rows = [
        { name: "sent 23 hours before the repeat", hoursAgo: 23, expected: { statusCode: 201, error: undefined, copies: 1 } },
        { name: "sent 25 hours before the repeat", hoursAgo: 25, expected: { statusCode: 409, error: "send_key_expired", copies: 1 } },
      ];
      for (const row of rows) {
        const target = await seedSession();
        const body = { sessionIds: [target], text: `Rebase onto main ${randomUUID()}.`, sendKey: randomUUID() };
        const first = await sendOrder(body);
        assert.equal(first.statusCode, 201, first.body);
        await getPrisma().$executeRaw`
          UPDATE monitor.queue_items SET asked_at = asked_at - make_interval(hours => ${row.hoursAgo}) WHERE send_key = ${body.sendKey}::uuid
        `;

        const repeat = await sendOrder(body);

        assert.deepEqual(
          { statusCode: repeat.statusCode, error: repeat.json().error, copies: (await getMessages([target])).length },
          row.expected,
          row.name,
        );
        assert.equal(repeat.body.includes(body.text), false, `${row.name}: the stored text is never echoed`);
        if (row.expected.statusCode === 201) assert.equal(repeat.json().sendId, first.json().sendId, row.name);
      }
    });

    test("a keyed repeat whose insert breaks another unique index answers that failure, never the stored order", async () => {
      const target = await seedSession();
      const body = { sessionIds: [target], text: "Rebase onto main.", sendKey: randomUUID() };
      const first = await sendOrder(body);
      assert.equal(first.statusCode, 201, first.body);
      const headId = BigInt(first.json().items[0].id);

      // the item id sequence rewound onto the head row → the repeat's insert breaks the primary key, not the send key
      const repeat = await withQueueRowsExclusive(async () => {
        await getPrisma().$executeRaw`SELECT setval(pg_get_serial_sequence('monitor.queue_items', 'id'), ${headId}, false)`;
        try {
          return await sendOrder(body);
        } finally {
          await getPrisma().$executeRaw`SELECT setval(pg_get_serial_sequence('monitor.queue_items', 'id'), (SELECT max(id) FROM monitor.queue_items))`;
        }
      });

      assert.deepEqual([repeat.statusCode, repeat.json().error, String(repeat.json().reason).includes("queue_items_pkey")], [400, "invalid_input", true], repeat.body);
      assert.equal((await getMessages([target])).length, 1);
    });
  });
});

describe("order history", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const getOrders = (query: string) => send("GET", `/api/queue/owner/orders?${query}`);

  function seedMessage(sessionId: string, answeredAt: Date, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
    return seedItem(sessionId, {
      kind: "message",
      title: "Rebase onto main.",
      body: "Rebase onto main.",
      status: "delivered",
      answeredAt,
      answerRoute: "message",
      answerSignal: "fetch_metadata",
      ...overrides,
    });
  }

  function seedReply(sessionId: string, answeredAt: Date, status: Prisma.QueueItemUncheckedCreateInput["status"]): Promise<bigint> {
    return seedItem(sessionId, { status, answerText: "Ship it after the rebase.", answeredAt, answerRoute: "reply", answerSignal: "fetch_metadata" });
  }

  test("lists the owner's orders and replied reports in every status, newest first, and nothing else", async () => {
    const [mine, other] = [await seedSession(), await seedSession()];
    const ids = {
      deliveredMessage: await seedMessage(mine, minutesAgo(50), { sendId: randomUUID() }),
      withdrawnReply: await seedReply(mine, minutesAgo(40), "withdrawn"),
      unackedMessage: await seedMessage(mine, minutesAgo(30), { status: "unacked", sendId: randomUUID() }),
      deliveredReply: await seedReply(mine, minutesAgo(20), "delivered"),
    };
    await seedItem(mine, { status: "open" });
    await seedItem(mine, { status: "seen" });
    await seedDecision(mine, { status: "delivered", answerCode: "R1", answeredAt: minutesAgo(10), answerRoute: "answer", answerSignal: "fetch_metadata" });
    await seedMessage(other, minutesAgo(5), { sendId: randomUUID() });

    const response = await getOrders(`sessionIds=${mine}`);

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(
      response.json().items.map((item: { id: number }) => item.id),
      [ids.deliveredReply, ids.unackedMessage, ids.withdrawnReply, ids.deliveredMessage].map(Number),
    );
    assert.equal(response.json().items[0].session.id, mine, "in the owner item view");
  });

  test("an order to several sessions comes whole, every recipient included, when one recipient is asked for", async () => {
    const targets = [await seedSession(), await seedSession(), await seedSession()];
    const sent = (await send("POST", "/api/queue/owner/messages/send", { sessionIds: targets, text: "Rebase onto main." })).json();

    const listed = (await getOrders(`sessionIds=${targets[1]}`)).json().items as Array<{ sendId: string; session: { id: string } }>;

    assert.deepEqual(listed.map((item) => item.sendId), [sent.sendId, sent.sendId, sent.sendId]);
    assert.deepEqual(listed.map((item) => item.session.id).sort(), [...targets].sort());
  });

  test("paging by cursor returns every order once, newest first, with all its copies on one page", async () => {
    const [left, right] = [await seedSession(), await seedSession()];
    const orders: bigint[][] = [];
    for (const [index, minutes] of [60, 50, 40, 30, 20].entries()) {
      const answeredAt = minutesAgo(minutes);
      // the second order predates send ids → its copies fold by their equal time and text
      const fields = index === 1 ? { body: "Run the bats suite again." } : { sendId: randomUUID() };
      orders.unshift([await seedMessage(left, answeredAt, fields), await seedMessage(right, answeredAt, fields)]);
    }
    orders.splice(2, 0, [await seedReply(left, minutesAgo(35), "answered")]);

    const pages: number[][] = [];
    let query = `sessionIds=${left},${right}&limit=2`;
    for (let round = 0; round < 10; round += 1) {
      const page = (await getOrders(query)).json() as { items: Array<{ id: number }>; nextCursor: string | null };
      pages.push(page.items.map((item) => item.id));
      if (page.nextCursor === null) break;
      query = `sessionIds=${left},${right}&limit=2&before=${encodeURIComponent(page.nextCursor)}`;
    }

    const expected = orders.map((copies) => copies.map(Number));
    assert.deepEqual(pages, [[...expected[0]!, ...expected[1]!], [...expected[2]!, ...expected[3]!], [...expected[4]!, ...expected[5]!]]);
  });

  test("leaves out the orders, replied reports and relays of a session that registered again as a probe", async () => {
    const [kept, probe] = [await seedSession(), await seedSession()];
    const sendId = randomUUID();
    const keptCopy = await seedMessage(kept, minutesAgo(30), { sendId });
    await seedMessage(probe, minutesAgo(30), { sendId });
    await seedReply(probe, minutesAgo(20), "delivered");
    const relay = { kind: "relay" as const, fromSessionId: kept, relayHop: 0, sendId: randomUUID(), status: "answered" as const };
    await seedItem(probe, relay);
    await getPrisma().queueSession.update({ where: { sessionId: probe }, data: { isProbe: true } });

    const orders = await getOrders(`sessionIds=${kept},${probe}`);
    const relays = await getOrders(`kind=relay&sessionIds=${kept},${probe}`);

    assert.deepEqual(orders.json().items.map((item: { id: number }) => item.id), [Number(keptCopy)], "order thread");
    assert.deepEqual(relays.json().items, [], "relay thread");
  });

  test("refuses a malformed session list, limit or cursor", async () => {
    const rows = [
      { name: "a session id that is no uuid", query: "sessionIds=not-a-uuid" },
      { name: "an empty session id in the list", query: `sessionIds=${randomUUID()},` },
      { name: "a limit past the page cap", query: "limit=101" },
      { name: "a cursor of another shape", query: "before=12" },
      { name: "an unknown key", query: "status=delivered" },
      { name: "an item kind with no history", query: "kind=decision" },
      { name: "a profile filter on the order thread", query: "profile=default" },
      { name: "a profile filter on the relay thread", query: "kind=relay&profile=default" },
    ];
    for (const row of rows) {
      const response = await getOrders(row.query);
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], row.name);
    }
  });
});

describe("relay history", () => {
  const text = "Rebased feature/queue-mcp onto main; the relay suite is green.";
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const getHistory = (query: string) => send("GET", `/api/queue/owner/orders?kind=relay&${query}`);
  const getOrders = (query: string) => send("GET", `/api/queue/owner/orders?${query}`);
  // refusal rows placed in the past fall before suiteStart → removed here by id
  const placedRefusalIds: bigint[] = [];

  after(async () => {
    await getPrisma().auditLog.deleteMany({ where: { id: { in: placedRefusalIds } } });
  });

  // a seeded sender's facts as an entry carries them (seedSession's profile and cwd)
  const getSenderFacts = (sessionId: string, selfDeclaredName: string | null) => ({ sessionIdPrefix: sessionId.slice(0, 8), profileLabel: "default", selfDeclaredName, cwdTail: "glass-atrium/monitor" });
  // the keys the page compares (name-key.ts → getNameKey) of a session's drawn name, start-directory name and id prefix
  const getKey = (sessionId: string, name: string | null, directory: string) => ({ name: name === null ? null : getNameKey(name), directory: getNameKey(directory), idPrefix: getNameKey(sessionId.slice(0, 8)) });

  function seedRelay(from: string, to: string, askedAt: Date, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
    return seedItem(to, {
      kind: "relay", fromSessionId: from, relayHop: 0, sendId: randomUUID(), title: "Rebased feature/queue-mcp onto main", body: text,
      status: "delivered", askedAt, deliveredAt: askedAt, relayFetchedAt: askedAt, ...overrides,
    });
  }

  // The relay route writes the refusal record, then the row is placed at the given time
  async function seedRefusal(sender: string, recipients: string[], eventTs: Date): Promise<string> {
    const response = await send("POST", "/api/queue/relay", { sessionId: sender, recipients: recipients.map((id) => id.slice(0, 8)), text }, { headers: {} });
    assert.match(response.json().error, /^relay_/, response.body);
    const row = await getPrisma().auditLog.findFirstOrThrow({
      where: { targetTable: "queue-relay", resultCode: "blocked", payload: { path: ["change", "senderId"], equals: sender } },
      orderBy: { id: "desc" },
    });
    await getPrisma().auditLog.update({ where: { id: row.id }, data: { eventTs } });
    placedRefusalIds.push(row.id);
    return eventTs.toISOString();
  }

  test("lists every relay in every state with either end in the filter, newest send first, each send whole, and leaves them out of the orders thread", async () => {
    const [sender, left, right, stranger] = [await seedSession(), await seedSession(), await seedSession(), await seedSession()];
    const sendId = randomUUID();
    const ids = {
      toBoth: [await seedRelay(sender, left, minutesAgo(40), { sendId }), await seedRelay(sender, right, minutesAgo(40), { sendId })],
      lapsedToSender: await seedRelay(right, sender, minutesAgo(30), { status: "withdrawn", deliveredAt: null, relayFetchedAt: null, relayClosedAt: minutesAgo(1) }),
      unackedFetched: await seedRelay(sender, right, minutesAgo(25), { status: "unacked", deliveredAt: null }),
      onItsWay: await seedRelay(sender, left, minutesAgo(20), { status: "answered", deliveredAt: null, relayFetchedAt: null }),
    };
    await seedRelay(stranger, left, minutesAgo(10));

    const history = await getHistory(`sessionIds=${sender}`);
    const orders = await getOrders(`sessionIds=${sender},${left},${right}`);

    assert.equal(history.statusCode, 200, history.body);
    assert.deepEqual(history.json().items.map((item: { id: number }) => item.id), [ids.onItsWay, ids.unackedFetched, ids.lapsedToSender, ...ids.toBoth].map(Number));
    assert.deepEqual(orders.json().items, [], "a relay is no order");
  });

  test("an entry carries hop, parent, sender, fetch, redaction and lapse facts; an owner order carries none", async () => {
    const [sender, recipient] = [await seedSession({ name: "relay sender" }), await seedSession({ name: "parent sender" })];
    const parentSentAt = minutesAgo(30);
    const parentId = await seedRelay(recipient, sender, parentSentAt);
    const childId = await seedRelay(sender, recipient, minutesAgo(20), { relayHop: 1, relayParentId: parentId });
    const lapsedAt = minutesAgo(1);
    const lapsedId = await seedRelay(sender, recipient, minutesAgo(10), { status: "withdrawn", deliveredAt: null, relayFetchedAt: null, relayClosedAt: lapsedAt });
    assert.equal((await send("POST", `/api/queue/owner/items/${childId}/redact`)).statusCode, 200);
    const redacted = await getItemRow(childId);
    await send("POST", "/api/queue/owner/messages/send", { sessionIds: [recipient], text: "Rebase onto main." });

    const items = (await getHistory(`sessionIds=${sender}`)).json().items as Array<{ id: number; relay: unknown }>;
    const order = (await getOrders(`sessionIds=${recipient}`)).json().items[0];

    assert.deepEqual(items.find((item) => item.id === Number(childId))?.relay, {
      hop: 1,
      parent: { id: Number(parentId), sender: { ...getSenderFacts(recipient, "parent sender"), key: getKey(recipient, "parent sender", "monitor") }, sentAt: parentSentAt.toISOString() },
      sender: { ...getSenderFacts(sender, "relay sender"), key: getKey(sender, "relay sender", "monitor") },
      fetchedAt: redacted.relayFetchedAt?.toISOString(),
      redaction: { at: redacted.relayRedactedAt?.toISOString(), length: text.length },
      lapsedAt: null,
    });
    assert.deepEqual(items.find((item) => item.id === Number(lapsedId))?.relay, {
      hop: 0, parent: null, sender: { ...getSenderFacts(sender, "relay sender"), key: getKey(sender, "relay sender", "monitor") },
      fetchedAt: null, redaction: null, lapsedAt: lapsedAt.toISOString(),
    });
    assert.equal(order.relay, null);
  });

  // the page compares names by these keys alone → a copy with an invisible character or a look-alike letter keys as the name it copies
  test("an entry's sender and session and their session-list rows carry the key of each text the page compares, the name kept as written", async () => {
    const copied = "har\u200bb\u043er";
    const profileLabel = `.claude-key-${randomUUID().slice(0, 8)}`;
    const [named, nameless] = [await seedSession({ profileLabel, name: copied, cwd: "/Users/owner/Desktop/git/meadow" }), await seedSession({ profileLabel })];
    const ids = { fromNamed: await seedRelay(named, nameless, minutesAgo(6)), fromNameless: await seedRelay(nameless, named, minutesAgo(5)) };

    const entries = (await getHistory(`sessionIds=${named}`)).json().items as Array<{ id: number; session: { key: unknown }; relay: { sender: { selfDeclaredName: string | null; key: unknown } } }>;
    const rows = (await send("GET", `/api/queue/owner/sessions?profile=${encodeURIComponent(profileLabel)}`)).json().sessions as Array<{ id: string; key: unknown }>;

    const [fromNamed, fromNameless] = [ids.fromNamed, ids.fromNameless].map((id) => entries.find((entry) => entry.id === Number(id)));
    const key = { named: getKey(named, "harbor", "meadow"), nameless: getKey(nameless, "monitor", "monitor") };
    assert.deepEqual(
      {
        named: [fromNamed?.relay.sender.key, fromNameless?.session.key, rows.find((row) => row.id === named)?.key, fromNamed?.relay.sender.selfDeclaredName],
        nameless: [fromNameless?.relay.sender.key, fromNamed?.session.key, rows.find((row) => row.id === nameless)?.key],
      },
      { named: [key.named, key.named, key.named, copied], nameless: [{ ...key.nameless, name: null }, key.nameless, key.nameless] },
    );
  });

  test("an entry names its recipient by the 8-character id prefix beside its sender's", async () => {
    const [sender, recipient] = [await seedSession(), await seedSession()];
    const relayId = await seedRelay(sender, recipient, minutesAgo(5));

    const entry = (await getHistory(`sessionIds=${recipient}`)).json().items.find((item: { id: number }) => item.id === Number(relayId));

    assert.deepEqual([entry.session.sessionIdPrefix, entry.relay.sender.sessionIdPrefix], [recipient.slice(0, 8), sender.slice(0, 8)]);
  });

  test("a relay carries no deviation and no Resend in any state, and Resend refuses it", async () => {
    const [sender, recipient] = [await seedSession(), await seedSession()];
    const states = ["answered", "delivering", "unacked", "held", "expired", "delivered", "withdrawn"] as const;
    for (const status of states) {
      const relayId = await seedRelay(sender, recipient, minutesAgo(5), { status, deliveredAt: status === "delivered" ? minutesAgo(4) : null, relayClosedAt: status === "withdrawn" ? minutesAgo(1) : null });
      const view = (await send("GET", `/api/queue/owner/items/${relayId}`)).json();
      const before = await getItemRow(relayId);

      const resend = await send("POST", `/api/queue/owner/items/${relayId}/resend`);

      assert.deepEqual([view.deviation, view.canResend, resend.statusCode], [null, false, 409], status);
      assert.deepEqual(await getItemRow(relayId), before, status);
    }
  });

  test("each page carries the refusal records of its own time span, either end in the filter, once across pages, with no text", async () => {
    const [sender, recipient, stranger] = [await seedSession(), await seedSession(), await seedSession()];
    await seedRelay(sender, recipient, minutesAgo(50));
    const olderRefusal = await seedRefusal(sender, [sender], minutesAgo(45));
    await seedRelay(recipient, sender, minutesAgo(40));
    const middleRefusal = await seedRefusal(sender, [sender], minutesAgo(35));
    await seedRelay(sender, recipient, minutesAgo(30));
    // the filtered session as a resolved recipient, beside a prefix no session has
    const newestRefusal = await seedRefusal(recipient, [sender, randomUUID()], minutesAgo(25));
    await seedRefusal(stranger, [stranger], minutesAgo(36));

    const pages: Array<Array<{ at: string; reason: string; senderIdPrefix: string; recipientIdPrefixes: string[]; unresolvedCount: number | null }>> = [];
    let query = `sessionIds=${sender}&limit=1`;
    for (let round = 0; round < 10; round += 1) {
      const page = (await getHistory(query)).json() as { refusals: (typeof pages)[number]; nextCursor: string | null };
      pages.push(page.refusals);
      if (page.nextCursor === null) break;
      query = `sessionIds=${sender}&limit=1&before=${encodeURIComponent(page.nextCursor)}`;
    }

    const selfRefusal = (at: string) => ({ at, reason: "self", senderIdPrefix: sender.slice(0, 8), recipientIdPrefixes: [sender.slice(0, 8)], unresolvedCount: null });
    const unresolvedRefusal = { at: newestRefusal, reason: "recipient", senderIdPrefix: recipient.slice(0, 8), recipientIdPrefixes: [sender.slice(0, 8)], unresolvedCount: 1 };
    assert.deepEqual(pages, [[unresolvedRefusal], [selfRefusal(middleRefusal)], [selfRefusal(olderRefusal)]]);
  });

  test("a page limited to one session lists its refusals whatever letter case its id was sent, stored or asked for in", async () => {
    const sender = await seedSession();
    const spellings = [sender, sender.toUpperCase()];
    // no recipient resolves → the sender alone ties each record to the session
    const nobody = randomUUID();
    // a stored record may hold its sender's id in another letter case
    await seedRefusal(sender, [nobody], minutesAgo(30));
    await getPrisma().$executeRaw`
      UPDATE monitor.audit_log SET payload = jsonb_set(payload, '{change,senderId}', to_jsonb(${sender.toUpperCase()}::text))
      WHERE id = ${placedRefusalIds.at(-1)}`;
    for (const sessionId of spellings) await send("POST", "/api/queue/relay", { sessionId, recipients: [nobody.slice(0, 8)], text }, { headers: {} });

    const pages = await Promise.all(spellings.map((id) => getHistory(`sessionIds=${id}`)));

    const listed = pages.map((page) => (page.json() as { refusals: Array<{ reason: string; senderIdPrefix: string }> }).refusals.map((refusal) => [refusal.reason, refusal.senderIdPrefix]));
    const refusal = ["recipient", sender.slice(0, 8)];
    assert.deepEqual(listed, [[refusal, refusal, refusal], [refusal, refusal, refusal]]);
  });

  test("a page's refusal records stop at the cap, newest kept, and say they were cut", async () => {
    // spread over senders that each stay under the per-sender refusal bound
    const senders = await Promise.all(Array.from({ length: 6 }, () => seedSession()));
    await seedRelay(await seedSession(), senders[0] ?? "", minutesAgo(10));
    const cap = 100;
    for (let index = 0; index <= cap; index += 1) {
      const sender = senders[index % senders.length] ?? "";
      await send("POST", "/api/queue/relay", { sessionId: sender, recipients: [sender.slice(0, 8)], text }, { headers: {} });
    }
    const stored = await getPrisma().auditLog.findMany({
      where: { targetTable: "queue-relay", OR: senders.map((sender) => ({ payload: { path: ["change", "senderId"], equals: sender } })) },
      orderBy: [{ eventTs: "desc" }, { id: "desc" }],
    });

    const page = (await getHistory(`sessionIds=${senders.join(",")}`)).json() as { refusals: Array<{ at: string }>; isRefusalListCut: boolean };

    assert.equal(stored.length, cap + 1);
    assert.deepEqual(page.refusals.map((refusal) => refusal.at), stored.slice(0, cap).map((row) => row.eventTs.toISOString()));
    assert.equal(page.isRefusalListCut, true);
  });
});

describe("done items", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const getDone = (query: string) => send("GET", `/api/queue/owner/orders?kind=item&${query}`);
  const getIdTimes = (response: LightMyRequestResponse) =>
    (response.json().items as Array<{ id: number; closedAt: string | null }>).map((item) => [item.id, item.closedAt]);

  test("lists decisions and reports no longer open, newest close time first, with no order and no probe session's item", async () => {
    const [mine, probe] = [await seedSession(), await seedSession({ isProbe: true })];
    const answeredAt = { decision: minutesAgo(10), reply: minutesAgo(20) };
    const closedAt = { withdrawn: minutesAgo(30), seen: minutesAgo(40) };
    const ids = {
      answeredDecision: await seedDecision(mine, { status: "answered", answerCode: "R1", answeredAt: answeredAt.decision, answerRoute: "answer", answerSignal: "fetch_metadata" }),
      repliedReport: await seedItem(mine, { status: "delivered", answerText: "Ship it after the rebase.", answeredAt: answeredAt.reply, answerRoute: "reply", answerSignal: "fetch_metadata" }),
      withdrawnDecision: await seedDecision(mine, { status: "withdrawn", closedAt: closedAt.withdrawn }),
      seenReport: await seedItem(mine, { status: "seen", closedAt: closedAt.seen }),
    };
    await seedItem(mine);
    await seedItem(mine, { kind: "message", title: "Rebase onto main.", body: "Rebase onto main.", status: "delivered", answeredAt: minutesAgo(5), answerRoute: "message", answerSignal: "fetch_metadata" });
    await seedItem(probe, { status: "seen", closedAt: minutesAgo(5) });

    const response = await getDone(`sessionIds=${mine},${probe}`);

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(getIdTimes(response), [
      [Number(ids.answeredDecision), answeredAt.decision.toISOString()],
      [Number(ids.repliedReport), answeredAt.reply.toISOString()],
      [Number(ids.withdrawnDecision), closedAt.withdrawn.toISOString()],
      [Number(ids.seenReport), closedAt.seen.toISOString()],
    ]);
  });

  test("the profile filter keeps only the items of that account's sessions", async () => {
    const suffix = randomUUID().slice(0, 8);
    const [work, personal] = [await seedSession({ profileLabel: `.claude-work-${suffix}` }), await seedSession({ profileLabel: `.claude-personal-${suffix}` })];
    const workItemId = await seedItem(work, { status: "seen" });
    await seedItem(personal, { status: "seen" });

    const response = await getDone(`profile=${encodeURIComponent(`.claude-work-${suffix}`)}`);

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().items.map((item: { id: number }) => item.id), [Number(workItemId)]);
  });

  test("paging by cursor returns every item once, newest close time first, an equal time broken by the higher id", async () => {
    const sessionId = await seedSession();
    const tie = minutesAgo(40);
    const seeded: Array<{ id: bigint; closedAt: Date }> = [];
    for (const closedAt of [minutesAgo(50), tie, tie, minutesAgo(30), minutesAgo(20)]) {
      seeded.push({ id: await seedItem(sessionId, { status: "seen", closedAt }), closedAt });
    }

    const pages: number[][] = [];
    let query = `sessionIds=${sessionId}&limit=2`;
    for (let round = 0; round < 10; round += 1) {
      const page = (await getDone(query)).json() as { items: Array<{ id: number }>; nextCursor: string | null };
      pages.push(page.items.map((item) => item.id));
      if (page.nextCursor === null) break;
      query = `sessionIds=${sessionId}&limit=2&before=${encodeURIComponent(page.nextCursor)}`;
    }

    const newestFirst = [...seeded].sort((a, b) => b.closedAt.getTime() - a.closedAt.getTime() || Number(b.id - a.id)).map((item) => Number(item.id));
    assert.deepEqual(pages, [newestFirst.slice(0, 2), newestFirst.slice(2, 4), newestFirst.slice(4)]);
  });

  test("a done page carries no relay refusal records", async () => {
    const sessionId = await seedSession();
    await seedItem(sessionId, { status: "seen" });

    const response = await getDone(`sessionIds=${sessionId}`);

    assert.deepEqual(Object.keys(response.json()).sort(), ["items", "nextCursor"]);
  });
});

describe("relay redaction", () => {
  const text ="Rebased feature/queue-mcp onto main; the relay suite is green.";

  async function seedRelay(overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
    const [sender, recipient] = [await seedSession(), await seedSession()];
    const deliveredAt = new Date(Date.now() - 60_000);
    return seedItem(recipient, {
      kind: "relay", fromSessionId: sender, relayHop: 1, sendId: randomUUID(), title: "Rebased feature/queue-mcp onto main", body: text,
      status: "delivered", deliveredAt, relayFetchedAt: deliveredAt, askedAt: new Date(Date.now() - 120_000), ...overrides,
    });
  }

  function redact(itemId: bigint, body?: object, options: SendOptions = {}): Promise<LightMyRequestResponse> {
    return send("POST", `/api/queue/owner/items/${itemId}/redact`, body, options);
  }

  // Every field but the text, its two redaction stamps and the row's own update time
  async function getKeptFields(itemId: bigint) {
    const { title, body, relayRedactedAt, relayRedactedLength, updatedAt, ...kept } = await getItemRow(itemId);
    return kept;
  }

  test("replaces the relay's text with the fixed marker, keeps every other field and adds the redaction time and the original length", async () => {
    const itemId = await seedRelay();
    const kept = await getKeptFields(itemId);
    const start = new Date();

    const response = await redact(itemId);

    assert.equal(response.statusCode, 200, response.body);
    const row = await getItemRow(itemId);
    assert.deepEqual([row.title, row.body, row.relayRedactedLength], [RELAY_REDACTION_MARKER, RELAY_REDACTION_MARKER, text.length]);
    assert.ok(row.relayRedactedAt !== null && row.relayRedactedAt >= start, "redaction time set");
    assert.deepEqual(await getKeptFields(itemId), kept);
  });

  test("leaves no line of the text in any stored column, audit row or read, the title included", async () => {
    const lines = ["Rebased feature/queue-mcp onto main", "the relay suite is green, merge when ready"];
    const recipient = await seedSession();
    const itemId = await seedRelay({ sessionId: recipient, title: lines[0], body: lines.join("\n"), status: "answered", deliveredAt: null, relayFetchedAt: null });
    assert.equal((await redact(itemId)).statusCode, 200);
    const asJson = (value: unknown) => JSON.stringify(value, (_key, field: unknown) => (typeof field === "bigint" ? field.toString() : field));

    const sources = {
      "stored row": asJson(await getItemRow(itemId)),
      "audit rows": asJson(await getPrisma().auditLog.findMany({ where: { targetId: itemId } })),
      "owner item": (await send("GET", `/api/queue/owner/items/${itemId}`)).body,
      "relay history": (await send("GET", `/api/queue/owner/orders?kind=relay&sessionIds=${recipient}`)).body,
      "session get": (await send("GET", `/api/queue/items/${itemId}?sessionId=${recipient}`, undefined, { headers: {} })).body,
      "session claim": (await send("POST", "/api/queue/pending", { sessionId: recipient }, { headers: {} })).body,
    };

    for (const [name, source] of Object.entries(sources)) {
      assert.ok(source.includes(String(itemId)), `${name} reads the relay`);
      for (const line of lines) assert.ok(!source.includes(line), `${name} holds "${line}"`);
    }
  });

  test("is first-wins: a second redaction changes nothing, its stamp included", async () => {
    const itemId = await seedRelay();
    assert.equal((await redact(itemId)).statusCode, 200);
    const first = await getItemRow(itemId);

    const second = await redact(itemId);

    assert.deepEqual([second.statusCode, second.json().error], [409, "already_redacted"]);
    assert.deepEqual(await getItemRow(itemId), first);
  });

  test("writes its audit row before it answers, naming the relay and the page-origin signal that admitted it", async () => {
    const itemId = await seedRelay();

    const response = await redact(itemId, undefined, { headers: { origin: `http://127.0.0.1:${PORT}` } });

    assert.equal(response.statusCode, 200, response.body);
    const rows = await getPrisma().auditLog.findMany({ where: { actionKind: "queue-relay.redact", targetId: itemId } });
    assert.deepEqual(rows.map((row) => [row.resultCode, row.targetTable, (row.payload as { change?: unknown } | null)?.change]), [["success", "queue-relay", { signal: "origin" }]]);
  });

  test("a redaction whose transaction rolls back after its audit row is written changes nothing and leaves the response's own error row", async () => {
    const itemId = await seedRelay();
    const before = await getItemRow(itemId);

    const response = await sendRolledBack(itemId, "redact");

    assert.equal(response.statusCode, 503, response.body);
    assert.deepEqual(await getItemRow(itemId), before);
    const rows = await getPrisma().auditLog.findMany({ where: { actionKind: "queue-relay.redact", targetId: itemId } });
    assert.deepEqual(rows.map((row) => row.resultCode), ["error"]);
  });

  test("refuses replacement text, an owner message, a report, a request without the page-origin signal and any session route", async () => {
    const rows = [
      { name: "replacement text in the body", itemId: await seedRelay(), call: (id: bigint) => redact(id, { text: "nothing happened" }), status: 400 },
      { name: "an owner message", itemId: await seedItem(await seedSession(), { kind: "message", status: "delivered", answeredAt: new Date(), answerRoute: "message", answerSignal: "fetch_metadata" }), call: (id: bigint) => redact(id), status: 409 },
      { name: "a report", itemId: await seedItem(await seedSession()), call: (id: bigint) => redact(id), status: 409 },
      { name: "no page-origin header", itemId: await seedRelay(), call: (id: bigint) => redact(id, undefined, { headers: {} }), status: 403 },
      { name: "a session route", itemId: await seedRelay(), call: (id: bigint) => send("POST", `/api/queue/items/${id}/redact`, { sessionId: randomUUID() }, { headers: {} }), status: 404 },
    ];
    for (const row of rows) {
      const before = await getItemRow(row.itemId);
      const response = await row.call(row.itemId);
      assert.equal(response.statusCode, row.status, `${row.name}: ${response.body}`);
      assert.deepEqual(await getItemRow(row.itemId), before, row.name);
    }
  });
});
