// The three routes of a registered device's own notifications, behind the real gate: whose subscription a request reaches, what a
// body may hold, and what a reply, an audit row and a log line say. The rows, the key and the sender are stand-ins, no socket opens.
// The device's door on stored rows → queue.push-subscriptions.store.test.ts.
// Runner: npx tsx --test test/remote-push-routes.unit.test.ts

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { inspect } from "node:util";

import Fastify, { type FastifyInstance } from "fastify";

import { LOGGER_OPTIONS } from "../src/server/logger.js";
import { PushKeyError } from "../src/server/queue/errors.js";
import type { PushKeyState } from "../src/server/queue/push-key.js";
import type { PushTrouble } from "../src/server/queue/push-sender.js";
import { type DevicePushStoring, PushStoreError, getAddressDigest } from "../src/server/queue/push-subscriptions.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import type { DeviceSummary } from "../src/server/remote/devices.js";
import { type RemoteAuditWriter, registerRemoteGate } from "../src/server/remote/gate.js";
import { getRouteClass } from "../src/server/remote/route-classes.js";
import { registerRemoteDeviceRoutes } from "../src/server/remote/routes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import type { AccessState } from "../src/server/remote/start.js";
import { PUSH_PATH } from "../src/server/routes/queue-push.js";
import { registerIdlePushRoutes } from "./lib/live-routes.js";
import { buildBrowserKeys, buildPushAddress, buildPushInput } from "./lib/push-fixtures.js";

const HOST = "owner-mac.local:16146";
const ORIGIN = `https://${HOST}`;
const SOURCE = "192.168.0.31";
const READ = "/api/remote/push";
const SUBSCRIBE = "/api/remote/push/subscribe";
const UNSUBSCRIBE = "/api/remote/push/unsubscribe";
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
  /** what making the key ends with, in place of answering `key` */
  readonly makeKey?: () => Promise<PushKeyState<string>>;
  readonly state?: AccessState;
  /** by device */
  readonly rows?: readonly (readonly [bigint, Row])[];
  readonly troubles?: ReadonlyMap<bigint, PushTrouble>;
  /** what the store answers to a turning on, in place of storing it */
  readonly put?: () => Promise<DevicePushStoring>;
  readonly isAuditDown?: boolean;
}

/** One mutation's audit row, as the gate writes and closes it. */
interface AuditRow {
  readonly actor: string;
  readonly route: string;
  result?: string;
  target?: unknown;
}

interface Harness {
  readonly app: FastifyInstance;
  /** every call that reached the store, the key or the sender beyond a plain read, in order */
  readonly calls: string[];
  readonly devices: Map<string, DeviceSummary>;
  readonly audits: readonly AuditRow[];
  readonly clock: { now: number };
  setState(state: AccessState): void;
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
  const clock = { now: 0 };
  let state = setup.state ?? "on";
  const audits: AuditRow[] = [];
  const audit: RemoteAuditWriter = {
    insertIntent: async ({ actor, route }) => {
      if (setup.isAuditDown) throw new Error("the audit table is away");
      return BigInt(audits.push({ actor, route }) - 1);
    },
    setResult: async (id, result, target) => void Object.assign(audits[Number(id)] ?? {}, { result, target }),
    insertEvent: async () => undefined,
  };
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
          create: async (actor) => {
            calls.push(`make a key for ${actor}`);
            return setup.makeKey === undefined ? held : setup.makeKey();
          },
        },
        getRemoteState: () => state,
        store: {
          find: async (deviceId) => {
            const row = rows.get(deviceId);
            return row === undefined ? null : { id: row.id, digest: getAddressDigest(row.address) };
          },
          put: async (deviceId, { address }) => {
            calls.push(`store for ${deviceId}`);
            if (setup.put !== undefined) return setup.put();
            const row = { id: 41_000n + deviceId, address };
            rows.set(deviceId, row);
            return { outcome: "stored", id: row.id };
          },
          delete: async (deviceId) => {
            calls.push(`delete for ${deviceId}`);
            const id = rows.get(deviceId)?.id ?? null;
            rows.delete(deviceId);
            return id;
          },
        },
      },
    },
    connections,
    audit,
    now: () => clock.now,
  });
  await app.ready();
  return { app, calls, devices, audits, clock, setState: (next) => void (state = next), getLog: () => lines.join("") };
}

