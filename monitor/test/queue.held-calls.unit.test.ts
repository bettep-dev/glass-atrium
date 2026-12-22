// Held-call store: the digest rule against the shared examples, the unchangeable record, the one-time value, a name given
// twice, the caps, the lapse and the one call held per agent.
// Runner: npx tsx --test test/queue.held-calls.unit.test.ts (no database)

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { QueueRequestError } from "../src/server/queue/errors.js";
import { HELD_CALL_LIMIT, HeldCallRepository } from "../src/server/queue/held-calls.js";
import type { NameRepeat } from "../src/server/queue/repeated-names.js";

const { CALL_BYTES, SESSION_CALLS, MACHINE, LAPSE_MS } = HELD_CALL_LIMIT;
const SESSION_ID = "8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13";
const EXAMPLES: { calls: Array<{ name: string; base64: string; sha256: string; repeat: NameRepeat }> } = JSON.parse(
  readFileSync(new URL("./fixtures/held-call-digests.json", import.meta.url), "utf8"),
);

// node:crypto directly, not the module's digest → a fixture does not lean on the code under test
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function createStore() {
  const clock = { at: new Date("2026-11-25T05:56:12.345Z"), elapsedMs: 0 };
  const store = new HeldCallRepository(() => clock.at, () => clock.elapsedMs);
  const advance = (ms: number) => {
    clock.at = new Date(clock.at.getTime() + ms);
    clock.elapsedMs += ms;
  };
  return { store, clock, advance };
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

    assert.deepEqual(Object.keys(store.find(id) ?? {}).sort(), ["agentId", "answers", "bytes", "digest", "id", "openedAt", "sessionId"]);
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
