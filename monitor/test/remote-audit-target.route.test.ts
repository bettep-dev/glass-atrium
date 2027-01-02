// Remote audit rows name their target: a remote mutation's row records what it acted on —
// numeric id from the route, member ids, image id, agent name and mode, the document fields a PUT changed, and the
// deleted document's id, title and content hash — never a body or a credential value.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/remote-audit-target.route.test.ts

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { buildRemoteApp } from "../src/server/app.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { resetDocsRootCache } from "../src/server/clauded-docs/storage.js";
import type { AuditTarget } from "../src/server/middleware/audit-log.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import type { DeviceSummary } from "../src/server/remote/devices.js";
import type { RemoteAuditEntry, RemoteAuditResult } from "../src/server/remote/gate.js";
import { RegistrationCodes } from "../src/server/remote/registration-code.js";
import { getRouteClass } from "../src/server/remote/route-classes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { createStandInTls } from "./lib/remote-tls.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

const HOST = "owner-mac.local:16146";
const ORIGIN = `https://${HOST}`;
const PHONE = "192.168.0.31";
// the Mac page's own host on a port no live monitor uses → requests are injected, nothing listens
const LOOPBACK_PORT = 16245;
const LOOPBACK_HOST = `127.0.0.1:${LOOPBACK_PORT}`;
const SEND_URL = "/api/queue/owner/messages/send";
const SUITE_MARKER = `remote-audit-target-${randomUUID()}`;
// a real 3 × 2 PNG (queue.images.route.test.ts → IMAGE.png)
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==", "base64");

interface AuditRow {
  entry: RemoteAuditEntry;
  result?: RemoteAuditResult;
  target?: AuditTarget;
}

const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-audit-target-")));
const rows = new Map<bigint, AuditRow>();
const presented = randomBytes(32).toString("base64url");
const device: DeviceSummary = { id: 41n, label: "Owner phone" };
const trackedImageIds: string[] = [];
const trackedSessionIds: string[] = [];
let nextAuditId = 1n;
let remote: FastifyInstance;
let local: FastifyInstance;
let tlsDir = "";

before(async () => {
  await lockQueueRows();
  process.env.CLAUDED_DOCS_HTML_ROOT = path.join(fixtureRoot, "docs");
  // the agent delete spawns nothing real → a missing interpreter answers 500 after the handler names its target
  process.env.AGENT_LIFECYCLE_PYTHON = path.join(fixtureRoot, "no-python");
  process.env.AGENT_LIFECYCLE_CWD = fixtureRoot;
  resetDocsRootCache();
  const tls = await createStandInTls();
  tlsDir = tls.dir;
  const getHosts = () => new Set([HOST]);
  const getPageOrigins = () => new Set([ORIGIN]);
  const queue = { port: 16145, homeDir: path.join(fixtureRoot, "home"), cliPath: "/opt/atrium-test/scripts/atrium-queue.sh", imageDir: path.join(fixtureRoot, "images"), scannerPath: REPO_SECRET_SCANNER_PATH, hostProgramPath: null };
  remote = await buildRemoteApp({
    tls,
    listener: { kind: "remote", getHosts, getPageOrigins },
    gate: {
      getHosts,
      getPageOrigins,
      findDevice: async (value) => (value === presented ? device : null),
      getRouteClass,
      preAuthRoutes: new Set(),
      connections: new DeviceConnections(),
      audit: {
        insertIntent: async (entry) => {
          const id = nextAuditId++;
          rows.set(id, { entry });
          return id;
        },
        setResult: async (id, result, target) => {
          const row = rows.get(id);
          if (row !== undefined) rows.set(id, { ...row, result, ...(target === undefined ? {} : { target }) });
        },
        insertEvent: async () => undefined,
      },
    },
    registration: { codes: new RegistrationCodes(), createDevice: async () => ({ outcome: "cap_reached" }) },
    device: { revoke: async () => false, revokeAll: async () => [], markOff: () => undefined, turnOff: () => undefined },
    queue,
  });
  await remote.ready();
  // documents are created by local agents only (POST /api/clauded-docs is agent class) → seeded over a loopback-style app
  local = Fastify({ logger: false });
  // a fixture that seeds rows, not the listener under test → it asks for no page session
  askForNoOwnerSession(local);
  await registerClaudedDocsRoutes(local);
  await registerQueueRoutes(local, { ...queue, port: LOOPBACK_PORT });
  await local.ready();
});