/** The headers the device's own page sends with a press; a read needs the cookie alone. */
function getPageHeaders({ presented }: { readonly presented: string }): Record<string, string> {
  return { host: HOST, cookie: `${DEVICE_COOKIE.NAME}=${presented}`, "sec-fetch-site": "same-origin", [CSRF_HEADER]: getCsrfToken(presented) };
}

function read(harness: Harness, headers: Record<string, string>, url: string = READ) {
  return harness.app.inject({ method: "GET", url, headers, remoteAddress: SOURCE });
}

/** @param payload - text goes out as it is, under the type of a JSON body; undefined → no body and no type */
function press(harness: Harness, url: string, payload: object | string | undefined, headers: Record<string, string> = getPageHeaders(PHONE)) {
  const type = payload === undefined ? {} : { "content-type": "application/json" };
  return harness.app.inject({ method: "POST", url, headers: { ...type, ...headers }, payload, remoteAddress: SOURCE });
}

/** Fails when a reply, an audit row or a log line holds any of `secrets`; the assertion itself quotes none. */
function assertNotShown(harness: Harness, replies: readonly { readonly body: string }[], secrets: readonly string[]): void {
  const shown = [...replies.map(({ body }) => body), inspect(harness.audits, { depth: null }), harness.getLog()].join("\n");
  assert.deepEqual(secrets.map((secret) => shown.includes(secret)), secrets.map(() => false));
}

/** What each page asks of its own three routes: the read, the turning on, the turning off. */
const REQUESTS = {
  device: [["GET", READ], ["POST", SUBSCRIBE], ["POST", UNSUBSCRIBE]],
  computer: [["GET", PUSH_PATH.STATE], ["POST", PUSH_PATH.SUBSCRIBE], ["POST", PUSH_PATH.UNSUBSCRIBE]],
} as const;

describe("each listener's notification routes stay its own", () => {
  /** The statuses of a page's three requests, in their order; no body → a turning on that is let through answers 400. */
  function getStatuses(app: FastifyInstance, page: keyof typeof REQUESTS, headers: Record<string, string> = {}): Promise<number[]> {
    return Promise.all(REQUESTS[page].map(async ([method, url]) => (await app.inject({ method, url, headers, remoteAddress: SOURCE })).statusCode));
  }

  test("a device's listener refuses this computer's three to a registered device, and answers the device's own", async (t) => {
    const { app } = await buildHarness(t, { rows });
    assert.deepEqual(await getStatuses(app, "computer", getPageHeaders(PHONE)), [403, 403, 403]);
    assert.deepEqual(await getStatuses(app, "device", getPageHeaders(PHONE)), [200, 400, 200]);
  });

  test("this computer's registration has none of a device's three; its own are there and refuse a caller that is not the page", async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    await registerIdlePushRoutes(app);
    assert.deepEqual(await getStatuses(app, "device"), [404, 404, 404]);
    assert.deepEqual(await getStatuses(app, "computer"), [403, 403, 403]);
  });
});

/** A subscription of each device. */
const rows = [
  [PHONE.device.id, { id: 41_207n, address: buildPushAddress(1) }],
  [TABLET.device.id, { id: 41_208n, address: buildPushAddress(2) }],
] as const;

