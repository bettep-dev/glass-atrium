// Held-call routes: a local hook hands in the call it waits on and keeps asking for it, and the owner's page reads it and may deny it.
// These tests hold what each may refuse, keep and reveal; the store's own rules: queue.held-calls.unit.test.ts.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.held-calls.route.test.ts

import test, { type TestContext, after, afterEach, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import "dotenv/config";

import Fastify, { type FastifyBaseLogger, type FastifyInstance, type LightMyRequestResponse } from "fastify";
import pino from "pino";

import type { QueueSessionState } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { type AnswerSettingsSource, getAnswerSettings, getAnswerSettingsFrom } from "../src/server/queue/answer-settings.js";
import { getMarkedCall } from "../src/server/queue/call-marks.js";
import { QueueRequestError } from "../src/server/queue/errors.js";
import { type CallCard, HELD_CALL_LIMIT, type OpenedCall, heldCalls } from "../src/server/queue/held-calls.js";
import { putPromptItem } from "../src/server/queue/items.js";
import { putPress } from "../src/server/queue/owner-items.js";
import { permissionPrompts } from "../src/server/queue/permission-prompts.js";
import { TARGET_LIMIT } from "../src/server/queue/prompt-target.js";
import { registerRequestGuards } from "../src/server/request-guards.js";
import { type QueueRouteOptions, registerQueueRoutes } from "../src/server/routes/queue.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const execFileAsync = promisify(execFile);

const PORT = 16149;
const HOST = `127.0.0.1:${PORT}`;
const ROUTE = { open: "/api/queue/held-calls/open", ask: "/api/queue/held-calls/ask", collect: "/api/queue/held-calls/collect" } as const;
const DIGEST_HEADER = "x-glass-atrium-call-digest";
const RESOURCE = "queue-held-call";
const SUBAGENT = { id: "a0bb1d717c379c9b5", type: "general-purpose" };
const SETTINGS_EXAMPLES = fileURLToPath(new URL("./fixtures/answer-settings", import.meta.url));
const TEMP_PREFIX = "held-call-routes-";
const HELD = { isHeld: true, hasAnswer: false };
const ANSWERED = { isHeld: true, hasAnswer: true };
const GONE = { isHeld: false, hasAnswer: false };
const NOTHING_TO_COLLECT = { answer: null };

const suiteStart = new Date();
const trackedSessionIds: string[] = [];
const openedIds: string[] = [];
let logged = "";
let tmpRoot = "";
let settings: Record<"deny" | "deny-and-allow" | "level-off", AnswerSettingsSource>;
let level: keyof typeof settings = "deny";
let app: FastifyInstance;
let claudeCount = 0;

before(async () => {
  await lockQueueRows();
  tmpRoot = await mkdtemp(path.join(tmpdir(), TEMP_PREFIX));
  settings = { deny: await createSettings("deny"), "deny-and-allow": await createSettings("deny-and-allow"), "level-off": await createSettings("level-off") };
  // a host that shows every session at a prompt → no call inside an agent is let go while its test runs
  app = await createApp({ hostProgramPath: await createClaude(`cat '${path.join(tmpRoot, "all-waiting.json")}'`) });
});

// the store is the process's one → a call left behind would count against the next test's caps
afterEach(() => {
  level = "deny";
  for (const id of openedIds) heldCalls.close(id, "lapse");
  for (const sessionId of trackedSessionIds) permissionPrompts.deleteSession(sessionId);
});

after(async () => {
  await app.close();
  const prisma = getPrisma();
  await prisma.auditLog.deleteMany({ where: { targetTable: { in: [RESOURCE, "queue-session", "queue-permission-prompt"] }, eventTs: { gte: suiteStart } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteTempDirectory(tmpRoot, TEMP_PREFIX);
});

/** One settings example with the owner and modes the owner command gives it; the test account stands in for the system account. */
async function createSettings(name: string): Promise<AnswerSettingsSource> {
  const account = process.getuid?.() ?? -1;
  const folder = path.join(tmpRoot, name);
  const halves = path.join(tmpRoot, `${name}-halves`);
  await mkdir(folder);
  await mkdir(halves);
  await Promise.all([chmod(tmpRoot, 0o755), chmod(folder, 0o755)]);
  const file = path.join(folder, "answer-settings");
  await copyFile(path.join(SETTINGS_EXAMPLES, `${name}.txt`), file);
  await copyFile(path.join(SETTINGS_EXAMPLES, "halves", "own", "switch"), path.join(halves, "switch"));
  await Promise.all([chmod(file, 0o644), chmod(path.join(halves, "switch"), 0o600)]);
  return { uid: { system: account, account }, folders: [tmpRoot, folder], file, halves };
}

/** A stand-in for the host's program. */
async function createClaude(body: string): Promise<string> {
  claudeCount += 1;
  const filePath = path.join(tmpRoot, `claude-${claudeCount}`);
  await writeFile(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return filePath;
}

const buildRows = (sessionIds: string[], status: string): object[] =>
  sessionIds.map((sessionId) => ({ sessionId, kind: "interactive", status, ...(status === "waiting" ? { waitingFor: "permission prompt" } : {}) }));

async function createApp({ hostProgramPath = null, ...overrides }: Partial<QueueRouteOptions>): Promise<FastifyInstance> {
  const sink = new Writable({
    write(chunk, _encoding, done) {
      logged += String(chunk);
      done();
    },
  });
  const loggerInstance: FastifyBaseLogger = pino({ level: "trace" }, sink);
  const instance = Fastify({ loggerInstance });
  registerRequestGuards(instance);
  await registerQueueRoutes(instance, {
    port: PORT,
    homeDir: homedir(),
    cliPath: "/opt/atrium-test/atrium-queue.sh",
    imageDir: path.join(tmpRoot, "images"),
    scannerPath: REPO_SECRET_SCANNER_PATH,
    hostProgramPath,
    getAnswerSettings: () => getAnswerSettingsFrom(settings[level]),
    ...overrides,
  });
  registerAuditLogHook(instance);
  // the owner page's reads below measure the call's view, not the page session
  askForNoOwnerSession(instance);
  await instance.ready();
  return instance;
}

async function seedSession(state: QueueSessionState = "live", configDir: string | null = null): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      pid: 712_345,
      isConfigDirSet: configDir !== null,
      configDir,
      profileLabel: "default",
      cwd: "/srv/shop",
      processStartTime: "Mon Nov  9 08:01:12 2026",
      state,
      lastSeenAt: new Date(),
    },
  });
  await writeFile(path.join(tmpRoot, "all-waiting.json"), JSON.stringify(buildRows(trackedSessionIds, "waiting")));
  return sessionId;
}

/** As a host might write it: spaces, an escaped character and a trailing newline a parser would not give back. */
function buildEvent(sessionId: string, { command = "npm test", agentId = null, toolInput = `{ "command": ${JSON.stringify(command)} }` }: EventFields = {}): Buffer {
  const agent = agentId === null ? "" : `"agent_id": ${JSON.stringify(agentId)}, `;
  return Buffer.from(
    `{ "session_id": "${sessionId}", ${agent}"cwd": "/srv/sh\\u006fp", "hook_event_name": "PermissionRequest", "tool_name": "Bash", "tool_input": ${toolInput} }\n`,
  );
}

interface EventFields {
  command?: string;
  agentId?: string | null;
  /** The whole tool input as written, in place of the command. */
  toolInput?: string;
}

/** A read of the owner page's own routes, as the page on this Mac sends it. */
function read(url: string, { headers = { "sec-fetch-site": "same-origin" }, host = HOST, instance = app }: { headers?: Record<string, string>; host?: string; instance?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  return instance.inject({ method: "GET", url, headers: { host, ...headers } });
}

/** The owner page's card of a prompt of the session's main agent. */
async function seedPromptItem(sessionId: string): Promise<number> {
  const at = new Date();
  const item = await putPromptItem({ id: randomUUID(), sessionId, agent: null, openedAt: at, calls: [{ tool: "Bash", target: "npm", isWithheld: false, reportedAt: at }] }, at);
  assert.ok(item);
  return item.id;
}

const getViewUrl = (id: string): string => `/api/queue/owner/held-calls/${id}`;

/** The owner's press on a held call, as the page on this Mac sends it. */
function press(id: string, payload: object, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: `${getViewUrl(id)}/press`, headers: { host: HOST, ...headers }, payload });
}

