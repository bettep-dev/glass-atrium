// The sender of the browser notifications on a hand-moved clock: what is announced and when, what a push service's answer
// changes, what the production switch of remote access says to it, and what never leads to a call. Database, key file, push service
// and this Mac's network are stand-ins in memory.
// Runner: npx tsx --test test/queue.push-sender.unit.test.ts

import test, { type TestContext, after, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { inspect } from "node:util";

import { logger } from "../src/server/logger.js";
import { WAITING_KINDS, type WaitingItem, type WaitingKind, toWaitingItems } from "../src/server/queue/items.js";
import type { PushAnswer } from "../src/server/queue/push-call.js";
import type { PushKeyState, PushSigner } from "../src/server/queue/push-key.js";
import { type PushMessage, buildPushMessage, buildPushRequest } from "../src/server/queue/push-message.js";
import { PUSH_PACE, PushSender, type PushSenderDeps, getPaceKey } from "../src/server/queue/push-sender.js";
import { PushStoreError, type PushTarget } from "../src/server/queue/push-subscriptions.js";
import { getLineHash, secretRequests } from "../src/server/queue/scan-approvals.js";
import type { AccessState, RemoteAccessSwitch } from "../src/server/remote/start.js";
import { DEVICE_ID, bootSwitch, leaveTrustedNetwork, resolveForSwitch, trustAfterConfigOff, turnOffFromDevice, turnOn } from "./lib/production-switch.js";
import { APPLE_PUSH_HOST, buildBrowserKeys, buildPushAddress, buildPushRow, openPushBody } from "./lib/push-fixtures.js";
import { deleteDirectory } from "./lib/remove-dir.js";

const START = Date.parse("2026-12-27T09:30:15.250Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const ACCEPTED: PushAnswer = { status: 201, retryAfterMs: 0 };

const signer: PushSigner = { publicKey: buildBrowserKeys(200).p256dh, sign: () => Buffer.alloc(64, 1) };

interface Call {
  readonly at: number;
  readonly browser: number;
  readonly message: PushMessage;
  /** what the push service itself sees of the message */
  readonly sent: { readonly length: number; readonly headers: object };
}

function buildTarget(browser: number, change: Partial<PushTarget> = {}): PushTarget {
  return { id: BigInt(browser), ...buildPushRow(browser), ...change };
}

/** The queue, its subscribed browsers and the push service in memory; `answer` is the service's word for each call. */
class World {
  clock = START;
  waiting: WaitingItem[] = [];
  key: PushKeyState<PushSigner> = { state: "ready", key: signer };
  remoteState: AccessState = "on";
  answer: (browser: number) => PushAnswer | Promise<PushAnswer> = () => ACCEPTED;
  itemReads = 0;
  keyReads = 0;
  readonly rows = new Map<bigint, PushTarget>();
  readonly calls: Call[] = [];

  readonly deps: PushSenderDeps = {
    now: () => this.clock,
    store: {
      findSubscriptions: async () => [...this.rows.values()],
      findSubscription: async (id) => this.rows.get(id) ?? null,
      setLastAnnouncedItem: async (id, itemId) => {
        const row = this.rows.get(id);
        if (row !== undefined && row.lastAnnouncedItemId < itemId) this.rows.set(id, { ...row, lastAnnouncedItemId: itemId });
      },
      deleteSubscription: async (id) => this.rows.delete(id),
      deleteEveryDeviceSubscription: async () => {
        for (const row of this.rows.values()) if (row.remoteDeviceId !== null) this.rows.delete(row.id);
      },
    },
    getRemoteState: () => this.remoteState,
    findWaitingItems: async () => {
      this.itemReads += 1;
      return [...this.waiting].sort((a, b) => Number(a.id - b.id));
    },
    getSigner: async () => {
      this.keyReads += 1;
      return this.key;
    },
    call: async ({ address, body, headers }) => {
      const browser = Number([...this.rows.values()].find((row) => row.address === address)?.id);
      const message = JSON.parse(openPushBody(body, browser).content) as PushMessage;
      this.calls.push({ at: this.clock, browser, message, sent: { length: body.length, headers } });
      return this.answer(browser);
    },
  };

  sender = new PushSender(this.deps);

  constructor(...browsers: number[]) {
    for (const browser of browsers) this.rows.set(BigInt(browser), buildTarget(browser));
  }

  add(kind: WaitingKind, ...ids: number[]): void {
    this.waiting.push(...ids.map((id) => ({ id: BigInt(id), kind })));
  }

  close(id: number): void {
    this.waiting = this.waiting.filter((item) => item.id !== BigInt(id));
  }

  /** A pass now and one per tick until `ms` have gone by. */
  async pass(ms = 0): Promise<void> {
    await this.sender.runPass();
    for (const end = this.clock + ms; this.clock < end; ) {
      this.clock += PUSH_PACE.TICK_MS;
      await this.sender.runPass();
    }
  }

  getGaps(): number[] {
    return this.calls.slice(1).map((call, index) => call.at - (this.calls[index]?.at ?? 0));
  }

  getAnnounced(browser: number): number {
    return Number(this.rows.get(BigInt(browser))?.lastAnnouncedItemId);
  }
}

/** @returns the log lines so far about whole passes, oldest first, never those about one browser */
function recordProblems(t: TestContext): () => unknown[][] {
  const lines: unknown[][] = [];
  const record = (...line: unknown[]): void => {
    if (!inspect(line).includes("subscriptionId")) lines.push(line);
  };
  for (const level of ["info", "warn"] as const) t.mock.method(logger, level, record);
  return () => lines;
}

describe("what waits for the owner", () => {
  const row = { id: 41n, kind: "decision", isApprovalClass: false, secretRequestId: null, promptReportId: null } as const;
  const rows = [
    { name: "an approval", row: { ...row, isApprovalClass: true }, kind: "approval" },
    { name: "a permission prompt", row: { ...row, kind: "report", promptReportId: randomUUID() }, kind: "prompt" },
    { name: "a decision", row, kind: "decision" },
    { name: "a report", row: { ...row, kind: "report" }, kind: "report" },
  ] as const;
  for (const { name, row: stored, kind } of rows) {
    test(`${name} is of the kind ${kind}`, () => {
      assert.deepEqual(toWaitingItems([stored]), [{ id: 41n, kind }]);
    });
  }

  test("a secret approval counts as an approval while its request is linked, and not at all before and after", (t) => {
    const text = "export const dbHost = 1;";
    const secretRequestId = secretRequests.create({
      sessionId: randomUUID(),
      agent: { id: "a1b2c3", type: "glass-atrium-dev-node" },
      path: "/Users/dev/projects/shop/src/config/database.ts",
      rule: "SEC-013",
      lines: [{ text, hash: getLineHash(text) }],
    });
    t.after(() => secretRequests.delete(secretRequestId));
    const read = () => toWaitingItems([{ ...row, isApprovalClass: true, secretRequestId }]);
    const before = read();
    secretRequests.link(secretRequestId);
    const linked = read();
    secretRequests.delete(secretRequestId);
    assert.deepEqual([before, linked, read()], [[], [{ id: 41n, kind: "approval" }], []]);
  });
});

describe("what is announced", () => {
  for (const kind of WAITING_KINDS) {
    test(`one ${kind} is announced once, not again while it stays open or is brought up to date under its number`, async () => {
      const world = new World(1);
      world.add(kind, 41);
      await world.pass(2 * HOUR_MS);
      assert.deepEqual(world.calls.map(({ message }) => [message.newCount, message.item]), [[1, { id: 41, kind }]]);
      assert.equal(world.getAnnounced(1), 41);
    });
  }

  test("an item waits out a slow insert before it is announced, and then goes at once", async () => {
    const world = new World(1);
    world.add("decision", 41);
    await world.pass(PUSH_PACE.SETTLE_MS - PUSH_PACE.TICK_MS);
    assert.deepEqual(world.calls, []);
    await world.pass(PUSH_PACE.TICK_MS);
    assert.equal(world.calls.length, 1);
  });

  test("a lower number that is committed after a higher one is still announced", async () => {
    const world = new World(1);
    world.add("report", 42);
    await world.pass(PUSH_PACE.SETTLE_MS - PUSH_PACE.TICK_MS);
    world.add("approval", 41);
    await world.pass(HOUR_MS);
    assert.deepEqual(world.calls.map(({ message }) => [message.newCount, message.waiting.approval]), [[2, 1]]);
    assert.equal(world.getAnnounced(1), 42);
  });

  test("an item answered before the send drops out", async () => {
    const world = new World(1);
    world.add("approval", 41);
    await world.pass(PUSH_PACE.TICK_MS);
    world.close(41);
    await world.pass(HOUR_MS);
    assert.deepEqual(world.calls, []);
  });

  test("every message counts all items that wait at that moment, those not announced yet included", async () => {
    const world = new World(1);
    world.add("decision", 41);
    await world.pass(PUSH_PACE.TICK_MS);
    world.add("report", 42, 43);
    await world.pass(PUSH_PACE.TICK_MS);
    assert.deepEqual(world.calls.map(({ message }) => message), [{ newCount: 1, item: { id: 41, kind: "decision" }, waiting: { approval: 0, prompt: 0, decision: 1, report: 2 } }]);
  });

  test("a restart announces nothing twice and loses nothing that came just before it", async () => {
    const world = new World(1);
    world.add("approval", 41);
    await world.pass(MINUTE_MS);
    world.add("approval", 42);
    await world.pass(PUSH_PACE.TICK_MS);
    world.sender = new PushSender(world.deps);
    await world.pass(HOUR_MS);
    assert.deepEqual(world.calls.map(({ message }) => message.item?.id), [41, 42]);
  });
});

describe("how often", () => {
  test("a steady stream leads to at most one attempt a minute, and to every item in the end", async () => {
    const world = new World(1);
    for (let id = 1; id <= 60; id += 1) {
      world.add(id % 7 === 0 ? "approval" : "decision", id);
      await world.pass(PUSH_PACE.TICK_MS);
    }
    await world.pass(2 * MINUTE_MS);
    assert.ok(world.getGaps().length >= 3 && world.getGaps().every((gap) => gap >= MINUTE_MS), `gaps: ${world.getGaps()}`);
    assert.equal(world.getAnnounced(1), 60);
  });

  test("new reports alone wait ten minutes from the last one; an approval among them goes within the minute", async () => {
    const world = new World(1);
    let id = 0;
    const addReports = async (count: number): Promise<void> => {
      for (let made = 0; made < count; made += 1) {
        world.add("report", (id += 1));
        await world.pass(PUSH_PACE.TICK_MS);
      }
    };
    await addReports(180);
    assert.deepEqual(world.getGaps(), [10 * MINUTE_MS]);
    const before = world.calls.length;
    world.add("approval", (id += 1));
    const askedAt = world.clock;
    await addReports(24);
    const sent = world.calls[before];
    assert.ok(sent !== undefined && sent.at - askedAt <= MINUTE_MS, "the approval was not announced within the minute");
    assert.equal(sent.message.waiting.approval, 1);
  });

  test("a device's rows share one clock, this computer's browsers have one each", () => {
    const keys = [buildTarget(1), buildTarget(2), buildTarget(3, { remoteDeviceId: 1n }), buildTarget(4, { remoteDeviceId: 1n })].map(getPaceKey);
    assert.deepEqual([new Set(keys).size, keys[2] === keys[3]], [3, true]);
  });
});

describe("the test the owner asks for", () => {
  test("goes with nothing new in it, announces no item and keeps the minute", async () => {
    const world = new World(1);
    world.sender.requestTest(1n);
    await world.pass();
    world.add("decision", 41);
    world.sender.requestTest(1n);
    await world.pass(MINUTE_MS - PUSH_PACE.TICK_MS);
    assert.deepEqual(world.calls.map(({ message }) => message.newCount), [0]);
    assert.equal(world.getAnnounced(1), 0);
    await world.pass(PUSH_PACE.TICK_MS);
    assert.deepEqual(world.calls.map(({ message }) => message.newCount), [0, 1]);
  });

  test("asked for while the browsers are being read, it is kept", async () => {
    const world = new World();
    const { findSubscriptions } = world.deps.store;
    const store = {
      ...world.deps.store,
      findSubscriptions: async () => {
        const found = await findSubscriptions();
        if (!world.rows.has(1n)) {
          world.rows.set(1n, buildTarget(1));
          world.sender.requestTest(1n);
        }
        return found;
      },
    };
    world.sender = new PushSender({ ...world.deps, store });
    await world.pass(PUSH_PACE.TICK_MS);
    assert.equal(world.calls.length, 1);
  });
});

describe("a registered device's browser beside one of this computer", () => {
  const COMPUTER = 1;
  const PHONE = 2;
  const DEVICE = { remoteDeviceId: 4n };

  function buildBoth(remoteState: AccessState): World {
    const world = new World(COMPUTER);
    world.rows.set(BigInt(PHONE), buildTarget(PHONE, DEVICE));
    world.remoteState = remoteState;
    world.add("approval", 41);
    return world;
  }

  const states: readonly { state: AccessState; told: number[]; kept: bigint[] }[] = [
    { state: "on", told: [COMPUTER, PHONE], kept: [1n, 2n] },
    { state: "off", told: [COMPUTER], kept: [1n] },
    { state: "unknown", told: [COMPUTER], kept: [1n, 2n] },
  ];
  for (const { state, told, kept } of states) {
    test(`remote access ${state}: ${told.length === 2 ? "both are told" : "this computer's alone is told"}, the device's row ${kept.length === 2 ? "stays" : "goes"}`, async () => {
      const world = buildBoth(state);
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls.map((call) => call.browser), [...world.rows.keys()]], [told, kept]);
    });
  }

  test("remote access off with nothing waiting: the device's row goes all the same", async () => {
    const world = buildBoth("off");
    world.close(41);
    await world.pass();
    assert.deepEqual([...world.rows.keys()], [1n]);
  });

  test("once remote access is known to be on, the device is told what it has missed", async () => {
    const world = buildBoth("unknown");
    await world.pass(HOUR_MS);
    assert.deepEqual(world.calls.map((call) => call.browser), [COMPUTER]);
    world.remoteState = "on";
    await world.pass(PUSH_PACE.TICK_MS);
    assert.deepEqual([world.calls.map((call) => call.browser), world.getAnnounced(PHONE)], [[COMPUTER, PHONE], 41]);
  });

  test("both get the same message, of the same length and with the same headers", async () => {
    const world = buildBoth("on");
    await world.pass(MINUTE_MS);
    const [first, second, ...more] = world.calls.map(({ message, sent }) => ({ message, sent }));
    assert.deepEqual([first, more], [second, []]);
  });

  const meanwhile: readonly { name: string; change: (world: World) => void }[] = [
    { name: "an off", change: (world) => (world.remoteState = "off") },
    { name: "a listener that could not be opened again", change: (world) => (world.remoteState = "unknown") },
    { name: "the device's removal", change: (world) => world.rows.delete(BigInt(PHONE)) },
  ];
  for (const { name, change } of meanwhile) {
    test(`${name} during the second look before the call: the device is not told`, async () => {
      const world = buildBoth("on");
      const { findSubscription } = world.deps.store;
      const store: PushSenderDeps["store"] = {
        ...world.deps.store,
        findSubscription: async (id) => {
          change(world);
          return findSubscription(id);
        },
      };
      world.sender = new PushSender({ ...world.deps, store });
      await world.pass(MINUTE_MS);
      assert.deepEqual(world.calls.map((call) => call.browser), [COMPUTER]);
    });
  }

  test("a device's row that cannot be deleted while remote access is off: this computer's browser is told, a later pass deletes the row, and each time it begins or ends is one log line", async (t) => {
    const getLines = recordProblems(t);
    const failure = new PushStoreError(new Error("down"));
    const world = buildBoth("off");
    const { deleteEveryDeviceSubscription } = world.deps.store;
    let isDown = true;
    t.mock.method(world.deps.store, "deleteEveryDeviceSubscription", () => (isDown ? Promise.reject(failure) : deleteEveryDeviceSubscription()));
    const begun = [{ reason: failure.message }, "push_devices_not_deleted"];
    const ended = ["push_devices_not_deleted_over"];

    await world.pass(MINUTE_MS);
    assert.deepEqual([world.calls.map((call) => call.browser), [...world.rows.keys()], getLines()], [[COMPUTER], [1n, 2n], [begun]]);
    isDown = false;
    await world.pass(MINUTE_MS);
    assert.deepEqual([[...world.rows.keys()], getLines()], [[1n], [begun, ended]]);
    isDown = true;
    await world.pass(MINUTE_MS);
    assert.deepEqual(getLines(), [begun, ended, begun]);
  });

  test("turned on, off and on again within a minute: one message, though the device's row is a new one", async () => {
    const world = new World();
    for (const row of [2, 3]) {
      world.rows.clear();
      world.rows.set(BigInt(row), buildTarget(row, DEVICE));
      world.sender.requestTest(BigInt(row));
      await world.pass(PUSH_PACE.TICK_MS);
    }
    assert.deepEqual(world.calls.map((call) => call.browser), [2]);
    await world.pass(MINUTE_MS);
    assert.deepEqual([world.calls.map((call) => call.browser), world.getGaps()], [[2, 3], [MINUTE_MS]]);
  });
});

