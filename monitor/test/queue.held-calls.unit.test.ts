// Held-call store: the digest rule against the shared examples, the unchangeable record, the one-time value, a name given
// twice, the caps, the lapse, the one call held per agent, the closes with their counts, and the one release of a pressed deny.
// Runner: npx tsx --test test/queue.held-calls.unit.test.ts (no database)

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import Fastify, { type FastifyInstance } from "fastify";

import { logger } from "../src/server/logger.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { QueueRequestError } from "../src/server/queue/errors.js";
import { getMarkedCall } from "../src/server/queue/call-marks.js";
import { type CloseReason, HELD_CALL_LIMIT, type HeldCallAnswer, HeldCallRepository, type OpenedCall, heldCalls } from "../src/server/queue/held-calls.js";
import type { NameRepeat } from "../src/server/queue/event-values.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { TEST_DB_SELECTED_ENV } from "../src/server/test-db-guard.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const { CALL_BYTES, SESSION_CALLS, MACHINE, LAPSE_MS, RELEASE_MS, COUNTED_AGENTS, CLOSED_CALLS } = HELD_CALL_LIMIT;
const MONITOR_PORT = 16149;
const MONITOR_HOST = `127.0.0.1:${MONITOR_PORT}`;
const SESSION_ID = "8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13";
const MAIN = { sessionId: SESSION_ID, agentId: null };
const EXAMPLES: { calls: Array<{ name: string; base64: string; sha256: string; repeat: NameRepeat }> } = JSON.parse(
  readFileSync(new URL("./fixtures/held-call-digests.json", import.meta.url), "utf8"),
);

// node:crypto directly, not the module's digest → a fixture does not lean on the code under test
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function createStore() {
  const clock = { at: new Date("2026-11-25T05:56:12.345Z"), elapsedMs: 0 };
  const ends: unknown[] = [];
  const store = new HeldCallRepository((call, reason) => ends.push({ ...call, reason }), () => clock.at, () => clock.elapsedMs);
  const advance = (ms: number) => {
    clock.at = new Date(clock.at.getTime() + ms);
    clock.elapsedMs += ms;
  };
  return { store, clock, ends, advance };
}

function buildEvent(fields: Record<string, unknown> = {}): Buffer {
  return Buffer.from(
    JSON.stringify({
      session_id: SESSION_ID,
      cwd: "/srv/shop",
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      ...fields,
    }),
  );
}

/** An event of exactly `size` bytes. */
function buildSizedEvent(size: number, fields: Record<string, unknown> = {}): Buffer {
  const padding = size - buildEvent({ ...fields, tool_input: { command: "" } }).length;
  return buildEvent({ ...fields, tool_input: { command: "x".repeat(padding) } });
}

/** An event naming `field` twice, `first` and `last` being JSON text; the last value is the one a parser keeps. */
function buildRepeatingEvent(field: string, first: string, last: string, { isInToolInput = false } = {}): Buffer {
  const twice = `"${field}":${first},"${field}":${last}`;
  const text = buildEvent(isInToolInput ? { tool_input: "TWICE" } : { [field]: "TWICE" }).toString("utf8");
  return Buffer.from(isInToolInput ? text.replace('"TWICE"', `{${twice}}`) : text.replace(`"${field}":"TWICE"`, twice));
}

const open = (store: HeldCallRepository, bytes: Uint8Array) => store.open(bytes, sha256(bytes));

