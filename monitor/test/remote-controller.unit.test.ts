// Remote listener controller: open only while the trusted-network decision holds, close on any network change,
// pick up a reissued leaf without reopening. Network reads and the listener are fakes → no socket, no command.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";

import type { AccessStepOutcome } from "../src/server/remote/admin-routes.js";
import { type RemoteListenerHandle, RemoteListenerController, getInterfaceAddress } from "../src/server/remote/controller.js";
import type { RemoteTls } from "../src/server/remote/listener.js";
import { type NetworkIdentity, type NetworkReadFailure, NetworkReadError } from "../src/server/remote/network.js";
import type { RemoteSettings } from "../src/server/remote/settings.js";
import { type AccessStep, RemoteAccessSwitch } from "../src/server/remote/start.js";

const HOME: NetworkIdentity = { gateway: "192.168.0.1", hardwareAddress: "02:1b:2c:0d:4e:5f", interface: "en1" };
const OFFICE: NetworkIdentity = { gateway: "10.20.0.1", hardwareAddress: "a4:5e:60:11:22:33", interface: "en1" };
const LEAF: RemoteTls = { key: Buffer.from("leaf key A"), cert: Buffer.from("leaf cert A") };

const REISSUED: RemoteTls = { key: Buffer.from("leaf key R"), cert: Buffer.from("leaf cert R") };
const HOUR_MS = 3_600_000;

interface HarnessState {
  identity: NetworkIdentity | null;
  identityFailure: NetworkReadFailure | null;
  address: string | null;
  hostName: string | null;
  hostNameFailure: NetworkReadFailure | null;
  tls: RemoteTls | null;
  failOpen: boolean;
  isLeafDue: boolean;
  failReissue: boolean;
  isCloseStalled: boolean;
  /** each open lands only once this settles */
  openHold: Promise<void>;
  now: number;
}

interface Harness {
  readonly controller: RemoteListenerController;
  readonly state: HarnessState;
  readonly opened: { address: string; hostName: string | null; closed: boolean; tls: RemoteTls[] }[];
  readonly reissues: { count: number };
  readonly checks: { count: number };
  readonly logs: { message: string; fields: unknown }[];
}

function buildHarness(trusted: readonly NetworkIdentity[] = [HOME, OFFICE], enabled = true): Harness {
  const state: HarnessState = {
    identity: HOME,
    identityFailure: null,
    address: "192.168.0.10",
    hostName: "studio-mac.local",
    hostNameFailure: null,
    tls: LEAF,
    failOpen: false,
    isLeafDue: false,
    failReissue: false,
    isCloseStalled: false,
    openHold: Promise.resolve(),
    now: 0,
  };
  const opened: Harness["opened"] = [];
  const reissues = { count: 0 };
  const checks = { count: 0 };
  const logs: Harness["logs"] = [];
  const record = (...args: unknown[]) => logs.push({ message: String(args.find((arg) => typeof arg === "string")), fields: args[0] });
  const controller = new RemoteListenerController({
    settings: { enabled, trusted },
    readIdentity: async () => {
      checks.count += 1;
      if (state.identityFailure !== null) throw new NetworkReadError(state.identityFailure);
      return state.identity;
    },
    readHostName: async () => {
      if (state.hostNameFailure !== null) throw new NetworkReadError(state.hostNameFailure);
      return state.hostName;
    },
    getAddress: () => state.address,
    readTls: async () => {
      if (state.tls === null) throw new Error("ENOENT leaf.pem");
      return state.tls;
    },
    isLeafDue: () => state.isLeafDue,
    reissueLeaf: async () => {
      reissues.count += 1;
      if (state.failReissue) throw new Error("openssl exited 1");
      state.tls = REISSUED;
      state.isLeafDue = false;
    },
    getNow: () => state.now,
    open: async (address, hostName, tls): Promise<RemoteListenerHandle> => {
      if (state.failOpen) throw new Error("EADDRNOTAVAIL");
      await state.openHold;
      const record = { address, hostName, closed: false, tls: [tls] };
      opened.push(record);
      return {
        close: () => {
          if (state.isCloseStalled) return new Promise<number>(() => undefined);
          record.closed = true;
          return Promise.resolve(0);
        },
        setTls: (next) => record.tls.push(next),
        get isListening() {
          return !record.closed;
        },
      };
    },
    log: { info: record, warn: record },
  });
  return { controller, state, opened, reissues, checks, logs };
}