describe("a registered device's browser, by what the production switch says of remote access", () => {
  const PHONE = 2;
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) deleteDirectory(dir);
  });

  async function createDataDir(isMarkerUnreadable: boolean): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "push-access-"));
    dirs.push(dir);
    // a directory in the file's place → no read succeeds
    if (isMarkerUnreadable) await mkdir(path.join(dir, "access-state"));
    return dir;
  }

  interface SwitchCase {
    readonly name: string;
    /** what the settings say at the start */
    readonly isOn: boolean;
    readonly isMarkerUnreadable?: boolean;
    /** the network the settings trust is not there at the start */
    readonly isAway?: boolean;
    /** the page's on is asked for before the start has looked */
    readonly isOnPressedFirst?: boolean;
    readonly act?: (access: RemoteAccessSwitch, t: TestContext) => Promise<void>;
    /** the listener, as the sender's passes begin */
    readonly isListenerOpen: boolean;
    /** what the sender has to take it for: only `on` tells the device, only `off` deletes its row */
    readonly state: AccessState;
  }
  const rows: readonly SwitchCase[] = [
    { name: "a start that is on", isOn: true, isListenerOpen: true, state: "on" },
    { name: "a start whose access-state file cannot be read", isOn: true, isMarkerUnreadable: true, isListenerOpen: true, state: "unknown" },
    { name: "a start that is off", isOn: false, isListenerOpen: false, state: "off" },
    { name: "a start away from the trusted network", isOn: true, isAway: true, isListenerOpen: false, state: "on" },
    { name: "an on that worked", isOn: false, act: turnOn, isListenerOpen: true, state: "on" },
    // the start's off counts as asked for after the on began → sent nothing until the next on, though the listener is open
    { name: "an on pressed before a start that then finds access off", isOn: false, isOnPressedFirst: true, isListenerOpen: true, state: "off" },
    { name: "a trust that finds access off in the settings", isOn: true, act: trustAfterConfigOff, isListenerOpen: false, state: "unknown" },
    {
      name: "this Mac has left the trusted network",
      isOn: true,
      act: (_access, t) => leaveTrustedNetwork(() => t.mock.timers.tick(MINUTE_MS)),
      isListenerOpen: false,
      state: "on",
    },
    { name: "the device's off through the listener that a start opened", isOn: true, act: turnOffFromDevice, isListenerOpen: false, state: "off" },
    {
      name: "the device's off through the listener that an on opened",
      isOn: false,
      act: async (access) => {
        await turnOn(access);
        await turnOffFromDevice();
      },
      isListenerOpen: false,
      state: "off",
    },
  ];
  for (const { name, isOn, isMarkerUnreadable = false, isAway = false, isOnPressedFirst = false, act, isListenerOpen, state } of rows) {
    const [isTold, isKept] = [state === "on", state !== "off"];
    const title = `after ${name} it is ${isTold ? "told" : "not told"} and its row ${isKept ? "stays" : "goes"}, the listener being ${isListenerOpen ? "open" : "closed"}`;
    test(title, { timeout: 10_000 }, async (t) => {
      // the network watch's clock
      t.mock.timers.enable({ apis: ["setInterval"] });
      const access = await bootSwitch({ isOn, isAway, isOnPressedFirst, dataDir: await createDataDir(isMarkerUnreadable) });
      t.after(() => access.stop());
      await act?.(access, t);
      assert.equal((await access.getSetupFacts()).isAnswering, isListenerOpen);
      const world = new World();
      world.rows.set(BigInt(PHONE), buildTarget(PHONE, { remoteDeviceId: DEVICE_ID }));
      world.sender = new PushSender({ ...world.deps, getRemoteState: () => access.state });
      world.add("approval", 41);
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls.map((call) => call.browser), world.rows.size], [isTold ? [PHONE] : [], Number(isKept)]);
    });
  }

  test("a new import of the switch's own module is refused until its stand-in knows it → none reaches this Mac unnoticed", () => {
    assert.throws(() => resolveForSwitch("node:fs"), /start\.ts imports node:fs/);
  });
});

