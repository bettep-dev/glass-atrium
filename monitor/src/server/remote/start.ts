// Remote access wiring: one fresh remote app per open (a closed Fastify instance cannot listen again), driven by the
// listener controller on a timer. main.ts calls startRemoteAccess once, after the loopback listener is up.

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parse } from "dotenv";
import type { FastifyBaseLogger } from "fastify";

import type { Prisma } from "../../generated/prisma/client.js";
import { buildRemoteApp } from "../app.js";
import { getPrisma } from "../db.js";
import { buildRemoteAuditWriter } from "../middleware/audit-log.js";
import type { QueueRouteOptions } from "../routes/queue.js";
import { getWithin } from "../wait.js";
import type { AccessApplyResult, AccessStepOutcome, ActStage, ConfirmFacts, RemoteAccessActs, SetupFacts, TurnOnResult } from "./admin-routes.js";
import type { DeviceConnections } from "./connections.js";
import { type RemoteListenerOpener, RemoteListenerController, getInterfaceAddress } from "./controller.js";
import { DEVICE, createDevice, findActiveDevice, revokeAllDevices, revokeDevice } from "./devices.js";
import type { RemoteAuditEvent, RemoteGateDeps } from "./gate.js";
import { closeRemoteApp, isLeafDue, readRemoteTls, setRemoteCertificate } from "./listener.js";
import {
  type NetworkIdentity,
  type NetworkLink,
  getListenDecision,
  getLocalHostName,
  getNetworkIdentity,
  getNetworkLink,
  isTrustedNetwork,
} from "./network.js";
import type { RemotePushParts } from "./push-routes.js";
import type { RegistrationCodes } from "./registration-code.js";
import { REMOTE_PRE_AUTH_ROUTES, getRouteClass } from "./route-classes.js";
import type { RemoteDeviceDeps, RemoteRegistrationDeps } from "./routes.js";
import { REMOTE_ENV, type RemoteSettings, getRemoteSettings } from "./settings.js";

export interface RemoteOpenerInput {
  readonly port: number;
  readonly gate: Pick<RemoteGateDeps, "findDevice" | "audit" | "connections">;
  readonly registration: RemoteRegistrationDeps;
  readonly device: RemoteDeviceDeps;
  readonly queue?: QueueRouteOptions;
}

// leaf files written by the installer (owner-only directory, git-ignored); fixed → no env or config can point elsewhere
const REMOTE_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "remote-access");
// install root holding the `glass-atrium` CLI → the CLI writes the leaf into this same data dir
const ATRIUM_ROOT = path.resolve(REMOTE_DATA_DIR, "..", "..", "..");
const CLI_CALL = { BASH: "/bin/bash", PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TIMEOUT_MS: 30_000 } as const;
// the Mac page's write step: internal, absent from the CLI's dispatch and help
const ACCESS_STEP_FILE = path.join(ATRIUM_ROOT, "scripts", "remote-access-set.sh");
// rendered by the write step from config.toml → the same file the boot read
const RENDERED_ENV_FILE = path.join(ATRIUM_ROOT, "monitor", ".env");
// the public CA certificate only; ca.key beside it is never read by this process
const CA_CERTIFICATE_FILE = "ca.pem";
const NETWORK_CHECK_MS = 10_000;
// differs from the page and CLI actors → a boot-time act is told apart in the audit trail
const BOOT_ACTOR = "monitor-boot";
// "off" once a device turned access off → outlives a restart; the CLI's on writes "on"
const ACCESS_STATE_FILE = "access-state";
const DEVICE_OFF = "off";
const CLI_ON = "on";
/** How long the network a confirm showed stays the one an on or trust may act on → the page keeps it only while its dialog is open. */
export const CONFIRM_TTL_MS = 120_000;
// unguessable by another page → an act names the read it showed, never a read it did not
const CONFIRM_VALUE_BYTES = 16;

/**
 * `unknown`, for one of:
 * - no start has settled it: one that failed does not, nor one that finds an access-state file it cannot read or that holds neither word
 * - an on or a trust that could not be applied ended a mark of on, or kept a start still running from making one
 * - a trust that found access off in the settings or in the access-state file did the same: nobody asked this process for an off
 *
 * None of these changes a mark of off. → Neither deletes what an off deletes nor allows what an on allows.
 */