function getOpenAddresses(opened: Harness["opened"]): string[] {
  return opened.filter((record) => !record.closed).map((record) => record.address);
}

describe("opening and closing with the network", () => {
  test("opens once on the interface address of a trusted private network, and repeated checks keep that listener", async () => {
    const { controller, opened } = buildHarness();
    await controller.sync();
    await controller.sync();
    assert.deepEqual(opened.map((record) => record.address), ["192.168.0.10"]);
    assert.deepEqual(getOpenAddresses(opened), ["192.168.0.10"]);
  });

  test("stays closed when the feature is off, the network is untrusted, or the address is not private", async () => {
    const rows = [
      { name: "feature off", build: () => buildHarness([HOME], false) },
      { name: "untrusted network", build: () => buildHarness([OFFICE]) },
      {
        name: "public address",
        build: () => {
          const harness = buildHarness();
          harness.state.address = "203.0.113.7";
          return harness;
        },
      },
    ];
    for (const row of rows) {
      const { controller, opened } = row.build();
      await controller.sync();
      assert.deepEqual(opened, [], row.name);
    }
  });

  test("closes as soon as the network identity cannot be read", async () => {
    const { controller, state, opened } = buildHarness();
    await controller.sync();
    state.identity = null;
    await controller.sync();
    assert.deepEqual(getOpenAddresses(opened), []);
  });

  test("a move to another trusted network closes the old listener and opens one on the new address", async () => {
    const { controller, state, opened } = buildHarness();
    await controller.sync();
    state.identity = OFFICE;
    state.address = "10.20.0.44";
    await controller.sync();
    assert.deepEqual(opened.map((record) => [record.address, record.closed]), [
      ["192.168.0.10", true],
      ["10.20.0.44", false],
    ]);
  });

  test("a failed open leaves it closed without throwing, and the next check opens it", async () => {
    const { controller, state, opened } = buildHarness();
    state.failOpen = true;
    await controller.sync();
    assert.deepEqual(opened, []);
    state.failOpen = false;
    await controller.sync();
    assert.deepEqual(getOpenAddresses(opened), ["192.168.0.10"]);
  });

  test("overlapping checks open a single listener", async () => {
    const { controller, opened } = buildHarness();
    await Promise.all([controller.sync(), controller.sync(), controller.sync()]);
    assert.equal(opened.length, 1);
  });

  test("turning off closes the listener and no later check reopens it while the process lives", async () => {
    const { controller, opened } = buildHarness();
    await controller.sync();
    const wasTurnedOff = controller.isTurnedOff;
    await controller.turnOff();
    await controller.sync();
    assert.deepEqual([opened.length, getOpenAddresses(opened), wasTurnedOff, controller.isTurnedOff], [1, [], false, true]);
  });

  test("a Bonjour rename closes the listener and reopens it under the new name", async () => {
    const { controller, state, opened } = buildHarness();
    await controller.sync();
    state.hostName = "studio-mac-2.local";
    await controller.sync();
    assert.deepEqual(opened.map((record) => [record.hostName, record.closed]), [
      ["studio-mac.local", true],
      ["studio-mac-2.local", false],
    ]);
  });

  test("stop closes the open listener", async () => {
    const { controller, opened } = buildHarness();
    await controller.sync();
    await controller.stop();
    assert.deepEqual(getOpenAddresses(opened), []);
  });
});