describe("what the push service answers", () => {
  const passing: readonly { name: string; answer: PushAnswer }[] = [
    ...[408, 429, 500, 503].map((status) => ({ name: String(status), answer: { status, retryAfterMs: 0 } })),
    { name: "nothing within the limit", answer: { status: null, reason: "timeout" } },
    { name: "nothing, the network being away", answer: { status: null, reason: "ENOTFOUND" } },
  ];
  for (const { name, answer } of passing) {
    test(`${name} → tried again after a minute, then after pauses that double up to an hour, with the counts of that moment, until it is taken`, async () => {
      const world = new World(1);
      world.answer = () => answer;
      world.add("approval", 41);
      await world.pass(6 * HOUR_MS);
      assert.deepEqual(world.getGaps().slice(0, 8).map((gap) => gap / MINUTE_MS), [1, 2, 4, 8, 16, 32, 60, 60]);
      assert.deepEqual([world.getAnnounced(1), world.sender.getTrouble(1n)], [0, "retrying"]);

      world.answer = () => ACCEPTED;
      world.add("approval", 42);
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls.at(-1)?.message.waiting.approval, world.getAnnounced(1), world.sender.getTrouble(1n)], [2, 42, null]);
    });
  }

  test("the service's own wait holds, against a test the owner asks for too; the monitor's own pause does not", async () => {
    const world = new World(1);
    world.answer = () => ({ status: 429, retryAfterMs: 30 * MINUTE_MS });
    world.add("approval", 41);
    await world.pass(MINUTE_MS);
    world.sender.requestTest(1n);
    await world.pass(28 * MINUTE_MS);
    assert.equal(world.calls.length, 1);
    world.answer = () => ({ status: 503, retryAfterMs: 0 });
    await world.pass(5 * MINUTE_MS);
    const before = world.calls.length;
    world.sender.requestTest(1n);
    await world.pass(MINUTE_MS);
    assert.equal(world.calls.length, before + 1);
  });

  for (const status of [404, 410]) {
    test(`${status} → the subscription is deleted and gets nothing more`, async () => {
      const world = new World(1, 2);
      world.answer = (browser) => (browser === 1 ? { status, retryAfterMs: 0 } : ACCEPTED);
      world.add("approval", 41);
      await world.pass(HOUR_MS);
      assert.deepEqual([[...world.rows.keys()], world.calls.filter((call) => call.browser === 1).length], [[2n], 1]);
    });
  }

  for (const status of [400, 401, 403, 413, 307]) {
    test(`${status} → nothing more is sent to that browser until its owner asks`, async () => {
      const world = new World(1);
      world.answer = () => ({ status, retryAfterMs: 0 });
      world.add("approval", 41);
      await world.pass(HOUR_MS);
      world.add("approval", 42);
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls.length, world.getAnnounced(1), world.sender.getTrouble(1n)], [1, 0, "stopped"]);
      world.answer = () => ACCEPTED;
      world.sender.requestTest(1n);
      await world.pass(PUSH_PACE.TICK_MS);
      assert.deepEqual([world.calls.length, world.getAnnounced(1), world.sender.getTrouble(1n)], [2, 42, null]);
    });
  }

  test("one browser's failure leaves the other its own number", async () => {
    const world = new World(1, 2);
    world.answer = (browser) => (browser === 1 ? { status: 503, retryAfterMs: 0 } : ACCEPTED);
    world.add("decision", 41);
    await world.pass(MINUTE_MS);
    assert.deepEqual([world.getAnnounced(1), world.getAnnounced(2)], [0, 41]);
    assert.equal(world.calls.filter((call) => call.browser === 2).length, 1);
  });
});