export type AccessState = "on" | "off" | "unknown";

/**
 * Whether remote access is off, in this process. An off counts from the moment it is asked for, whatever fails after it, and only
 * an on ends it. On says that the network watch was started, not that the listener is open: away from the trusted network, or with
 * a certificate or a port the listener cannot use, it is closed and nobody turned access off.
 */
export class AccessFlag {
  #state: AccessState = "unknown";
  // offs and acts that opened nothing so far → what began before one of them marks nothing on
  #endCount = 0;

  get state(): AccessState {
    return this.#state;
  }

  setOff(): void {
    this.#state = "off";
    this.#endCount += 1;
  }

  /** Called as a start or an on begins. @returns what marks access on once it has worked → an off asked for since the beginning holds */
  beginOn(): () => void {
    const endCount = this.#endCount;
    return () => {
      if (this.#endCount === endCount) this.#state = "on";
    };
  }

  /**
   * An on or a trust wrote its step, closed the listener and opened none, as it failed or as access reads as off: ends a mark of on,
   * that of a start still running too, whose listener the act let go of; an off holds.
   */
  endOn(): void {
    this.#endCount += 1;
    if (this.#state === "on") this.#state = "unknown";
  }
}

export interface BootAccessDeps {
  readonly revokeAll: () => Promise<bigint[]>;
  readonly connections: Pick<DeviceConnections, "close">;
  readonly audit: { insertEvent(event: RemoteAuditEvent): Promise<void> };
  readonly log: FastifyBaseLogger;
}

/** The boot input without its settings → the switch opens with the settings each act wrote. */
export interface RemoteAccessInput {
  readonly connections: DeviceConnections;
  readonly codes: RegistrationCodes;
  readonly log: FastifyBaseLogger;
  readonly db?: Prisma.TransactionClient;
  /** leaf and access-state directory; tests pass a temporary one, production the fixed data dir */
  readonly dataDir?: string;
  /** the switch's own → every part that turns access on or off tells the same one */
  readonly flag: AccessFlag;
  readonly push: RemotePushParts;
}

/** One start or open: the boot input and the switch's own hold on a device's off. */
export interface RemoteStartInput extends RemoteAccessInput {
  /** a registered device turned access off through this listener → the off holds for every other listener too */
  readonly onDeviceOff: () => void;
}

/** @returns an opener taking the bound address and the `<name>.local` name (null → only the numeric address is admitted) */
export function buildRemoteOpener(input: RemoteOpenerInput): RemoteListenerOpener {
  return async (address, hostName, tls) => {
    const hosts: ReadonlySet<string> = new Set([address, ...(hostName === null ? [] : [hostName])].map((name) => `${name}:${input.port}`));
    const origins: ReadonlySet<string> = new Set([...hosts].map((host) => `https://${host}`));
    const getHosts = () => hosts;
    const getPageOrigins = () => origins;
    const app = await buildRemoteApp({
      tls,
      listener: { kind: "remote", getHosts, getPageOrigins },
      gate: { ...input.gate, getHosts, getPageOrigins, getRouteClass, preAuthRoutes: REMOTE_PRE_AUTH_ROUTES },
      registration: input.registration,
      device: input.device,
      ...(input.queue === undefined ? {} : { queue: input.queue }),
    });
    try {
      await app.listen({ host: address, port: input.port });
    } catch (error) {
      await app.close();
      throw error;
    }
    return {
      close: () => closeRemoteApp(app),
      setTls: (next) => setRemoteCertificate(app, next),
      get isListening() {
        return app.server.listening;
      },
    };
  };
}

/**
 * Records the boot state, then starts the network watch when remote access is on; off → every device is cut off,
 * nothing opens and null is returned.
 * @param input.db - the device and audit store; tests pass a rolled-back transaction, production the shared client
 * @returns the controller → main.ts stops it on shutdown
 */
export async function startRemoteAccess(input: RemoteStartInput & { readonly settings: RemoteSettings }): Promise<RemoteListenerController | null> {
  const settings = await getEffectiveSettings(input.settings, () => readDeviceOff(input.dataDir ?? REMOTE_DATA_DIR));
  // before the devices are removed → known also when that fails
  if (!settings.enabled) input.flag.setOff();
  const getDb = () => input.db ?? getPrisma();
  await putBootAccessState(settings, {
    revokeAll: () => revokeAllDevices(getDb()),
    connections: input.connections,
    audit: buildRemoteAuditWriter(getDb()),
    log: input.log,
  });
  return settings.enabled ? openRemoteAccess(settings, input) : null;
}

// a device's off holds over config on until an on writes access-state again
async function getEffectiveSettings(settings: RemoteSettings, readOff: () => Promise<boolean | null> | boolean): Promise<RemoteSettings> {
  return settings.enabled && (await readOff()) === true ? { ...settings, enabled: false } : settings;
}

/**
 * What a registered device may do: to access, remove devices and turn it off, never on; beside it, its own notifications alone.
 * @param closeListener - closes the listener the device came through and keeps it closed
 */
export function buildDeviceActs(input: RemoteStartInput, closeListener: () => Promise<void>): RemoteDeviceDeps {
  const getDb = () => input.db ?? getPrisma();
  return {
    revoke: (id) => revokeDevice(getDb(), id),
    revokeAll: () => revokeAllDevices(getDb()),
    markOff: () => input.flag.setOff(),
    turnOff: () => {
      void closeListener();
      input.onDeviceOff();
      setDeviceOff(input.dataDir ?? REMOTE_DATA_DIR).catch((error: unknown) =>
        input.log.error({ err: error }, "remote off not persisted: the listener may reopen at the next restart"),
      );
    },
    push: { ...input.push, getRemoteState: () => input.flag.state },
  };
}

/** The network watch for settings that are on: the first check runs before this resolves. */
async function openRemoteAccess(settings: RemoteSettings, input: RemoteStartInput): Promise<RemoteListenerController> {
  const dataDir = input.dataDir ?? REMOTE_DATA_DIR;
  const getDb = () => input.db ?? getPrisma();
  const open = buildRemoteOpener({
    port: settings.port,
    gate: { findDevice: (presented) => findActiveDevice(getDb(), presented), audit: buildRemoteAuditWriter(getDb()), connections: input.connections },
    registration: { codes: input.codes, createDevice: (label) => createDevice(getDb(), label) },
    // the opener is built before the controller it serves → bound late, set before any listener opens
    device: buildDeviceActs(input, () => controller.turnOff()),
  });
  const controller: RemoteListenerController = new RemoteListenerController({
    settings,
    readIdentity: () => getNetworkIdentity(),
    readHostName: () => getLocalHostName(),
    getAddress: (networkInterface) => getInterfaceAddress(networkInterfaces(), networkInterface),
    readTls: () => readRemoteTls(dataDir),
    isLeafDue: (cert, names) => isLeafDue(cert, names, Date.now()),
    reissueLeaf,
    open,
    log: input.log,
  });
  await controller.sync();
  controller.watch(NETWORK_CHECK_MS);
  return controller;
}

export type SwitchedController = Pick<RemoteListenerController, "isOpen" | "isListening" | "pendingStage" | "sync" | "turnOff" | "stop">;

export interface AccessSwitchDeps {
  readonly flag: AccessFlag;
  /** the boot path → its own audit row and device-off rule; null when it finds access off */
  readonly boot: (settings: RemoteSettings, onDeviceOff: () => void) => Promise<SwitchedController | null>;
  readonly runStep: (step: AccessStep) => Promise<AccessStepOutcome>;
  /** the settings the step rendered */
  readonly readSettings: () => Promise<RemoteSettings>;
  readonly open: (settings: RemoteSettings, onDeviceOff: () => void) => Promise<SwitchedController>;
  /** null → it cannot be told */
  readonly readDeviceOff: () => Promise<boolean | null>;
  readonly setDeviceOff: () => Promise<void>;
  readonly readIdentity: () => Promise<NetworkIdentity | null>;
  readonly readLink: (networkInterface: string) => Promise<NetworkLink>;
  readonly readHostName: () => Promise<string | null>;
  readonly getAddress: (networkInterface: string) => string | null;
  readonly readCertificate: () => Promise<Buffer | null>;
  readonly log: Pick<FastifyBaseLogger, "error">;
  readonly now: () => number;
  /** bound on the old listener's close and the new one's open inside an act; tests pass a short one */
  readonly waitTimeoutMs?: number;
}

/** One write step: on and off alone; trust names the network the confirm showed → the step refuses any other it reads. */
export type AccessStep = { readonly act: "on" | "off" } | { readonly act: "trust"; readonly shown: NetworkIdentity };

/**
 * The feature's state in this process: boot, then the Mac page's acts. The shell step writes; the switch re-reads what it
 * wrote and reopens. A write it cannot apply leaves the listener closed, and the next restart applies it.
 */
export class RemoteAccessSwitch implements RemoteAccessActs {
  #controller: SwitchedController | null = null;
  // turned off and still listening or opening at the last off → counted as listening; one that stopped leaves at the next off
  readonly #closing = new Set<SwitchedController>();
  // the start and the opens not landed yet, one past its bound included
  readonly #openings = new Set<Promise<SwitchedController | null>>();
  // the one opening whose listener stays as it lands; an off, the next act or a failed apply lets go of it
  #awaited: Promise<SwitchedController | null> | null = null;
  // an off in this process, or a start that found access off → no trust opens until an on has worked
  #isTurnedOff = false;
  // offs so far → an act that finds a later off than its start drops its step and opens nothing, so the off's step stays the last write
  #offCount = 0;
  #stage: ActStage | null = null;
  // one write step at a time → an off overtaking an act still writes after a step already running
  #steps: Promise<unknown> = Promise.resolve();
  #settings: RemoteSettings;
  // one entry per open confirm, keyed by the value its read returned → two pages never act on each other's read
  readonly #shown = new Map<string, { readonly identity: NetworkIdentity; readonly at: number }>();
  // overlapping reads share one run of the network commands; no result outlives its read → never stale after an act
  #pendingSetup: Promise<SetupFacts> | null = null;

  constructor(
    private readonly deps: AccessSwitchDeps,
    settings: RemoteSettings,
  ) {
    this.#settings = settings;
  }

  get state(): AccessState {
    return this.deps.flag.state;
  }

  /** true also while a start or an open still runs → an off never answers success before what it brings has landed and closed */
  get isListening(): boolean {
    return this.#openings.size > 0 || [this.#controller, ...this.#closing].some((controller) => controller !== null && canListen(controller));
  }

  get pendingStage(): ActStage | null {
    return this.#stage ?? this.#controller?.pendingStage ?? null;
  }

  async boot(): Promise<void> {
    const markOn = this.deps.flag.beginOn();
    // an off may come before the start → the start then finds access off, whatever config says
    const settings = this.#isTurnedOff ? { ...this.#settings, enabled: false } : this.#settings;
    const start = this.deps.boot(settings, () => this.#putDeviceOff());
    await this.#land(start);
    if ((await start) === null && this.#controller === null) this.#isTurnedOff = true;
    // the start's own result, not the held listener → a start also counts when an act that is opening its own let go of what it brought
    // an access-state file that cannot be read may hold a device's off → the listener opens on config, the state stays unknown
    if ((await start) !== null && (await this.deps.readDeviceOff()) === false) markOn();
  }

  async getConfirmFacts(): Promise<ConfirmFacts> {
    const identity = await this.deps.readIdentity();
    this.#dropExpiredReads();
    if (identity === null) return { router: null, link: "unknown", isNetworkTrusted: false, confirm: null };
    const confirm = randomBytes(CONFIRM_VALUE_BYTES).toString("base64url");
    this.#shown.set(confirm, { identity, at: this.deps.now() });
    const link = await this.deps.readLink(identity.interface);
    return { router: identity.gateway, link, isNetworkTrusted: isTrustedNetwork(this.#settings.trusted, identity), confirm };
  }

  async turnOn(confirm: string | null): Promise<TurnOnResult> {
    const offCount = this.#offCount;
    const markOn = this.deps.flag.beginOn();
    const shown = this.#takeShown(confirm);
    if (shown === null) return { outcome: "confirm_stale", trustedCount: null, trust: null };
    const refusal = await this.#getChange(shown);
    if (refusal !== null) return { outcome: refusal, trustedCount: null, trust: null };
    const on = await this.#write({ act: "on" }, offCount);
    if (on.outcome === "written" && this.#controller !== null) markOn();
    if (on.outcome !== "written" || isTrustedNetwork(this.#settings.trusted, shown)) return { ...on, trust: null };
    return { ...on, trust: await this.#trustShown(shown, offCount) };
  }

  trust(confirm: string | null): Promise<AccessApplyResult> {
    const shown = this.#takeShown(confirm);
    return shown === null ? Promise.resolve({ outcome: "confirm_stale", trustedCount: null }) : this.#trustShown(shown, this.#offCount);
  }

  /** an off step that did not write leaves the device-off marker → config may still say on, a restart stays off */
  async setOff(): Promise<AccessStepOutcome> {
    const outcome = await this.#runStep(() => this.deps.runStep({ act: "off" }));
    if (outcome === "written") {
      this.#settings = { ...this.#settings, enabled: false };
      return outcome;
    }
    await this.deps.setDeviceOff().catch((error: unknown) => {
      this.deps.log.error({ err: error, outcome }, "remote access off: neither the off step nor the device-off marker was written; a restart reopens");
    });
    return outcome;
  }

  close(): Promise<void> {
    this.deps.flag.setOff();
    this.#isTurnedOff = true;
    this.#offCount += 1;
    return this.#closeCurrent();
  }

  async stop(): Promise<void> {
    await this.#controller?.stop();
  }

  readCertificate(): Promise<Buffer | null> {
    return this.deps.readCertificate();
  }

  getSetupFacts(): Promise<SetupFacts> {
    this.#pendingSetup ??= this.#readSetupFacts().finally(() => {
      this.#pendingSetup = null;
    });
    return this.#pendingSetup;
  }

  async #readSetupFacts(): Promise<SetupFacts> {
    const [identity, hostName, deviceOff] = await Promise.all([this.deps.readIdentity(), this.deps.readHostName(), this.deps.readDeviceOff()]);
    const isOffByDevice = deviceOff === true;
    const settings = await getEffectiveSettings(this.#settings, () => isOffByDevice);
    const address = identity === null ? null : this.deps.getAddress(identity.interface);
    return {
      enabled: settings.enabled,
      isOffByDevice,
      listenReason: getListenDecision({ ...settings, identity, address }).reason,
      hasRouter: identity !== null,
      isNetworkTrusted: identity !== null && isTrustedNetwork(settings.trusted, identity),
      trustedCount: settings.trusted.length,
      isAnswering: this.#controller?.isOpen ?? false,
      hostName,
      address,
      port: settings.port,
      deviceLimit: DEVICE.MAX_ACTIVE,
    };
  }

  // one read serves one act → a second act needs a fresh confirm
  #takeShown(confirm: string | null): NetworkIdentity | null {
    const shown = confirm === null ? undefined : this.#shown.get(confirm);
    if (confirm !== null) this.#shown.delete(confirm);
    return shown !== undefined && this.#isFresh(shown.at) ? shown.identity : null;
  }

  // reads are rate-limited and expire → the map stays a handful of entries
  #dropExpiredReads(): void {
    for (const [confirm, shown] of this.#shown) if (!this.#isFresh(shown.at)) this.#shown.delete(confirm);
  }

  #isFresh(at: number): boolean {
    return this.deps.now() - at <= CONFIRM_TTL_MS;
  }

  // refused here before any step; the step's own read refuses a change after this one
  async #getChange(shown: NetworkIdentity): Promise<"network_changed" | null> {
    const current = await this.deps.readIdentity();
    return current !== null && current.interface === shown.interface && isTrustedNetwork([shown], current) ? null : "network_changed";
  }

  async #trustShown(shown: NetworkIdentity, offCount: number): Promise<AccessApplyResult> {
    const refusal = await this.#getChange(shown);
    return refusal === null ? this.#write({ act: "trust", shown }, offCount) : { outcome: refusal, trustedCount: null };
  }

  /**
   * A registered device's off, answered by its own route: held like the page's off, whichever listener the device came through.
   * Its marker is written again behind a step already running → an on's step never has the last word over it.
   */
  #putDeviceOff(): void {
    this.close().catch((error: unknown) => this.deps.log.error({ err: error }, "remote off by a registered device: the listener close failed"));
    this.#runStep(() => this.deps.setDeviceOff()).catch((error: unknown) =>
      this.deps.log.error({ err: error }, "remote off by a registered device: its marker was not written behind the last step; a restart may reopen"),
    );
  }

  /**
   * An off after the act began and before its step started drops the step, answered as the busy refusal → the off's step
   * stays the last write; a trust begun after the off writes, and the off keeps the listener closed.
   * @param offCount - the switch's off count when the act began
   */
  async #write(step: AccessStep & { readonly act: "on" | "trust" }, offCount: number): Promise<AccessApplyResult> {
    const outcome = await this.#runStep(() => (this.#offCount === offCount ? this.deps.runStep(step) : Promise.resolve("act_in_progress" as const)));
    if (outcome !== "written") return { outcome, trustedCount: null };
    return this.#apply(step.act, offCount);
  }

  // an off since the act began keeps it from opening, and a trust never ends an off
  #canOpen(act: "on" | "trust", offCount: number): boolean {
    return this.#offCount === offCount && (act === "on" || !this.#isTurnedOff);
  }