interface PromptBody {
  calls: Array<{ tool: string; summary: string | null }>;
  heldCall: { id: string; digest: string; card: CallCard } | null;
  press: { state: string; notice: string; card: CallCard } | null;
  unheldReason: string | null;
}

async function getPrompt(itemId: number): Promise<PromptBody> {
  return (await read(`/api/queue/owner/items/${itemId}`)).json().prompt;
}

/** The item once `isReady` holds: a program's name and a collect reach it a moment after the reply. */
async function getPromptOnce(itemId: number, isReady: (prompt: PromptBody) => boolean): Promise<PromptBody> {
  let prompt = await getPrompt(itemId);
  for (let attempt = 0; attempt < 80 && !isReady(prompt); attempt += 1) {
    await delay(25);
    prompt = await getPrompt(itemId);
  }
  return prompt;
}

/** The hook's display report of a call of the session's main agent. */
async function reportCall(sessionId: string, promptId: string, target: string): Promise<void> {
  assert.equal((await post("/api/queue/permission-prompts", { sessionId, promptId, agent: null, tool: "Bash", target })).statusCode, 200);
}

/** What a sweep pass writes: the session's one report as its item. */
async function writeReportItem(sessionId: string): Promise<number> {
  const report = permissionPrompts.findAll().find((each) => each.sessionId === sessionId);
  const item = report === undefined ? null : await putPromptItem(report, new Date());
  assert.ok(item);
  return item.id;
}

/** The store's elapsed clock stands still, and moves on only as a test says. */
function mockElapsed(t: TestContext): { advance: (ms: number) => void } {
  // whole milliseconds → no rounding error at a limit's last one
  let elapsedMs = Math.ceil(performance.now());
  t.mock.method(performance, "now", () => elapsedMs);
  return {
    advance: (ms) => {
      elapsedMs += ms;
    },
  };
}

/** The press record of one held call. */
function findPresses({ nonce }: OpenedCall) {
  return getPrisma().queuePress.findMany({ where: { nonceHash: Uint8Array.from(createHash("sha256").update(nonce).digest()) }, select: { pressed: true, door: true, deviceId: true } });
}

function getDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface OpenRequest {
  headers?: Record<string, string>;
  /** What is sent in place of the bytes the digest header names. */
  payload?: Buffer | Readable;
  instance?: FastifyInstance;
}

function sendOpen(bytes: Buffer, { headers = {}, payload = bytes, instance = app }: OpenRequest = {}): Promise<LightMyRequestResponse> {
  return instance.inject({
    method: "POST",
    url: ROUTE.open,
    headers: { host: HOST, "content-type": "application/octet-stream", [DIGEST_HEADER]: getDigest(bytes), ...headers },
    payload,
  });
}

async function openCall(bytes: Buffer, instance = app): Promise<OpenedCall> {
  const response = await sendOpen(bytes, { instance });
  assert.equal(response.statusCode, 201, response.body);
  const opened: OpenedCall = response.json();
  openedIds.push(opened.id);
  return opened;
}

function post(url: string, payload: object, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url, headers: { host: HOST, ...headers }, payload });
}

async function ask(claim: OpenedCall): Promise<unknown> {
  const response = await post(ROUTE.ask, claim);
  return response.json();
}