function getRefusal(act: () => unknown): QueueRequestError {
  try {
    act();
  } catch (error) {
    assert.ok(error instanceof QueueRequestError, `expected a QueueRequestError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the call to be refused");
}

/** Every audit row a writer tries, in order: with no test database selected the client refuses each one, and its writer logs what it was for. */
function getTriedAuditRows(t: TestContext): unknown[] {
  const tried: unknown[] = [];
  const marker = process.env[TEST_DB_SELECTED_ENV];
  delete process.env[TEST_DB_SELECTED_ENV];
  t.after(() => {
    if (marker !== undefined) process.env[TEST_DB_SELECTED_ENV] = marker;
  });
  t.mock.method(logger, "warn", ({ err, ...row }: { err: Error }) => {
    assert.match(err.message, /^\[test-db-guard\]/);
    tried.push(row);
  });
  return tried;
}

/** The queue routes behind the audit hook, as the monitor serves them; they share the process's one store. */
async function createRouteApp(t: TestContext): Promise<FastifyInstance> {
  const app = Fastify({ loggerInstance: logger, disableRequestLogging: true });
  t.after(() => app.close());
  registerAuditLogHook(app);
  await registerQueueRoutes(app, {
    port: MONITOR_PORT,
    homeDir: "/srv/home",
    cliPath: "/srv/atrium-queue.sh",
    imageDir: "/srv/images",
    scannerPath: REPO_SECRET_SCANNER_PATH,
    hostProgramPath: null,
  });
  return app;
}

describe("digest rule", () => {
  for (const example of EXAMPLES.calls.filter(({ repeat }) => repeat !== "message")) {
    test(`${example.name}: held under the shared digest, which a browser computes alike, with its bytes unchanged`, async () => {
      const { store } = createStore();
      const bytes = Buffer.from(example.base64, "base64");

      const held = store.find(store.open(bytes, example.sha256).id);

      assert.ok(held);
      assert.equal(held.digest, example.sha256);
      assert.deepEqual(Buffer.from(held.bytes), bytes);
      const inBrowser = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(held.bytes));
      assert.equal(Buffer.from(inBrowser).toString("hex"), held.digest);
    });
  }

  test("every shared digest is the SHA-256 of its example's bytes", () => {
    assert.deepEqual(EXAMPLES.calls.map(({ base64 }) => sha256(Buffer.from(base64, "base64"))), EXAMPLES.calls.map((example) => example.sha256));
  });

  test("only the compact example survives parsing and writing out again", () => {
    const survivors = EXAMPLES.calls.filter(({ base64, sha256: expected }) => {
      const text = Buffer.from(base64, "base64").toString("utf8");
      return sha256(Buffer.from(JSON.stringify(JSON.parse(text)))) === expected;
    });

    assert.deepEqual(survivors.map((example) => example.name), ["compact call of the main session"]);
  });

  test("a call whose sent digest is not its bytes' is refused and leaves the agent's held call standing", () => {
    const { store } = createStore();
    const held = open(store, buildEvent());

    const refusal = getRefusal(() => store.open(buildEvent({ tool_input: { command: "npm run build" } }), sha256(buildEvent())));

    assert.equal(refusal.code, "held_call_digest_mismatch");
    assert.notEqual(store.find(held.id), null);
  });
});

describe("unchangeable record", () => {
  test("neither the sender's buffer nor a read copy changes what the store holds", () => {
    const { store, clock } = createStore();
    const sent = buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" });
    const original = Buffer.from(sent);
    const { id } = open(store, sent);
    const read = store.find(id);
    assert.ok(read);

    sent.fill(0);
    read.bytes.fill(0);
    read.openedAt.setTime(0);
    for (const card of [read.card, store.findPressable({ sessionId: SESSION_ID, agentId: "a7c3e9f1d2b4c6e8" })?.card]) Object.assign(card ?? {}, { tool: "changed" });
    Object.assign(read, { digest: "0".repeat(64), agentId: null, sessionId: randomUUID(), answers: [] });

    const reread = store.find(id);
    assert.ok(reread);
    assert.deepEqual(
      { ...reread, bytes: Buffer.from(reread.bytes) },
      {
        id,
        sessionId: SESSION_ID,
        agentId: "a7c3e9f1d2b4c6e8",
        digest: sha256(original),
        bytes: original,
        openedAt: clock.at,
        answers: ["deny", "allow"],
        sessionKind: null,
        card: { tool: "Bash", program: null, since: clock.at.toISOString() },
      },
    );
  });
});

describe("one-time value", () => {
  test("values made for the same event at the same instant share no byte position", () => {
    const values = Array.from({ length: 64 }, () => Buffer.from(open(createStore().store, buildEvent()).nonce, "base64url"));

    for (const value of values) assert.equal(value.length, 32);
    // a counter, a time stamp or a fixed part would leave a position constant
    for (let position = 0; position < 32; position += 1) {
      assert.ok(new Set(values.map((value) => value[position])).size > 1, `byte ${position} never varies`);
    }
  });

  test("a value opens its own call only", () => {
    const { store } = createStore();
    const main = open(store, buildEvent());
    const agent = open(store, buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" }));

    assert.equal(store.ask(agent.id, main.nonce), false);
    assert.equal(store.ask(agent.id, ""), false);
    assert.equal(store.ask(agent.id, agent.nonce), true);
  });

  test("a read record has no field for the one-time value", () => {
    const { store } = createStore();
    const { id } = open(store, buildEvent());

    assert.deepEqual(Object.keys(store.find(id) ?? {}).sort(), ["agentId", "answers", "bytes", "card", "digest", "id", "openedAt", "sessionId", "sessionKind"]);
  });
});

describe("input", () => {
  // at most 10 characters: the JSON parser's message quotes no more of its input
  const PLANTED = "leak-4417";
  const rows: Array<{ name: string; bytes: Uint8Array }> = [
    { name: "text that is no JSON", bytes: Buffer.from(`${PLANTED} {`) },
    { name: "bytes that are no UTF-8", bytes: Buffer.concat([buildEvent({ note: PLANTED }).subarray(0, -2), Buffer.from([0xff]), Buffer.from('"}')]) },
    { name: "a leading byte-order mark", bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buildEvent({ note: PLANTED })]) },
    { name: "another event of the host", bytes: buildEvent({ hook_event_name: "PreToolUse", note: PLANTED }) },
    { name: "a session id that is no UUID", bytes: buildEvent({ session_id: PLANTED }) },
    { name: "an agent named without an id", bytes: buildEvent({ agent_id: null, note: PLANTED }) },
  ];
  for (const row of rows) {
    test(`${row.name} is refused with none of its text in the error`, () => {
      const refusal = getRefusal(() => open(createStore().store, row.bytes));

      assert.equal(refusal.code, "held_call_malformed");
      assert.ok(!`${refusal.message} ${refusal.stack} ${String(refusal.cause)}`.includes(PLANTED));
    });
  }
});

describe("a name given twice", () => {
  const AGENT_IDS = { first: "a7c3e9f1d2b4c6e8", last: "b8d4fa02e3c5d7f9" };

  for (const { name, base64, repeat } of EXAMPLES.calls.filter((example) => example.repeat !== "message")) {
    test(`${name}: ${repeat === "none" ? "both answers stay open" : "a deny is the only answer"}`, () => {
      const { store } = createStore();

      const held = store.find(open(store, Buffer.from(base64, "base64")).id);

      assert.deepEqual(held?.answers, repeat === "none" ? ["deny", "allow"] : ["deny"]);
    });
  }

  for (const { name, base64, sha256: digest } of EXAMPLES.calls.filter((example) => example.repeat === "message")) {
    test(`${name}: refused under its shared digest`, () => {
      const refusal = getRefusal(() => createStore().store.open(Buffer.from(base64, "base64"), digest));

      assert.equal(refusal.code, "held_call_repeated_name");
    });
  }

  test("inside the tool input it still closes the agent's older call", () => {
    const { store } = createStore();
    const older = open(store, buildEvent());

    open(store, buildRepeatingEvent("command", '"npm test"', '"npm run build"', { isInToolInput: true }));

    assert.equal(store.find(older.id), null);
  });

  // JSON text of the two values; the held calls belong to the main session and to both agents
  const rows = [
    { name: "agent id", field: "agent_id", first: JSON.stringify(AGENT_IDS.first), last: JSON.stringify(AGENT_IDS.last) },
    { name: "session id", field: "session_id", first: JSON.stringify(randomUUID()), last: JSON.stringify(SESSION_ID) },
    { name: "working directory", field: "cwd", first: '"/srv/shop"', last: '"/srv/bank"' },
    { name: "event name", field: "hook_event_name", first: '"PreToolUse"', last: '"PermissionRequest"' },
    { name: "tool name", field: "tool_name", first: '"Read"', last: '"Bash"' },
    { name: "tool input", field: "tool_input", first: '{"command":"npm test"}', last: '{"command":"npm run build"}' },
    { name: "field the store does not read", field: "permission_mode", first: '"default"', last: '"plan"' },
  ];
  for (const row of rows) {
    test(`a repeated ${row.name} is not held and closes no call`, () => {
      const { store } = createStore();
      const held = [{}, { agent_id: AGENT_IDS.first }, { agent_id: AGENT_IDS.last }].map((agent) => open(store, buildEvent(agent)));

      const refusal = getRefusal(() => open(store, buildRepeatingEvent(row.field, row.first, row.last)));

      assert.deepEqual([refusal.statusCode, refusal.code], [422, "held_call_repeated_name"]);
      assert.ok(held.every(({ id }) => store.find(id) !== null));
    });
  }
});

describe("caps", () => {
  test("a call is held up to the size cap and refused one byte past it", () => {
    const { store } = createStore();
    const held = open(store, buildSizedEvent(CALL_BYTES));

    assert.equal(store.find(held.id)?.bytes.length, CALL_BYTES);
    assert.equal(getRefusal(() => open(store, buildSizedEvent(CALL_BYTES + 1, { agent_id: "a7c3e9f1d2b4c6e8" }))).code, "held_call_size");
  });

  const rows: Array<{ name: string; count: number; build: (index: number) => Buffer; next: Buffer }> = [
    {
      name: "session",
      count: SESSION_CALLS,
      build: (index) => buildEvent({ agent_id: `agent-${index}` }),
      next: buildEvent(),
    },
    {
      name: "machine",
      count: MACHINE.CALLS,
      build: () => buildEvent({ session_id: randomUUID() }),
      next: buildEvent(),
    },
    {
      name: "machine's byte",
      count: MACHINE.BYTES / CALL_BYTES,
      build: () => buildSizedEvent(CALL_BYTES, { session_id: randomUUID() }),
      next: buildEvent(),
    },
  ];
  for (const row of rows) {
    test(`at the ${row.name} cap a further agent's call is refused, every held one stays, and a held agent's next call still enters`, () => {
      const { store } = createStore();
      const events = Array.from({ length: row.count }, (_, index) => row.build(index));
      const held = events.map((event) => open(store, event));

      assert.equal(getRefusal(() => open(store, row.next)).code, "held_call_cap");

      assert.ok(held.every(({ id }) => store.find(id) !== null));
      const [firstEvent] = events;
      assert.ok(firstEvent);
      assert.notEqual(store.find(open(store, firstEvent).id), null);
    });
  }

  test("a lapsed call no longer counts toward a cap", () => {
    const { store, advance } = createStore();
    for (let index = 0; index < SESSION_CALLS; index += 1) open(store, buildEvent({ agent_id: `agent-${index}` }));

    advance(LAPSE_MS);

    assert.notEqual(store.find(open(store, buildEvent()).id), null);
  });
});

describe("lapse", () => {
  test("a call stays while its hook keeps asking and is gone once the asking stops", () => {
    const { store, advance } = createStore();
    const { id, nonce } = open(store, buildEvent());
    for (let asked = 0; asked < 3; asked += 1) {
      advance(LAPSE_MS - 1);
      assert.equal(store.ask(id, nonce), true);
    }

    advance(LAPSE_MS);

    assert.equal(store.ask(id, nonce), false);
    assert.equal(store.find(id), null);
  });

  test("an ask with a wrong value keeps no call alive", () => {
    const { store, advance } = createStore();
    const { id } = open(store, buildEvent());
    advance(LAPSE_MS - 1);
    store.ask(id, "wrong");

    advance(1);

    assert.equal(store.find(id), null);
  });

  const rows = [
    { name: "back", offsetMs: -3_600_000 },
    { name: "forward", offsetMs: 3_600_000 },
  ];
  for (const row of rows) {
    test(`with the wall clock set ${row.name} by an hour a call lapses neither sooner nor later`, () => {
      const { store, clock, advance } = createStore();
      const { id } = open(store, buildEvent());

      clock.at = new Date(clock.at.getTime() + row.offsetMs);

      advance(LAPSE_MS - 1);
      assert.notEqual(store.find(id), null, "gone before its time");
      advance(1);
      assert.equal(store.find(id), null, "held past its time");
    });
  }

  test("a sweep removes the lapsed calls alone and counts them", () => {
    const { store, advance } = createStore();
    open(store, buildEvent());
    advance(1);
    const later = open(store, buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" }));

    advance(LAPSE_MS - 1);

    assert.equal(store.deleteLapsed(), 1);
    assert.notEqual(store.find(later.id), null);
  });
});

describe("one held call per agent", () => {
  test("an agent's new call, even an identical one, closes its older one and no other agent's", () => {
    const { store } = createStore();
    const older = open(store, buildEvent());
    const others = [buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" }), buildEvent({ session_id: randomUUID() })].map((event) => open(store, event));

    const newer = open(store, buildEvent());

    assert.equal(store.find(older.id), null);
    assert.equal(store.ask(older.id, older.nonce), false);
    assert.equal(store.ask(newer.id, older.nonce), false);
    assert.ok([newer, ...others].every(({ id }) => store.find(id) !== null));
  });

  test("a new call too large to hold still closes the older one", () => {
    const { store } = createStore();
    const older = open(store, buildEvent());

    assert.equal(getRefusal(() => open(store, buildSizedEvent(CALL_BYTES + 1))).code, "held_call_size");

    assert.equal(store.find(older.id), null);
  });
});

describe("what the store keeps of a call's wait", () => {
  test("the latest sighting stays, through a later ask and an older sighting told late, and no other call is seen", () => {
    const { store, advance } = createStore();
    const seen = open(store, buildEvent());
    advance(1_000);
    const other = open(store, buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" }));

    store.setSeen(seen.id, 900);
    store.setSeen(seen.id, 400);
    store.ask(seen.id, seen.nonce);

    assert.deepEqual(store.findWaits(), [
      { id: seen.id, sessionId: SESSION_ID, agentId: null, openedMs: 0, seenMs: 900 },
      { id: other.id, sessionId: SESSION_ID, agentId: "a7c3e9f1d2b4c6e8", openedMs: 1_000, seenMs: null },
    ]);
  });

  test("a sighting of a closed call brings nothing back", () => {
    const { store } = createStore();
    const { id } = open(store, buildEvent());
    store.close(id, "listing");

    store.setSeen(id, 900);

    assert.deepEqual([store.findWaits(), store.find(id)], [[], null]);
  });
});

describe("closes", () => {
  type Context = ReturnType<typeof createStore> & Record<"closing" | "other", OpenedCall>;
  const closers: Array<{ reason: CloseReason; close: (context: Context) => void }> = [
    { reason: "newer_call", close: ({ store }) => open(store, buildEvent()) },
    {
      reason: "lapse",
      close: ({ store, advance, other }) => {
        advance(LAPSE_MS - 1);
        store.ask(other.id, other.nonce);
        advance(1);
      },
    },
    { reason: "listing", close: ({ store, closing }) => store.close(closing.id, "listing") },
    { reason: "unconfirmed", close: ({ store, closing }) => store.close(closing.id, "unconfirmed") },
    { reason: "press", close: ({ store, closing }) => store.close(closing.id, "press") },
    { reason: "session_end", close: ({ store, closing }) => store.close(closing.id, "session_end") },
  ];
  for (const { reason, close } of closers) {
    test(`by ${reason}: the call is gone for its hook, counted and reported once under that reason, and another agent's stays as it was`, () => {
      const context = createStore();
      const { store, ends } = context;
      const closing = open(store, buildEvent());
      const other = open(store, buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" }));
      const otherBefore = store.find(other.id);

      close({ ...context, closing, other });
      // Closing a closed call changes neither its reason nor its count
      store.close(closing.id, "press");

      assert.equal(store.ask(closing.id, closing.nonce), false);
      assert.equal(store.find(closing.id), null);
      assert.deepEqual(store.findCloseCounts(MAIN), { [reason]: 1 });
      assert.deepEqual(ends, [{ id: closing.id, sessionId: SESSION_ID, reason }]);
      assert.deepEqual(store.find(other.id), otherBefore);
    });
  }

  test("the request that opens a hold and the end of one try one audit row each, and the polls of its hook none", async (t) => {
    const tried = getTriedAuditRows(t);
    const app = await createRouteApp(t);
    const bytes = buildEvent();
    const held = heldCalls.open(bytes, sha256(bytes));
    const poll = async (route: string) => (await app.inject({ method: "POST", url: `/api/queue/held-calls/${route}`, headers: { host: MONITOR_HOST }, payload: { ...held } })).json();

    const replies = [await poll("ask"), await poll("ask"), await poll("collect")];
    await app.inject({ method: "POST", url: "/api/queue/held-calls/open", headers: { host: MONITOR_HOST } });
    heldCalls.close(held.id, "listing");

    assert.deepEqual(replies, [{ isHeld: true, hasAnswer: false }, { isHeld: true, hasAnswer: false }, { answer: null }]);
    assert.deepEqual(tried, [{ url: "/api/queue/held-calls/open" }, { sessionId: SESSION_ID, callId: held.id, reason: "listing" }]);
  });

  test("a lapse nobody met before is in the counts read first", () => {
    const { store, advance } = createStore();
    open(store, buildEvent());

    advance(LAPSE_MS);

    assert.deepEqual(store.findCloseCounts(MAIN), { lapse: 1 });
  });

  test("every call an agent's newer one replaced is counted, for that agent alone", () => {
    const { store } = createStore();
    const other = { sessionId: SESSION_ID, agentId: "a7c3e9f1d2b4c6e8" };
    for (const event of [buildEvent(), buildEvent({ agent_id: other.agentId }), buildEvent(), buildEvent(), buildEvent()]) open(store, event);

    assert.deepEqual(store.findCloseCounts(MAIN), { newer_call: 3 });
    assert.deepEqual(store.findCloseCounts(other), {});
  });

  test("a refused call that closes nothing counts nothing", () => {
    const { store } = createStore();
    open(store, buildEvent());

    getRefusal(() => store.open(buildEvent(), sha256(Buffer.from("npm test"))));
    getRefusal(() => open(store, buildEvent().subarray(0, -1)));
    getRefusal(() => open(store, buildRepeatingEvent("cwd", '"/srv/shop"', '"/srv/bank"')));

    assert.deepEqual(store.findCloseCounts(MAIN), {});
  });

  test("past the limit the count longest without a close goes, never that of an agent with a held call", () => {
    const { store } = createStore();
    const closeAs = (agentId: string) => store.close(open(store, buildEvent({ agent_id: agentId })).id, "press");
    const findCounts = (agentId: string) => store.findCloseCounts({ sessionId: SESSION_ID, agentId });
    open(store, buildEvent());
    open(store, buildEvent());
    for (let index = 0; index < COUNTED_AGENTS - 1; index += 1) closeAs(`agent-${index}`);
    closeAs("agent-0");

    closeAs("agent-new");

    assert.deepEqual(store.findCloseCounts(MAIN), { newer_call: 1 });
    assert.deepEqual(["agent-0", "agent-1", "agent-2", "agent-new"].map(findCounts), [{ press: 2 }, {}, { press: 1 }, { press: 1 }]);
  });

  test("a closed call keeps whose it was and why it ended, none of its text, and an unknown or held one has no such record", () => {
    const { store } = createStore();
    const first = open(store, buildEvent());
    const second = open(store, buildEvent());

    assert.deepEqual(store.findClosed(first.id), { ...MAIN, reason: "newer_call" });
    assert.deepEqual([store.findClosed(second.id), store.findClosed("6f1d2c3b-0000-4000-8000-000000000000")], [null, null]);
  });

  test("a lapse nobody met before is in the record of closed calls read first", () => {
    const { store, advance } = createStore();
    const { id } = open(store, buildEvent());
    advance(LAPSE_MS);

    assert.equal(store.findClosed(id)?.reason, "lapse");
  });

  test("past the limit the record of the call that closed first goes", () => {
    const { store } = createStore();
    const ids = Array.from({ length: CLOSED_CALLS + 1 }, () => {
      const { id } = open(store, buildEvent());
      store.close(id, "press");
      return id;
    });

    assert.deepEqual([ids[0], ids[1], ids.at(-1)].map((id = "") => store.findClosed(id)?.reason ?? null), [null, "press", "press"]);
  });

  test("a read count changes nothing the store keeps", () => {
    const { store } = createStore();
    store.close(open(store, buildEvent()).id, "press");

    Object.assign(store.findCloseCounts(MAIN), { press: 9 });

    assert.deepEqual(store.findCloseCounts(MAIN), { press: 1 });
  });
});