describe("a database that fails once during a send stops no browser", () => {
  const rows = [
    { name: "at the second look before the call → the item goes with a later pass", failing: "findSubscription", callCount: 1 },
    { name: "at the new number after an accepted call → the item goes once more, and the number moves then", failing: "setLastAnnouncedItem", callCount: 2 },
  ] as const;
  for (const { name, failing, callCount } of rows) {
    test(name, async (t) => {
      t.mock.method(logger, "warn", () => undefined);
      const world = new World(1);
      const store = { ...world.deps.store };
      const { mock } = t.mock.method(store, failing);
      mock.mockImplementationOnce(() => Promise.reject(new PushStoreError(new Error("down"))));
      world.sender = new PushSender({ ...world.deps, store });
      world.add("approval", 41);
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls.length, world.getAnnounced(1), world.sender.getTrouble(1n)], [callCount, 41, null]);
      assert.equal(mock.callCount(), 2, "the failing call was not made once and repeated once");
    });
  }
});

describe("what never leads to a call", () => {
  test("no subscribed browser: neither the queue nor the key is read", async () => {
    const world = new World();
    world.add("approval", 41);
    await world.pass(HOUR_MS);
    assert.deepEqual([world.itemReads, world.keyReads, world.calls], [0, 0, []]);
  });

  const altered: readonly { name: string; change: Partial<PushTarget> }[] = [
    { name: "a row whose host was altered in the database", change: { address: buildPushAddress(1, "push.example.org") } },
    { name: "a row whose address was turned to plain http", change: { address: buildPushAddress(1).replace("https:", "http:") } },
    { name: "a registered device's row whose host was altered in the database", change: { remoteDeviceId: 4n, address: buildPushAddress(1, APPLE_PUSH_HOST) } },
    { name: "a row whose key is no point of the curve", change: { p256dh: new Uint8Array(65).fill(4) } },
  ];
  for (const { name, change } of altered) {
    test(name, async () => {
      const world = new World(1);
      world.rows.set(1n, buildTarget(1, change));
      world.add("approval", 41);
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls, world.sender.getTrouble(1n)], [[], "stopped"]);
    });
  }

  test("a browser turned off between the reading and the sending", async () => {
    const world = new World(1);
    world.add("approval", 41);
    await world.pass(PUSH_PACE.TICK_MS);
    world.sender = new PushSender({ ...world.deps, store: { ...world.deps.store, findSubscription: async () => null } });
    await world.pass(HOUR_MS);
    assert.deepEqual(world.calls, []);
  });

  const unusable: readonly { key: PushKeyState<PushSigner>; reason: string }[] = [
    { key: { state: "absent" }, reason: "key_absent" },
    { key: { state: "refused", reason: "file_mode" }, reason: "key_file_mode" },
  ];
  for (const { key, reason } of unusable) {
    test(`a key file that is ${key.state}: one log line, not one per pass; once it is good again the item is announced, and that is one line more`, async (t) => {
      const getLines = recordProblems(t);
      const world = new World(1);
      world.key = key;
      world.add("approval", 41);
      await world.pass(HOUR_MS);
      const begun = [{ reason }, "push_not_sending"];
      assert.deepEqual([world.calls, getLines()], [[], [begun]]);
      world.key = { state: "ready", key: signer };
      await world.pass(HOUR_MS);
      assert.deepEqual([world.calls.length, getLines()], [1, [begun, ["push_not_sending_over"]]]);
    });
  }

  test("a queue that cannot be read; the next pass that can announces the item", async (t) => {
    t.mock.method(logger, "warn", () => undefined);
    const world = new World(1);
    world.add("approval", 41);
    let isDown = true;
    const findWaitingItems = () => (isDown ? Promise.reject(new Error("down")) : world.deps.findWaitingItems());
    world.sender = new PushSender({ ...world.deps, findWaitingItems });
    await world.pass(MINUTE_MS);
    assert.deepEqual(world.calls, []);
    isDown = false;
    await world.pass(MINUTE_MS);
    assert.equal(world.calls.length, 1);
  });
});