describe("a network read that fails", () => {
  // a hardware address in any octet form, or a Wi-Fi name field → never in the log
  const NETWORK_SECRET_PATTERN = /\b[0-9a-f]{1,2}(?::[0-9a-f]{1,2}){5}\b|ssid/i;
  const rows: { name: string; target: "identityFailure" | "hostNameFailure"; failure: NetworkReadFailure }[] = [
    { name: "the route read timed out", target: "identityFailure", failure: { read: "route", kind: "timeout", elapsedMs: 2_004, limitMs: 2_000 } },
    { name: "configd's service read exited non-zero", target: "identityFailure", failure: { read: "Service", kind: "exit", exitCode: 1, signal: null } },
    { name: "the host name read timed out", target: "hostNameFailure", failure: { read: "LocalHostName", kind: "timeout", elapsedMs: 2_011, limitMs: 2_000 } },
    { name: "the host name read was killed", target: "hostNameFailure", failure: { read: "LocalHostName", kind: "exit", exitCode: null, signal: "SIGKILL" } },
  ];
  for (const row of rows) {
    test(`${row.name}: one identity_unreadable close naming the read, and the next good read reopens on the confirmed names`, async () => {
      const { controller, state, opened, logs } = buildHarness();
      await controller.sync();
      state[row.target] = row.failure;
      await controller.sync();
      state[row.target] = null;
      await controller.sync();
      await controller.sync();
      const closing = logs.filter((entry) => entry.message.includes("closing")).map((entry) => entry.fields);
      assert.deepEqual(closing, [{ reason: "identity_unreadable", ...row.failure }]);
      assert.deepEqual(opened.map((record) => [record.address, record.hostName, record.closed]), [
        ["192.168.0.10", "studio-mac.local", true],
        ["192.168.0.10", "studio-mac.local", false],
      ]);
      assert.doesNotMatch(JSON.stringify(logs), NETWORK_SECRET_PATTERN);
    });
  }
});

describe("the network watch", () => {
  test("checks every interval, and once stopped reopens nothing at the next interval", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const { controller, opened } = buildHarness();
    controller.watch(10_000);
    context.mock.timers.tick(10_000);
    await controller.sync();
    const openedByWatch = getOpenAddresses(opened);
    await controller.stop();
    context.mock.timers.tick(10_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([openedByWatch, opened.length], [["192.168.0.10"], 1]);
  });
});

describe("a listener close that never ends", () => {
  const CLOSE_BOUND_MS = 5_000;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const getMessages = (logs: Harness["logs"]) => logs.map((entry) => entry.message);

  test("the reason is logged while the close is still pending, and close_timeout at the bound, not before", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { controller, state, logs } = buildHarness();
    await controller.sync();
    state.isCloseStalled = true;
    state.identity = null;
    void controller.sync();
    await flush();
    const closing = logs.find((entry) => entry.message.includes("closing"));
    context.mock.timers.tick(CLOSE_BOUND_MS - 1);
    await flush();
    const isTimedOutEarly = getMessages(logs).some((message) => message.includes("close_timeout"));
    context.mock.timers.tick(1);
    await flush();
    assert.deepEqual([closing?.fields, isTimedOutEarly], [{ reason: "identity_unreadable" }, false]);
    assert.ok(getMessages(logs).some((message) => message.includes("close_timeout")));
  });

  test("the next check after a stalled close runs within one interval and reopens the listener", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const { controller, state, opened } = buildHarness();
    await controller.sync();
    controller.watch(10_000);
    state.isCloseStalled = true;
    state.identity = null;
    context.mock.timers.tick(10_000);
    await flush();
    context.mock.timers.tick(CLOSE_BOUND_MS);
    await flush();
    state.identity = HOME;
    state.isCloseStalled = false;
    context.mock.timers.tick(10_000 - CLOSE_BOUND_MS);
    await flush();
    assert.deepEqual(opened.map((record) => record.address), ["192.168.0.10", "192.168.0.10"]);
  });

  test("stop resolves at the bound when the close never ends", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { controller, state } = buildHarness();
    await controller.sync();
    state.isCloseStalled = true;
    let isStopped = false;
    void controller.stop().then(() => (isStopped = true));
    await flush();
    const isStoppedEarly = isStopped;
    context.mock.timers.tick(CLOSE_BOUND_MS);
    await flush();
    assert.deepEqual([isStoppedEarly, isStopped], [false, true]);
  });

  test("checks called during a stalled close run once behind it, never once per call", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { controller, state, checks } = buildHarness();
    await controller.sync();
    state.isCloseStalled = true;
    state.identity = null;
    void controller.sync();
    await flush();
    const checksBefore = checks.count;
    for (let call = 0; call < 5; call += 1) void controller.sync();
    context.mock.timers.tick(CLOSE_BOUND_MS);
    await flush();
    assert.equal(checks.count - checksBefore, 1);
  });
});