describe("answers of a call that is not whole", () => {
  const rows: Array<{ name: string; fields: Record<string, unknown>; isWhole: boolean }> = [
    { name: "a whole call", fields: {}, isWhole: true },
    { name: "a tool name that is no string", fields: { tool_name: null }, isWhole: true },
    { name: "no tool name", fields: { tool_name: undefined }, isWhole: false },
    { name: "no tool input", fields: { tool_input: undefined }, isWhole: false },
    { name: "a tool input that is a list", fields: { tool_input: ["npm test"] }, isWhole: false },
    { name: "a tool input that is null", fields: { tool_input: null }, isWhole: false },
  ];
  for (const { name, fields, isWhole } of rows) {
    test(`${name}: ${isWhole ? "has a view and takes a deny" : "has neither a view nor an answer, and a press on it is refused"}`, () => {
      const { store } = createStore();
      const bytes = buildEvent(fields);
      const { id } = open(store, bytes);

      assert.deepEqual([getMarkedCall(new Uint8Array(bytes)) !== null, store.find(id)?.answers.includes("deny")], [isWhole, isWhole]);
      if (!isWhole) assert.equal(getRefusal(() => store.createRelease({ id, digest: sha256(bytes), answer: "deny" })).code, "held_call_no_deny");
      assert.equal(store.findPressable(MAIN)?.id, isWhole ? id : undefined);
    });
  }
});

