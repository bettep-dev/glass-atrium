// The Mac page's on, off and trust in this process: the shell step writes, the switch applies the settings it wrote.
// Runner: npx tsx --test test/remote-access-switch.unit.test.ts

import test, { type TestContext, after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { type AddressInfo, type Socket, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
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
import { REMOTE_TIMEOUTS, closeRemoteApp, setRemoteSocketLimits } from "../src/server/remote/listener.js";
import type { NetworkIdentity, NetworkLink } from "../src/server/remote/network.js";
import type { RemoteSettings } from "../src/server/remote/settings.js";
import {
  type AccessState,
  type AccessStep,
  type AccessSwitchDeps,
  type SwitchedController,
  AccessFlag,
  CONFIRM_TTL_MS,
  RemoteAccessSwitch,
  readDeviceOff,
  runAccessStep,
  setDeviceOff,
} from "../src/server/remote/start.js";
import type { WaitBound } from "../src/server/wait.js";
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
  /** a real listener booted in place of the stand-in */
  readonly bootedListener?: SwitchedController;
  /** the read of the written settings answers only once released; entered marks its start */
  readonly readHold?: { readonly entered: () => void; readonly released: Promise<void> };
  /** each open answers only when the test resolves it */
  readonly openHold?: Promise<void>;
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
  const open = async (settings: RemoteSettings, close: ListenerClose = "closes") => {
    if (input.isOpenFailing === true) throw new Error("listener build failed");
    await input.openHold;
    const controller = new StandInController(settings, close);
    opened.push(controller);
    return controller;
  };
  const flag = new AccessFlag();
  const deps: AccessSwitchDeps = {
    flag,
    boot: async (settings) => {
      if (input.isBootFailing === true) throw new Error("boot failed");
      return input.bootedListener ?? (settings.enabled ? open(settings, input.bootedClose) : null);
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
    open,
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
    waitTimeoutMs: WAIT_TIMEOUT_MS,
  };
  const access = new RemoteAccessSwitch(deps, input.booted ?? OFF);
  await (input.isBootFailing === true ? assert.rejects(access.boot()) : access.boot());
  return { access, opened, steps, handed, network, flag };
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
    const controller = { isOpen: true, pendingStage: null, turnOff, stop: turnOff, get isListening() { return app.server.listening; } };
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
    const built = await buildSwitch({ booted: ON, bootedListener: listener.controller });
    const { app, lines } = await buildOffRoute(built, {});
    await app.ready();
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const off = postOff(app);
    // the grace counts from the off's close → the clock moves only once the route started it
    while (!lines.some((line) => line.msg === "remote access off: closing")) await new Promise((resolve) => setImmediate(resolve));
    await tickBy(context, REMOTE_TIMEOUTS.CLOSE_GRACE_MS - 1);
    // the faked clock stands just inside the grace while the route's listen poll answers in real time
    const beforeGrace = [await off, built.steps, built.access.isListening, listener.held.destroyed];
    await tickBy(context, 1);
    assert.deepEqual(
      [beforeGrace, listener.held.destroyed],
      [[{ status: 200, body: { revoked: 1 } }, ["off", "revoke"], false, false], true],
    );
  });

  test("an off while an open is pending answers success at once, and the listener that lands later is closed", { timeout: 5_000 }, async () => {
    let release = () => undefined as void;
    const openHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const built = await buildSwitch({ booted: OFF, written: ON, openHold });
    const { app, lines } = await buildOffRoute(built);
    const { confirm } = await built.access.getConfirmFacts();
    const on = app.inject({ method: "POST", url: REMOTE_ADMIN_PATH.ACCESS_ON, headers: { ...MAC_PAGE, [CONFIRM_HEADER]: confirm ?? "" } });
    await new Promise((resolve) => setImmediate(resolve));
    const off = await postOff(app);
    release();
    await on;
    await new Promise((resolve) => setImmediate(resolve));
    const closing = lines.find((line) => line.msg === "remote access off: closing");
    assert.deepEqual(
      [off, closing?.overtook, built.opened.map((controller) => [controller.isTurnedOff, controller.isListening]), built.access.isListening],
      [{ status: 200, body: { revoked: 1 } }, "open", [[true, false]], false],
    );
  });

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

describe("whether remote access is off, as this process knows it", () => {
  const dirs: string[] = [];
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
    {
      name: "a listener closed because the Mac left the trusted Wi-Fi",
      input: { booted: ON },
      act: async ({ opened }) => Object.assign(opened[0] ?? {}, { isOpen: false, isListening: false }),
      expected: "on",
    },
    { name: "an off whose listener never finishes closing", input: { booted: ON, bootedClose: "hangs" }, act: async ({ access }) => void access.close(), expected: "off" },
    { name: "an on after an off", input: { booted: ON, written: ON }, act: offThen(turnOn), expected: "on" },
    { name: "an on after an off that could not open the listener", input: { isOpenFailing: true }, act: offThen(turnOn), expected: "off" },
    { name: "an on whose step wrote nothing", input: { step: "write_failed" }, act: offThen(turnOn), expected: "off" },
    { name: "an on that could not open the listener again", input: { booted: ON, isReadFailing: true }, act: turnOn, expected: "unknown" },
    { name: "a trust that opened the listener again", input: { booted: ON, written: ON }, act: trust, expected: "on" },
    { name: "a trust that could not open the listener again", input: { booted: ON, isReadFailing: true }, act: trust, expected: "unknown" },
    { name: "a trust after an off", input: { booted: ON, written: ON }, act: offThen(trust), expected: "off" },
    {
      name: "a trust after a registered device's off that left no file",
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

  test("after a registered device turns access off, the facts report access off by the device while config still says on", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "access-state-"));
    try {
      const { access, opened } = await buildSwitch({ booted: ON, dataDir });
      // the device's off: the open listener turned off, the marker written (start.ts → openRemoteAccess)
      await opened[0]?.turnOff();
      await setDeviceOff(dataDir);
      const { enabled, isOffByDevice, listenReason, isAnswering } = await access.getSetupFacts();
      assert.deepEqual({ enabled, isOffByDevice, listenReason, isAnswering }, { enabled: false, isOffByDevice: true, listenReason: "disabled", isAnswering: false });
    } finally {
      deleteDirectory(dataDir);
    }
  });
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
