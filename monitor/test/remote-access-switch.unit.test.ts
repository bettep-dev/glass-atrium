// The Mac page's on, off and trust in this process: the shell step writes, the switch applies the settings it wrote.
// Runner: npx tsx --test test/remote-access-switch.unit.test.ts

import test, { type TestContext, after, afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";

import {
  type AccessStepOutcome,
  type ActStage,
  type SetupFacts,
  CONFIRM_HEADER,
  MAC_PAGE_HEADER,
  REMOTE_ADMIN_PATH,
  registerRemoteAdminRoutes,
} from "../src/server/remote/admin-routes.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import { type RemoteListenerHandle, RemoteListenerController } from "../src/server/remote/controller.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { REMOTE_TIMEOUTS, closeRemoteApp, getRemoteServerOptions, setRemoteSocketLimits } from "../src/server/remote/listener.js";
import type { NetworkIdentity, NetworkLink } from "../src/server/remote/network.js";
import { RegistrationCodes } from "../src/server/remote/registration-code.js";
import { getRouteClass } from "../src/server/remote/route-classes.js";
import { type RemoteDeviceDeps, REMOTE_DEVICE_PATH, registerRemoteDeviceRoutes } from "../src/server/remote/routes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import type { RemoteSettings } from "../src/server/remote/settings.js";
import {
  type AccessState,
  type AccessStep,
  type AccessSwitchDeps,
  type SwitchedController,
  AccessFlag,
  CONFIRM_TTL_MS,
  RemoteAccessSwitch,
  buildDeviceActs,
  readDeviceOff,
  runAccessStep,
  setDeviceOff,
} from "../src/server/remote/start.js";
import type { WaitBound } from "../src/server/wait.js";
import { IDLE_REMOTE_PUSH } from "./lib/push-fixtures.js";
import { createStandInTls } from "./lib/remote-tls.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

// the write step's library → its exit-code constants
const SHELL_LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "lib", "ga-remote.sh");
const HOME_NETWORK = { gateway: "192.168.0.1", hardwareAddress: "a4:2b:b0:11:22:33" };
const OFFICE_NETWORK = { gateway: "10.20.0.1", hardwareAddress: "3c:22:fb:9a:01:7e" };
const OFF: RemoteSettings = { enabled: false, port: 16443, trusted: [] };
const ON: RemoteSettings = { enabled: true, port: 16443, trusted: [HOME_NETWORK] };
// the switch's bound on a listener close or open; a hung one is waited on no longer
const WAIT_TIMEOUT_MS = 50;
// below the rows' own timeout → a marker that never comes fails its row with that reason
const MARKER_TIMEOUT_MS = 4_000;
const MAC_PAGE = { "sec-fetch-site": "same-origin", [MAC_PAGE_HEADER.NAME]: MAC_PAGE_HEADER.VALUE };

/** closes · stops listening but never finishes closing (sockets held past the grace) · never stops listening */
type ListenerClose = "closes" | "hangs" | "keeps_listening";

/** What the real controller exposes to the switch: open and listening until turned off. */
class StandInController {
  isTurnedOff = false;
  isOpen = true;
  /** the wait the listener's own check is in */
  pendingStage: ActStage | null = null;
  turnOffCount = 0;
  /** reads of isListening → a switch still holding this listener keeps reading it */
  listeningReads = 0;
  #isListening = true;
  constructor(
    readonly settings: RemoteSettings,
    /** what the switch handed this listener for a registered device's off */
    readonly onDeviceOff: () => void,
    private readonly close: ListenerClose = "closes",
  ) {}
  get isListening(): boolean {
    this.listeningReads += 1;
    return this.#isListening;
  }
  set isListening(isListening: boolean) {
    this.#isListening = isListening;
  }
  turnOff(): Promise<void> {
    this.isTurnedOff = true;
    this.turnOffCount += 1;
    // a hanging close has stopped listening, its sockets still inside the grace
    if (this.close !== "keeps_listening") this.isListening = false;
    if (this.close === "hangs") return new Promise(() => undefined);
    this.isOpen = false;
    return Promise.resolve();
  }
  // open from the start → a check asked for finds nothing to open
  async sync(): Promise<void> {}
  async stop(): Promise<void> {
    this.isOpen = false;
  }
}

interface SwitchCase {
  readonly booted?: RemoteSettings;
  readonly written?: RemoteSettings;
  /** one outcome for every act's step, or one per act; an act left out writes */
  readonly step?: AccessStepOutcome | Partial<Record<AccessStep["act"], AccessStepOutcome>>;
  readonly isDeviceOff?: boolean;
  readonly isOpenFailing?: boolean;
  /** the start itself throws, as main.ts catches it */
  readonly isBootFailing?: boolean;
  /** how the booted listener's close goes */
  readonly bootedClose?: ListenerClose;
  /** how the close of a listener an act opened goes */
  readonly openedClose?: ListenerClose;
  /** the real listener the start and each open bring in place of the stand-in */
  readonly openListener?: () => Promise<SwitchedController>;
  /** the read of the written settings answers only once released; entered marks its start */
  readonly readHold?: { readonly entered: () => void; readonly released: Promise<void> };
  /** each open answers only when the test resolves it */
  readonly openHold?: Promise<void>;
  /** the start answers only when the test resolves it → buildSwitch returns while it still runs */
  readonly bootHold?: Promise<void>;
  /** the start finds access off whatever its settings say, as after a device's off */
  readonly isOffAtBoot?: boolean;
  /** runs before the start begins, which waits for it */
  readonly beforeBoot?: (access: RemoteAccessSwitch) => Promise<unknown> | void;
  readonly isReadFailing?: boolean;
  readonly identity?: NetworkIdentity | null;
  readonly link?: NetworkLink;
  /** runs after each step → a network that changes mid-act */
  readonly afterStep?: (act: string, network: StandInNetwork) => void;
  /** the real access-state marker in this directory instead of the stand-in */
  readonly dataDir?: string;
}

/** The network the Mac is on now, as the switch reads it, and the clock it reads. */
interface StandInNetwork {
  current: NetworkIdentity | null;
  clock: number;
  /** network reads so far → a shared read is counted once */
  reads: number;
}

interface BuiltSwitch {
  readonly access: RemoteAccessSwitch;
  /** settles with the start */
  readonly booting: Promise<void>;
  readonly opened: StandInController[];
  readonly steps: string[];
  /** the network each trust step was handed */
  readonly handed: NetworkIdentity[];
  readonly network: StandInNetwork;
  readonly flag: AccessFlag;
}

async function buildSwitch(input: SwitchCase): Promise<BuiltSwitch> {
  const opened: StandInController[] = [];
  const steps: string[] = [];
  const handed: NetworkIdentity[] = [];
  const network: StandInNetwork = { current: input.identity === undefined ? { ...HOME_NETWORK, interface: "en0" } : input.identity, clock: Date.parse("2026-11-17T09:00:00.000Z"), reads: 0 };
  const land = (settings: RemoteSettings, onDeviceOff: () => void, close?: ListenerClose) => {
    const controller = new StandInController(settings, onDeviceOff, close);
    opened.push(controller);
    return controller;
  };
  const flag = new AccessFlag();
  const deps: AccessSwitchDeps = {
    flag,
    boot: async (settings, onDeviceOff) => {
      await input.bootHold;
      if (input.isBootFailing === true) throw new Error("boot failed");
      if (!settings.enabled || input.isOffAtBoot === true) return null;
      return input.openListener?.() ?? land(settings, onDeviceOff, input.bootedClose);
    },
    runStep: async (step) => {
      steps.push(step.act);
      if (step.act === "trust") handed.push(step.shown);
      input.afterStep?.(step.act, network);
      return (typeof input.step === "object" ? input.step[step.act] : input.step) ?? "written";
    },
    readSettings: async () => {
      input.readHold?.entered();
      await input.readHold?.released;
      if (input.isReadFailing === true) throw new Error("monitor/.env unreadable");
      return input.written ?? ON;
    },
    open: async (settings, onDeviceOff) => {
      if (input.isOpenFailing === true) throw new Error("listener build failed");
      await input.openHold;
      return input.openListener?.() ?? land(settings, onDeviceOff, input.openedClose);
    },
    readDeviceOff: async () => (input.dataDir === undefined ? (input.isDeviceOff ?? false) : readDeviceOff(input.dataDir)),
    setDeviceOff: async () => {
      steps.push("device-off marker");
    },
    readIdentity: async () => {
      network.reads += 1;
      return network.current;
    },
    readLink: async () => input.link ?? "wifi",
    readHostName: async () => "owner-mac.local",
    getAddress: () => "192.168.0.24",
    readCertificate: async () => null,
    log: pino({ level: "silent" }),
    now: () => network.clock,
    // a real listener binds and closes in real time → the production bound
    ...(input.openListener === undefined ? { waitTimeoutMs: WAIT_TIMEOUT_MS } : {}),
  };
  const access = new RemoteAccessSwitch(deps, input.booted ?? OFF);
  await input.beforeBoot?.(access);
  const booting = access.boot();
  if (input.isBootFailing === true) await assert.rejects(booting);
  else if (input.bootHold === undefined) await booting;
  return { access, booting, opened, steps, handed, network, flag };
}