describe("what a card says of a held call", () => {
  const DEPS = { scannerPath: REPO_SECRET_SCANNER_PATH, homeDir: "/Users/dev" };
  const credential = `${["gh", "p_"].join("")}${"a1".repeat(18)}`;
  const rows: Array<{ name: string; bytes: Buffer; tool: string | null; program: string | null }> = [
    { name: "a shell command", bytes: buildEvent({ tool_input: { command: "  npm run deploy --prod" } }), tool: "Bash", program: "npm" },
    { name: "a command that starts a second program", bytes: buildEvent({ tool_input: { command: "npm test && rm -r build" } }), tool: "Bash", program: null },
    { name: "a command that runs another inside it", bytes: buildEvent({ tool_input: { command: "echo $(whoami)" } }), tool: "Bash", program: null },
    { name: "a setting before the program", bytes: buildEvent({ tool_input: { command: "STAGE=live npm test" } }), tool: "Bash", program: null },
    { name: "a program given by its path", bytes: buildEvent({ tool_input: { command: "/srv/shop/run.sh" } }), tool: "Bash", program: null },
    { name: "a first word with a credential's shape", bytes: buildEvent({ tool_input: { command: `${credential} test` } }), tool: "Bash", program: null },
    { name: "a command given twice", bytes: buildRepeatingEvent("command", '"rm -r build"', '"npm test"', { isInToolInput: true }), tool: "Bash", program: null },
    { name: "a command that is no string", bytes: buildEvent({ tool_input: { command: 7 } }), tool: "Bash", program: null },
    { name: "a write", bytes: buildEvent({ tool_name: "Write", tool_input: { file_path: "/srv/shop/a.txt", command: "npm" } }), tool: "Write", program: null },
    { name: "a tool name with a hidden character", bytes: buildEvent({ tool_name: "Ba\u200bsh" }), tool: "Ba\uFFFDsh", program: null },
    { name: "a tool name that is no string", bytes: buildEvent({ tool_name: null }), tool: null, program: null },
  ];
  for (const { name, bytes, tool, program } of rows) {
    test(`${name}: the tool${program === null ? " alone" : " and the program"}, read from the held bytes, with the time it was held`, async () => {
      const { store, clock } = createStore();
      const { id } = open(store, bytes);
      const since = clock.at.toISOString();
      const atOnce = store.findPressable(MAIN);

      await store.putProgram(id, DEPS);

      assert.deepEqual(atOnce, { id, digest: sha256(bytes), card: { tool, program: null, since } });
      assert.deepEqual(store.findPressable(MAIN)?.card, { tool, program, since });
      assert.deepEqual(store.createRelease({ id, digest: sha256(bytes), answer: "deny" }).card, { tool, program, since });
    });
  }

  test("a call that closed or was asked for while its program was searched: nothing comes back, and no ask is lost", async () => {
    const { store, advance } = createStore();
    const closed = open(store, buildEvent());
    const asked = open(store, buildEvent({ agent_id: "a7c3e9f1d2b4c6e8" }));

    const searches = [closed, asked].map(({ id }) => store.putProgram(id, DEPS));
    store.close(closed.id, "listing");
    advance(LAPSE_MS - 1);
    store.ask(asked.id, asked.nonce);
    await Promise.all(searches);
    advance(LAPSE_MS - 1);

    assert.deepEqual([store.find(closed.id), store.find(asked.id)?.card.program], [null, "npm"]);
  });
});