  // one write step at a time → an off overtaking an act still writes after a step already running
  #runStep<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#steps.then(work);
    this.#steps = run.catch(() => undefined);
    return run;
  }

  // close and open each bounded → the act never hangs on a stalled listener; the off overtakes both
  async #apply(act: "on" | "trust", offCount: number): Promise<AccessApplyResult> {
    try {
      this.#stage = "close";
      await getWithin(this.#closeCurrent(), this.deps);
      this.#stage = null;
      const held = this.#settings;
      const settings = await this.deps.readSettings();
      // an off step that wrote during this read replaced the held settings → off; else what config says, no open depends on it
      this.#settings = this.#settings === held ? settings : { ...settings, enabled: false };
      if (act === "on" && !settings.enabled) throw new Error("remote access settings still off after the on step");
      const { enabled } = await getEffectiveSettings(settings, this.deps.readDeviceOff);
      // asked again after the last read, no await before the open → an off during the reads opens nothing
      if (enabled && this.#canOpen(act, offCount)) {
        this.#stage = "open";
        const opened = await this.#openWithin(settings);
        // an on ends the off only once it has worked, and never an off asked for since it began
        if (act === "on" && opened !== null && this.#offCount === offCount) this.#isTurnedOff = false;
      } else {
        // access reads as off, or an off holds → no device may be sent to on the word of the listener closed above
        this.deps.flag.endOn();
      }
      return { outcome: "written", trustedCount: settings.trusted.length };
    } catch (error) {
      this.deps.flag.endOn();
      this.deps.log.error({ err: error, act }, "remote access written but not applied: the listener stays closed until the next restart");
      await getWithin(this.#closeCurrent(), this.deps).catch(() => undefined);
      return { outcome: "start_failed", trustedCount: null };
    } finally {
      this.#stage = null;
    }
  }

  // an open past the bound throws → the failed apply lets go of it, and its listener closes as it lands
  #openWithin(settings: RemoteSettings): Promise<SwitchedController | null> {
    return getWithin(this.#land(this.deps.open(settings, () => this.#putDeviceOff())), this.deps);
  }

  /**
   * Keeps the listener a start or an open brings while it is still the awaited one, else closes it as it lands.
   * Landing and the keep or close are one step without an await → no off falls between them.
   * @returns the kept listener; null when there is none
   */
  async #land(opening: Promise<SwitchedController | null>): Promise<SwitchedController | null> {
    this.#awaited = opening;
    this.#openings.add(opening);
    let landed: SwitchedController | null;
    try {
      landed = await opening;
    } finally {
      this.#openings.delete(opening);
    }
    if (this.#awaited !== opening) {
      if (landed !== null) void this.#closeLate(landed);
      return null;
    }
    const replaced = this.#controller;
    this.#controller = landed;
    // a start and an act may each bring a listener → the earlier one is closed, counted while it still listens
    if (replaced !== null) void this.#closeLate(replaced);
    return landed;
  }

  /** Never rejects. The held listener could not bind an address this one listened on → its check runs once this one closed, not at its next interval. */
  async #closeLate(late: SwitchedController): Promise<void> {
    await this.#turnOff(late).catch((error: unknown) => this.deps.log.error({ err: error }, "remote access: a listener opened past its bound or the off, or replaced by a later one, did not close"));
    await this.#controller?.sync();
  }

  async #closeCurrent(): Promise<void> {
    const controller = this.#controller;
    this.#controller = null;
    this.#awaited = null;
    if (controller !== null) await this.#turnOff(controller);
  }

  // a close may stop listening only after its off answered → the set keeps only those that can still listen at each off
  async #turnOff(controller: SwitchedController): Promise<void> {
    for (const closing of this.#closing) if (!canListen(closing)) this.#closing.delete(closing);
    this.#closing.add(controller);
    await controller.turnOff();
  }
}