after(async () => {
  await remote.close();
  await local.close();
  const prisma = getPrisma();
  await prisma.$executeRaw`DELETE FROM monitor.documents WHERE title LIKE ${`%${SUITE_MARKER}%`}`;
  await prisma.queueImage.deleteMany({ where: { id: { in: trackedImageIds } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  delete process.env.AGENT_LIFECYCLE_PYTHON;
  delete process.env.AGENT_LIFECYCLE_CWD;
  resetDocsRootCache();
  deleteDirectory(fixtureRoot);
  deleteDirectory(tlsDir);
});

function getHtmlBody(salt: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>x</title></head><body><main><h1>${salt}</h1><p>body ${salt}</p></main></body></html>`;
}

async function createDoc(label: string): Promise<{ id: number; title: string; contentHash: string }> {
  const title = `${SUITE_MARKER}-${label}-${randomUUID()}`;
  const response = await local.inject({ method: "POST", url: "/api/clauded-docs", payload: { title, author: "test", html_body: getHtmlBody(randomUUID()) } });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json() as { id: number; content_hash: string };
  return { id: body.id, title, contentHash: body.content_hash };
}

/** One admitted remote mutation → the audit row the gate wrote for it. */
async function sendRemote(input: { method: "POST" | "PUT" | "PATCH" | "DELETE"; url: string; payload?: object | Buffer; contentType?: string }): Promise<{ status: number; body: string; row: AuditRow }> {
  const before = nextAuditId;
  const response = await remote.inject({
    method: input.method,
    url: input.url,
    remoteAddress: PHONE,
    headers: {
      host: HOST,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      cookie: `${DEVICE_COOKIE.NAME}=${presented}`,
      [CSRF_HEADER]: getCsrfToken(presented),
      ...(input.contentType === undefined ? {} : { "content-type": input.contentType }),
    },
    ...(input.payload === undefined ? {} : { payload: input.payload }),
  });
  const row = rows.get(before);
  assert.ok(row !== undefined && nextAuditId === before + 1n, `one intent row for ${input.method} ${input.url}: ${response.statusCode} ${response.body}`);
  return { status: response.statusCode, body: response.body, row };
}

describe("a remote mutation's audit row", () => {
  test("the multi-document export records the requested ids, even when none of them exists", async () => {
    const ids = [987654301, 987654302];
    const { row } = await sendRemote({ method: "POST", url: "/api/clauded-docs/html-export", payload: { ids } });
    assert.deepEqual(row.target, { ids });
  });

  test("names the numeric id from the route at intent, before the handler runs", async () => {
    const { row } = await sendRemote({ method: "PATCH", url: "/api/outcomes/987654321/close" });
    assert.equal(row.entry.targetId, 987654321n);
  });

  test("the document PUT records its id and exactly which of title, audience, doc_status and format changed", async () => {
    const doc = await createDoc("put");
    const { status, body, row } = await sendRemote({
      method: "PUT",
      url: `/api/clauded-docs/${doc.id}`,
      payload: { expected_hash: doc.contentHash, html_body: getHtmlBody(randomUUID()), title: `${doc.title}-renamed`, doc_status: "done" },
    });
    assert.equal(status, 200, body);
    assert.deepEqual([row.entry.targetId, row.result, row.target], [BigInt(doc.id), "success", { id: doc.id, changed: ["title", "doc_status"] }]);
  });

  test("the document DELETE records the id, title and content hash taken from the deleted row", async () => {
    const doc = await createDoc("delete");
    const { status, row } = await sendRemote({ method: "DELETE", url: `/api/clauded-docs/${doc.id}` });
    assert.equal(status, 200);
    assert.deepEqual([row.entry.targetId, row.result, row.target], [BigInt(doc.id), "success", { id: doc.id, title: doc.title, contentHash: doc.contentHash }]);
  });

  test("group create and ungroup record the member ids", async () => {
    const [first, second] = [await createDoc("group-a"), await createDoc("group-b")];
    const memberIds = [first.id, second.id];
    const grouped = await sendRemote({ method: "POST", url: "/api/clauded-docs/group", payload: { member_ids: memberIds } });
    const ungrouped = await sendRemote({ method: "POST", url: "/api/clauded-docs/ungroup", payload: { member_ids: memberIds } });
    assert.deepEqual(
      [grouped.status, grouped.row.target, ungrouped.status, ungrouped.row.target],
      [200, { memberIds }, 200, { memberIds }],
    );
  });

  test("the image upload records the stored image's id", async () => {
    const { status, body, row } = await sendRemote({ method: "POST", url: "/api/queue/owner/images?name=shot.png", payload: PNG, contentType: "image/png" });
    assert.equal(status, 201, body);
    const imageId = (JSON.parse(body) as { id: string }).id;
    trackedImageIds.push(imageId);
    assert.deepEqual(row.target, { imageId });
  });

  test("the agent delete records the agent name and mode the handler validated", async () => {
    const { row } = await sendRemote({ method: "DELETE", url: "/api/agents/no-such-agent-audit", payload: { mode: "preview" } });
    assert.deepEqual(row.target, { agent: "no-such-agent-audit", mode: "preview" });
  });

  test("never carries the request body or the device cookie", async () => {
    const doc = await createDoc("no-body");
    const secretSalt = randomUUID();
    const { row } = await sendRemote({ method: "PUT", url: `/api/clauded-docs/${doc.id}`, payload: { expected_hash: doc.contentHash, html_body: getHtmlBody(secretSalt) } });
    const recorded = JSON.stringify(row, (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value));
    assert.ok(!recorded.includes(secretSalt) && !recorded.includes(presented), recorded);
  });
});

async function seedSession(state: "live" | "exited" = "live"): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: "/Users/owner/Desktop/git/glass-atrium/monitor",
      worktreeRoot: `/Users/owner/Desktop/git/wt-${sessionId.slice(0, 8)}`,
      processStartTime: "Mon Nov  9 08:01:12 2026",
      socketPath: null,
      state,
      exitReason: state === "exited" ? "ended" : null,
      lastSeenAt: new Date(),
      pid: 700_000 + Math.floor(Math.random() * 100_000),
    },
  });
  return sessionId;
}

const getItem = (id: bigint) => getPrisma().queueItem.findUniqueOrThrow({ where: { id } });

async function seedHeldReply(state: "live" | "exited"): Promise<bigint> {
  const reply = { answerText: "Ship it after the rebase.", answeredAt: new Date(), answerRoute: "reply", answerSignal: "fetch_metadata" } as const;
  const item = await getPrisma().queueItem.create({ data: { kind: "report", sessionId: await seedSession(state), title: "Build finished", body: "All 12 suites green.", status: "held", ...reply } });
  return item.id;
}

describe("an owner send to another session from a registered device", () => {
  const findSentOn = (id: bigint) => getPrisma().queueItem.findUnique({ where: { sentOnFromId: id } });

  test("hands an ended session's answer to the named session, and the gate's row names both items, both sessions, the former state and the signal", async () => {
    const [itemId, receiver] = [await seedHeldReply("exited"), await seedSession()];

    const { status, body, row } = await sendRemote({ method: "POST", url: `/api/queue/owner/items/${itemId}/send-on`, payload: { sessionId: receiver } });

    const [original, sent] = [await getItem(itemId), await findSentOn(itemId)];
    assert.deepEqual([status, original.withdrawReason, sent?.sessionId, sent?.answerText], [200, "owner_sent_on", receiver, "Ship it after the rebase."], body);
    const target = { itemId: Number(itemId), sessionId: original.sessionId, formerStatus: "held", sentOn: { itemId: Number(sent?.id), sessionId: receiver }, signal: "fetch_metadata" };
    assert.deepEqual([row.entry.targetId, row.result, row.target], [itemId, "success", target]);
  });

  test("is refused on an answer a running session holds and for a receiver that ended; neither item changes and none is created", async () => {
    const refusals = [
      { itemId: await seedHeldReply("live"), receiver: await seedSession(), error: "send_on_session_running" },
      { itemId: await seedHeldReply("exited"), receiver: await seedSession("exited"), error: "send_on_receiver" },
    ];
    for (const { itemId, receiver, error } of refusals) {
      const before = await getItem(itemId);
      const { status, body, row } = await sendRemote({ method: "POST", url: `/api/queue/owner/items/${itemId}/send-on`, payload: { sessionId: receiver } });
      assert.deepEqual([status, JSON.parse(body).error, row.result], [409, error, "blocked"]);
      assert.deepEqual([await getItem(itemId), await findSentOn(itemId)], [before, null], error);
    }
  });

  test("is refused by the gate without the device's CSRF value, before any intent row, and sends nothing", async () => {
    const [itemId, receiver] = [await seedHeldReply("exited"), await seedSession()];
    const [before, auditId] = [await getItem(itemId), nextAuditId];

    const response = await remote.inject({
      method: "POST",
      url: `/api/queue/owner/items/${itemId}/send-on`,
      remoteAddress: PHONE,
      headers: { host: HOST, origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: `${DEVICE_COOKIE.NAME}=${presented}` },
      payload: { sessionId: receiver },
    });

    assert.deepEqual([response.statusCode, response.json().error, nextAuditId], [403, "not_page_origin", auditId], response.body);
    assert.deepEqual([await getItem(itemId), await findSentOn(itemId)], [before, null]);
  });
});

describe("an owner removal from a registered device", () => {
  test("ends an ended session's answer, and the gate's row names the item, its former state and the signal", async () => {
    const itemId = await seedHeldReply("exited");

    const { status, body, row } = await sendRemote({ method: "POST", url: `/api/queue/owner/items/${itemId}/remove` });

    assert.deepEqual([status, (await getItem(itemId)).withdrawReason], [200, "owner_removed"], body);
    assert.deepEqual([row.entry.targetId, row.result, row.target], [itemId, "success", { itemId: Number(itemId), formerStatus: "held", signal: "fetch_metadata" }]);
  });

  test("is refused on an answer a running session holds, which stays as it was", async () => {
    const itemId = await seedHeldReply("live");
    const before = await getItem(itemId);

    const { status, body, row } = await sendRemote({ method: "POST", url: `/api/queue/owner/items/${itemId}/remove` });

    assert.deepEqual([status, JSON.parse(body).error, row.result], [409, "not_removable", "blocked"]);
    assert.deepEqual(await getItem(itemId), before);
  });

  test("is refused by the gate without the device's CSRF value, before any intent row, and ends nothing", async () => {
    const itemId = await seedHeldReply("exited");
    const [before, auditId] = [await getItem(itemId), nextAuditId];

    const response = await remote.inject({
      method: "POST",
      url: `/api/queue/owner/items/${itemId}/remove`,
      remoteAddress: PHONE,
      headers: { host: HOST, origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: `${DEVICE_COOKIE.NAME}=${presented}` },
    });

    assert.deepEqual([response.statusCode, response.json().error, nextAuditId], [403, "not_page_origin", auditId], response.body);
    assert.deepEqual(await getItem(itemId), before);
  });
});

// a device resending an order the Mac page sent, under the page's key → the page's order stands alone
describe("an owner order repeated from a registered device under the key the Mac page sent it with", () => {
  async function sendFromPage(order: object): Promise<{ sendId: string; items: Array<{ id: number; sessionId: string }> }> {
    const response = await local.inject({ method: "POST", url: SEND_URL, headers: { host: LOOPBACK_HOST, "sec-fetch-site": "same-origin" }, payload: order });
    assert.equal(response.statusCode, 201, response.body);
    return response.json();
  }

  const countMessages = (sessionId: string) => getPrisma().queueItem.count({ where: { sessionId, kind: "message" } });

  test("the same order answers 201 with the page's send, creates nothing, and the gate's row says this request created nothing", async () => {
    const target = await seedSession();
    const order = { sessionIds: [target], text: "Rebase onto main.", sendKey: randomUUID() };
    const sent = await sendFromPage(order);

    const { status, body, row } = await sendRemote({ method: "POST", url: SEND_URL, payload: order });

    assert.deepEqual(
      [status, JSON.parse(body), row.result, row.target],
      [201, sent, "success", { itemIds: sent.items.map((item) => item.id), isCreated: false }],
    );
    assert.equal(await countMessages(target), 1);
  });

  test("another text under the key answers 409 carrying no text and no id of either order", async () => {
    const target = await seedSession();
    const order = { sessionIds: [target], text: "Rebase onto main.", sendKey: randomUUID() };
    const sent = await sendFromPage(order);
    const otherText = `Ship lumen ${randomUUID()}`;

    const { status, body } = await sendRemote({ method: "POST", url: SEND_URL, payload: { ...order, text: otherText } });

    const leaked = [order.text, otherText, sent.sendId, ...sent.items.flatMap((item) => [String(item.id), item.sessionId])].filter((value) => body.includes(value));
    assert.deepEqual([status, JSON.parse(body).error, leaked], [409, "send_key_reused", []]);
    assert.equal(await countMessages(target), 1);
  });
});