async function collect({ id, nonce }: OpenedCall): Promise<{ answer: string | null; id?: string; digest?: string }> {
  const response = await post(ROUTE.collect, { id, nonce });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

function getOutcome(response: LightMyRequestResponse): [number, string] {
  return [response.statusCode, response.json().error];
}

/** The audit rows of one call, start first, once `count` have landed → both are written unawaited. */
async function findCallRows(callId: string, count: number) {
  const where = { targetTable: RESOURCE, payload: { path: ["change", "callId"], equals: callId } };
  for (let attempt = 0; attempt < 80 && (await getPrisma().auditLog.count({ where })) < count; attempt += 1) await delay(25);
  const rows = await getPrisma().auditLog.findMany({ where, select: { actor: true, actionKind: true, resultCode: true, payload: true } });
  return rows.sort((a, b) => b.actionKind.localeCompare(a.actionKind));
}

/** The monitor's tables with a row holding `text` in any column. */
async function findTablesWith(text: string): Promise<string[]> {
  const tables = await getPrisma().$queryRaw<Array<{ name: string }>>`
    SELECT quote_ident(table_name) AS "name" FROM information_schema.tables WHERE table_schema = 'monitor' AND table_type = 'BASE TABLE'`;
  const found = await Promise.all(
    tables.map(async ({ name }) => {
      const [row] = await getPrisma().$queryRawUnsafe<Array<{ isFound: boolean }>>(`SELECT EXISTS (SELECT 1 FROM monitor.${name} AS r WHERE strpos(r::text, $1) > 0) AS "isFound"`, text);
      return row?.isFound === true ? [name] : [];
    }),
  );
  return found.flat();
}

describe("open", () => {
  test("a call of exactly the size cap is held with every byte as sent, and its reply holds the id and the one-time value alone", async () => {
    const sessionId = await seedSession();
    const padding = HELD_CALL_LIMIT.CALL_BYTES - buildEvent(sessionId, { command: "" }).length;
    const bytes = buildEvent(sessionId, { command: "x".repeat(padding) });
    assert.equal(bytes.length, HELD_CALL_LIMIT.CALL_BYTES);

    const response = await sendOpen(bytes);

    const opened: OpenedCall = response.json();
    openedIds.push(opened.id);
    assert.equal(response.statusCode, 201);
    assert.deepEqual(Object.keys(opened).sort(), ["id", "nonce"]);
    assert.ok(Buffer.from(heldCalls.find(opened.id)?.bytes ?? []).equals(bytes), "the held bytes are the sent ones");
  });

  test("a body past the cap, its length told or streamed, is cut off: nothing is held and the agent's held call stays", async () => {
    const sessionId = await seedSession();
    const held = await openCall(buildEvent(sessionId));
    const tooLong = buildEvent(sessionId, { command: "x".repeat(HELD_CALL_LIMIT.CALL_BYTES) });

    const told = await sendOpen(tooLong);
    const streamed = await sendOpen(tooLong, { payload: Readable.from([tooLong.subarray(0, 700_000), tooLong.subarray(700_000)]) });

    assert.deepEqual([told.statusCode, streamed.statusCode], [413, 413]);
    assert.deepEqual(await ask(held), HELD);
  });

  test("at the level off no call is held, and at either other level one is", async () => {
    const sessionId = await seedSession();
    const outcomes: unknown[] = [];
    for (const each of ["level-off", "deny", "deny-and-allow"] as const) {
      level = each;
      const response = await sendOpen(buildEvent(sessionId));
      if (response.statusCode === 201) openedIds.push(response.json().id);
      outcomes.push([each, ...getOutcome(response)]);
    }

    assert.deepEqual(outcomes, [["level-off", 409, "answering_off"], ["deny", 201, undefined], ["deny-and-allow", 201, undefined]]);
  });

  test("a session id in capitals names the registered session, so the agent's newer call replaces its older one", async () => {
    const sessionId = await seedSession();
    const older = await openCall(buildEvent(sessionId, { agentId: SUBAGENT.id }));

    const newer = await openCall(buildEvent(sessionId.toUpperCase(), { agentId: SUBAGENT.id }));

    const held = heldCalls.findWaits().map((wait) => ({ id: wait.id, sessionId: wait.sessionId, agentId: wait.agentId }));
    assert.deepEqual(held, [{ id: newer.id, sessionId, agentId: SUBAGENT.id }]);
    assert.deepEqual([await ask(older), await ask(newer)], [GONE, HELD]);
  });

  test("with no reader handed in, the level is the one the settings' fixed path gives", async (t) => {
    const instance = await createApp({ getAnswerSettings: undefined });
    t.after(() => instance.close());

    const response = await sendOpen(buildEvent(randomUUID()), { instance });

    const expected = (await getAnswerSettings()).level === "off" ? "answering_off" : "unknown_session";
    assert.equal(response.json().error, expected);
  });

  describe("a refused call is not held and closes no call of the session it names", () => {
    const setState = (sessionId: string, state: QueueSessionState) =>
      getPrisma().queueSession.update({ where: { sessionId }, data: { state, exitReason: state === "exited" ? "ended" : null } });
    // `leave` runs once the session's call is held, so the refused one names the very session that has it
    const rows: Array<{ name: string; leave?: (sessionId: string) => Promise<unknown>; expected: [number, string]; send: (sessionId: string) => Promise<LightMyRequestResponse> }> = [
      { name: "an ended session", leave: (sessionId) => setState(sessionId, "exited"), expected: [409, "session_not_live"], send: (sessionId) => sendOpen(buildEvent(sessionId)) },
      { name: "a session not seen for long", leave: (sessionId) => setState(sessionId, "stale"), expected: [409, "session_not_live"], send: (sessionId) => sendOpen(buildEvent(sessionId)) },
      {
        name: "a session no longer registered",
        leave: (sessionId) => getPrisma().queueSession.delete({ where: { sessionId } }),
        expected: [404, "unknown_session"],
        send: (sessionId) => sendOpen(buildEvent(sessionId)),
      },
      {
        name: "bytes that are not the digested ones",
        expected: [400, "held_call_digest_mismatch"],
        send: (sessionId) => sendOpen(buildEvent(sessionId), { payload: buildEvent(sessionId, { command: "npm run build" }) }),
      },
      {
        name: "a call cut short on its way",
        expected: [400, "held_call_malformed"],
        send: (sessionId) => sendOpen(buildEvent(sessionId), { payload: buildEvent(sessionId).subarray(0, -10) }),
      },
      { name: "no digest", expected: [400, "invalid_input"], send: (sessionId) => sendOpen(buildEvent(sessionId), { headers: { [DIGEST_HEADER]: "" } }) },
      {
        name: "a call sent as JSON, whose bytes a parser consumed",
        expected: [400, "held_call_malformed"],
        send: (sessionId) => sendOpen(buildEvent(sessionId), { headers: { "content-type": "application/json" } }),
      },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const sessionId = await seedSession();
        const held = await openCall(buildEvent(sessionId));
        await row.leave?.(sessionId);

        const response = await row.send(sessionId);

        assert.deepEqual(getOutcome(response), row.expected);
        assert.deepEqual(await ask(held), HELD);
      });
    }
  });
});