/** What the page reads of the feature after an act: on in config, the trusted count, the listener answering. */
async function getView(access: RemoteAccessSwitch): Promise<Pick<SetupFacts, "enabled" | "trustedCount" | "isAnswering">> {
  const facts = await access.getSetupFacts();
  return { enabled: facts.enabled, trustedCount: facts.trustedCount, isAnswering: facts.isAnswering };
}

/** The page's order: the confirm reads the network, then the person confirms the act carrying the value that read returned. */
async function confirmThen<T>(access: RemoteAccessSwitch, act: (confirm: string | null) => Promise<T>): Promise<T> {
  const { confirm } = await access.getConfirmFacts();
  return act(confirm);
}

/** What a registered device may do through the listener it came by, which closeListener closes; the marker goes to dataDir. */
function getDeviceActs(listener: StandInController | undefined, dataDir: string, closeListener?: () => Promise<void>): RemoteDeviceDeps {
  assert.ok(listener !== undefined);
  // a flag of its own → the switch's flag learns of this off through onDeviceOff alone
  const parts = { flag: new AccessFlag(), push: IDLE_REMOTE_PUSH, connections: new DeviceConnections(), codes: new RegistrationCodes(), log: pino({ level: "silent" }) };
  return buildDeviceActs({ ...parts, dataDir, onDeviceOff: listener.onDeviceOff }, closeListener ?? (() => listener.turnOff()));
}

/** A registered device's off as its route runs it. */
function turnOffByDevice(listener: StandInController | undefined, dataDir: string): void {
  getDeviceActs(listener, dataDir).turnOff();
}