describe("a log line holds a row number and fixed codes alone", () => {
  // what no log line may hold: the sender meets it in the item, the row, the signed request, and each error's text and cause
  const { authorization = "" } = buildPushRequest(buildTarget(1), buildPushMessage([], []), signer, START + PUSH_PACE.SETTLE_MS).headers;
  const hostile = {
    title: "Pay the invoice of the corner shop",
    body: "The spare door code is on its last page",
    address: buildPushAddress(1),
    ...buildBrowserKeys(1),
    authorization,
    signature: signer.sign(Buffer.alloc(0)).toString("base64url"),
  };
  const text = Object.values(hostile).join(" ");
  const failure = Object.assign(new Error(text, { cause: new Error(text) }), { code: "ECONNREFUSED" });
  const storeFailure = new PushStoreError(failure);
  const fail = (error: unknown) => () => Promise.reject(error);

  const subscriptionId = 1;
  const inStore = "push subscription store failed: Error ECONNREFUSED";
  const rows: readonly { name: string; arrange: (world: World, t: TestContext) => unknown; lines: unknown[][] }[] = [
    { name: "a message that is taken", arrange: () => undefined, lines: [[{ subscriptionId }, "push_accepted"]] },
    {
      name: "a busy push service",
      arrange: (world) => (world.answer = () => ({ status: 503, retryAfterMs: 0 })),
      lines: [[{ subscriptionId, reason: "status_503" }, "push_not_accepted"]],
    },
    {
      name: "no reply",
      arrange: (world) => (world.answer = () => ({ status: null, reason: "ECONNRESET" })),
      lines: [[{ subscriptionId, reason: "ECONNRESET" }, "push_not_accepted"]],
    },
    {
      name: "a message the push service refuses",
      arrange: (world) => (world.answer = () => ({ status: 403, retryAfterMs: 0 })),
      lines: [[{ subscriptionId, reason: "status_403" }, "push_stopped"]],
    },
    {
      name: "a row the address check refuses",
      arrange: (world) => world.rows.set(1n, buildTarget(1, { address: buildPushAddress(1, APPLE_PUSH_HOST) })),
      lines: [[{ subscriptionId, reason: "host_refused" }, "push_stopped"]],
    },
    {
      name: "a call that throws",
      arrange: (world, t) => t.mock.method(world.deps, "call", fail(failure)),
      lines: [[{ subscriptionId, reason: "Error ECONNREFUSED" }, "push_stopped"]],
    },
    {
      name: "a call that throws a bare text",
      arrange: (world, t) => t.mock.method(world.deps, "call", fail(text)),
      lines: [[{ subscriptionId, reason: "string" }, "push_stopped"]],
    },
    {
      name: "a store that fails at the second look",
      arrange: (world, t) => t.mock.method(world.deps.store, "findSubscription", fail(storeFailure)),
      lines: [[{ subscriptionId, reason: inStore }, "push_store_failed"]],
    },
    {
      name: "a store that fails at the new number",
      arrange: (world, t) => t.mock.method(world.deps.store, "setLastAnnouncedItem", fail(storeFailure)),
      lines: [[{ subscriptionId }, "push_accepted"], [{ subscriptionId, reason: inStore }, "push_store_failed"]],
    },
    {
      name: "a store that fails to delete a subscription that is gone",
      arrange: (world, t) => {
        world.answer = () => ({ status: 410, retryAfterMs: 0 });
        t.mock.method(world.deps.store, "deleteSubscription", fail(storeFailure));
      },
      lines: [[{ subscriptionId }, "push_subscription_gone"], [{ subscriptionId, reason: inStore }, "push_store_failed"]],
    },
    {
      name: "devices' subscriptions that cannot be deleted while remote access is off",
      arrange: (world, t) => {
        world.remoteState = "off";
        t.mock.method(world.deps.store, "deleteEveryDeviceSubscription", fail(storeFailure));
      },
      lines: [[{ subscriptionId }, "push_accepted"], [{ reason: inStore }, "push_devices_not_deleted"]],
    },
    {
      name: "browsers that cannot be read",
      arrange: (world, t) => t.mock.method(world.deps.store, "findSubscriptions", fail(storeFailure)),
      lines: [[{ reason: inStore }, "push_not_sending"]],
    },
    {
      name: "a queue that cannot be read",
      arrange: (world, t) => t.mock.method(world.deps, "findWaitingItems", fail(failure)),
      lines: [[{ reason: "Error ECONNREFUSED" }, "push_not_sending"]],
    },
    {
      name: "a key that cannot be read",
      arrange: (world, t) => t.mock.method(world.deps, "getSigner", fail(failure)),
      lines: [[{ reason: "Error ECONNREFUSED" }, "push_not_sending"]],
    },
    { name: "no key file", arrange: (world) => (world.key = { state: "absent" }), lines: [[{ reason: "key_absent" }, "push_not_sending"]] },
    {
      name: "a key file that is refused",
      arrange: (world) => (world.key = { state: "refused", reason: "file_mode" }),
      lines: [[{ reason: "key_file_mode" }, "push_not_sending"]],
    },
  ];
  for (const { name, arrange, lines } of rows) {
    test(name, async (t) => {
      const levels = (["trace", "debug", "info", "warn", "error", "fatal"] as const).map((level) => t.mock.method(logger, level, () => undefined));
      const world = new World(1);
      const item = { id: 41n, kind: "approval" as const, title: hostile.title, body: hostile.body };
      world.waiting.push(item);
      arrange(world, t);
      await world.pass(PUSH_PACE.SETTLE_MS);
      const logged = levels.flatMap(({ mock }) => mock.calls.map((call) => call.arguments));
      const shown = inspect(logged, { depth: Infinity, maxStringLength: Infinity });
      const leaked = Object.entries(hostile).filter(([, value]) => shown.includes(value));
      assert.deepEqual(leaked.map(([field]) => field), []);
      assert.deepEqual(logged, lines);
    });
  }
});

