// The three routes of a registered device's own notifications, behind the real gate: whose subscription a request reaches, what a
// body may hold, and what a reply, an audit row and a log line say. The rows, the key and the sender are stand-ins, no socket opens.
// The device's door on stored rows → queue.push-subscriptions.store.test.ts.
// Runner: npx tsx --test test/remote-push-routes.unit.test.ts

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";

import Fastify, { type FastifyInstance } from "fastify";

import { LOGGER_OPTIONS } from "../src/server/logger.js";
import type { PushKeyState } from "../src/server/queue/push-key.js";
import type { PushTrouble } from "../src/server/queue/push-sender.js";
import { getAddressDigest } from "../src/server/queue/push-subscriptions.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import type { DeviceSummary } from "../src/server/remote/devices.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { getRouteClass } from "../src/server/remote/route-classes.js";
import { registerRemoteDeviceRoutes } from "../src/server/remote/routes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import type { AccessState } from "../src/server/remote/start.js";
import { buildBrowserKeys, buildPushAddress } from "./lib/push-fixtures.js";

const HOST = "owner-mac.local:16146";
const ORIGIN = `https://${HOST}`;
const SOURCE = "192.168.0.31";
const READ = "/api/remote/push";
const PUBLIC_KEY = buildBrowserKeys(9).p256dh;

/** Two registered devices; the cookie value of each is what its browser presents. */
const PHONE = { presented: "the-owners-phone", device: { id: 3n, label: "Owner phone" } } as const;
const TABLET = { presented: "the-owners-tablet", device: { id: 5n, label: "Owner tablet" } } as const;

interface Row {
  readonly id: bigint;
  readonly address: string;
}

interface Setup {
  readonly key?: PushKeyState<string>;
  readonly state?: AccessState;
  /** by device */
  readonly rows?: readonly (readonly [bigint, Row])[];
  readonly troubles?: ReadonlyMap<bigint, PushTrouble>;
}

interface Harness {
  readonly app: FastifyInstance;
  /** every call that reached the store, the key or the sender beyond a plain read, in order */
  readonly calls: string[];
  readonly devices: Map<string, DeviceSummary>;
  getLog(): string;
}

async function buildHarness(t: TestContext, setup: Setup = {}): Promise<Harness> {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString("utf8"));
      done();
    },
  });
  const app = Fastify({ logger: { ...LOGGER_OPTIONS, level: "trace", stream } });
  t.after(() => app.close());
  const calls: string[] = [];
  const devices = new Map<string, DeviceSummary>([PHONE, TABLET].map(({ presented, device }) => [presented, device]));
  const rows = new Map(setup.rows);
  const held = setup.key ?? { state: "ready", key: PUBLIC_KEY };
  const audit = { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined };
  const connections = new DeviceConnections();
  await registerRemoteGate(app, {
    getHosts: () => new Set([HOST]),
    getPageOrigins: () => new Set([ORIGIN]),
    findDevice: async (presented) => devices.get(presented) ?? null,
    getRouteClass: (method, path) => (path.startsWith(READ) ? "remote-device" : getRouteClass(method, path)),
    preAuthRoutes: new Set(),
    connections,
    audit,
  });
  await registerRemoteDeviceRoutes(app, {
    preAuthRoutes: new Set(),
    registration: { codes: { consume: () => "refused" }, createDevice: async () => ({ outcome: "cap_reached" }) },
    device: {
      revoke: async () => false,
      revokeAll: async () => [],
      markOff: () => undefined,
      turnOff: () => undefined,
      push: {
        sender: { requestTest: (id) => void calls.push(`test ${id}`), getTrouble: (id) => setup.troubles?.get(id) ?? null },
        key: {
          get: async () => held,
          create: async () => {
            calls.push("make a key");
            return held;
          },
        },
        getRemoteState: () => setup.state ?? "on",
        store: {
          find: async (deviceId) => {
            const row = rows.get(deviceId);
            return row === undefined ? null : { id: row.id, digest: getAddressDigest(row.address) };
          },
        },
      },
    },
    connections,
    audit,
  });
  await app.ready();
  return { app, calls, devices, getLog: () => lines.join("") };
}

type Caller = Pick<typeof PHONE | typeof TABLET, "presented">;