describe("the one-time value", () => {
  test("a second open gives a new entry and a new value, and the first value gets nothing on either entry", async () => {
    const bytes = buildEvent(await seedSession());
    const first = await openCall(bytes);

    const second = await openCall(bytes);

    assert.notEqual(second.id, first.id);
    assert.notEqual(second.nonce, first.nonce);
    assert.deepEqual([await ask(first), await ask({ id: second.id, nonce: first.nonce }), await ask(second)], [GONE, GONE, HELD]);
  });

  test("the digest the store keeps of it is not taken for it, in either spelling", async () => {
    const held = await openCall(buildEvent(await seedSession()));
    const digest = createHash("sha256").update(held.nonce).digest();

    const sameForm = { id: held.id, nonce: digest.toString("base64url") };
    const hex = { id: held.id, nonce: digest.toString("hex") };

    assert.deepEqual([await ask(sameForm), (await post(ROUTE.collect, sameForm)).json()], [GONE, NOTHING_TO_COLLECT]);
    for (const url of [ROUTE.ask, ROUTE.collect]) assert.deepEqual(getOutcome(await post(url, hex)), [400, "invalid_input"], url);
    assert.deepEqual(await ask(held), HELD);
  });

  test("stands in the reply to its own open and in no other reply, count read, log line, audit row, record or process argument", async () => {
    const sessionId = await seedSession();
    const bytes = buildEvent(sessionId);
    const opened = await sendOpen(bytes);
    const claim: OpenedCall = opened.json();
    const { id, nonce } = claim;
    openedIds.push(id);
    const { stdout: commands } = await execFileAsync("/bin/ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 64 * 1024 * 1024 });

    const replies = [
      await post(ROUTE.ask, claim),
      await post(ROUTE.collect, claim),
      await post(ROUTE.ask, { id: nonce, nonce: id }),
      await post(ROUTE.ask, { ...claim, [nonce]: 1 }),
      await post(ROUTE.collect, { ...claim, nonce: `${nonce}${nonce}` }),
      await app.inject({ method: "POST", url: ROUTE.collect, headers: { host: HOST, "content-type": "application/json" }, payload: `{"nonce":"${nonce}"` }),
      await sendOpen(bytes, { headers: { [DIGEST_HEADER]: nonce } }),
      await sendOpen(Buffer.from(nonce)),
      await post(ROUTE.ask, claim, { cookie: "theme=dark" }),
      await post("/api/queue/permission-prompts", { sessionId, promptId: randomUUID(), agent: null, tool: "Bash", target: "npm" }),
      await app.inject({ method: "GET", url: "/api/queue/count", headers: { host: HOST } }),
    ];
    const heldView = await read(getViewUrl(id));
    const itemId = await seedPromptItem(sessionId);
    const second = await openCall(bytes);
    const ownerReads = [heldView];
    // every read of the owner page that names a session, an item of it or a call, with the call closed and its successor held
    for (const url of [getViewUrl(id), getViewUrl(second.id), ...["items", `items/${itemId}`, `items/${itemId}/scan-approval`, "sessions", "resumes", "orders", "orders?kind=item", "orders?kind=relay"].map((part) => `/api/queue/owner/${part}`)]) {
      ownerReads.push(await read(url));
    }
    const digest = getDigest(bytes);
    const presses = [
      await press(second.id, { digest, answer: "allow" }),
      await press(second.id, { digest: getDigest(Buffer.from("npm publish")), answer: "deny" }),
      await press(second.id, { digest: second.nonce, answer: "deny" }),
      await press(second.id, { digest, answer: "deny", [second.nonce]: 1 }),
      await press(second.id, { digest, answer: "deny" }),
      await press(second.id, { digest, answer: "deny" }),
      await read(getViewUrl(second.id)),
      await read(`/api/queue/owner/items/${itemId}`),
    ];
    const collected = await post(ROUTE.collect, second);
    assert.equal(collected.json().answer, "deny");
    presses.push(collected, await read(`/api/queue/owner/items/${itemId}`));
    await findCallRows(second.id, 7);
    const rows = await findCallRows(id, 2);

    assert.deepEqual(presses.map((response) => response.statusCode), [403, 409, 400, 400, 200, 409, 200, 200, 200, 200]);
    // the value in its other spelling and the hash the record names the call by
    const secondForms = [second.nonce, Buffer.from(second.nonce, "base64url").toString("hex"), getDigest(Buffer.from(second.nonce))];
    const pressPlaces = [...presses.flatMap((response) => [response.body, JSON.stringify(response.headers)]), logged];
    assert.deepEqual(secondForms.map((form) => pressPlaces.filter((text) => text.includes(form)).length), [0, 0, 0]);
    assert.deepEqual(await Promise.all(secondForms.map(findTablesWith)), [[], [], ["queue_presses"]]);

    assert.deepEqual(ownerReads.map((response) => response.statusCode), [200, 200, 200, 200, 200, 404, 200, 200, 200, 200, 200]);
    assert.deepEqual(ownerReads.slice(0, 3).map((response) => [response.json().id, response.json().state]), [[id, "held"], [id, "closed"], [second.id, "held"]]);
    assert.ok(ownerReads[3]?.body.includes(sessionId), "the item list was read with an item of the session");
    assert.equal(ownerReads.filter((response) => [nonce, second.nonce].some((value) => `${response.body}${JSON.stringify(response.headers)}`.includes(value))).length, 0);
    assert.deepEqual(replies.map((response) => response.statusCode), [200, 200, 400, 400, 400, 400, 400, 400, 403, 200, 200]);
    // each place was really searched: it holds what it may hold of the same call
    assert.ok(logged.includes(id) && commands.includes(`${process.pid} `), "the log and the process list were read");
    assert.deepEqual([rows.length, await findTablesWith(id)], [2, ["audit_log"]]);
    const headers = [opened, ...replies].map((response) => JSON.stringify(response.headers));
    const places = [...replies.map((response) => response.body), ...headers, JSON.stringify(second), JSON.stringify(heldCalls.find(second.id)), logged, commands];
    assert.equal(places.filter((text) => text.includes(nonce)).length, 0);
    assert.deepEqual(await findTablesWith(nonce), []);
  });

  test("every reply of the three routes is marked not to be stored, a refusal included", async () => {
    const claim = await openCall(buildEvent(await seedSession()));
    const opened = await sendOpen(buildEvent(await seedSession()));
    openedIds.push(opened.json().id);

    const replies = [
      opened,
      await sendOpen(Buffer.from("{")),
      await sendOpen(Buffer.alloc(HELD_CALL_LIMIT.CALL_BYTES + 1)),
      await post(ROUTE.ask, claim),
      await post(ROUTE.collect, claim),
      await post(ROUTE.ask, {}),
      await post(ROUTE.collect, claim, { cookie: "theme=dark" }),
    ];

    assert.deepEqual(replies.map((response) => [response.statusCode, response.headers["cache-control"]]), [201, 400, 413, 200, 200, 400, 403].map((status) => [status, "no-store"]));
  });
});

describe("the whole-call view for the page on this Mac", () => {
  test("names the held call, shows its bytes field by field, and says what is not proven and how often this agent's calls were replaced", async () => {
    const sessionId = await seedSession();
    const bytes = buildEvent(sessionId, { command: "echo <b>\u202etxt" });
    for (let count = 0; count < 3; count += 1) await openCall(bytes);
    const held = await openCall(bytes);

    const response = await read(getViewUrl(held.id));

    const { openedAt, call, ...view } = response.json();
    assert.deepEqual(view, {
      state: "held",
      id: held.id,
      digest: getDigest(bytes),
      session: { id: sessionId, isProven: false },
      agentIdTail: null,
      closeCounts: { newer_call: 3 },
      answers: ["deny", "allow"],
      denyOnly: [],
    });
    assert.deepEqual([openedAt, call], [heldCalls.find(held.id)?.openedAt.toISOString(), JSON.parse(JSON.stringify(getMarkedCall(bytes)))]);
    assert.deepEqual(call.input[0].value.segments, [{ text: "echo <b>" }, { mark: "U+202E", count: 1 }, { text: "txt" }]);
  });

  test("of a call a newer one replaced says closed and why, never the newer call and no text of either", async () => {
    const sessionId = await seedSession();
    const drawn = await openCall(buildEvent(sessionId, { command: "npm test" }));
    await openCall(buildEvent(sessionId, { command: "npm publish" }));

    const response = await read(getViewUrl(drawn.id));

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { state: "closed", id: drawn.id, session: { id: sessionId, isProven: false }, agentIdTail: null, closeCounts: { newer_call: 1 }, reason: "newer_call" });
  });

  test("of a call that closes while its text is scanned says closed, without the text", async (t) => {
    const [startedPath, releasePath] = [path.join(tmpRoot, "scan-started"), path.join(tmpRoot, "scan-release")];
    const heldScanner = await createClaude(`cat > /dev/null; touch '${startedPath}'; while [ ! -e '${releasePath}' ]; do sleep 0.05; done`);
    const instance = await createApp({ scannerPath: heldScanner });
    t.after(() => instance.close());
    const held = await openCall(buildEvent(await seedSession()));

    const reading = read(getViewUrl(held.id), { instance });
    for (let attempt = 0; attempt < 500 && !existsSync(startedPath); attempt += 1) await delay(20);
    assert.ok(existsSync(startedPath), "the scan never started, so this proves nothing");
    heldCalls.close(held.id, "listing");
    await writeFile(releasePath, "");
    const response = await reading;

    assert.deepEqual([response.json().state, response.json().reason], ["closed", "listing"]);
    assert.ok(!response.body.includes("npm test"));
  });

  const rows: Array<{ name: string; event: EventFields; denyOnly: string; hasScanner?: boolean }> = [
    { name: "a password in the place a command line carries one", event: { command: "mysql -pexample shop" }, denyOnly: "secret_shape" },
    { name: "a token split by a backslash at a line's end", event: { command: `deploy ${["gh", "p_"].join("")}\\\n${"a1".repeat(18)}` }, denyOnly: "secret_shape" },
    { name: "such a place in any other field", event: { toolInput: '{ "command": "npm test", "env": [{ "run": "mysql -pexample shop" }] }' }, denyOnly: "secret_shape" },
    { name: "a text past the scan's limit", event: { command: "a".repeat(TARGET_LIMIT.SCANNED_BYTES) }, denyOnly: "too_long" },
    { name: "a scan that cannot run", event: {}, denyOnly: "scan_unavailable", hasScanner: false },
  ];
  for (const row of rows) {
    test(`${row.name} leaves the deny alone, and the call is still shown whole`, async (t) => {
      const instance = row.hasScanner === false ? await createApp({ scannerPath: path.join(tmpRoot, "no-scanner") }) : app;
      if (instance !== app) t.after(() => instance.close());
      const bytes = buildEvent(await seedSession(), row.event);
      const held = await openCall(bytes);

      const view = (await read(getViewUrl(held.id), { instance })).json();

      assert.deepEqual([view.answers, view.denyOnly], [["deny"], [row.denyOnly]]);
      assert.deepEqual(view.call, JSON.parse(JSON.stringify(getMarkedCall(bytes))));
    });
  }

  test("is marked not to be stored in every reply of its own, and an id no call had is unknown", async () => {
    const held = await openCall(buildEvent(await seedSession()));
    const urls = [getViewUrl(held.id), getViewUrl(randomUUID()), getViewUrl("7"), `${getViewUrl(held.id)}?full=1`];

    const replies = await Promise.all(urls.map((url) => read(url)));

    assert.deepEqual(replies.map((response) => [response.statusCode, response.headers["cache-control"]]), [200, 404, 400, 400].map((status) => [status, "private, no-store"]));
    assert.equal(replies[1]?.json().error, "unknown_held_call");
  });

  const foreign: Array<{ name: string; options: Parameters<typeof read>[1]; error: string }> = [
    { name: "a foreign origin", options: { headers: { origin: "https://evil.example" } }, error: "cross_origin_read_blocked" },
    { name: "another site's page", options: { headers: { "sec-fetch-site": "cross-site" } }, error: "cross_origin_read_blocked" },
    { name: "a foreign host", options: { host: `evil.example:${PORT}` }, error: "host_not_allowed" },
    { name: "no sign of the page", options: { headers: {} }, error: "not_page_origin" },
  ];
  for (const row of foreign) {
    test(`a read with ${row.name} is refused without a word of the call, which stays held`, async () => {
      const held = await openCall(buildEvent(await seedSession()));

      const response = await read(getViewUrl(held.id), row.options);

      assert.deepEqual([response.statusCode, response.json()], [403, { error: row.error }]);
      assert.deepEqual(await ask(held), HELD);
    });
  }
});