/** Returns once a device's off has written its marker to dataDir; the off itself waits for no write. */
async function waitForMarker(dataDir: string): Promise<void> {
  const until = performance.now() + MARKER_TIMEOUT_MS;
  while ((await readDeviceOff(dataDir)) !== true) {
    assert.ok(performance.now() < until, `no device-off marker within ${MARKER_TIMEOUT_MS} ms`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A wait the test ends itself, by calling release. */
function buildHold(): { readonly released: Promise<void>; readonly release: () => void } {
  let release = () => undefined as void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { released, release };
}

/** Returns once the act waits on its new listener. */
async function waitForOpening(access: RemoteAccessSwitch): Promise<void> {
  while (access.pendingStage !== "open") await new Promise((resolve) => setImmediate(resolve));
}

describe("turning access on or trusting a network from the Mac page", () => {
  test("turning on runs the on step, then opens the listener in this process from the settings the step wrote, adding no trust on a trusted network", async () => {
    const { access, opened, steps } = await buildSwitch({ written: ON });
    const result = await confirmThen(access, (confirm) => access.turnOn(confirm));
    assert.deepEqual([result, steps, opened.map((controller) => controller.settings)], [{ outcome: "written", trustedCount: 1, trust: null }, ["on"], [ON]]);
    assert.deepEqual(await getView(access), { enabled: true, trustedCount: 1, isAnswering: true });
  });

  test("trusting closes the open listener and opens one that knows the network the step added", async () => {
    const written = { ...ON, trusted: [HOME_NETWORK, OFFICE_NETWORK] };
    const { access, opened } = await buildSwitch({ booted: ON, written, identity: { ...OFFICE_NETWORK, interface: "en0" } });
    const result = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([result, opened.map((controller) => controller.isOpen), opened[1]?.settings], [{ outcome: "written", trustedCount: 2 }, [false, true], written]);
  });

  test("a step that wrote nothing leaves the listener and the settings as they were", async () => {
    const { access, opened, steps } = await buildSwitch({ booted: ON, step: "already_trusted", written: { ...ON, trusted: [] } });
    const result = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([result, steps, opened.map((controller) => controller.isOpen)], [{ outcome: "already_trusted", trustedCount: null }, ["trust"], [true]]);
    assert.deepEqual(await getView(access), { enabled: true, trustedCount: 1, isAnswering: true });
  });

  test("a device's off holds over a trust, so nothing reopens", async () => {
    const { access, opened } = await buildSwitch({ booted: ON, isDeviceOff: true });
    const result = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([result.outcome, opened.filter((controller) => controller.isOpen).length, (await getView(access)).isAnswering], ["written", 0, false]);
  });

  const failedStarts: { name: string; input: SwitchCase }[] = [
    { name: "the listener cannot be built", input: { isOpenFailing: true } },
    { name: "the written settings cannot be read", input: { isReadFailing: true } },
    { name: "the written settings are still off", input: { written: { ...ON, enabled: false } } },
  ];
  for (const row of failedStarts) {
    test(`when ${row.name}, the step's write stays for the next restart and this process is left closed and reports start_failed`, async () => {
      const { access, opened } = await buildSwitch({ ...row.input, booted: { ...OFF } });
      const result = await confirmThen(access, (confirm) => access.turnOn(confirm));
      assert.deepEqual([result, opened.filter((controller) => controller.isOpen).length, (await getView(access)).isAnswering], [
        { outcome: "start_failed", trustedCount: null, trust: null },
        0,
        false,
      ]);
    });
  }

  test("a start that fails after a trust also closes the listener that was open", async () => {
    const { access, opened } = await buildSwitch({ booted: ON, isReadFailing: true });
    const result = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([result.outcome, opened.map((controller) => controller.isOpen)], ["start_failed", [false]]);
  });
});

describe("the network the confirm showed", () => {
  const confirmRows: { name: string; identity: NetworkIdentity | null; link: NetworkLink; expected: Record<string, unknown> }[] = [
    { name: "a trusted network over Wi-Fi", identity: { ...HOME_NETWORK, interface: "en0" }, link: "wifi", expected: { router: "192.168.0.1", link: "wifi", isNetworkTrusted: true } },
    { name: "another network over a wire", identity: { ...OFFICE_NETWORK, interface: "en5" }, link: "wired", expected: { router: "10.20.0.1", link: "wired", isNetworkTrusted: false } },
    { name: "no router read", identity: null, link: "wifi", expected: { router: null, link: "unknown", isNetworkTrusted: false } },
  ];
  for (const row of confirmRows) {
    test(`the confirm read on ${row.name} names the router, the link and whether the network is trusted`, async () => {
      const { access } = await buildSwitch({ booted: ON, identity: row.identity, link: row.link });
      const { confirm, ...facts } = await access.getConfirmFacts();
      assert.deepEqual([facts, confirm === null], [row.expected, row.identity === null]);
    });
  }

  const OTHER_ROUTER = { ...HOME_NETWORK, gateway: "192.168.0.254", interface: "en0" };
  // arrange → the confirm value the act then carries
  const refusals: { name: string; arrange: (built: BuiltSwitch) => Promise<string | null>; expected: string }[] = [
    { name: "no confirm read came first", arrange: async () => null, expected: "confirm_stale" },
    {
      name: "the value carried is not one a read returned",
      arrange: async ({ access }) => {
        await access.getConfirmFacts();
        return "a-value-no-read-returned";
      },
      expected: "confirm_stale",
    },
    {
      name: "the read is past its expiry",
      arrange: async ({ access, network }) => {
        const { confirm } = await access.getConfirmFacts();
        network.clock += CONFIRM_TTL_MS + 1;
        return confirm;
      },
      expected: "confirm_stale",
    },
    {
      name: "the read found no router",
      arrange: async ({ access, network }) => {
        network.current = null;
        const { confirm } = await access.getConfirmFacts();
        network.current = { ...HOME_NETWORK, interface: "en0" };
        return confirm;
      },
      expected: "confirm_stale",
    },
    {
      name: "the read already served an act",
      arrange: async ({ access }) => {
        const { confirm } = await access.getConfirmFacts();
        await access.trust(confirm);
        return confirm;
      },
      expected: "confirm_stale",
    },
    {
      name: "a second press carries the read that served the first while a re-read is still open",
      arrange: async ({ access }) => {
        const { confirm } = await access.getConfirmFacts();
        await access.trust(confirm);
        await access.getConfirmFacts();
        return confirm;
      },
      expected: "confirm_stale",
    },
    ...[
      { name: "another router address", current: OTHER_ROUTER },
      { name: "another router hardware address", current: { ...HOME_NETWORK, hardwareAddress: "a4:2b:b0:11:22:44", interface: "en0" } },
      { name: "another link to the same router", current: { ...HOME_NETWORK, interface: "en5" } },
      { name: "no network readable", current: null },
    ].map((change) => ({
      name: `the network at the act has ${change.name}`,
      arrange: async ({ access, network }: BuiltSwitch) => {
        const { confirm } = await access.getConfirmFacts();
        network.current = change.current;
        return confirm;
      },
      expected: "network_changed",
    })),
  ];
  for (const act of ["turnOn", "trust"] as const) {
    for (const row of refusals) {
      test(`${act} refuses with ${row.expected} and runs no step when ${row.name}`, async () => {
        const built = await buildSwitch({ booted: OFF, written: ON });
        const confirm = await row.arrange(built);
        built.steps.length = 0;
        const result = await built.access[act](confirm);
        assert.deepEqual([result.outcome, result.trustedCount, built.steps], [row.expected, null, []]);
      });
    }

    test(`${act} runs its step when the network is the one shown, read just inside its expiry`, async () => {
      const { access, network, steps } = await buildSwitch({ booted: OFF, written: ON, identity: { ...OFFICE_NETWORK, interface: "en0" } });
      const { confirm } = await access.getConfirmFacts();
      network.clock += CONFIRM_TTL_MS;
      const result = await access[act](confirm);
      assert.deepEqual([result.outcome, steps[0]], ["written", act === "turnOn" ? "on" : "trust"]);
    });
  }

  for (const act of ["turnOn", "trust"] as const) {
    test(`${act} from each of two open confirms runs on the network its own read showed, never on the latest read`, async () => {
      const { access, network, handed } = await buildSwitch({ booted: OFF, written: ON, identity: { ...OFFICE_NETWORK, interface: "en0" } });
      const { confirm: first } = await access.getConfirmFacts();
      network.current = { ...OTHER_ROUTER };
      const { confirm: second } = await access.getConfirmFacts();
      const firstResult = await access[act](first);
      const secondResult = await access[act](second);
      assert.deepEqual([firstResult.outcome, secondResult.outcome, handed], ["network_changed", "written", [OTHER_ROUTER]]);
    });
  }

  for (const act of ["turnOn", "trust"] as const) {
    test(`${act} hands the trust step the network the confirm showed, for the step to match against its own read`, async () => {
      const shown = { ...OFFICE_NETWORK, interface: "en0" };
      const { access, handed } = await buildSwitch({ booted: OFF, written: ON, identity: shown });
      await confirmThen(access, (confirm) => access[act](confirm));
      assert.deepEqual(handed, [shown]);
    });
  }

  test("turning on a network not yet trusted trusts the network shown, in the same act after the on", async () => {
    const { access, steps } = await buildSwitch({ booted: OFF, written: ON, identity: { ...OFFICE_NETWORK, interface: "en0" } });
    const result = await confirmThen(access, (confirm) => access.turnOn(confirm));
    assert.deepEqual([result, steps], [{ outcome: "written", trustedCount: 1, trust: { outcome: "written", trustedCount: 1 } }, ["on", "trust"]]);
  });

  test("a network that changes after the on step is not trusted, and the on stays", async () => {
    const afterStep = (act: string, network: StandInNetwork) => {
      if (act === "on") network.current = { ...OTHER_ROUTER };
    };
    const { access, steps } = await buildSwitch({ booted: OFF, written: ON, identity: { ...OFFICE_NETWORK, interface: "en0" }, afterStep });
    const result = await confirmThen(access, (confirm) => access.turnOn(confirm));
    assert.deepEqual([result, steps], [{ outcome: "written", trustedCount: 1, trust: { outcome: "network_changed", trustedCount: null } }, ["on"]]);
  });
});

describe("turning access off from the Mac page", () => {
  test("persists through the off step, then closing leaves the listener closed and the view off with the trusted list kept", async () => {
    const { access, opened, steps } = await buildSwitch({ booted: ON });
    const outcome = await access.setOff();
    await access.close();
    assert.deepEqual([outcome, steps, opened.map((controller) => controller.isTurnedOff), await getView(access)], [
      "written",
      ["off"],
      [true],
      { enabled: false, trustedCount: 1, isAnswering: false },
    ]);
  });

  test("an off after a trust whose old listener never finishes closing still completes, the trust answering start_failed", { timeout: 5_000 }, async () => {
    const { access } = await buildSwitch({ booted: ON, bootedClose: "hangs", identity: { ...OFFICE_NETWORK, interface: "en0" } });
    const trust = await confirmThen(access, (confirm) => access.trust(confirm));
    const off = await access.setOff();
    await access.close();
    assert.deepEqual([trust, off, (await getView(access)).isAnswering], [{ outcome: "start_failed", trustedCount: null }, "written", false]);
  });

  test("an open that does not answer within the bound reports start_failed, and the listener it opens later is closed", { timeout: 5_000 }, async () => {
    let release = () => undefined as void;
    const openHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { access, opened } = await buildSwitch({ booted: OFF, written: ON, openHold });
    const result = await confirmThen(access, (confirm) => access.turnOn(confirm));
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([result.outcome, opened.map((controller) => controller.isOpen), (await getView(access)).isAnswering], ["start_failed", [false], false]);
  });

  test("a start that begins after the off opens nothing, whatever its config says", async () => {
    const { access, opened } = await buildSwitch({ booted: ON, beforeBoot: (before) => void before.close() });
    assert.deepEqual([opened.length, access.isListening], [0, false]);
  });

  test("a turn-on during the start keeps its own listener alone, so the off after it leaves none listening", async () => {
    const hold = buildHold();
    const { access, booting, opened } = await buildSwitch({ booted: ON, written: ON, bootHold: hold.released });
    await confirmThen(access, (confirm) => access.turnOn(confirm));
    hold.release();
    await booting;
    const listeningBefore = opened.map((controller) => controller.isListening);
    await access.close();
    assert.deepEqual([listeningBefore, opened.map((controller) => controller.isListening), access.isListening], [[true, false], [false, false], false]);
  });

  test("a turn-on begun before the start and opening after it landed closes the start's listener, so the off after it leaves none listening", async () => {
    const reading = buildHold();
    const hold = buildHold();
    let on: Promise<unknown> = Promise.resolve();
    const { access, opened } = await buildSwitch({
      booted: ON,
      written: ON,
      readHold: { entered: reading.release, released: hold.released },
      beforeBoot: (before) => {
        on = confirmThen(before, (confirm) => before.turnOn(confirm));
        return reading.released;
      },
    });
    hold.release();
    await on;
    const listeningBefore = opened.map((controller) => controller.isListening);
    await access.close();
    assert.deepEqual([listeningBefore, opened.map((controller) => controller.isListening), access.isListening], [[false, true], [false, false], false]);
  });

  test("a start that finds access off closes the listener of a turn-on finished before it", async () => {
    const { access, opened } = await buildSwitch({
      booted: OFF,
      written: ON,
      isOffAtBoot: true,
      beforeBoot: (before) => confirmThen(before, (confirm) => before.turnOn(confirm)),
    });
    assert.deepEqual([opened.map((controller) => controller.isListening), access.isListening], [[false], false]);
  });

  test("a turn-on that worked while a start that finds access off still runs stays in force, so a later trust opens its own listener", async () => {
    const hold = buildHold();
    const { access, booting, opened } = await buildSwitch({ booted: OFF, written: ON, bootHold: hold.released });
    await confirmThen(access, (confirm) => access.turnOn(confirm));
    hold.release();
    await booting;
    const isCounted = access.isListening;
    const trust = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([isCounted, trust.outcome, opened.map((controller) => controller.isListening), access.isListening], [true, "written", [false, true], true]);
  });

  test("an off in any promise turn from the release of a turn-on's open to that act's answer holds, so a later trust opens nothing", { timeout: 5_000 }, async () => {
    for (let turns = 0, isLast = false; !isLast; turns += 1) {
      const hold = buildHold();
      const { access, opened } = await buildSwitch({ booted: OFF, written: ON, openHold: hold.released });
      let isAnswered = false;
      const on = confirmThen(access, (confirm) => access.turnOn(confirm)).then(() => {
        isAnswered = true;
      });
      await waitForOpening(access);
      hold.release();
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      isLast = isAnswered;
      await Promise.all([access.close(), on]);
      const trust = await confirmThen(access, (confirm) => access.trust(confirm));
      assert.deepEqual([trust.outcome, opened.map((controller) => controller.isListening), access.isListening], ["written", [false], false], `off ${turns} turns after the release`);
    }
  });

  test("an off step that did not write leaves the device-off marker instead, so a restart does not reopen", async () => {
    const { access, steps } = await buildSwitch({ booted: ON, step: "write_failed" });
    assert.deepEqual([await access.setOff(), steps], ["write_failed", ["off", "device-off marker"]]);
  });

  test("a trust after an off writes its step and opens nothing", async () => {
    const { access, opened, steps } = await buildSwitch({ booted: ON, written: ON });
    await access.setOff();
    await access.close();
    const trust = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([trust, steps, opened.filter((controller) => controller.isOpen).length, access.isListening], [
      { outcome: "written", trustedCount: 1 },
      ["off", "trust"],
      0,
      false,
    ]);
  });

  test("a trust already under way when the off comes runs no step, opens nothing and answers act_in_progress", async () => {
    const { access, opened, steps } = await buildSwitch({ booted: ON, written: ON });
    const { confirm } = await access.getConfirmFacts();
    const trust = access.trust(confirm);
    await access.close();
    assert.deepEqual([await trust, steps, opened.filter((controller) => controller.isOpen).length, access.isListening], [
      { outcome: "act_in_progress", trustedCount: null },
      [],
      0,
      false,
    ]);
  });

  test("an on after an off opens the listener again", async () => {
    const { access, opened } = await buildSwitch({ booted: ON, written: ON });
    await access.setOff();
    await access.close();
    const on = await confirmThen(access, (confirm) => access.turnOn(confirm));
    assert.deepEqual([on.outcome, opened.map((controller) => controller.isOpen), access.isListening], ["written", [false, true], true]);
  });

  for (const row of [
    { name: "the page's off", input: { booted: ON }, off: (access: RemoteAccessSwitch) => access.close() },
    { name: "a start that found access off", input: { booted: OFF }, off: async () => undefined },
  ]) {
    test(`after ${row.name}, a turn-on that wrote but opened nothing within the bound does not let a later trust open, and the next turn-on opens`, { timeout: 5_000 }, async () => {
      const hold = buildHold();
      const { access, opened } = await buildSwitch({ ...row.input, written: ON, openHold: hold.released });
      await row.off(access);
      const booted = opened.length;
      const late = await confirmThen(access, (confirm) => access.turnOn(confirm));
      hold.release();
      const trust = await confirmThen(access, (confirm) => access.trust(confirm));
      const openedByThen = opened.slice(booted).map((controller) => controller.isListening);
      const next = await confirmThen(access, (confirm) => access.turnOn(confirm));
      assert.deepEqual(
        [late.outcome, trust.outcome, openedByThen, next.outcome, access.isListening],
        ["start_failed", "written", [false], "written", true],
      );
    });
  }

  // arrange → the confirm value the refused turn-on carries
  const refusals: { name: string; arrange: (built: BuiltSwitch) => Promise<string | null>; expected: string }[] = [
    { name: "a stale confirm value", arrange: async () => "a-value-no-read-returned", expected: "confirm_stale" },
    {
      name: "a network other than the one shown",
      arrange: async ({ access, network }) => {
        const { confirm } = await access.getConfirmFacts();
        network.current = { ...OFFICE_NETWORK, interface: "en0" };
        return confirm;
      },
      expected: "network_changed",
    },
    { name: "a write step that refuses", arrange: async ({ access }) => (await access.getConfirmFacts()).confirm, expected: "config_malformed" },
  ];
  for (const row of refusals) {
    test(`a turn-on refused for ${row.name} leaves the off in force, so a later trust opens nothing`, async () => {
      const built = await buildSwitch({ booted: ON, written: ON, step: { on: "config_malformed" } });
      await built.access.close();
      const on = await built.access.turnOn(await row.arrange(built));
      const trust = await confirmThen(built.access, (confirm) => built.access.trust(confirm));
      assert.deepEqual([on.outcome, trust.outcome, built.opened.map((controller) => controller.isOpen), built.access.isListening], [
        row.expected,
        "written",
        [false],
        false,
      ]);
    });
  }

  test("an off that comes while the on's step is running keeps the listener closed once that step has written", async () => {
    const built: BuiltSwitch = await buildSwitch({
      booted: OFF,
      written: ON,
      afterStep: (act) => {
        if (act === "on") void built.access.close();
      },
    });
    const on = await confirmThen(built.access, (confirm) => built.access.turnOn(confirm));
    assert.deepEqual([on.outcome, built.opened.length, built.access.isListening], ["written", 0, false]);
  });
});

describe("a registered device turning access off", () => {
  // one folder per row → a marker found in it is that row's own, and no other row's write is due at its removal
  let dataDir = "";
  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "device-off-"));
  });
  afterEach(() => deleteDirectory(dataDir));

  for (const act of ["turnOn", "trust"] as const) {
    test(`while ${act} is opening the new listener leaves that listener closed too`, { timeout: 5_000 }, async () => {
      const hold = buildHold();
      const { access, opened } = await buildSwitch({ booted: ON, written: ON, openHold: hold.released });
      const running = confirmThen(access, (confirm) => access[act](confirm));
      await waitForOpening(access);
      turnOffByDevice(opened[0], dataDir);
      hold.release();
      await running;
      await waitForMarker(dataDir);
      assert.deepEqual([opened.map((controller) => controller.isListening), access.isListening], [[false, false], false]);
    });
  }

  test("while an on's step is running opens nothing, and its marker is written again behind that step", async () => {
    const built: BuiltSwitch = await buildSwitch({
      booted: ON,
      written: ON,
      afterStep: (act) => {
        if (act === "on") turnOffByDevice(built.opened[0], dataDir);
      },
    });
    await confirmThen(built.access, (confirm) => built.access.turnOn(confirm));
    await waitForMarker(dataDir);
    assert.deepEqual([built.steps, built.opened.map((controller) => controller.isListening), built.access.isListening], [["on", "device-off marker"], [false], false]);
  });

  test("holds over a trust also when its marker could not be written", async () => {
    const missingDir = path.join(dataDir, "no-such-directory");
    const { access, opened } = await buildSwitch({ booted: ON, written: ON, dataDir: missingDir });
    turnOffByDevice(opened[0], missingDir);
    const trust = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([trust.outcome, opened.map((controller) => controller.isListening), access.isListening], ["written", [false], false]);
  });

  test("while a turn-on is opening holds over a later trust also when its marker could not be written", { timeout: 5_000 }, async () => {
    const missingDir = path.join(dataDir, "no-such-directory");
    const hold = buildHold();
    const { access, opened } = await buildSwitch({ booted: ON, written: ON, openHold: hold.released, dataDir: missingDir });
    const on = confirmThen(access, (confirm) => access.turnOn(confirm));
    await waitForOpening(access);
    turnOffByDevice(opened[0], missingDir);
    hold.release();
    await on;
    const trust = await confirmThen(access, (confirm) => access.trust(confirm));
    assert.deepEqual([trust.outcome, opened.map((controller) => controller.isListening), access.isListening], ["written", [false, false], false]);
  });

  test("ends at a turn-on asked for after it, and a trust after that opens its listener again", async () => {
    const { access, opened } = await buildSwitch({ booted: ON, written: ON });
    turnOffByDevice(opened[0], dataDir);
    await confirmThen(access, (confirm) => access.turnOn(confirm));
    await confirmThen(access, (confirm) => access.trust(confirm));
    await waitForMarker(dataDir);
    assert.deepEqual(opened.map((controller) => controller.isListening), [false, false, true]);
  });

  test("leaves its earlier marker whole, and nothing beside it, when the write of a new one is cut off", async (context) => {
    const dir = await mkdtemp(path.join(dataDir, "cut-off-"));
    await setDeviceOff(dir);
    // the first letter reaches the disk, then the write fails, as on a full disk
    const cutOff = context.mock.method(fsPromises, "writeFile", async (file: string, word: string) => {
      writeFileSync(file, word.slice(0, 1));
      throw new Error("no space left on device");
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(setDeviceOff(dir), /no space left/);
    } finally {
      cutOff.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual([await readDeviceOff(dir), await readdir(dir)], [true, ["access-state"]]);
  });

  interface OffAnswer {
    readonly status: number;
    readonly body: unknown;
  }

  interface DeviceListener {
    /** presses the off as the device's page does */
    readonly pressOff: () => { readonly answer: Promise<OffAnswer>; readonly hangUp: () => void };
    /** the listener the switch holds */
    readonly held: StandInController;
    /** whether it was turned off as the off's answer left */
    readonly wasOffAtAnswer: boolean[];
    readonly server: FastifyInstance["server"];
  }

  /** The device's own routes behind the real gate, on a loopback listener with the remote TLS options that the off closes as production does. */
  async function openDeviceListener(context: TestContext, revokeAll: () => Promise<bigint[]>): Promise<DeviceListener> {
    const { opened } = await buildSwitch({ booted: ON });
    const [held] = opened;
    assert.ok(held !== undefined);
    const tls = await createStandInTls();
    const app = Fastify(getRemoteServerOptions(tls, () => undefined));
    setRemoteSocketLimits(app, () => undefined);
    let host = "";
    const connections = new DeviceConnections();
    const audit = { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined };
    await registerRemoteGate(app, {
      getHosts: () => new Set([host]),
      getPageOrigins: () => new Set([`https://${host}`]),
      findDevice: async () => ({ id: 7n, label: "Owner iPhone" }),
      getRouteClass,
      preAuthRoutes: new Set(),
      connections,
      audit,
    });
    const wasOffAtAnswer: boolean[] = [];
    app.addHook("onSend", async (_request, _reply, payload) => {
      wasOffAtAnswer.push(held.isTurnedOff);
      return payload;
    });
    const closeListener = async () => {
      await closeRemoteApp(app);
    };
    await registerRemoteDeviceRoutes(app, {
      preAuthRoutes: new Set(),
      registration: { codes: { consume: () => "refused" }, createDevice: async () => ({ outcome: "cap_reached" }) },
      device: { ...getDeviceActs(held, dataDir, closeListener), revokeAll },
      connections,
      audit,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    host = `127.0.0.1:${port}`;
    context.after(async () => {
      if (app.server.listening) await closeRemoteApp(app);
      deleteDirectory(tls.dir);
    });
    const pressOff = () => {
      const headers = { cookie: `${DEVICE_COOKIE.NAME}=presented`, origin: `https://${host}`, [CSRF_HEADER]: getCsrfToken("presented") };
      const request = httpsRequest({ host: "127.0.0.1", port, method: "POST", path: REMOTE_DEVICE_PATH.OFF, ca: tls.cert, agent: false, headers });
      const answer = new Promise<OffAnswer>((resolve, reject) => {
        request.on("error", reject);
        request.on("response", (response) => {
          readText(response).then((body) => resolve({ status: response.statusCode ?? 0, body: JSON.parse(body) }), reject);
        });
      });
      request.end();
      return { answer, hangUp: () => request.destroy() };
    };
    return { pressOff, wasOffAtAnswer, server: app.server, held };
  }

  for (const row of [
    { name: "every device is removed", revokeAll: async () => [7n], answer: { status: 200, body: { remoteAccess: "closed" } } },
    { name: "the devices could not be removed", revokeAll: () => Promise.reject(new Error("device store down")), answer: { status: 500, body: { error: "revoke_failed" } } },
  ]) {
    test(`holds before its answer leaves when ${row.name}, and the answer still arrives through the listener it closes`, { timeout: 10_000 }, async (context) => {
      const { pressOff, wasOffAtAnswer, server } = await openDeviceListener(context, row.revokeAll);
      const closed = once(server, "close");
      const answer = await pressOff().answer;
      await closed;
      await waitForMarker(dataDir);
      assert.deepEqual([answer, wasOffAtAnswer], [row.answer, [true]]);
    });
  }

  test("holds also when the device is gone before its answer", { timeout: 10_000 }, async (context) => {
    const reading = buildHold();
    const hold = buildHold();
    const { pressOff, held, server } = await openDeviceListener(context, async () => {
      reading.release();
      await hold.released;
      return [7n];
    });
    const connected = once(server, "secureConnection") as Promise<[Socket]>;
    const { answer, hangUp } = pressOff();
    const [socket] = await connected;
    await reading.released;
    // a reset ends it with an error first, which once() would reject on
    const ended = new Promise((resolve) => socket.on("close", resolve));
    hangUp();
    await assert.rejects(answer);
    await ended;
    hold.release();
    for (let turn = 0; turn < 100 && !held.isTurnedOff; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(held.isTurnedOff, true);
    await waitForMarker(dataDir);
  });
});

describe("a listener replaced on one address", () => {
  /** Real controllers whose listeners bind one loopback port, each after its first check; nothing but a check asked for opens one later. */
  function buildOnePortOpener(context: TestContext): { readonly openListener: () => Promise<SwitchedController>; readonly controllers: RemoteListenerController[] } {
    const controllers: RemoteListenerController[] = [];
    let port = 0;
    const open = async (): Promise<RemoteListenerHandle> => {
      const server = createServer().listen(port, "127.0.0.1");
      await once(server, "listening");
      port = (server.address() as AddressInfo).port;
      const close = () => new Promise<number>((resolve) => server.close(() => resolve(0)));
      return { close, setTls: () => undefined, get isListening() { return server.listening; } };
    };
    const openListener = async () => {
      const controller = new RemoteListenerController({
        settings: ON,
        readIdentity: async () => ({ ...HOME_NETWORK, interface: "en0" }),
        readHostName: async () => null,
        getAddress: () => "192.168.0.24",
        readTls: async () => ({ key: Buffer.alloc(0), cert: Buffer.alloc(0) }),
        isLeafDue: () => false,
        reissueLeaf: async () => undefined,
        open,
      });
      controllers.push(controller);
      await controller.sync();
      return controller;
    };
    context.after(() => Promise.all(controllers.map((controller) => controller.stop())));
    return { openListener, controllers };
  }

  /** The later listener listens, or the wait for it is over: well inside the interval of the network checks. */
  async function waitForLater(controllers: RemoteListenerController[]): Promise<void> {
    const until = performance.now() + 2_000;
    while (controllers[1]?.isListening !== true && performance.now() < until) await new Promise((resolve) => setImmediate(resolve));
  }

  test("by a start that lands over a finished turn-on, listens as soon as the earlier one has closed", { timeout: 5_000 }, async (context) => {
    const { openListener, controllers } = buildOnePortOpener(context);
    await buildSwitch({ booted: ON, written: ON, openListener, beforeBoot: (before) => confirmThen(before, (confirm) => before.turnOn(confirm)) });
    await waitForLater(controllers);
    assert.deepEqual(controllers.map((controller) => controller.isListening), [false, true]);
  });

  test("by a turn-on that opens after the start landed, listens as soon as the earlier one has closed", { timeout: 5_000 }, async (context) => {
    const { openListener, controllers } = buildOnePortOpener(context);
    const reading = buildHold();
    const hold = buildHold();
    let on: Promise<unknown> = Promise.resolve();
    await buildSwitch({
      booted: ON,
      written: ON,
      openListener,
      readHold: { entered: reading.release, released: hold.released },
      beforeBoot: (before) => {
        on = confirmThen(before, (confirm) => before.turnOn(confirm));
        return reading.released;
      },
    });
    hold.release();
    await on;
    await waitForLater(controllers);
    assert.deepEqual(controllers.map((controller) => controller.isListening), [false, true]);
  });

  test("by a start that lands over a finished turn-on, opens nothing when an off comes while the earlier one closes", { timeout: 5_000 }, async (context) => {
    const { openListener, controllers } = buildOnePortOpener(context);
    const { access } = await buildSwitch({ booted: ON, written: ON, openListener, beforeBoot: (before) => confirmThen(before, (confirm) => before.turnOn(confirm)) });
    await access.close();
    while (controllers[0]?.isListening === true) await new Promise((resolve) => setImmediate(resolve));
    // the check the earlier one's close asks for has run by then
    await controllers[1]?.sync();
    assert.deepEqual([controllers.map((controller) => controller.isListening), access.isListening], [[false, false], false]);
  });
});

describe("the Mac page's off overtaking a pending close or open", () => {
  interface OffRoute {
    readonly app: FastifyInstance;
    /** the route's log lines, parsed */
    readonly lines: Record<string, unknown>[];
    /** what the switch said of remote access as each removal began */
    readonly statesAtRevoke: AccessState[];
  }

  /**
   * The real off route over this switch; the device store holds one device, revoked by the first revoke-all.
   * @param bound - the route's wait bound; an empty one keeps the production bound
   */
  async function buildOffRoute(built: BuiltSwitch, bound: WaitBound = { waitTimeoutMs: WAIT_TIMEOUT_MS }): Promise<OffRoute> {
    const lines: Record<string, unknown>[] = [];
    const statesAtRevoke: AccessState[] = [];
    const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => lines.push(JSON.parse(line)) } } });
    askForNoOwnerSession(app);
    let registered = [7n];
    await registerRemoteAdminRoutes(app, {
      codes: { open: () => "" },
      devices: {
        list: async () => [],
        revoke: async () => false,
        revokeAll: async () => {
          built.steps.push("revoke");
          statesAtRevoke.push(built.access.state);
          const revoked = registered;
          registered = [];
          return revoked;
        },
      },
      connections: new DeviceConnections(),
      audit: { insertEvent: async () => undefined },
      access: built.access,
      ...bound,
    });
    return { app, lines, statesAtRevoke };
  }

  async function postOff(app: FastifyInstance): Promise<{ status: number; body: unknown }> {
    const response = await app.inject({ method: "POST", url: REMOTE_ADMIN_PATH.ACCESS_OFF, headers: MAC_PAGE });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  }

  /** Presses the off and returns once its route began closing, its answer still open. */
  async function beginOff({ app, lines }: OffRoute): Promise<{ readonly answer: ReturnType<typeof postOff> }> {
    const answer = postOff(app);
    while (!lines.some((line) => line.msg === "remote access off: closing")) await new Promise((resolve) => setImmediate(resolve));
    return { answer };
  }

  /** A real loopback listener under the remote socket caps, one request held in its handler → its close waits out the grace. */
  async function openHeldListener(): Promise<{ readonly controller: SwitchedController; readonly held: Socket }> {
    const app = Fastify();
    setRemoteSocketLimits(app, () => undefined);
    let enter = (_socket: Socket) => undefined as void;
    const entered = new Promise<Socket>((resolve) => {
      enter = resolve;
    });
    app.get("/held", (request) => {
      enter(request.raw.socket);
      return new Promise(() => undefined);
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const client = connect(port, "127.0.0.1");
    client.on("error", () => undefined);
    await once(client, "connect");
    client.write(`GET /held HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    const turnOff = async () => {
      await closeRemoteApp(app);
    };
    const controller = { isOpen: true, pendingStage: null, sync: async () => undefined, turnOff, stop: turnOff, get isListening() { return app.server.listening; } };
    return { controller, held: await entered };
  }

  /** Moves the faked clock in small steps, letting real socket events run between them. */
  async function tickBy(context: TestContext, ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= Math.min(left, 10)) {
      context.mock.timers.tick(Math.min(left, 10));
      for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    }
  }

  test("an off while the listener's close waits out its grace answers success before the grace ends, with the off and the revoke persisted, and the connection still open is destroyed at the grace", async (context) => {
    const listener = await openHeldListener();
    // a failed run still ends the held connection → the file never waits on it
    context.after(() => listener.held.destroy());
    const built = await buildSwitch({ booted: ON, openListener: async () => listener.controller });
    const route = await buildOffRoute(built, {});
    await route.app.ready();
    context.mock.timers.enable({ apis: ["setTimeout"] });
    // the grace counts from the off's close → the clock moves only once the route started it
    const off = await beginOff(route);
    await tickBy(context, REMOTE_TIMEOUTS.CLOSE_GRACE_MS - 1);
    // the faked clock stands just inside the grace while the route's listen poll answers in real time
    const beforeGrace = [await off.answer, built.steps, built.access.isListening, listener.held.destroyed];
    await tickBy(context, 1);
    assert.deepEqual(
      [beforeGrace, listener.held.destroyed],
      [[{ status: 200, body: { revoked: 1 } }, ["off", "revoke"], false, false], true],
    );
  });

  test("an off while an open is pending answers success once the listener that open lands is closed", { timeout: 5_000 }, async () => {
    const hold = buildHold();
    const built = await buildSwitch({ booted: OFF, written: ON, openHold: hold.released });
    const route = await buildOffRoute(built, {});
    const { confirm } = await built.access.getConfirmFacts();
    const on = route.app.inject({ method: "POST", url: REMOTE_ADMIN_PATH.ACCESS_ON, headers: { ...MAC_PAGE, [CONFIRM_HEADER]: confirm ?? "" } });
    await new Promise((resolve) => setImmediate(resolve));
    const off = await beginOff(route);
    hold.release();
    const answer = await off.answer;
    await on;
    const closing = route.lines.find((line) => line.msg === "remote access off: closing");
    assert.deepEqual(
      [answer, closing?.overtook, built.opened.map((controller) => [controller.isTurnedOff, controller.isListening]), built.access.isListening],
      [{ status: 200, body: { revoked: 1 } }, "open", [[true, false]], false],
    );
  });

  test("an off during the start answers success once the listener the start brings is closed", { timeout: 5_000 }, async () => {
    const hold = buildHold();
    const built = await buildSwitch({ booted: ON, bootHold: hold.released });
    const off = await beginOff(await buildOffRoute(built, {}));
    hold.release();
    const answer = await off.answer;
    await built.booting;
    assert.deepEqual(
      [answer, built.opened.map((controller) => [controller.isTurnedOff, controller.isListening]), built.access.isListening],
      [{ status: 200, body: { revoked: 1 } }, [[true, false]], false],
    );
  });

  const outlasting: { name: string; input: (hold: Promise<void>) => SwitchCase; begin: (built: BuiltSwitch) => Promise<unknown> }[] = [
    { name: "the start", input: (bootHold) => ({ booted: ON, bootHold }), begin: ({ booting }) => booting },
    {
      name: "a turn-on's open",
      input: (openHold) => ({ booted: OFF, written: ON, openHold }),
      begin: ({ access }) => confirmThen(access, (confirm) => access.turnOn(confirm)),
    },
  ];
  for (const row of outlasting) {
    test(`an off that ${row.name} outlasts answers off_incomplete at the wait bound, and the listener landing later is closed`, { timeout: 5_000 }, async () => {
      const hold = buildHold();
      const built = await buildSwitch(row.input(hold.released));
      const opening = row.begin(built);
      await new Promise((resolve) => setImmediate(resolve));
      const { app } = await buildOffRoute(built);
      const answer = await postOff(app);
      hold.release();
      await opening;
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        [answer, built.opened.map((controller) => [controller.isTurnedOff, controller.isListening]), built.access.isListening],
        [{ status: 500, body: { error: "off_incomplete", failed: ["close"], revoked: 1 } }, [[true, false]], false],
      );
    });
  }

  for (const row of [
    { name: "success when the turn-on's listener has closed", openedClose: "closes", status: 200, isListening: false },
    { name: "off_incomplete while the turn-on's listener still listens", openedClose: "keeps_listening", status: 500, isListening: true },
  ] as const) {
    test(`an off after a start that landed over a finished turn-on answers ${row.name}`, { timeout: 5_000 }, async () => {
      const built = await buildSwitch({
        booted: OFF,
        written: ON,
        openedClose: row.openedClose,
        beforeBoot: (access) => confirmThen(access, (confirm) => access.turnOn(confirm)),
      });
      const { app } = await buildOffRoute(built);
      const { status } = await postOff(app);
      assert.deepEqual(
        [status, built.opened.map((controller) => controller.isListening), built.access.isListening],
        [row.status, [row.isListening, false], row.isListening],
      );
    });
  }

  test("an off whose listener never stops listening answers off_incomplete at the wait bound", { timeout: 5_000 }, async () => {
    const built = await buildSwitch({ booted: ON, bootedClose: "keeps_listening" });
    const { app } = await buildOffRoute(built);
    assert.deepEqual(await postOff(app), { status: 500, body: { error: "off_incomplete", failed: ["close"], revoked: 1 } });
  });

  test("an off whose step did not write leaves the device-off marker and names the persist alone, while the close is stuck", { timeout: 5_000 }, async () => {
    const built = await buildSwitch({ booted: ON, bootedClose: "hangs", step: "write_failed" });
    const { app } = await buildOffRoute(built);
    assert.deepEqual([await postOff(app), built.steps], [
      { status: 500, body: { error: "off_incomplete", failed: ["persist"], revoked: 1 } },
      ["off", "device-off marker", "revoke"],
    ]);
  });

  test("an off is known before the devices are removed, and holds after", async () => {
    const built = await buildSwitch({ booted: ON });
    const { app, statesAtRevoke } = await buildOffRoute(built);
    const before = built.access.state;
    assert.deepEqual([before, (await postOff(app)).status, statesAtRevoke, built.access.state], ["on", 200, ["off"], "off"]);
  });

  test("two offs in a row both answer success and close the listener once", { timeout: 5_000 }, async () => {
    const built = await buildSwitch({ booted: ON, bootedClose: "hangs" });
    const { app } = await buildOffRoute(built);
    const answers = await Promise.all([postOff(app), postOff(app)]);
    assert.deepEqual([answers.map((answer) => answer.status), built.opened.map((controller) => controller.turnOffCount)], [[200, 200], [1]]);
  });

  const getOvertook = (lines: OffRoute["lines"]) => lines.find((line) => line.msg === "remote access off: closing")?.overtook;

  test("the off's closing line names no wait when the act it overtook already closed the old listener and is reading the written settings", async () => {
    let enterRead = () => undefined as void;
    const reading = new Promise<void>((resolve) => {
      enterRead = resolve;
    });
    let release = () => undefined as void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const built = await buildSwitch({ booted: ON, written: ON, readHold: { entered: enterRead, released } });
    const { app, lines } = await buildOffRoute(built);
    const { confirm } = await built.access.getConfirmFacts();
    const trust = app.inject({ method: "POST", url: REMOTE_ADMIN_PATH.TRUST, headers: { ...MAC_PAGE, [CONFIRM_HEADER]: confirm ?? "" } });
    await reading;
    const off = await postOff(app);
    release();
    await trust;
    assert.deepEqual([off.status, getOvertook(lines)], [200, null]);
  });

  test("the off's closing line names the close the listener's own check is stuck in", async () => {
    const built = await buildSwitch({ booted: ON });
    const [booted] = built.opened;
    assert.ok(booted !== undefined);
    booted.pendingStage = "close";
    const { app, lines } = await buildOffRoute(built);
    const off = await postOff(app);
    assert.deepEqual([off.status, getOvertook(lines)], [200, "close"]);
  });

  test("offs while the listener's own check is opening a new one answer off_incomplete at the wait bound until that open has landed", { timeout: 5_000 }, async () => {
    const built = await buildSwitch({ booted: ON });
    const [booted] = built.opened;
    assert.ok(booted !== undefined);
    booted.isListening = false;
    booted.pendingStage = "open";
    const { app } = await buildOffRoute(built);
    const first = await postOff(app);
    // a second listener for the next off to close → that off drops the listeners that stopped, never the one still opening
    await confirmThen(built.access, (confirm) => built.access.turnOn(confirm));
    const second = await postOff(app);
    booted.pendingStage = null;
    const landed = await postOff(app);
    assert.deepEqual([first, second, landed].map((answer) => answer.status), [500, 500, 200]);
  });

  test("an off whose listener stops listening only after the off answered no longer holds that listener after the next off", async () => {
    const built = await buildSwitch({ booted: ON, written: ON, bootedClose: "keeps_listening" });
    await built.access.close();
    const [first] = built.opened;
    assert.ok(first !== undefined);
    first.isListening = false;
    await confirmThen(built.access, (confirm) => built.access.turnOn(confirm));
    await built.access.close();
    const readsBefore = first.listeningReads;
    const isListening = built.access.isListening;
    assert.deepEqual([isListening, first.listeningReads - readsBefore], [false, 0]);
  });
});

// a listener that closes, or never opens, away from the trusted network → queue.push-sender.unit.test.ts, on the real controller
describe("whether remote access is off, as this process knows it", () => {
  const dirs: string[] = [];
  // an off finds no folder to write in → it leaves no file, and no write of it is due at a removal
  const missingDir = path.join(tmpdir(), "no-such-directory");
  after(() => {
    for (const dir of dirs) deleteDirectory(dir);
  });

  /** A data directory whose access-state file holds `text`; null → a directory stands in its place, so no read succeeds. */
  async function createDataDir(text: string | null): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "access-state-"));
    dirs.push(dir);
    const file = path.join(dir, "access-state");
    await (text === null ? mkdir(file) : writeFile(file, text));
    return dir;
  }

  const turnOn = ({ access }: BuiltSwitch) => confirmThen(access, (confirm) => access.turnOn(confirm));
  const trust = ({ access }: BuiltSwitch) => confirmThen(access, (confirm) => access.trust(confirm));
  const offThen = (act: (built: BuiltSwitch) => Promise<unknown>) => async (built: BuiltSwitch) => {
    await built.access.close();
    await act(built);
  };

  interface StateCase {
    readonly name: string;
    readonly input: SwitchCase;
    /** the access-state file's text; left out → no file is read, as on a Mac no device ever turned off */
    readonly marker?: string | null;
    readonly act?: (built: BuiltSwitch) => Promise<unknown>;
    readonly expected: AccessState;
  }
  const rows: readonly StateCase[] = [
    { name: "a start that opened the listener", input: { booted: ON }, expected: "on" },
    { name: "a start after the terminal's on", input: { booted: ON }, marker: "on\n", expected: "on" },
    { name: "a start whose access-state file cannot be read", input: { booted: ON }, marker: null, expected: "unknown" },
    { name: "a start whose access-state file holds neither word", input: { booted: ON }, marker: "", expected: "unknown" },
    { name: "a start that threw", input: { booted: ON, isBootFailing: true }, expected: "unknown" },
    { name: "a start that an off came before", input: { booted: ON, beforeBoot: (access) => void access.close() }, expected: "off" },
    { name: "an off whose listener never finishes closing", input: { booted: ON, bootedClose: "hangs" }, act: async ({ access }) => void access.close(), expected: "off" },
    { name: "an on after an off", input: { booted: ON, written: ON }, act: offThen(turnOn), expected: "on" },
    { name: "an on after an off that could not open the listener", input: { isOpenFailing: true }, act: offThen(turnOn), expected: "off" },
    { name: "an on whose step wrote nothing", input: { step: "write_failed" }, act: offThen(turnOn), expected: "off" },
    { name: "an on that could not open the listener again", input: { booted: ON, isReadFailing: true }, act: turnOn, expected: "unknown" },
    { name: "a trust that opened the listener again", input: { booted: ON, written: ON }, act: trust, expected: "on" },
    { name: "a trust that could not open the listener again", input: { booted: ON, isReadFailing: true }, act: trust, expected: "unknown" },
    { name: "a trust that finds access off in the settings it reads", input: { booted: ON, written: OFF }, act: trust, expected: "unknown" },
    { name: "a trust after an off", input: { booted: ON, written: ON }, act: offThen(trust), expected: "off" },
    {
      name: "a trust between a registered device's off being marked and its listener closing",
      input: { booted: ON, written: ON },
      act: async (built) => {
        built.flag.setOff();
        await trust(built);
      },
      expected: "off",
    },
  ];
  for (const { name, input, marker, act, expected } of rows) {
    test(`${name} → ${expected}`, async () => {
      const built = await buildSwitch({ ...input, ...(marker === undefined ? {} : { dataDir: await createDataDir(marker) }) });
      await act?.(built);
      assert.equal(built.access.state, expected);
    });
  }

  test("a registered device's off while an on opens the listener holds", { timeout: 5_000 }, async () => {
    let release = () => undefined as void;
    const openHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const built = await buildSwitch({ written: ON, openHold });
    const on = turnOn(built);
    while (built.access.pendingStage !== "open") await new Promise((resolve) => setImmediate(resolve));
    built.flag.setOff();
    release();
    assert.deepEqual([(await on).outcome, built.access.state], ["written", "off"]);
  });

  // the state decides what devices are sent, the switch's own mark which listener opens → one off must hold in both
  test("a registered device's whole off that left no file holds over a trust, in the state and with no listener open", async () => {
    const built = await buildSwitch({ booted: ON, written: ON });
    built.flag.setOff();
    turnOffByDevice(built.opened[0], missingDir);
    await trust(built);
    assert.deepEqual([built.access.state, built.opened.map((controller) => controller.isListening), built.access.isListening], ["off", [false], false]);
  });

  test("an on that worked before a registered device's off had closed the listener ends with that close, in the state and the listeners alike", async () => {
    const built = await buildSwitch({ booted: ON, written: ON });
    built.flag.setOff();
    await turnOn(built);
    const between = built.access.state;
    turnOffByDevice(built.opened[0], missingDir);
    assert.deepEqual([between, built.access.state, built.opened.map((controller) => controller.isListening)], ["on", "off", [false, false]]);
  });

  test("a start whose listener makes way for a trust that is still opening its own → on", { timeout: 5_000 }, async () => {
    const start = buildHold();
    const opening = buildHold();
    const built = await buildSwitch({ booted: ON, written: ON, bootHold: start.released, openHold: opening.released });
    const trusting = trust(built);
    await waitForOpening(built.access);
    start.release();
    await built.booting;
    opening.release();
    await trusting;
    assert.deepEqual([built.access.state, built.opened.map((controller) => controller.isListening)], ["on", [false, true]]);
  });

  test("a start whose listener makes way for a trust that could not open its own → unknown", async () => {
    const start = buildHold();
    const built = await buildSwitch({ booted: ON, isReadFailing: true, bootHold: start.released });
    await trust(built);
    start.release();
    await built.booting;
    assert.deepEqual([built.access.state, built.opened.map((controller) => controller.isListening)], ["unknown", [false]]);
  });

  test("a start that worked while a trust was reading settings that say off → unknown", { timeout: 5_000 }, async () => {
    const start = buildHold();
    const reading = buildHold();
    const read = buildHold();
    const built = await buildSwitch({ booted: ON, written: OFF, bootHold: start.released, readHold: { entered: reading.release, released: read.released } });
    const trusting = trust(built);
    await reading.released;
    start.release();
    await built.booting;
    read.release();
    await trusting;
    assert.deepEqual([built.access.state, built.opened.map((controller) => controller.isListening)], ["unknown", [false]]);
  });

  test("a start that worked only after a trust had let go of its listener and found the settings off → unknown", async () => {
    const start = buildHold();
    const built = await buildSwitch({ booted: ON, written: OFF, bootHold: start.released });
    await trust(built);
    start.release();
    await built.booting;
    assert.deepEqual([built.access.state, built.opened.map((controller) => controller.isListening)], ["unknown", [false]]);
  });

  test("a trust that finds a device's off in the access-state file → unknown", async () => {
    const dataDir = await createDataDir("on\n");
    const built = await buildSwitch({ booted: ON, written: ON, dataDir });
    const before = built.access.state;
    await writeFile(path.join(dataDir, "access-state"), "off\n");
    await trust(built);
    assert.deepEqual([before, built.access.state, built.opened.map((controller) => controller.isListening)], ["on", "unknown", [false]]);
  });
});

describe("the setup facts", () => {
  const rows: { name: string; identity: NetworkIdentity | null; expected: Record<string, unknown> }[] = [
    {
      name: "on the trusted network",
      identity: { ...HOME_NETWORK, interface: "en0" },
      expected: { hasRouter: true, isNetworkTrusted: true, listenReason: "trusted", isAnswering: true, address: "192.168.0.24" },
    },
    {
      name: "on another network",
      identity: { ...OFFICE_NETWORK, interface: "en0" },
      expected: { hasRouter: true, isNetworkTrusted: false, listenReason: "untrusted", isAnswering: true, address: "192.168.0.24" },
    },
    {
      name: "with no router read, so no interface address either",
      identity: null,
      expected: { hasRouter: false, isNetworkTrusted: false, listenReason: "identity_unreadable", isAnswering: true, address: null },
    },
  ];
  for (const row of rows) {
    test(`${row.name}, say whether the current network is trusted, how many are, and whether the Mac answers`, async () => {
      const { access } = await buildSwitch({ booted: ON, identity: row.identity });
      const facts = await access.getSetupFacts();
      assert.deepEqual(facts, {
        enabled: true,
        isOffByDevice: false,
        trustedCount: 1,
        hostName: "owner-mac.local",
        port: 16443,
        deviceLimit: 10,
        ...row.expected,
      });
    });
  }

  test("after a registered device turns access off, the facts report access off by the device while config still says on", { timeout: 5_000 }, async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "access-state-"));
    try {
      const { access, opened } = await buildSwitch({ booted: ON, dataDir });
      turnOffByDevice(opened[0], dataDir);
      await waitForMarker(dataDir);
      const { enabled, isOffByDevice, listenReason, isAnswering } = await access.getSetupFacts();
      assert.deepEqual({ enabled, isOffByDevice, listenReason, isAnswering }, { enabled: false, isOffByDevice: true, listenReason: "disabled", isAnswering: false });
    } finally {
      deleteDirectory(dataDir);
    }
  });

  test("after an off, a turn-on that wrote but opened nothing within the bound, and then a trust, the facts say on and not answering, as config does", { timeout: 5_000 }, async () => {
    const hold = buildHold();
    const { access } = await buildSwitch({ booted: ON, written: ON, openHold: hold.released });
    await access.close();
    await access.setOff();
    await confirmThen(access, (confirm) => access.turnOn(confirm));
    hold.release();
    await confirmThen(access, (confirm) => access.trust(confirm));
    const { enabled, listenReason, isAnswering } = await access.getSetupFacts();
    assert.deepEqual({ enabled, listenReason, isAnswering }, { enabled: true, listenReason: "trusted", isAnswering: false });
  });

  test("after an off that came while a trust was reading settings written before it, the facts say off", async () => {
    const reading = buildHold();
    const hold = buildHold();
    const { access } = await buildSwitch({ booted: ON, written: ON, readHold: { entered: reading.release, released: hold.released } });
    const trust = confirmThen(access, (confirm) => access.trust(confirm));
    await reading.released;
    await access.close();
    await access.setOff();
    hold.release();
    await trust;
    const { enabled, listenReason, isAnswering } = await access.getSetupFacts();
    assert.deepEqual({ enabled, listenReason, isAnswering }, { enabled: false, listenReason: "disabled", isAnswering: false });
  });

  for (const act of ["turnOn", "trust"] as const) {
    for (const moment of ["step", "settings read"] as const) {
      test(`after a registered device's off without a marker came during the ${moment} of ${act}, the facts say on and not answering, as config does`, async () => {
        const missingDir = path.join(tmpdir(), "no-such-directory", "access-state");
        const reading = buildHold();
        const hold = buildHold();
        const built: BuiltSwitch = await buildSwitch({
          booted: ON,
          written: ON,
          dataDir: missingDir,
          readHold: { entered: reading.release, released: hold.released },
          afterStep: () => {
            if (moment === "step") turnOffByDevice(built.opened[0], missingDir);
          },
        });
        const running = confirmThen(built.access, (confirm) => built.access[act](confirm));
        await reading.released;
        if (moment === "settings read") turnOffByDevice(built.opened[0], missingDir);
        hold.release();
        await running;
        const { enabled, listenReason, isAnswering } = await built.access.getSetupFacts();
        assert.deepEqual({ enabled, listenReason, isAnswering, isListening: built.access.isListening }, { enabled: true, listenReason: "trusted", isAnswering: false, isListening: false });
      });
    }
  }
});