describe("the clock", () => {
  test("starts once the work before it has ended, even in an error, and not before", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const world = new World(1);
    const boot = defer();
    const starting = world.sender.start(boot.promise);
    t.mock.timers.tick(MINUTE_MS);
    // a pass begun by now has read the queue once the pending callbacks have run
    await setImmediate();
    assert.equal(world.itemReads, 0);
    boot.reject(new Error("no listener"));
    await starting;
    await world.sender.runPass();
    assert.equal(world.itemReads, 1);
    t.mock.timers.tick(PUSH_PACE.TICK_MS);
    await world.sender.runPass();
    assert.equal(world.itemReads, 2);
    await world.sender.stop();
  });

  test("a stop ends the call under way, and no pass follows, one that was about to start included", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const world = new World(1);
    const inFlight = defer();
    const call: PushSenderDeps["call"] = (_, stop) => {
      inFlight.resolve();
      return new Promise((resolve) => stop.addEventListener("abort", () => resolve({ status: null, reason: "ABORT_ERR" })));
    };
    world.sender = new PushSender({ ...world.deps, call });
    world.sender.requestTest(1n);
    await world.sender.start(Promise.resolve());
    await inFlight.promise;
    await world.sender.stop();
    const reads = world.itemReads;
    await world.sender.start(Promise.resolve());
    t.mock.timers.tick(HOUR_MS);
    assert.equal(world.itemReads, reads);
  });

  test("a slow service gets no second call: a tick meanwhile joins the pass under way", async () => {
    const world = new World(1);
    const slow = defer();
    world.answer = async () => {
      await slow.promise;
      return ACCEPTED;
    };
    world.sender.requestTest(1n);
    const first = world.sender.runPass();
    const second = world.sender.runPass();
    slow.resolve();
    await Promise.all([first, second]);
    assert.equal(world.calls.length, 1);
  });
});

function defer(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let settle: { resolve: () => void; reject: (error: Error) => void } | undefined;
  const promise = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  if (settle === undefined) throw new Error("the promise's executor did not run");
  return { promise, ...settle };
}
