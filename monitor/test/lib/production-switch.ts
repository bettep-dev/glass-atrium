// The production switch of remote access without this Mac: what start.ts imports for the write step, the rendered settings, the
// network, the TLS files and the HTTPS app resolves to this module → no step runs, no key file is read and no socket opens.
// The switch, its flag, the listener controller, the gate and the device routes are the real ones.

import * as files from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";

import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";

import type { Prisma } from "../../src/generated/prisma/client.js";
import type { RemoteAppOptions } from "../../src/server/app.js";
import { DeviceConnections } from "../../src/server/remote/connections.js";
import { registerRemoteGate } from "../../src/server/remote/gate.js";
import type { RemoteTls } from "../../src/server/remote/listener.js";
import type { NetworkIdentity, NetworkLink } from "../../src/server/remote/network.js";
import { RegistrationCodes } from "../../src/server/remote/registration-code.js";
import { REMOTE_DEVICE_PATH, registerRemoteDeviceRoutes } from "../../src/server/remote/routes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../../src/server/remote/session.js";
import type { RemoteAccessSwitch } from "../../src/server/remote/start.js";
import { IDLE_REMOTE_PUSH } from "./push-fixtures.js";

const START_URL = new URL("../../src/server/remote/start.ts", import.meta.url).href;
const REPLACED = ["node:child_process", "node:fs/promises", "node:os", "../app.js", "./listener.js", "./network.js"];
/** What start.ts may load as it is: none of it reaches the network, a file or a process but through REPLACED, and db.js opens nothing beside a store handed in. */
const HARMLESS = [
  "node:crypto",
  "node:path",
  "node:url",
  "node:util",
  "dotenv",
  "../db.js",
  "../middleware/audit-log.js",
  "../wait.js",
  "./controller.js",
  "./devices.js",
  "./route-classes.js",
  "./settings.js",
];
const replaced = new Set<string>();

registerHooks({
  resolve: (specifier, context, nextResolve) => {
    if (context.parentURL !== START_URL || HARMLESS.includes(specifier)) return nextResolve(specifier, context);
    if (!REPLACED.includes(specifier)) throw new Error(`start.ts imports ${specifier}: give it a stand-in here, or name it harmless`);
    replaced.add(specifier);
    return { url: import.meta.url, shortCircuit: true };
  },
});

/** The one registered device the store knows. */
export const DEVICE_ID = 4n;
const PRESENTED = "a-registered-device";
const PORT = { MONITOR: 16145, REMOTE: 16146 } as const;
const ADDRESS = "192.168.0.24";
const HOST = `${ADDRESS}:${PORT.REMOTE}`;
const HOME: NetworkIdentity = { gateway: "192.168.0.1", hardwareAddress: "a4:2b:b0:11:22:33", interface: "en0" };
const CAFE: NetworkIdentity = { gateway: "10.20.0.1", hardwareAddress: "3c:22:fb:9a:01:7e", interface: "en0" };
const RENDERED_FILE = ".env";

interface Listener {
  readonly app: FastifyInstance;
  readonly closed: Promise<void>;
}

/** oldest first, of the switch booted last */
let listeners: Listener[] = [];
/** what this Mac is connected to now */
let network = HOME;
/** what a step renders of config's access, the home network being trusted */
let renderedAccess: "on" | "off" = "on";

// what start.ts gets in place of its own imports

export { rename, unlink, writeFile } from "node:fs/promises";
export { closeRemoteApp, setRemoteCertificate } from "../../src/server/remote/listener.js";
export { getListenDecision, isTrustedNetwork } from "../../src/server/remote/network.js";

/** The write step: it says it wrote, and nothing ran. */
export function execFile(_file: string, _args: readonly string[], _options: object, done: (error: null, stdout: string) => void): void {
  done(null, "");
}

/** The access-state file is read from the case's own directory. */
export function readFile(file: string, encoding?: "utf8"): Promise<string | Buffer> {
  if (path.basename(file) !== RENDERED_FILE) return files.readFile(file, encoding);
  const lines = [`ATRIUM_REMOTE_ACCESS=${renderedAccess}`, `ATRIUM_REMOTE_PORT=${PORT.REMOTE}`, `ATRIUM_REMOTE_TRUSTED_NETWORKS=${HOME.gateway}@${HOME.hardwareAddress}`];
  return Promise.resolve(Buffer.from(`${lines.join("\n")}\n`));
}

export const networkInterfaces = (): object => ({ [HOME.interface]: [{ address: ADDRESS, family: "IPv4", internal: false }] });
export const getNetworkIdentity = async (): Promise<NetworkIdentity> => network;
export const getNetworkLink = async (): Promise<NetworkLink> => "wifi";
export const getLocalHostName = async (): Promise<string> => "owner-mac.local";
export const readRemoteTls = async (): Promise<RemoteTls> => ({ key: Buffer.alloc(0), cert: Buffer.alloc(0) });
export const isLeafDue = (): boolean => false;