test("setup reads that overlap share one network read, and a read after them reads again", async () => {
  const { access, network } = await buildSwitch({ booted: ON });
  const [first, second] = await Promise.all([access.getSetupFacts(), access.getSetupFacts()]);
  const readsWhileShared = network.reads;
  await access.getSetupFacts();
  assert.deepEqual([first, readsWhileShared, network.reads], [second, 1, 2]);
});

describe("the shell's write step", () => {
  const dirs: string[] = [];
  after(() => {
    for (const dir of dirs) deleteDirectory(dir);
  });

  /** A stand-in step that records its argv beside itself and exits with the given code after the given sleep. */
  async function writeStep(exitCode: number, sleepSeconds = 0): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "access-step-"));
    dirs.push(dir);
    const file = path.join(dir, "remote-access-set.sh");
    await writeFile(file, `printf '%s\\n' "$#" "$@" > "$(dirname "$0")/argv"\nsleep ${sleepSeconds}\nexit ${exitCode}\n`);
    return file;
  }

  /** The value a shell constant holds once the write step's library is sourced; "" when it is not set. */
  async function getShellCode(name: string): Promise<string> {
    const { stdout } = await promisify(execFile)("/bin/bash", ["-c", 'source "$1" && printf "%s" "${!2-}"', "_", SHELL_LIB, name]);
    return stdout;
  }

  // a named code is read from the shell → renumbering it there, or the monitor's map, turns its row red
  const rows: { exit: number | string; outcome: AccessStepOutcome }[] = [
    { exit: 0, outcome: "written" },
    { exit: "GA_REMOTE_NETWORK_UNREADABLE", outcome: "network_unreadable" },
    { exit: "GA_REMOTE_KEYS_NOT_CREATED", outcome: "keys_not_created" },
    { exit: "GA_REMOTE_ENV_NOT_RENDERED", outcome: "env_not_rendered" },
    { exit: "GA_REMOTE_ALREADY_TRUSTED", outcome: "already_trusted" },
    { exit: "GA_REMOTE_NETWORK_NOT_SHOWN", outcome: "network_changed" },
    { exit: "GA_REMOTE_CONFIG_MALFORMED", outcome: "config_malformed" },
    { exit: 2, outcome: "write_failed" },
    { exit: 1, outcome: "write_failed" },
  ];
  for (const row of rows) {
    test(`exit ${row.exit} reads as ${row.outcome}`, async () => {
      const code = typeof row.exit === "number" ? String(row.exit) : await getShellCode(row.exit);
      assert.match(code, /^[0-9]+$/, `${row.exit} is set by the shell`);
      const file = await writeStep(Number(code));
      assert.equal(await runAccessStep({ act: "off" }, { file }), row.outcome);
    });
  }

  test("on and off pass the act alone; trust passes the network shown as interface, gateway and hardware address", async () => {
    const rows = [
      { name: "on", step: { act: "on" } as const, argv: "1\non\n" },
      { name: "off", step: { act: "off" } as const, argv: "1\noff\n" },
      {
        name: "trust",
        step: { act: "trust", shown: { ...HOME_NETWORK, interface: "en1" } } as const,
        argv: "4\ntrust\nen1\n192.168.0.1\na4:2b:b0:11:22:33\n",
      },
    ];
    for (const row of rows) {
      const file = await writeStep(0);
      await runAccessStep(row.step, { file });
      assert.equal(await readFile(path.join(path.dirname(file), "argv"), "utf8"), row.argv, row.name);
    }
  });

  test("a step that outlives its timeout is killed and reads as write_failed", async () => {
    const file = await writeStep(0, 5);
    const started = Date.now();
    const outcome = await runAccessStep({ act: "on" }, { file, timeoutMs: 300 });
    assert.deepEqual([outcome, Date.now() - started < 4_000], ["write_failed", true]);
  });
});