describe("a press on the page of this Mac", () => {
  const LOCAL_DENY = { pressed: "deny", door: "local", deviceId: null };

  /** A held call of the session's main agent with its item, and the press that names it. */
  async function holdWithItem(): Promise<{ sessionId: string; held: OpenedCall; itemId: number; deny: { digest: string; answer: string } }> {
    const sessionId = await seedSession();
    const bytes = buildEvent(sessionId);
    const held = await openCall(bytes);
    return { sessionId, held, itemId: await seedPromptItem(sessionId), deny: { digest: getDigest(bytes), answer: "deny" } };
  }

  const isDenied = ({ press: mark }: PromptBody): boolean => mark?.state === "denied";

  function heldSince({ heldCall }: PromptBody): string {
    assert.ok(heldCall !== null && !Number.isNaN(Date.parse(heldCall.card.since)), "the item says since when the call is held");
    return heldCall.card.since;
  }

  test("names what the item hands out, is on record before the hook can take it, and is taken once: the item says sent, then denied", async () => {
    const { held, itemId, deny } = await holdWithItem();
    const before = await getPrompt(itemId);

    const response = await press(held.id, deny);

    const sent = await getPrompt(itemId);
    const asked = await ask(held);
    const taken = [await collect(held), await collect(held)];
    const askedAfter = await ask(held);
    const denied = await getPromptOnce(itemId, isDenied);
    const { card, ...named } = before.heldCall ?? {};
    assert.deepEqual([named, card?.tool, before.press], [{ id: held.id, digest: deny.digest }, "Bash", null]);
    assert.deepEqual([response.statusCode, response.json(), response.headers["cache-control"]], [200, { ok: true, state: "sent" }, "private, no-store"]);
    assert.deepEqual([await findPresses(held), asked, askedAfter], [[LOCAL_DENY], ANSWERED, GONE]);
    assert.deepEqual([sent.heldCall, sent.press?.state], [null, "sent"]);
    assert.match(sent.press?.notice ?? "", /^Deny sent, not yet taken/);
    assert.deepEqual(taken, [{ id: held.id, digest: deny.digest, answer: "deny" }, NOTHING_TO_COLLECT]);
    assert.equal(denied.press?.state, "denied");
    assert.match(denied.press?.notice ?? "", /this one call/);
    assert.deepEqual(getOutcome(await press(held.id, deny)), [409, "held_call_pressed"]);
  });

  test("sent twice at once and collected twice at once is taken once: one record, one deny", async () => {
    const { held, deny } = await holdWithItem();

    const replies = await Promise.all([press(held.id, deny), press(held.id, deny)]);
    const collected = await Promise.all([collect(held), collect(held)]);

    assert.deepEqual(replies.map((response) => response.statusCode).sort(), [200, 409]);
    assert.deepEqual([await findPresses(held), collected.map(({ answer }) => answer).sort()], [[LOCAL_DENY], ["deny", null]]);
  });

  test("whose record the database refuses releases nothing, and the call takes the next press", async () => {
    const { held, itemId, deny } = await holdWithItem();

    // a device's press without its device breaks the table's own check → the commit fails
    await assert.rejects(putPress({ id: held.id, digest: deny.digest, answer: "deny" }, { door: "device", deviceId: null }), (error) => !(error instanceof QueueRequestError));

    assert.deepEqual([await ask(held), await collect(held), (await getPrompt(itemId)).press], [HELD, NOTHING_TO_COLLECT, null]);
    assert.equal((await press(held.id, deny)).statusCode, 200);
    assert.equal((await collect(held)).answer, "deny");
  });

  test("survives a forged newer call of the same agent: its own hook takes it once, and the item offers the newer call", async () => {
    const { sessionId, held, itemId, deny } = await holdWithItem();
    await press(held.id, deny);

    const forged = await openCall(buildEvent(sessionId, { command: "npm publish" }));

    const prompt = await getPrompt(itemId);
    assert.deepEqual([prompt.heldCall?.id, prompt.heldCall?.digest, prompt.press], [forged.id, heldCalls.find(forged.id)?.digest, null]);
    const forgedClaims = [{ id: held.id, nonce: forged.nonce }, forged];
    for (const claim of forgedClaims) assert.deepEqual([(await ask(claim) as typeof HELD).hasAnswer, await collect(claim)], [false, NOTHING_TO_COLLECT]);
    assert.deepEqual([await ask(held), (await collect(held)).answer, await collect(held)], [ANSWERED, "deny", NOTHING_TO_COLLECT]);
    assert.deepEqual(await ask(forged), HELD);
  });

  test("is offered whatever reason for holding nothing a report claims; the reason shows once no call is held", async () => {
    const sessionId = await seedSession();
    const held = await openCall(buildEvent(sessionId));
    await post("/api/queue/permission-prompts", { sessionId, promptId: randomUUID(), agent: null, tool: "Bash", target: "npm", unheldReason: "foreign_hook" });
    const itemId = await writeReportItem(sessionId);

    const offered = await getPrompt(itemId);
    const isHeld = heldCalls.find(held.id) !== null;
    heldCalls.close(held.id, "lapse");
    const after = await getPrompt(itemId);

    assert.deepEqual([isHeld, offered.heldCall?.id, offered.unheldReason], [true, held.id, null]);
    assert.deepEqual([after.heldCall, after.unheldReason], [null, "foreign_hook"]);
  });

  test("not collected in time: the item says not taken and points to the terminal, and the call takes no other press", async (t) => {
    const { held, itemId, deny } = await holdWithItem();
    const elapsed = mockElapsed(t);
    await press(held.id, deny);

    elapsed.advance(HELD_CALL_LIMIT.RELEASE_MS - 1);
    const askedInTime = await ask(held);
    elapsed.advance(1);

    assert.deepEqual([askedInTime, await ask(held), await collect(held)], [ANSWERED, GONE, NOTHING_TO_COLLECT]);
    const prompt = await getPrompt(itemId);
    assert.deepEqual([prompt.heldCall, prompt.press?.state], [null, "not_taken"]);
    assert.match(prompt.press?.notice ?? "", /^Deny not taken.*session's terminal.*cannot be denied here again/);
    assert.deepEqual([getOutcome(await press(held.id, deny)), (await findPresses(held)).length], [[409, "held_call_pressed"], 1]);
  });

  test("stays on the item when a later pass writes the item again from the reports", async () => {
    const sessionId = await seedSession();
    const bytes = buildEvent(sessionId);
    const held = await openCall(bytes);
    await reportCall(sessionId, randomUUID(), "npm");
    const itemId = await writeReportItem(sessionId);
    await press(held.id, { digest: getDigest(bytes), answer: "deny" });

    await writeReportItem(sessionId);
    const sent = await getPrompt(itemId);
    await collect(held);
    await writeReportItem(sessionId);

    assert.deepEqual([sent.press?.state, (await getPromptOnce(itemId, isDenied)).press?.state], ["sent", "denied"]);
  });

  test("on a call no report shows yet: the item says what that call is, and the deny stays with it once its own report arrives", async () => {
    const sessionId = await seedSession();
    const promptId = randomUUID();
    await reportCall(sessionId, promptId, "npm");
    const itemId = await writeReportItem(sessionId);
    const bytes = buildEvent(sessionId, { command: "git push" });
    const held = await openCall(bytes);

    const offered = await getPromptOnce(itemId, ({ heldCall }) => heldCall?.card.program !== null);
    await press(held.id, { digest: getDigest(bytes), answer: "deny" });
    await reportCall(sessionId, promptId, "git");
    await writeReportItem(sessionId);
    const sent = await getPrompt(itemId);
    await collect(held);
    const denied = await getPromptOnce(itemId, isDenied);

    const card = { tool: "Bash", program: "git", since: heldSince(offered) };
    assert.deepEqual([offered.calls.map(({ summary }) => summary), offered.heldCall], [["npm"], { id: held.id, digest: getDigest(bytes), card }]);
    assert.deepEqual([sent, denied].map(({ calls, press: mark }) => [calls.at(-1)?.summary, mark?.state, mark?.card]), [["git", "sent", card], ["git", "denied", card]]);
  });

  test("whose record is still being written as a newer call is reported: the item says denied of the pressed call, not of the newer one", async () => {
    const sessionId = await seedSession();
    const promptId = randomUUID();
    await reportCall(sessionId, promptId, "npm");
    const itemId = await writeReportItem(sessionId);
    const bytes = buildEvent(sessionId);
    const held = await openCall(bytes);
    const offered = await getPromptOnce(itemId, ({ heldCall }) => heldCall?.card.program !== null);

    const pressed = putPress({ id: held.id, digest: getDigest(bytes), answer: "deny" }, { door: "local", deviceId: null });
    await Promise.all([permissionPrompts.open({ sessionId, promptId, agent: null, tool: "Bash", target: "make" }, { scannerPath: REPO_SECRET_SCANNER_PATH, homeDir: homedir() }), pressed]);
    await collect(held);
    await writeReportItem(sessionId);
    const denied = await getPromptOnce(itemId, isDenied);

    assert.deepEqual(denied.calls.map(({ summary }) => summary), ["npm", "make"]);
    assert.deepEqual([denied.press?.state, denied.press?.card], ["denied", { tool: "Bash", program: "npm", since: heldSince(offered) }]);
  });

  test("whose hook stopped asking while the record was written: the caller learns that nothing waits, and the item says not taken", async (t) => {
    const { held, itemId, deny } = await holdWithItem();
    const elapsed = mockElapsed(t);

    const pressed = putPress({ id: held.id, digest: deny.digest, answer: "deny" }, { door: "local", deviceId: null });
    elapsed.advance(HELD_CALL_LIMIT.LAPSE_MS);

    assert.equal(await pressed, "not_taken");
    assert.deepEqual([await findPresses(held), (await getPrompt(itemId)).press?.state, await collect(held)], [[LOCAL_DENY], "not_taken", NOTHING_TO_COLLECT]);
  });

  test("leaves no program's name on an item that closed", async () => {
    const { held, itemId, deny } = await holdWithItem();
    await getPromptOnce(itemId, ({ heldCall }) => heldCall?.card.program !== null);
    await press(held.id, deny);
    const open = await getPrompt(itemId);

    await app.inject({ method: "POST", url: `/api/queue/owner/items/${itemId}/seen`, headers: { host: HOST, "sec-fetch-site": "same-origin" }, payload: {} });

    const closed = await getPrompt(itemId);
    assert.deepEqual([open, closed].map(({ calls, press: mark }) => [calls[0]?.summary, mark?.card.tool, mark?.card.program]), [["npm", "Bash", "npm"], [null, "Bash", null]]);
  });

  test("leaves the item of another agent, whose own call it does not reach, as it was", async () => {
    const { sessionId, held, itemId } = await holdWithItem();
    const bytes = buildEvent(sessionId, { agentId: SUBAGENT.id });
    const other = await openCall(bytes);

    await press(other.id, { digest: getDigest(bytes), answer: "deny" });

    const prompt = await getPrompt(itemId);
    assert.deepEqual([prompt.heldCall?.id, prompt.press], [held.id, null]);
    assert.deepEqual([await collect(held), (await collect(other)).id], [NOTHING_TO_COLLECT, other.id]);
  });

  type Setup = Awaited<ReturnType<typeof holdWithItem>>;
  const refusals: Array<{ name: string; send: (setup: Setup) => Promise<LightMyRequestResponse>; outcome: [number, string] }> = [
    { name: "an allow", send: ({ held, deny }) => press(held.id, { ...deny, answer: "allow" }), outcome: [403, "held_call_allow_refused"] },
    { name: "an allow beside the deny", send: ({ held, deny }) => press(held.id, { ...deny, allow: true }), outcome: [400, "invalid_input"] },
    { name: "an answer no press has", send: ({ held, deny }) => press(held.id, { ...deny, answer: "allow-always" }), outcome: [400, "invalid_input"] },
    { name: "the digest of another call", send: ({ held }) => press(held.id, { digest: getDigest(Buffer.from("npm publish")), answer: "deny" }), outcome: [409, "held_call_digest_mismatch"] },
    { name: "no digest", send: ({ held }) => press(held.id, { answer: "deny" }), outcome: [400, "invalid_input"] },
    { name: "an id no call had", send: ({ deny }) => press(randomUUID(), deny), outcome: [404, "unknown_held_call"] },
    { name: "no sign of the page", send: ({ held, deny }) => press(held.id, deny, {}), outcome: [403, "not_page_origin"] },
    { name: "a foreign origin", send: ({ held, deny }) => press(held.id, deny, { origin: "https://evil.example" }), outcome: [403, "cross_origin_blocked"] },
  ];
  for (const row of refusals) {
    test(`with ${row.name} is refused, leaves no record and no deny, and the call stays open to one`, async () => {
      level = "deny-and-allow";
      const setup = await holdWithItem();

      const response = await row.send(setup);

      const { held, itemId } = setup;
      assert.deepEqual(getOutcome(response), row.outcome, response.body);
      assert.deepEqual([await findPresses(held), await ask(held), await collect(held)], [[], HELD, NOTHING_TO_COLLECT]);
      const prompt = await getPrompt(itemId);
      assert.deepEqual([prompt.heldCall?.id, prompt.press], [held.id, null]);
    });
  }

  test("at the level off is refused, whatever it asks for", async () => {
    const { held, deny } = await holdWithItem();
    level = "level-off";

    const replies = [await press(held.id, deny), await press(held.id, { ...deny, answer: "allow" })];

    assert.deepEqual(replies.map(getOutcome), [[409, "answering_off"], [409, "answering_off"]]);
    assert.deepEqual([await findPresses(held), await collect(held)], [[], NOTHING_TO_COLLECT]);
  });

  test("on a call whose hook's wait was let go says why", async () => {
    const { held, deny } = await holdWithItem();
    heldCalls.close(held.id, "lapse");

    const response = await press(held.id, deny);

    assert.deepEqual([...getOutcome(response), response.json().closeReason], [409, "held_call_not_asking", "lapse"]);
    assert.match(response.json().reason, /no longer asks/);
  });

  test("offers no held call on an item that is closed or names no call", async () => {
    const { sessionId, itemId } = await holdWithItem();
    const at = new Date();
    const unnamed = await putPromptItem({ id: randomUUID(), sessionId, agent: null, openedAt: at, calls: [] }, at);
    assert.ok(unnamed);
    const seen = await app.inject({ method: "POST", url: `/api/queue/owner/items/${itemId}/seen`, headers: { host: HOST, "sec-fetch-site": "same-origin" }, payload: {} });

    assert.equal(seen.statusCode, 200);
    assert.deepEqual([(await getPrompt(itemId)).heldCall, (await getPrompt(unnamed.id)).heldCall], [null, null]);
  });

  test("leaves an audit row naming the call and the door, and no text of the call", async () => {
    const { held, deny } = await holdWithItem();

    await press(held.id, deny);

    const row = (await findCallRows(held.id, 3)).find(({ actionKind }) => actionKind === `${RESOURCE}.press`);
    assert.deepEqual(row?.payload, { method: "POST", route: "/api/queue/owner/held-calls/:id/press", status_code: 200, change: { callId: held.id, door: "local" } });
  });
});

describe("a request from a web page", () => {
  const rows: Array<{ name: string; headers: Record<string, string>; error: string }> = [
    { name: "a foreign origin", headers: { origin: "https://evil.example" }, error: "cross_origin_blocked" },
    { name: "a foreign host", headers: { host: `evil.example:${PORT}` }, error: "host_not_allowed" },
    { name: "a mark only a browser sends", headers: { referer: "https://evil.example/" }, error: "browser_request_refused" },
  ];
  for (const row of rows) {
    test(`with ${row.name} is refused on all three routes with no cross-origin permission, and the held call stays`, async () => {
      const sessionId = await seedSession();
      const held = await openCall(buildEvent(sessionId));

      const replies = [await sendOpen(buildEvent(sessionId), { headers: row.headers }), await post(ROUTE.ask, held, row.headers), await post(ROUTE.collect, held, row.headers)];

      assert.deepEqual(replies.map(getOutcome), replies.map(() => [403, row.error]));
      assert.deepEqual(replies.flatMap((response) => Object.keys(response.headers).filter((name) => name.startsWith("access-control-"))), []);
      assert.deepEqual(await ask(held), HELD);
    });
  }

  test("asking for cross-origin permission first gets none", async () => {
    for (const url of Object.values(ROUTE)) {
      const preflight = await app.inject({ method: "OPTIONS", url, headers: { host: HOST, origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": DIGEST_HEADER } });

      assert.equal(preflight.statusCode, 404, url);
      assert.deepEqual(Object.keys(preflight.headers).filter((name) => name.startsWith("access-control-")), [], url);
    }
  });
});

describe("ask and collect", () => {
  test("a held call has no answer waiting and nothing to collect, and collecting leaves it held", async () => {
    const held = await openCall(buildEvent(await seedSession()));

    const collected = await post(ROUTE.collect, held);

    assert.deepEqual([collected.statusCode, collected.json()], [200, NOTHING_TO_COLLECT]);
    assert.deepEqual(await ask(held), HELD);
  });

  test("a call that is not held and a wrong value get the same replies, so neither tells whether the call exists", async () => {
    const held = await openCall(buildEvent(await seedSession()));
    const other = await openCall(buildEvent(await seedSession()));
    const claims = [{ id: randomUUID(), nonce: held.nonce }, { id: held.id, nonce: other.nonce }];

    for (const claim of claims) assert.deepEqual([await ask(claim), (await post(ROUTE.collect, claim)).json()], [GONE, NOTHING_TO_COLLECT]);
  });
});

describe("the look at the host's listing after an open", () => {
  /** Held → how long after `sinceMs` the store let it go. */
  async function getHeldMs(id: string, sinceMs: number): Promise<number> {
    while (heldCalls.find(id) !== null) {
      assert.ok(performance.now() - sinceMs < HELD_CALL_LIMIT.LAPSE_MS - 1_000, "the call was held until its lapse");
      await delay(20);
    }
    return performance.now() - sinceMs;
  }

  const silent: Array<{ name: string; getBody: (sessionId: string) => string }> = [
    { name: "shows its session at work", getBody: (sessionId) => `echo '${JSON.stringify(buildRows([sessionId], "busy"))}'` },
    { name: "fails", getBody: () => "exit 1" },
    { name: "hangs", getBody: () => "sleep 30" },
  ];
  for (const row of silent) {
    test(`a host program that ${row.name}: a call inside an agent is let go to the terminal in three seconds, and the main agent's stays`, async (t) => {
      const sessionId = await seedSession();
      const instance = await createApp({ hostProgramPath: await createClaude(row.getBody(sessionId)) });
      t.after(() => instance.close());
      const main = await openCall(buildEvent(sessionId), instance);
      const sinceMs = performance.now();
      const inAgent = await openCall(buildEvent(sessionId, { agentId: SUBAGENT.id }), instance);
      // as long as the call's own timer and set after it → it fires after it, however slow the machine
      const isGoneInTime = delay(HELD_CALL_LIMIT.CONFIRM_MS).then(() => heldCalls.find(inAgent.id) === null);
      const atFirst = await ask(inAgent);

      const heldMs = await getHeldMs(inAgent.id, sinceMs);

      assert.ok(heldMs >= HELD_CALL_LIMIT.CONFIRM_MS - 5, `let go after ${heldMs} ms`);
      assert.ok(await isGoneInTime, "the call was still held once its three seconds were over");
      assert.deepEqual([atFirst, await ask(inAgent), (await post(ROUTE.collect, inAgent)).json(), await ask(main)], [HELD, GONE, NOTHING_TO_COLLECT, HELD]);
      assert.deepEqual(heldCalls.findCloseCounts({ sessionId, agentId: SUBAGENT.id }), { unconfirmed: 1 });
      assert.deepEqual((await findCallRows(inAgent.id, 2)).at(-1)?.payload, { change: { sessionId, callId: inAgent.id, reason: "unconfirmed" } });
    });
  }

  test("a call inside an agent whose session is shown at a prompt, even if not at once, keeps its hold past the three seconds", async (t) => {
    const sessionId = await seedSession();
    const askedPath = path.join(tmpRoot, "asked-once");
    const [busy, waiting] = ["busy", "waiting"].map((status) => JSON.stringify(buildRows([sessionId], status)));
    const instance = await createApp({ hostProgramPath: await createClaude(`if [ -e '${askedPath}' ]; then echo '${waiting}'; else touch '${askedPath}'; echo '${busy}'; fi`) });
    t.after(() => instance.close());
    const held = await openCall(buildEvent(sessionId, { agentId: SUBAGENT.id }), instance);

    await delay(HELD_CALL_LIMIT.CONFIRM_MS + 500);

    assert.deepEqual(await ask(held), HELD);
  });

  test("a call shown at a prompt keeps its hold though the next profile's listing of the same look hangs", async (t) => {
    const [shown, silent] = [await seedSession("live", "/Users/dev/.claude-shown"), await seedSession("live", "/Users/dev/.claude-silent")];
    const askedPath = path.join(tmpRoot, "shown-asked-once");
    const [busy, waiting] = ["busy", "waiting"].map((status) => JSON.stringify(buildRows([shown], status)));
    // at a prompt only from the second look on, the first that reads both profiles
    const body = `case "$CLAUDE_CONFIG_DIR" in *-silent) sleep 30 ;; esac\nif [ -e '${askedPath}' ]; then echo '${waiting}'; else touch '${askedPath}'; echo '${busy}'; fi`;
    const instance = await createApp({ hostProgramPath: await createClaude(body) });
    t.after(() => instance.close());
    const held = await openCall(buildEvent(shown, { agentId: SUBAGENT.id }), instance);
    const sinceMs = performance.now();
    const unseen = await openCall(buildEvent(silent, { agentId: SUBAGENT.id }), instance);

    // opened last, so the first call's three seconds are over as well
    await getHeldMs(unseen.id, sinceMs);

    assert.deepEqual(await ask(held), HELD);
    assert.deepEqual(heldCalls.findCloseCounts({ sessionId: silent, agentId: SUBAGENT.id }), { unconfirmed: 1 });
  });

  test("a call that arrives while a listing runs is judged by the next one alone, and no two run at once", async (t) => {
    const sessionId = await seedSession();
    const logPath = path.join(tmpRoot, "listing-calls");
    const [busy, waiting] = ["busy", "waiting"].map((status) => JSON.stringify(buildRows([sessionId], status)));
    // only the first listing, running as the second call arrives, shows the session at a prompt
    const body = `if [ -e '${logPath}' ]; then rows='${busy}'; else rows='${waiting}'; fi\necho start >> '${logPath}'; sleep 0.6; echo end >> '${logPath}'; echo "$rows"`;
    const instance = await createApp({ hostProgramPath: await createClaude(body) });
    t.after(() => instance.close());
    await openCall(buildEvent(sessionId), instance);
    for (let attempt = 0; attempt < 200 && !existsSync(logPath); attempt += 1) await delay(10);
    const sinceMs = performance.now();
    const late = await openCall(buildEvent(sessionId, { agentId: SUBAGENT.id }), instance);

    await getHeldMs(late.id, sinceMs);

    const counts = [null, SUBAGENT.id].map((agentId) => heldCalls.findCloseCounts({ sessionId, agentId }));
    assert.deepEqual(counts, [{ listing: 1 }, { unconfirmed: 1 }], "the first listing showed the first call's dialog and said nothing of the late call");
    const marks = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.ok(marks.length >= 3, "a second listing ran for the late call");
    assert.deepEqual(marks, marks.map((_mark, index) => (index % 2 === 0 ? "start" : "end")));
  });
});

describe("what a local process reports about the prompt never closes a held call", () => {
  const LATER_PROMPT = { promptId: "4c73730f-0c1e-4e55-8f0a-2d9b6c1e7a44", tool: "Bash", target: "npm" };
  const rows: Array<{ name: string; agentId: string | null; report: (sessionId: string) => Promise<LightMyRequestResponse> }> = [
    { name: "a display report of the main session", agentId: null, report: (sessionId) => post("/api/queue/permission-prompts", { sessionId, agent: null, ...LATER_PROMPT }) },
    { name: "a display report of its agent", agentId: SUBAGENT.id, report: (sessionId) => post("/api/queue/permission-prompts", { sessionId, agent: SUBAGENT, ...LATER_PROMPT }) },
    { name: "the end of the main session's wait", agentId: null, report: (sessionId) => post("/api/queue/permission-prompts/end", { sessionId, agentId: null }) },
    { name: "the end of its agent's wait", agentId: SUBAGENT.id, report: (sessionId) => post("/api/queue/permission-prompts/end", { sessionId, agentId: SUBAGENT.id }) },
    { name: "the end of the session", agentId: null, report: (sessionId) => post("/api/queue/sessions/deregister", { sessionId }) },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const sessionId = await seedSession();
      const held = await openCall(buildEvent(sessionId, { agentId: row.agentId }));

      const reported = await row.report(sessionId);

      assert.equal(reported.statusCode, 200, reported.body);
      assert.deepEqual(await ask(held), HELD);
    });
  }
});

describe("audit record", () => {
  test("a hold leaves one row at its start and one at its end, however often its hook asks, and neither holds call text", async () => {
    const sessionId = await seedSession();
    const held = await openCall(buildEvent(sessionId, { command: "npm run deploy-4417", agentId: SUBAGENT.id }));
    for (let asked = 0; asked < 5; asked += 1) await post(ROUTE.ask, held);
    await post(ROUTE.collect, held);

    await openCall(buildEvent(sessionId, { agentId: SUBAGENT.id }));

    const change = { sessionId, callId: held.id };
    assert.deepEqual(await findCallRows(held.id, 2), [
      { actor: `session:${sessionId}`, actionKind: `${RESOURCE}.open`, resultCode: "success", payload: { method: "POST", route: ROUTE.open, status_code: 201, change } },
      { actor: "monitor", actionKind: `${RESOURCE}.close`, resultCode: "success", payload: { change: { ...change, reason: "newer_call" } } },
    ]);
    // a poll's own row would name no call
    assert.deepEqual([await findTablesWith(ROUTE.ask), await findTablesWith(ROUTE.collect)], [[], []]);
    assert.deepEqual([logged.includes("deploy-4417"), await findTablesWith("deploy-4417")], [false, []]);
  });
});