describe("a pressed deny", () => {
  const SUBAGENT_ID = "a7c3e9f1d2b4c6e8";
  const press = (store: HeldCallRepository, { id }: OpenedCall, bytes: Uint8Array = buildEvent()) => store.createRelease({ id, digest: sha256(bytes), answer: "deny" });
  const collect = (store: HeldCallRepository, { id, nonce }: OpenedCall) => store.collect(id, nonce);

  test("is collected once by the call's own value and never again, with the call's id and digest in it", () => {
    const { store, ends } = createStore();
    const held = open(store, buildEvent());
    const other = open(store, buildEvent({ agent_id: SUBAGENT_ID }));

    const pressed = press(store, held);
    store.setReleased(held.id);

    const { card: _card, ...record } = pressed;
    assert.deepEqual({ ...record, nonceHash: Buffer.from(record.nonceHash).toString("hex") }, { ...MAIN, nonceHash: sha256(Buffer.from(held.nonce)) });
    assert.deepEqual([store.ask(held.id, held.nonce), store.hasAnswer(held.id, held.nonce)], [true, true]);
    assert.deepEqual([store.hasAnswer(held.id, other.nonce), store.collect(held.id, other.nonce), store.collect(other.id, other.nonce)], [false, null, null]);
    assert.deepEqual([collect(store, held), collect(store, held)], [{ id: held.id, digest: sha256(buildEvent()), answer: "deny" }, null]);
    assert.deepEqual([store.ask(held.id, held.nonce), store.hasAnswer(held.id, held.nonce), store.hasRelease(held.id)], [false, false, false]);
    assert.deepEqual(ends, [{ id: held.id, sessionId: SESSION_ID, reason: "press" }]);
  });

  test("of two identical calls of two agents reaches the pressed one alone", () => {
    const { store } = createStore();
    const events = [buildEvent({ agent_id: SUBAGENT_ID }), buildEvent({ agent_id: "b8d4fa02e3c5d7f9" })];
    const [pressed, other] = events.map((event) => open(store, event));
    assert.ok(pressed && other);

    press(store, pressed, events[0]);
    store.setReleased(pressed.id);

    assert.equal(collect(store, other), null);
    assert.equal(store.ask(other.id, other.nonce), true);
    assert.equal(collect(store, pressed)?.id, pressed.id);
  });

  test("whose press is not recorded gives its hook nothing, and one whose record failed leaves the call held and open to a press", () => {
    const { store } = createStore();
    const held = open(store, buildEvent());

    press(store, held);
    const meanwhile = [store.ask(held.id, held.nonce), store.hasAnswer(held.id, held.nonce), collect(store, held), store.findPressable(MAIN), getRefusal(() => press(store, held)).code];
    store.deleteRelease(held.id);

    assert.deepEqual(meanwhile, [true, false, null, null, "held_call_pressed"]);
    assert.deepEqual([store.findPressable(MAIN)?.id, store.findPressable(MAIN)?.digest, collect(store, held)], [held.id, sha256(buildEvent()), null]);
    assert.equal(press(store, held).sessionId, SESSION_ID);
  });

  const closers: Array<{ name: string; close: (store: HeldCallRepository, held: OpenedCall) => unknown }> = [
    { name: "a forged newer call of the same agent", close: (store) => open(store, buildEvent()) },
    { name: "the host's listing", close: (store, held) => store.close(held.id, "listing") },
    { name: "the end of the three seconds", close: (store, held) => store.close(held.id, "unconfirmed") },
  ];
  for (const { name, close } of closers) {
    for (const isRecordedFirst of [true, false]) {
      test(`survives ${name} ${isRecordedFirst ? "after" : "before"} its record is written, and is collected exactly once`, () => {
        const { store, advance } = createStore();
        const held = open(store, buildEvent());
        press(store, held);

        if (isRecordedFirst) store.setReleased(held.id);
        close(store, held);
        if (!isRecordedFirst) store.setReleased(held.id);
        advance(1);

        assert.equal(store.ask(held.id, held.nonce), true);
        assert.deepEqual([collect(store, held)?.answer, collect(store, held)], ["deny", null]);
      });
    }
  }

  test("closes nothing of the newer call it met", () => {
    const { store } = createStore();
    const held = open(store, buildEvent());
    press(store, held);
    const newer = open(store, buildEvent());

    store.setReleased(held.id);

    assert.deepEqual([store.findPressable(MAIN)?.id, collect(store, newer), store.ask(newer.id, newer.nonce)], [newer.id, null, true]);
  });

  const waits: Array<{ name: string; quietMs: number; isAsking: boolean; livesMs: number }> = [
    { name: "a hook that asks on but does not collect", quietMs: 0, isAsking: true, livesMs: RELEASE_MS },
    { name: "a hook silent since the press", quietMs: 0, isAsking: false, livesMs: RELEASE_MS },
    { name: "a hook silent since long before the press", quietMs: LAPSE_MS - 1_000, isAsking: false, livesMs: 1_000 },
  ];
  for (const { name, quietMs, isAsking, livesMs } of waits) {
    test(`waits ${livesMs} ms for ${name}, then is gone for good and the call takes no second press`, () => {
      const { store, advance } = createStore();
      const held = open(store, buildEvent());
      advance(quietMs);
      press(store, held);
      store.setReleased(held.id);

      advance(livesMs - 1);
      if (isAsking) store.ask(held.id, held.nonce);
      const isWaiting = store.hasRelease(held.id);
      advance(1);

      assert.deepEqual([isWaiting, store.hasRelease(held.id), store.ask(held.id, held.nonce), collect(store, held)], [true, false, false, null]);
      assert.equal(getRefusal(() => press(store, held)).code, "held_call_pressed");
    });
  }

  test("is still taken from the owner up to the lapse after the hook's last ask, and then waits for that hook only until the lapse", () => {
    const outcomes = [0, 5_000, LAPSE_MS - 1, LAPSE_MS].map((lateMs) => {
      const { store, advance } = createStore();
      const held = open(store, buildEvent());
      advance(lateMs);
      try {
        press(store, held);
      } catch (error) {
        assert.ok(error instanceof QueueRequestError);
        return [lateMs, error.code];
      }
      store.setReleased(held.id);
      let waitedMs = 0;
      for (; store.hasRelease(held.id); waitedMs += 1) advance(1);
      return [lateMs, waitedMs];
    });

    assert.deepEqual(outcomes, [[0, RELEASE_MS], [5_000, RELEASE_MS], [LAPSE_MS - 1, 1], [LAPSE_MS, "held_call_not_asking"]]);
  });

  test("is lost with the store, as in a restart: the new one knows neither the call nor its value", () => {
    const { store } = createStore();
    const held = open(store, buildEvent());
    press(store, held);
    store.setReleased(held.id);

    const { store: restarted } = createStore();

    assert.deepEqual([collect(restarted, held), restarted.ask(held.id, held.nonce), restarted.hasRelease(held.id)], [null, false, false]);
    assert.deepEqual([getRefusal(() => press(restarted, held))].map(({ statusCode, code }) => [statusCode, code]), [[404, "unknown_held_call"]]);
  });
});