// its own check may be opening a listener as the off comes → that one closes only as it lands
function canListen(controller: SwitchedController): boolean {
  return controller.isListening || controller.pendingStage === "open";
}

/** The production switch: the fixed write step, the rendered env file and the fixed data dir. */
export function buildRemoteAccessSwitch(
  input: Omit<RemoteAccessInput, "flag"> & { readonly settings: RemoteSettings; readonly monitorPort: number },
): RemoteAccessSwitch {
  const dataDir = input.dataDir ?? REMOTE_DATA_DIR;
  const flag = new AccessFlag();
  return new RemoteAccessSwitch(
    {
      flag,
      boot: (settings, onDeviceOff) => startRemoteAccess({ ...input, flag, settings, onDeviceOff }),
      runStep: (step) => runAccessStep(step),
      readSettings: () => readRenderedSettings(input.monitorPort),
      open: (settings, onDeviceOff) => openRemoteAccess(settings, { ...input, flag, onDeviceOff }),
      readDeviceOff: () => readDeviceOff(dataDir),
      setDeviceOff: () => setDeviceOff(dataDir),
      // the Mac page's reads show a failed command as nothing read → only the listener's own check closes on it
      readIdentity: () => getNetworkIdentity().catch(() => null),
      readLink: (networkInterface) => getNetworkLink(networkInterface),
      readHostName: () => getLocalHostName().catch(() => null),
      getAddress: (networkInterface) => getInterfaceAddress(networkInterfaces(), networkInterface),
      readCertificate: () => readCaCertificate(dataDir),
      log: input.log,
      now: Date.now,
    },
    input.settings,
  );
}