/** The remote app without TLS and the page's own routes; it is asked in process and never listens. */
export async function buildRemoteApp({ gate, registration, device }: RemoteAppOptions): Promise<FastifyInstance> {
  const app = Fastify();
  await registerRemoteGate(app, gate);
  await registerRemoteDeviceRoutes(app, { preAuthRoutes: gate.preAuthRoutes, registration, device, connections: gate.connections, audit: gate.audit });
  const closed = new Promise<void>((resolve) => app.addHook("onClose", async () => resolve()));
  listeners.push({ app, closed });
  return Object.assign(app, { listen: async () => "" });
}

/** The device and audit rows the gate and a removal ask for, and the lock a removal takes. */
const store = {
  $executeRaw: async () => 1,
  auditLog: { create: async () => ({ id: 1n }), update: async () => ({}) },
  remoteDevice: { updateManyAndReturn: async () => [{ id: DEVICE_ID, label: "Owner phone" }] },
  queuePushSubscription: { deleteMany: async () => ({ count: 0 }) },
  $transaction: (work: (tx: unknown) => Promise<unknown>) => work(store),
};

/**
 * Boots main.ts's switch with settings that say on or off.
 * @param input.dataDir - holds the access-state file
 * @param input.isAway - this Mac is not on the network the settings trust
 * @param input.isOnPressedFirst - the Mac page's on is asked for before the start looks at the settings, and goes on beside it
 */
export async function bootSwitch(input: {
  readonly isOn: boolean;
  readonly dataDir: string;
  readonly isAway?: boolean;
  readonly isOnPressedFirst?: boolean;
}): Promise<RemoteAccessSwitch> {
  listeners = [];
  network = input.isAway === true ? CAFE : HOME;
  renderedAccess = "on";
  const { buildRemoteAccessSwitch } = await import("../../src/server/remote/start.js");
  const missed = REPLACED.filter((specifier) => !replaced.has(specifier));
  // before any act → the real write step never runs
  if (missed.length > 0) throw new Error(`start.ts holds imports of its own: ${missed.join(", ")}`);
  const access = buildRemoteAccessSwitch({
    settings: { enabled: input.isOn, port: PORT.REMOTE, trusted: [HOME] },
    monitorPort: PORT.MONITOR,
    connections: new DeviceConnections(),
    codes: new RegistrationCodes(),
    log: pino({ level: "silent" }),
    db: store as unknown as Prisma.TransactionClient,
    dataDir: input.dataDir,
    push: IDLE_REMOTE_PUSH,
  });
  const { confirm } = await access.getConfirmFacts();
  const pressed = input.isOnPressedFirst === true ? access.turnOn(confirm) : null;
  await access.boot();
  await pressed;
  return access;
}

/** Asks for a module as an import in start.ts does, and loads nothing. */
export function resolveForSwitch(specifier: string): string {
  return createRequire(START_URL).resolve(specifier);
}

/** The Mac page's on, confirmed for the network it showed. */
export async function turnOn(access: RemoteAccessSwitch): Promise<void> {
  const { confirm } = await access.getConfirmFacts();
  const { outcome } = await access.turnOn(confirm);
  if (outcome !== "written") throw new Error(`the on did not work: ${outcome}`);
}

/** Config says off and nothing told the monitor, as after a hand edit; then the Mac page's trust, whose step renders config as it stands. */
export async function trustAfterConfigOff(access: RemoteAccessSwitch): Promise<void> {
  renderedAccess = "off";
  const { confirm } = await access.getConfirmFacts();
  const { outcome } = await access.trust(confirm);
  if (outcome !== "written") throw new Error(`the trust did not work: ${outcome}`);
}

/** This Mac joins another network. Resolves once a check of the network watch has closed the listener. */
export async function leaveTrustedNetwork(runChecks: () => void): Promise<void> {
  const listener = listeners.at(-1);
  if (listener === undefined) throw new Error("no listener has opened");
  network = CAFE;
  runChecks();
  await listener.closed;
}

/** The registered device's off, asked of the listener that opened last. Resolves once that listener is closed. */
export async function turnOffFromDevice(): Promise<void> {
  const listener = listeners.at(-1);
  if (listener === undefined) throw new Error("no listener has opened");
  const response = await listener.app.inject({
    method: "POST",
    url: REMOTE_DEVICE_PATH.OFF,
    headers: {
      host: HOST,
      origin: `https://${HOST}`,
      cookie: `${DEVICE_COOKIE.NAME}=${PRESENTED}`,
      "sec-fetch-site": "same-origin",
      [CSRF_HEADER]: getCsrfToken(PRESENTED),
    },
  });
  if (response.statusCode !== 200) throw new Error(`the off was refused: ${response.statusCode} ${response.body}`);
  await listener.closed;
}