/** The headers the device's own page sends with a press; a read needs the cookie alone. */
function getPageHeaders({ presented }: Caller): Record<string, string> {
  return { host: HOST, cookie: `${DEVICE_COOKIE.NAME}=${presented}`, "sec-fetch-site": "same-origin", [CSRF_HEADER]: getCsrfToken(presented) };
}

function read(harness: Harness, headers: Record<string, string>, url: string = READ) {
  return harness.app.inject({ method: "GET", url, headers, remoteAddress: SOURCE });
}

describe("the read", () => {
  const rows = [
    [PHONE.device.id, { id: 41_207n, address: buildPushAddress(1) }],
    [TABLET.device.id, { id: 41_208n, address: buildPushAddress(2) }],
  ] as const;

  test("gives the caller the public key, the state of remote access and its own subscription by digest and trouble; neither device sees the other", async (t) => {
    const harness = await buildHarness(t, { rows, troubles: new Map([[41_208n, "retrying"]]) });
    const phone = await read(harness, getPageHeaders(PHONE));
    const tablet = await read(harness, getPageHeaders(TABLET));
    const shared = { remoteAccess: "on", key: { state: "ready", publicKey: PUBLIC_KEY } };
    assert.deepEqual([phone.statusCode, phone.json()], [200, { ...shared, subscription: { digest: getAddressDigest(buildPushAddress(1)), trouble: null } }]);
    assert.deepEqual([tablet.statusCode, tablet.json()], [200, { ...shared, subscription: { digest: getAddressDigest(buildPushAddress(2)), trouble: "retrying" } }]);
    assert.equal(phone.headers["cache-control"], "no-store");
  });

  test("a device without a subscription learns that alone, though others hold one", async (t) => {
    const response = await read(await buildHarness(t, { rows: rows.slice(1) }), getPageHeaders(PHONE));
    assert.deepEqual(response.json(), { remoteAccess: "on", key: { state: "ready", publicKey: PUBLIC_KEY }, subscription: null });
  });

  test("another device's number in the address changes nothing, and no value there makes a key", async (t) => {
    const harness = await buildHarness(t, { rows: rows.slice(1), key: { state: "absent" } });
    const response = await read(harness, getPageHeaders(PHONE), `${READ}?id=${TABLET.device.id}&remoteDeviceId=${TABLET.device.id}&makeKey=true`);
    assert.deepEqual([response.json(), harness.calls], [{ remoteAccess: "on", key: { state: "absent" }, subscription: null }, []]);
  });

  const states: readonly AccessState[] = ["off", "unknown"];
  for (const state of states) {
    test(`says that remote access is ${state}, so the page offers no turning on that would be refused`, async (t) => {
      const response = await read(await buildHarness(t, { state }), getPageHeaders(PHONE));
      assert.deepEqual([response.statusCode, response.json().remoteAccess], [200, state]);
    });
  }

  test("a key file that cannot be used is named by its state, never by the reason", async (t) => {
    const response = await read(await buildHarness(t, { key: { state: "refused", reason: "file_mode" } }), getPageHeaders(PHONE));
    assert.deepEqual(response.json().key, { state: "refused" });
  });

  test("refuses a caller that is no registered device, a removed one included", async (t) => {
    const harness = await buildHarness(t, { rows });
    harness.devices.delete(PHONE.presented);
    for (const headers of [{ host: HOST }, getPageHeaders(PHONE)]) {
      const response = await read(harness, headers);
      assert.deepEqual([response.statusCode, response.json()], [401, { error: "not_registered" }]);
    }
  });

  // one rule for both reads of a device's own state
  for (const url of ["/api/remote/session", READ]) {
    test(`${url} is refused when fetch metadata names anything but the page itself, and answers a browser that sends none`, async (t) => {
      const harness = await buildHarness(t, { rows });
      for (const site of ["cross-site", "same-site", "none"]) {
        const response = await read(harness, { ...getPageHeaders(PHONE), "sec-fetch-site": site }, url);
        assert.deepEqual([response.statusCode, response.json()], [403, { error: "not_page_origin" }], site);
      }
      const { "sec-fetch-site": _site, ...withoutMetadata } = getPageHeaders(PHONE);
      assert.equal((await read(harness, withoutMetadata, url)).statusCode, 200);
    });
  }
});