const ACCESS_STEP_OUTCOME: ReadonlyMap<number, AccessStepOutcome> = new Map([
  [0, "written"],
  [6, "network_unreadable"],
  [7, "keys_not_created"],
  [8, "env_not_rendered"],
  [9, "already_trusted"],
  [10, "network_changed"],
  [11, "config_malformed"],
]);

/**
 * The write step for one act: fixed binary, fixed argv positions, no shell string, nothing from a request.
 * - trust: the network this process read for the confirm → interface, gateway, hardware address
 * @returns write_failed for any exit the step does not name, a timeout included
 */
export async function runAccessStep(step: AccessStep, run: { file?: string; timeoutMs?: number } = {}): Promise<AccessStepOutcome> {
  const args = step.act === "trust" ? [step.act, step.shown.interface, step.shown.gateway, step.shown.hardwareAddress] : [step.act];
  try {
    await promisify(execFile)(CLI_CALL.BASH, [run.file ?? ACCESS_STEP_FILE, ...args], { env: getCliEnv(), timeout: run.timeoutMs ?? CLI_CALL.TIMEOUT_MS });
    return "written";
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return (typeof code === "number" ? ACCESS_STEP_OUTCOME.get(code) : undefined) ?? "write_failed";
  }
}

// only the remote keys → nothing else in the file enters these settings
async function readRenderedSettings(monitorPort: number): Promise<RemoteSettings> {
  const rendered = parse(await readFile(RENDERED_ENV_FILE));
  const remote = Object.fromEntries(Object.values(REMOTE_ENV).map((key) => [key, rendered[key]]));
  return getRemoteSettings(remote, monitorPort);
}

