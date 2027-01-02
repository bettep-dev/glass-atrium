// Remote access is known to be off before any device is removed: at a start that is off, and at a registered device's own off.
// Without a database, a socket or a network read. The Mac's off, on and trust → remote-access-switch.unit.test.ts.
// Runner: npx tsx --test test/remote-access-state.unit.test.ts

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";

import type { Prisma } from "../src/generated/prisma/client.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import { type RemoteAuditWriter, registerRemoteGate } from "../src/server/remote/gate.js";
import { RegistrationCodes } from "../src/server/remote/registration-code.js";
import { REMOTE_DEVICE_PATH, registerRemoteDeviceRoutes } from "../src/server/remote/routes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import type { RemoteSettings } from "../src/server/remote/settings.js";
import { type AccessState, type RemoteStartInput, AccessFlag, buildDeviceActs, startRemoteAccess } from "../src/server/remote/start.js";
import { IDLE_REMOTE_PUSH } from "./lib/push-fixtures.js";
import { deleteDirectory } from "./lib/remove-dir.js";

const HOST = "owner-mac.local:16146";
const ORIGIN = `https://${HOST}`;
const PRESENTED = "a-registered-device";
const ON: RemoteSettings = { enabled: true, port: 16146, trusted: [] };
const AUDIT: RemoteAuditWriter = { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined };

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) deleteDirectory(dir);
});

async function createDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "access-off-"));
  dirs.push(dir);
  return dir;
}

/** The parts a start and a device's off share; `seen` holds what was known of remote access as each removal began. */
function buildInput(isRemovalDown: boolean): { seen: AccessState[]; input: RemoteStartInput } {
  const flag = new AccessFlag();
  const seen: AccessState[] = [];
  const db = {
    $transaction: async () => {
      seen.push(flag.state);
      if (isRemovalDown) throw new Error("down");
      return [];
    },
  };
  // a removal opens a transaction and asks its client for nothing else
  const client = db as unknown as Prisma.TransactionClient;
  const parts = { connections: new DeviceConnections(), codes: new RegistrationCodes(), log: pino({ level: "silent" }), push: IDLE_REMOTE_PUSH };
  // no switch here → what a device's off tells it changes nothing: the flag is known off by the mark alone
  return { seen, input: { flag, db: client, ...parts, onDeviceOff: () => undefined } };
}

/** The gate and a registered device's routes, as a start wires them to its own flag. */
async function buildDeviceApp(input: RemoteStartInput, closeListener: () => Promise<void> = async () => undefined): Promise<FastifyInstance> {
  const app = Fastify();
  await registerRemoteGate(app, {
    getHosts: () => new Set([HOST]),
    getPageOrigins: () => new Set([ORIGIN]),
    findDevice: async () => ({ id: 4n, label: "Owner phone" }),
    getRouteClass: () => "remote-device",
    preAuthRoutes: new Set(),
    connections: input.connections,
    audit: AUDIT,
  });
  await registerRemoteDeviceRoutes(app, {
    preAuthRoutes: new Set(),
    registration: { codes: input.codes, createDevice: async () => ({ outcome: "cap_reached" }) },
    device: buildDeviceActs(input, closeListener),
    connections: input.connections,
    audit: AUDIT,
  });
  return app;
}

const DEVICE_HEADERS = { host: HOST, origin: ORIGIN, cookie: `${DEVICE_COOKIE.NAME}=${PRESENTED}`, "sec-fetch-site": "same-origin", [CSRF_HEADER]: getCsrfToken(PRESENTED) };

test("a registered device reads whether remote access is on from this process's own flag, which the sender asks too", async () => {
  const { input } = buildInput(false);
  const app = await buildDeviceApp(input);
  const shown: AccessState[] = [];
  const readState = async () => {
    const response = await app.inject({ method: "GET", url: "/api/remote/push", headers: DEVICE_HEADERS });
    shown.push(response.json().remoteAccess);
  };
  try {
    await readState();
    input.flag.beginOn()();
    await readState();
    input.flag.setOff();
    await readState();
    assert.deepEqual(shown, ["unknown", "on", "off"]);
  } finally {
    await app.close();
  }
});

for (const isRemovalDown of [false, true]) {
  describe(`with a removal that ${isRemovalDown ? "fails" : "works"}`, () => {
    const starts = [
      { name: "the settings say off", settings: { ...ON, enabled: false }, marker: null },
      { name: "a registered device turned it off before the restart", settings: ON, marker: "off\n" },
    ];
    for (const { name, settings, marker } of starts) {
      test(`a start that is off because ${name}: known before the devices are removed, and after`, async () => {
        const dataDir = await createDataDir();
        if (marker !== null) await writeFile(path.join(dataDir, "access-state"), marker);
        const { seen, input } = buildInput(isRemovalDown);
        assert.deepEqual([await startRemoteAccess({ ...input, settings, dataDir }), seen, input.flag.state], [null, ["off"], "off"]);
      });
    }

    test("a registered device's off that no file keeps: known before the devices are removed, and after", async () => {
      const { seen, input } = buildInput(isRemovalDown);
      // no such directory → the file that would keep the off over a restart cannot be written
      const dataDir = path.join(await createDataDir(), "missing");
      let markClosed = () => undefined as void;
      const closed = new Promise<void>((resolve) => {
        markClosed = resolve;
      });
      const app = await buildDeviceApp({ ...input, dataDir }, async () => markClosed());
      try {
        const response = await app.inject({ method: "POST", url: REMOTE_DEVICE_PATH.OFF, headers: DEVICE_HEADERS });
        await closed;
        assert.deepEqual([response.statusCode, seen, input.flag.state], [isRemovalDown ? 500 : 200, ["off"], "off"]);
      } finally {
        await app.close();
      }
    });
  });
}