describe("a press that is refused", () => {
  const DIGEST = sha256(buildEvent());

  const closed: Array<{ reason: CloseReason; code: string }> = [
    { reason: "newer_call", code: "held_call_closed" },
    { reason: "listing", code: "held_call_closed" },
    { reason: "unconfirmed", code: "held_call_closed" },
    { reason: "session_end", code: "held_call_closed" },
    { reason: "lapse", code: "held_call_not_asking" },
    { reason: "press", code: "held_call_pressed" },
  ];
  for (const { reason, code } of closed) {
    test(`on a call closed by ${reason} says so`, () => {
      const { store } = createStore();
      const { id } = open(store, buildEvent());
      store.close(id, reason);

      const refusal = getRefusal(() => store.createRelease({ id, digest: DIGEST, answer: "deny" }));

      assert.deepEqual([refusal.statusCode, refusal.code, refusal.facts], [409, code, { closeReason: reason }]);
      assert.match(refusal.message, /terminal/);
    });
  }

  test("under the digest of the call drawn before, after the agent's newer one took its place, touches neither", () => {
    const { store } = createStore();
    const drawn = open(store, buildEvent());
    const newer = open(store, buildEvent({ tool_input: { command: "npm publish" } }));

    const refusals = [drawn.id, newer.id].map((id) => getRefusal(() => store.createRelease({ id, digest: DIGEST, answer: "deny" })).code);

    assert.deepEqual(refusals, ["held_call_closed", "held_call_digest_mismatch"]);
    assert.deepEqual([store.findPressable(MAIN)?.id, store.hasRelease(drawn.id), store.hasRelease(newer.id)], [newer.id, false, false]);
  });

  const allows: Array<{ name: string; bytes?: Buffer; answers?: HeldCallAnswer[]; kind: string | null; code: string }> = [
    { name: "a call of an interactive session", kind: "interactive", code: "held_call_allow_refused" },
    { name: "a call whose session no listing named", kind: null, code: "held_call_allow_refused" },
    { name: "a call in a background session, with that as the reason", kind: "background", code: "held_call_background_session" },
    {
      name: "a call that gives a name twice inside its tool input",
      bytes: buildRepeatingEvent("command", '"npm publish"', '"npm test"', { isInToolInput: true }),
      answers: ["deny"],
      kind: "interactive",
      code: "held_call_allow_refused",
    },
  ];
  for (const { name, bytes = buildEvent(), answers = ["deny", "allow"], kind, code } of allows) {
    test(`as it asks for an allow: ${name}; the call still takes a deny`, () => {
      const { store } = createStore();
      const held = open(store, bytes);
      if (kind !== null) store.setSessionKind(held.id, kind);
      assert.deepEqual(store.find(held.id)?.answers, answers);

      const refusal = getRefusal(() => store.createRelease({ id: held.id, digest: sha256(bytes), answer: "allow" }));

      assert.deepEqual([refusal.statusCode, refusal.code], [403, code]);
      assert.deepEqual([store.hasRelease(held.id), store.collect(held.id, held.nonce)], [false, null]);
      store.createRelease({ id: held.id, digest: sha256(bytes), answer: "deny" });
      store.setReleased(held.id);
      assert.equal(store.collect(held.id, held.nonce)?.answer, "deny");
    });
  }
});