/** @returns null when no CA was created yet */
async function readCaCertificate(dataDir: string): Promise<Buffer | null> {
  return readFile(path.join(dataDir, CA_CERTIFICATE_FILE)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
}

/**
 * `glass-atrium remote reissue`: the CLI holds the CA key and signs the leaf for the names it reads itself.
 * Fixed binary and argv, no shell string, nothing from a request; key content never reaches this process's output.
 */
async function reissueLeaf(): Promise<void> {
  await promisify(execFile)(CLI_CALL.BASH, [path.join(ATRIUM_ROOT, "glass-atrium"), "remote", "reissue"], {
    env: getCliEnv(),
    timeout: CLI_CALL.TIMEOUT_MS,
  });
}

function getCliEnv(): NodeJS.ProcessEnv {
  const home = process.env.HOME === undefined ? {} : { HOME: process.env.HOME };
  return { PATH: CLI_CALL.PATH, LC_ALL: "C", GA_ROOT: ATRIUM_ROOT, ...home };
}

/**
 * Whether a device's off is in force; anything but true leaves config in charge.
 * @returns true only for the exact off a device wrote · false for the CLI's on or no file · null when the file cannot be read or holds neither word
 */
export async function readDeviceOff(dataDir: string): Promise<boolean | null> {
  try {
    const state = (await readFile(path.join(dataDir, ACCESS_STATE_FILE), "utf8")).trim();
    if (state === DEVICE_OFF) return true;
    return state === CLI_ON ? false : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/** By a draft beside it and a rename → a write cut off leaves the word that stood there, never a part of one read as config in charge. */
export async function setDeviceOff(dataDir: string): Promise<void> {
  // a device's off writes twice, the second possibly beside the first → each its own draft
  const draftPath = path.join(dataDir, `.${ACCESS_STATE_FILE}.${randomUUID()}`);
  try {
    await writeFile(draftPath, `${DEVICE_OFF}\n`, { mode: 0o600, flag: "wx", flush: true });
    await rename(draftPath, path.join(dataDir, ACCESS_STATE_FILE));
  } catch (error) {
    // the draft may never have been made → the write's own error is the one to report
    await unlink(draftPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Boot record of the feature state; never rejects → a store failure is logged and the boot goes on.
 * Off → every active device is revoked: a CLI off whose revoke never reached the monitor still cuts devices off here.
 * On → one row with the trusted-network count.
 */
export async function putBootAccessState(settings: RemoteSettings, deps: BootAccessDeps): Promise<void> {
  if (settings.enabled) {
    await recordBootEvent(deps, { actionKind: "remote.access_enabled", payload: { trustedNetworkCount: settings.trusted.length } });
    return;
  }
  let revoked: bigint[];
  try {
    revoked = await deps.revokeAll();
  } catch (error) {
    deps.log.error({ err: error }, "remote access off at boot: revoking the registered devices failed");
    return;
  }
  for (const id of revoked) deps.connections.close(id);
  // nothing revoked → no row, so a monitor that never turned the feature on adds none per boot
  if (revoked.length > 0) await recordBootEvent(deps, { actionKind: "remote.revoke", payload: { count: revoked.length } });
}

async function recordBootEvent(deps: BootAccessDeps, event: Pick<RemoteAuditEvent, "actionKind" | "payload">): Promise<void> {
  try {
    await deps.audit.insertEvent({ ...event, actor: BOOT_ACTOR, result: "success" });
  } catch (error) {
    deps.log.warn({ err: error, actionKind: event.actionKind }, "remote access boot event not recorded");
  }
}