describe("the read", () => {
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

  for (const state of ["off", "unknown"] as const) {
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

const input = buildPushInput(6);
const secrets = [input.address, input.keys.p256dh, input.keys.auth];
const TURNING_ON = { "a browser's subscription": input, "a press that makes the key": { makeKey: true } } as const;

describe("a press that is not one of a registered device's own page", () => {
  const { [CSRF_HEADER]: _csrf, ...withoutCsrf } = getPageHeaders(PHONE);
  const callers: Readonly<Record<string, { headers: Record<string, string>; status: number; error: string }>> = {
    "no device": { headers: { host: HOST, "sec-fetch-site": "same-origin" }, status: 401, error: "not_registered" },
    "a removed device": { headers: getPageHeaders({ presented: "a-removed-phone" }), status: 401, error: "not_registered" },
    "a page of another origin": { headers: { ...getPageHeaders(PHONE), "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" }, status: 403, error: "not_page_origin" },
    "a page without the CSRF value": { headers: withoutCsrf, status: 403, error: "not_page_origin" },
    "a page with another device's CSRF value": { headers: { ...withoutCsrf, [CSRF_HEADER]: getCsrfToken(TABLET.presented) }, status: 403, error: "not_page_origin" },
  };
  for (const [caller, { headers, status, error }] of Object.entries(callers)) {
    test(`${caller}: nothing is stored or deleted and no key is made`, async (t) => {
      const harness = await buildHarness(t, { rows });
      const presses = [...Object.values(TURNING_ON).map((body) => press(harness, SUBSCRIBE, body, headers)), press(harness, UNSUBSCRIBE, undefined, headers)];
      for (const response of await Promise.all(presses)) assert.deepEqual([response.statusCode, response.json()], [status, { error }]);
      assert.deepEqual(harness.calls, []);
    });
  }
});

describe("ten presses a minute for each device", () => {
  /** What each request of the phone's page answers, one after the other. */
  async function getStatuses(harness: Harness, presses: readonly (readonly [string, object | undefined])[]): Promise<number[]> {
    const statuses: number[] = [];
    for (const [url, body] of presses) statuses.push((await press(harness, url, body)).statusCode);
    return statuses;
  }

  test("on and off share them; a press past them reaches neither the audit nor the store, and the next minute takes presses again", async (t) => {
    const harness = await buildHarness(t);
    const five = Array.from({ length: 5 }, () => [[SUBSCRIBE, input], [UNSUBSCRIBE, undefined]] as const).flat();
    assert.deepEqual(await getStatuses(harness, five), five.map(() => 200));
    const [calls, audits] = [harness.calls.length, harness.audits.length];

    const refused = [await press(harness, SUBSCRIBE, input), await press(harness, SUBSCRIBE, { makeKey: true }), await press(harness, UNSUBSCRIBE, undefined)];
    for (const response of refused) assert.deepEqual([response.statusCode, response.json()], [429, { error: "too_many_requests" }]);
    assert.deepEqual([harness.calls.length, harness.audits.length], [calls, audits]);

    harness.clock.now = 60_000;
    assert.deepEqual(await getStatuses(harness, five.slice(0, 2)), [200, 200]);
  });

  test("one device's flood stops neither its own read nor another device's presses", async (t) => {
    const harness = await buildHarness(t);
    await getStatuses(harness, Array.from({ length: 11 }, () => [UNSUBSCRIBE, undefined] as const));
    const [own, other] = [await read(harness, getPageHeaders(PHONE)), await press(harness, SUBSCRIBE, input, getPageHeaders(TABLET))];
    assert.deepEqual([own.statusCode, other.statusCode], [200, 200]);
  });

  test("a press whose body is refused counts too", async (t) => {
    const harness = await buildHarness(t);
    const wrong = Array.from({ length: 5 }, () => [[SUBSCRIBE, { all: true }], [UNSUBSCRIBE, { all: true }]] as const).flat();
    assert.deepEqual(await getStatuses(harness, [...wrong, [SUBSCRIBE, input]]), [...wrong.map(() => 400), 429]);
  });
});

describe("turning off", () => {
  test("deletes the subscription of the session's device alone, and the audit row names its number", async (t) => {
    const harness = await buildHarness(t, { rows });
    const response = await press(harness, `${UNSUBSCRIBE}?remoteDeviceId=${TABLET.device.id}`, undefined);
    assert.deepEqual([response.statusCode, response.json(), harness.calls], [200, { ok: true }, ["delete for 3"]]);
    assert.deepEqual(harness.audits, [{ route: UNSUBSCRIBE, actor: `remote:3@${SOURCE}`, result: "success", target: { subscriptionId: 41_207 } }]);
    const left = await Promise.all([PHONE, TABLET].map((device) => read(harness, getPageHeaders(device))));
    assert.deepEqual(left.map((state) => state.json().subscription?.digest ?? null), [null, getAddressDigest(buildPushAddress(2))]);
  });

  test("a device that holds none is told so, whatever the others hold", async (t) => {
    const harness = await buildHarness(t, { rows: rows.slice(1) });
    const response = await press(harness, UNSUBSCRIBE, undefined);
    assert.deepEqual([response.statusCode, response.json()], [404, { error: "not_subscribed" }]);
    assert.deepEqual(harness.audits.map(({ result, target }) => [result, target]), [["blocked", { refusal: "not_subscribed" }]]);
  });

  const bodies = [{}, { address: buildPushAddress(2) }, { all: true }, { remoteDeviceId: 5 }, "x", { ...input, padding: "x".repeat(8 * 1024) }];
  for (const [index, body] of bodies.entries()) {
    test(`takes no body: ${JSON.stringify(body).slice(0, 30)} (${index + 1})`, async (t) => {
      const harness = await buildHarness(t, { rows });
      const response = await press(harness, UNSUBSCRIBE, body);
      assert.deepEqual([response.statusCode, response.json(), harness.calls], [400, { error: "body_not_allowed" }, []]);
    });
  }

  test("runs even when its audit row cannot be written, unlike a turning on", async (t) => {
    const harness = await buildHarness(t, { rows, isAuditDown: true });
    const off = await press(harness, UNSUBSCRIBE, undefined);
    const on = await press(harness, SUBSCRIBE, input);
    assert.deepEqual([off, on].map((response) => [response.statusCode, response.json()]), [[200, { ok: true }], [503, { error: "audit_unavailable" }]]);
    assert.deepEqual(harness.calls, ["delete for 3"]);
  });

  for (const state of ["off", "unknown"] as const) {
    test(`runs while remote access is ${state}`, async (t) => {
      const harness = await buildHarness(t, { rows, state });
      assert.deepEqual([(await press(harness, UNSUBSCRIBE, undefined)).statusCode, harness.calls], [200, ["delete for 3"]]);
    });
  }
});

describe("turning on", () => {
  test("stores for the device of the session, asks for one test message, and the audit row names the subscription's number", async (t) => {
    const harness = await buildHarness(t);
    const phone = await press(harness, `${SUBSCRIBE}?remoteDeviceId=${TABLET.device.id}`, input);
    const tablet = await press(harness, SUBSCRIBE, buildPushInput(7), getPageHeaders(TABLET));
    assert.deepEqual([phone, tablet].map((response) => [response.statusCode, response.json()]), [[200, { ok: true }], [200, { ok: true }]]);
    assert.deepEqual(harness.calls, ["store for 3", "test 41003", "store for 5", "test 41005"]);
    const shared = { route: SUBSCRIBE, result: "success" };
    assert.deepEqual(harness.audits, [
      { ...shared, actor: `remote:3@${SOURCE}`, target: { subscriptionId: 41_003 } },
      { ...shared, actor: `remote:5@${SOURCE}`, target: { subscriptionId: 41_005 } },
    ]);
    assertNotShown(harness, [phone, tablet], secrets);
  });

  const bodies: Readonly<Record<string, { body: object | string; status?: number }>> = {
    "a device's number": { body: { ...input, remoteDeviceId: 5 } },
    "an unknown key among the browser's": { body: { ...input, keys: { ...input.keys, other: "x" } } },
    "an address without its keys": { body: { address: input.address } },
    "a key longer than any is": { body: { ...input, keys: { ...input.keys, auth: `${input.keys.auth}x` } } },
    "a subscription and the key's making at once": { body: { ...input, makeKey: true } },
    "a key that is not to be made": { body: { makeKey: false } },
    "a turning off of everything": { body: { all: true } },
    "nothing": { body: {} },
    "text that is no JSON": { body: `{"address":"${input.address}"` },
    "more than 4 KB": { body: { ...input, address: `${input.address}${"x".repeat(4 * 1024)}` }, status: 413 },
  };
  for (const [name, { body, status = 400 }] of Object.entries(bodies)) {
    test(`refuses a body holding ${name}, and repeats none of it`, async (t) => {
      const harness = await buildHarness(t);
      const response = await press(harness, SUBSCRIBE, body);
      assert.deepEqual([response.statusCode, harness.calls], [status, []]);
      assertNotShown(harness, [response], secrets);
    });
  }

  for (const [name, body] of Object.entries(TURNING_ON)) {
    for (const state of ["off", "unknown"] as const) {
      test(`refuses ${name} while remote access is ${state}; nothing is stored and no key is made`, async (t) => {
        const harness = await buildHarness(t, { state });
        const response = await press(harness, SUBSCRIBE, body);
        assert.deepEqual([response.statusCode, response.json(), harness.calls], [409, { error: "access_not_on" }, []]);
        assert.deepEqual(harness.audits.map(({ result, target }) => [result, target]), [["blocked", { refusal: "access_not_on" }]]);
      });
    }

    test(`refuses ${name} whose audit row cannot be written`, async (t) => {
      const harness = await buildHarness(t, { isAuditDown: true });
      const response = await press(harness, SUBSCRIBE, body);
      assert.deepEqual([response.statusCode, response.json(), harness.calls], [503, { error: "audit_unavailable" }, []]);
    });
  }

  for (const state of ["off", "unknown"] as const) {
    test(`never says stored when remote access turned ${state} meanwhile; the row is left to the sender and the audit row names its number`, async (t) => {
      const harness: Harness = await buildHarness(t, {
        put: async () => {
          harness.setState(state);
          return { outcome: "stored", id: 41_003n };
        },
      });
      const response = await press(harness, SUBSCRIBE, input);
      assert.deepEqual([response.statusCode, response.json(), harness.calls], [409, { error: "access_not_on" }, ["store for 3"]]);
      assert.deepEqual(harness.audits.map(({ target }) => target), [{ refusal: "access_not_on", subscriptionId: 41_003 }]);
    });
  }

  test("a press makes the key under the device's own name and answers the public one; the page then subscribes with it", async (t) => {
    const harness = await buildHarness(t);
    const response = await press(harness, SUBSCRIBE, { makeKey: true });
    assert.deepEqual([response.statusCode, response.json()], [200, { ok: true, publicKey: PUBLIC_KEY }]);
    assert.deepEqual(harness.calls, [`make a key for remote:3@${SOURCE}`]);
    assert.deepEqual(harness.audits, [{ route: SUBSCRIBE, actor: `remote:3@${SOURCE}`, result: "success", target: { key: "ready" } }]);
  });

  const keys: readonly PushKeyState<string>[] = [{ state: "absent" }, { state: "refused", reason: "file_mode" }];
  for (const key of keys) {
    test(`stores nothing without a key to sign with: ${key.state}`, async (t) => {
      const harness = await buildHarness(t, { key });
      const subscribed = await press(harness, SUBSCRIBE, input);
      const made = await press(harness, SUBSCRIBE, { makeKey: true });
      const refusal = { error: `key_${key.state}` };
      assert.deepEqual([subscribed, made].map((response) => [response.statusCode, response.json()]), [[409, refusal], [409, refusal]]);
      assert.deepEqual(harness.calls, [`make a key for remote:3@${SOURCE}`]);
    });
  }

  test("a key file that cannot be made has a code of its own, and its path is shown nowhere", async (t) => {
    const cause = Object.assign(new Error("EACCES: /Users/owner/web-push"), { code: "EACCES" });
    const harness = await buildHarness(t, { makeKey: () => Promise.reject(new PushKeyError(cause)) });
    const response = await press(harness, SUBSCRIBE, { makeKey: true });
    assert.deepEqual([response.statusCode, response.json()], [503, { error: "key_not_made" }]);
    assert.deepEqual(harness.audits.map(({ result, target }) => [result, target]), [["error", undefined]]);
    assert.match(harness.getLog(), /push key file not made: EACCES/);
    assertNotShown(harness, [response], ["/Users/owner/web-push"]);
  });

  const refusals: Readonly<Record<Exclude<DevicePushStoring["outcome"], "stored">, number>> = {
    address_invalid: 400,
    host_refused: 400,
    keys_invalid: 400,
    device_removed: 401,
    address_conflict: 409,
  };
  for (const [outcome, status] of Object.entries(refusals) as [keyof typeof refusals, number][]) {
    test(`answers ${status} ${outcome} and no word more, and sends no test`, async (t) => {
      const harness = await buildHarness(t, { put: async () => ({ outcome }) });
      const response = await press(harness, SUBSCRIBE, input);
      assert.deepEqual([response.statusCode, response.json(), harness.calls], [status, { error: outcome }, ["store for 3"]]);
      assert.deepEqual(harness.audits.map(({ result, target }) => [result, target]), [["blocked", { refusal: outcome }]]);
      assertNotShown(harness, [response], secrets);
    });
  }

  test("a database error reaches neither the reply nor the log with its text", async (t) => {
    const harness = await buildHarness(t, {
      put: () => Promise.reject(new PushStoreError(Object.assign(new Error(`Key (address)=(${secrets.join(", ")}) already exists.`), { code: "P2002" }))),
    });
    const response = await press(harness, SUBSCRIBE, input);
    assert.deepEqual([response.statusCode, harness.calls, harness.audits.map(({ result }) => result)], [503, ["store for 3"], ["error"]]);
    assertNotShown(harness, [response], secrets);
  });
});