describe("turning off while a check is still waiting", () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  test("an off during a stalled close answers before the close bound", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { controller, state } = buildHarness();
    await controller.sync();
    state.isCloseStalled = true;
    state.identity = null;
    void controller.sync();
    await flush();
    let isOff = false;
    void controller.turnOff().then(() => (isOff = true));
    await flush();
    assert.equal(isOff, true);
  });

  test("an off during a pending open answers before the open lands, and the listener landing after it is closed at once", async () => {
    let land = () => undefined as void;
    const { controller, state, opened } = buildHarness();
    state.openHold = new Promise<void>((resolve) => {
      land = resolve;
    });
    const check = controller.sync();
    await flush();
    let isOff = false;
    void controller.turnOff().then(() => (isOff = true));
    await flush();
    const isOffBeforeLanding = isOff;
    land();
    await check;
    assert.deepEqual([isOffBeforeLanding, opened.map((record) => record.closed), controller.isListening], [true, [true], false]);
  });

  // arrange → leaves a check in the wait the row names; the off reads that wait before it closes
  const waits: { name: string; arrange: (harness: Harness) => Promise<void>; expected: "close" | "open" | null }[] = [
    { name: "an open listener no check is waiting on", arrange: async ({ controller }) => controller.sync(), expected: null },
    {
      name: "a check stuck in its close",
      arrange: async ({ controller, state }) => {
        await controller.sync();
        state.isCloseStalled = true;
        state.identity = null;
        void controller.sync();
      },
      expected: "close",
    },
    {
      name: "a check waiting on its open",
      arrange: async ({ controller, state }) => {
        state.openHold = new Promise(() => undefined);
        void controller.sync();
      },
      expected: "open",
    },
  ];
  for (const row of waits) {
    test(`the pending stage an off reads is ${String(row.expected)} for ${row.name}`, async (context) => {
      context.mock.timers.enable({ apis: ["setTimeout"] });
      const harness = buildHarness();
      await row.arrange(harness);
      await flush();
      assert.equal(harness.controller.pendingStage, row.expected);
    });
  }
});

describe("the Mac page's off and a later turn-on", () => {
  // config still says on → only the switch's own off keeps the listener closed
  const CONFIG_ON: RemoteSettings = { enabled: true, port: 16443, trusted: [HOME] };

  interface PageSwitch {
    readonly access: RemoteAccessSwitch;
    readonly network: { current: NetworkIdentity };
    readonly getOpen: () => string[];
  }

  /** The page's switch, booted closed, over controllers that open as soon as the switch asks. */
  function buildSwitch(runStep: (step: AccessStep) => Promise<AccessStepOutcome>): PageSwitch {
    const network = { current: HOME };
    const harnesses: Harness[] = [];
    const access = new RemoteAccessSwitch(
      {
        boot: async () => null,
        runStep,
        readSettings: async () => CONFIG_ON,
        open: async () => {
          const harness = buildHarness();
          harnesses.push(harness);
          await harness.controller.sync();
          return harness.controller;
        },
        isDeviceOff: async () => false,
        setDeviceOff: async () => undefined,
        readIdentity: async () => network.current,
        readLink: async () => "wifi",
        readHostName: async () => "studio-mac.local",
        getAddress: () => "192.168.0.10",
        readCertificate: async () => null,
        log: { error: () => undefined },
        now: () => 0,
      },
      CONFIG_ON,
    );
    return { access, network, getOpen: () => harnesses.flatMap((harness) => getOpenAddresses(harness.opened)) };
  }

  // arrange → the confirm value the refused turn-on carries
  const refusals: { name: string; onStep: AccessStepOutcome; arrange: (page: PageSwitch) => Promise<string | null>; expected: AccessStepOutcome | "confirm_stale" }[] = [
    { name: "a stale confirm value", onStep: "written", arrange: async () => "a-value-no-read-returned", expected: "confirm_stale" },
    {
      name: "a network other than the one shown",
      onStep: "written",
      arrange: async ({ access, network }) => {
        const { confirm } = await access.getConfirmFacts();
        network.current = OFFICE;
        return confirm;
      },
      expected: "network_changed",
    },
    { name: "a write step that refuses", onStep: "config_malformed", arrange: async ({ access }) => (await access.getConfirmFacts()).confirm, expected: "config_malformed" },
  ];
  for (const row of refusals) {
    test(`a turn-on refused for ${row.name} leaves the off in force, so a later trust opens nothing`, async () => {
      const page = buildSwitch(async (step) => (step.act === "on" ? row.onStep : "written"));
      await page.access.close();
      const on = await page.access.turnOn(await row.arrange(page));
      const trust = await page.access.trust((await page.access.getConfirmFacts()).confirm);
      assert.deepEqual([on.outcome, trust.outcome, page.getOpen()], [row.expected, "written", []]);
    });
  }

  test("an off that comes while the on's step is running keeps the listener closed once that step has written", async () => {
    const page: PageSwitch = buildSwitch(async () => {
      await page.access.close();
      return "written";
    });
    const on = await page.access.turnOn((await page.access.getConfirmFacts()).confirm);
    assert.deepEqual([on.outcome, page.getOpen()], ["written", []]);
  });
});

describe("the leaf on disk", () => {
  test("a reissued leaf is handed to the open listener without reopening it", async () => {
    const { controller, state, opened } = buildHarness();
    await controller.sync();
    const reissued: RemoteTls = { key: Buffer.from("leaf key B"), cert: Buffer.from("leaf cert B") };
    state.tls = reissued;
    await controller.sync();
    await controller.sync();
    assert.equal(opened.length, 1);
    assert.deepEqual(opened[0]?.tls, [LEAF, reissued]);
  });

  test("an unreadable leaf keeps the listener closed, and closes an open one", async () => {
    const closedFromStart = buildHarness();
    closedFromStart.state.tls = null;
    await closedFromStart.controller.sync();
    assert.deepEqual(closedFromStart.opened, []);

    const { controller, state, opened } = buildHarness();
    await controller.sync();
    state.tls = null;
    await controller.sync();
    assert.deepEqual(getOpenAddresses(opened), []);
  });
});

describe("reissuing a due leaf", () => {
  test("a due leaf is reissued before the listener opens, which then serves the reissued leaf", async () => {
    const { controller, state, opened, reissues } = buildHarness();
    state.isLeafDue = true;
    await controller.sync();
    assert.deepEqual([reissues.count, opened[0]?.tls], [1, [REISSUED]]);
  });

  test("a leaf falling due on an open listener is reissued and handed over without reopening", async () => {
    const { controller, state, opened } = buildHarness();
    await controller.sync();
    state.isLeafDue = true;
    await controller.sync();
    assert.deepEqual([opened.length, opened[0]?.tls], [1, [LEAF, REISSUED]]);
  });

  test("a failed reissue still opens the listener with the current leaf", async () => {
    const { controller, state, opened } = buildHarness();
    state.isLeafDue = true;
    state.failReissue = true;
    await controller.sync();
    assert.deepEqual(getOpenAddresses(opened), ["192.168.0.10"]);
    assert.deepEqual(opened[0]?.tls, [LEAF]);
  });

  const retryRows = [
    { name: "not retried on a later check of the same network and name", change: (state: HarnessState) => (state.now += 60_000), attempts: 1 },
    { name: "retried an hour later", change: (state: HarnessState) => (state.now += HOUR_MS), attempts: 2 },
    { name: "retried at once when the Wi-Fi address changes", change: (state: HarnessState) => (state.address = "192.168.0.23"), attempts: 2 },
    { name: "retried at once when Bonjour renames the Mac", change: (state: HarnessState) => (state.hostName = "studio-mac-2.local"), attempts: 2 },
  ];
  for (const row of retryRows) {
    test(`a failed reissue is ${row.name}`, async () => {
      const { controller, state, reissues } = buildHarness();
      state.isLeafDue = true;
      state.failReissue = true;
      await controller.sync();
      row.change(state);
      await controller.sync();
      assert.equal(reissues.count, row.attempts);
    });
  }
});

describe("the interface address", () => {
  const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  });
  const ipv6: NetworkInterfaceInfo = { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: false, cidr: "fe80::1/64", scopeid: 4 };
  const rows = [
    { name: "the IPv4 address of the named interface", interfaces: { en1: [ipv6, ipv4("192.168.0.10")], en0: [ipv4("10.0.0.5")] }, expected: "192.168.0.10" },
    { name: "no address when the interface is absent", interfaces: { en0: [ipv4("10.0.0.5")] }, expected: null },
    { name: "no address when the interface has only IPv6", interfaces: { en1: [ipv6] }, expected: null },
    { name: "no address when the only IPv4 is internal", interfaces: { en1: [ipv4("127.0.0.1", true)] }, expected: null },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(getInterfaceAddress(row.interfaces, "en1"), row.expected);
    });
  }
});
