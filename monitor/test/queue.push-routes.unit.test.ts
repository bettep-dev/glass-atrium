// The three routes of this computer's browser notifications: who gets an answer, what a body may hold, what a reply, an audit
// target and a log line say, how often the owner may switch, and when the key pair is made. Database and sender are stand-ins.
// Runner: npx tsx --test test/queue.push-routes.unit.test.ts

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";

import type { PrismaClient } from "../src/generated/prisma/client.js";
import { LOGGER_OPTIONS } from "../src/server/logger.js";
import type { AuditChangeCarrier, AuditTarget } from "../src/server/middleware/audit-log.js";
import { createOwnerSession, setOwnerSession } from "../src/server/owner-session.js";
import { PUSH_KEY, PushKeyError, type PushKeyState, createPushKey, getPushPublicKey } from "../src/server/queue/push-key.js";
import type { PushTrouble } from "../src/server/queue/push-sender.js";
import { type PushOverview, type PushStoring, PUSH, getAddressDigest, putSubscription } from "../src/server/queue/push-subscriptions.js";
import { getPageOrigins } from "../src/server/queue/request-gate.js";
import { MAC_PAGE_HEADER } from "../src/server/remote/admin-routes.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { REMOTE_PRE_AUTH_ROUTES, getRouteClass } from "../src/server/remote/route-classes.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import { PUSH_PATH, type PushRouteDeps, registerPushRoutes } from "../src/server/routes/queue-push.js";
import { buildBrowserKeys, buildPushAddress, buildPushInput } from "./lib/push-fixtures.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const PORT = 16199;
const TEMP_PREFIX = "push-routes-";
const SESSION = createOwnerSession(PORT);
const PAGE: Readonly<Record<string, string>> = {
  host: `127.0.0.1:${PORT}`,
  "sec-fetch-site": "same-origin",
  [MAC_PAGE_HEADER.NAME]: MAC_PAGE_HEADER.VALUE,
  cookie: `${SESSION.cookieName}=${SESSION.value}`,
};
const PUBLIC_KEY = buildBrowserKeys(9).p256dh;
const BROWSER = buildPushInput(1);
const SECRETS = [BROWSER.address, BROWSER.keys.p256dh, BROWSER.keys.auth];

const ROUTES = [
  { name: "the read", method: "GET", url: PUSH_PATH.STATE, body: undefined },
  { name: "subscribe", method: "POST", url: PUSH_PATH.SUBSCRIBE, body: BROWSER },
  { name: "unsubscribe", method: "POST", url: PUSH_PATH.UNSUBSCRIBE, body: { address: BROWSER.address } },
] as const;

interface Setup {
  readonly key?: PushRouteDeps["key"];
  /** what the store's own transaction ends with; an error is what the database throws */
  readonly storing?: PushStoring | Error;
  readonly overview?: PushOverview;
  readonly troubles?: ReadonlyMap<bigint, PushTrouble>;
  /** the row an address names; null when this computer holds none */
  readonly deletedId?: bigint | null;
}

interface Harness {
  readonly app: FastifyInstance;
  /** every call that reached the store, the key or the sender, in order */
  readonly calls: string[];
  /** the audit target of each answered request */
  readonly targets: (AuditTarget | undefined)[];
  readonly clock: { now: number };
  getLog(): string;
}

const readyKey = (): Promise<PushKeyState<string>> => Promise.resolve({ state: "ready", key: PUBLIC_KEY });
const NO_BROWSER: PushOverview = { count: { all: 0, device: 0 }, browsers: [] };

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
  const targets: (AuditTarget | undefined)[] = [];
  const clock = { now: Date.parse("2026-12-27T09:30:15.250Z") };
  const { storing = { outcome: "stored", id: 7n }, deletedId = 7n } = setup;
  const db = { $transaction: async () => (storing instanceof Error ? Promise.reject(storing) : storing) };
  const deps: PushRouteDeps = {
    sender: {
      requestTest: (id) => void calls.push(`test ${id}`),
      getTrouble: (id) => setup.troubles?.get(id) ?? null,
    },
    key: setup.key ?? { get: readyKey, create: readyKey },
    store: {
      getOverview: async () => setup.overview ?? NO_BROWSER,
      put: (input) => {
        calls.push("put");
        // the store's own checks run; its transaction alone is the stand-in, which answers a subscribe and nothing else
        return putSubscription(db as unknown as PrismaClient, input);
      },
      delete: async () => {
        calls.push("delete one");
        return deletedId;
      },
      deleteAll: async () => {
        calls.push("delete all");
        return { all: 4, device: 1 };
      },
    },
    now: () => clock.now,
  };
  setOwnerSession(app, SESSION, getPageOrigins(PORT));
  app.addHook("onResponse", async (request) => void targets.push((request as FastifyRequest & AuditChangeCarrier).auditChange));
  await registerPushRoutes(app, deps);
  await app.ready();
  return { app, calls, targets, clock, getLog: () => lines.join("") };
}

function send(harness: Harness, method: "GET" | "POST", url: string, body?: object, headers: Readonly<Record<string, string>> = PAGE) {
  return harness.app.inject({ method, url, headers: { ...headers }, ...(body === undefined ? {} : { payload: body }) });
}

function getPageHeaders(name: string, value?: string): Record<string, string> {
  const { [name]: _replaced, ...rest } = PAGE;
  return value === undefined ? rest : { ...rest, [name]: value };
}

describe("who gets an answer", () => {
  const refusals = [
    { name: "no fetch metadata", headers: getPageHeaders("sec-fetch-site"), error: "not_mac_page" },
    { name: "a typed address", headers: getPageHeaders("sec-fetch-site", "none"), error: "not_mac_page" },
    { name: "another port of this computer", headers: getPageHeaders("sec-fetch-site", "same-site"), error: "not_mac_page" },
    { name: "another site", headers: getPageHeaders("sec-fetch-site", "cross-site"), error: "not_mac_page" },
    { name: "no page header", headers: getPageHeaders(MAC_PAGE_HEADER.NAME), error: "not_mac_page" },
    { name: "the page header with another value", headers: getPageHeaders(MAC_PAGE_HEADER.NAME, "1"), error: "not_mac_page" },
    { name: "no page session", headers: getPageHeaders("cookie"), error: "owner_session" },
    { name: "another start's session", headers: getPageHeaders("cookie", `${SESSION.cookieName}=${"A".repeat(SESSION.value.length)}`), error: "owner_session" },
  ];
  for (const route of ROUTES) {
    test(`${route.name} refuses every caller but the page's own script with this start's session, and touches nothing`, async (t) => {
      const harness = await buildHarness(t);
      for (const refusal of refusals) {
        const response = await send(harness, route.method, route.url, route.body, refusal.headers);
        assert.deepEqual([response.statusCode, response.json()], [403, { error: refusal.error }], refusal.name);
      }
      assert.deepEqual(harness.calls, []);
    });

    test(`${route.name} answers the page, and no cache keeps the reply`, async (t) => {
      const response = await send(await buildHarness(t), route.method, route.url, route.body);
      assert.deepEqual([response.statusCode, response.headers["cache-control"]], [200, "no-store"], response.body);
    });
  }

  test("on the remote listener a registered device gets 403 from all three", async (t) => {
    const app = Fastify({ logger: false });
    t.after(() => app.close());
    const host = "owner-mac.local:16146";
    const presented = "registered-phone";
    await registerRemoteGate(app, {
      getHosts: () => new Set([host]),
      getPageOrigins: () => new Set([`https://${host}`]),
      findDevice: async () => ({ id: 3n, label: "Owner phone" }),
      getRouteClass,
      preAuthRoutes: REMOTE_PRE_AUTH_ROUTES,
      connections: new DeviceConnections(),
      audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
    });
    // the page files' wildcard, which an unclaimed read falls through to
    app.get("/*", async () => ({ ok: true }));
    const headers = {
      ...PAGE,
      host,
      cookie: `${DEVICE_COOKIE.NAME}=${presented}`,
      [CSRF_HEADER]: getCsrfToken(presented),
    };
    for (const route of ROUTES) {
      const response = await app.inject({ method: route.method, url: route.url, headers, ...(route.body === undefined ? {} : { payload: route.body }) });
      assert.deepEqual([response.statusCode, response.json()], [403, { error: "route_not_available" }], route.name);
      assert.equal(getRouteClass(route.method, route.url), "remote-admin", route.name);
    }
  });
});

describe("what a request may hold", () => {
  test("the read refuses a body", async (t) => {
    const response = await send(await buildHarness(t), "GET", PUSH_PATH.STATE, { makeKey: "true" });
    assert.deepEqual([response.statusCode, response.json()], [400, { error: "body_not_allowed" }]);
  });

  const { address, keys } = BROWSER;
  const strictRows: readonly { name: string; url: string; body: object }[] = [
    { name: "subscribe with an unknown key", url: PUSH_PATH.SUBSCRIBE, body: { address, keys, title: "Queue" } },
    { name: "subscribe with a device number", url: PUSH_PATH.SUBSCRIBE, body: { address, keys, remoteDeviceId: 3 } },
    { name: "subscribe with a third browser key", url: PUSH_PATH.SUBSCRIBE, body: { address, keys: { ...keys, more: "x" } } },
    { name: "subscribe without keys", url: PUSH_PATH.SUBSCRIBE, body: { address } },
    { name: "subscribe with an address past the limit", url: PUSH_PATH.SUBSCRIBE, body: { address: address.padEnd(PUSH.ADDRESS_LENGTH_MAX + 1, "a"), keys } },
    { name: "unsubscribe that names nothing", url: PUSH_PATH.UNSUBSCRIBE, body: {} },
    { name: "unsubscribe that names one and all", url: PUSH_PATH.UNSUBSCRIBE, body: { address, all: true } },
    { name: "unsubscribe with all switched off", url: PUSH_PATH.UNSUBSCRIBE, body: { all: false } },
    { name: "unsubscribe with a device number", url: PUSH_PATH.UNSUBSCRIBE, body: { all: true, remoteDeviceId: 3 } },
  ];
  for (const row of strictRows) {
    test(`${row.name} is refused and changes nothing`, async (t) => {
      const harness = await buildHarness(t);
      const response = await send(harness, "POST", row.url, row.body);
      assert.deepEqual([response.statusCode, response.json().error, harness.calls], [400, "invalid_input", []]);
      for (const secret of SECRETS) assert.ok(!response.body.includes(secret), "the reply quotes the body");
    });
  }

  const rawRows = [
    { name: "a body past 4 KB", payload: JSON.stringify({ ...BROWSER, padding: "a".repeat(4096) }), type: "application/json", expected: [413, { error: "payload_too_large" }] },
    { name: "text that is no JSON but holds the address", payload: BROWSER.address, type: "application/json", expected: [400, { error: "bad_request" }] },
    { name: "another content type", payload: BROWSER.address, type: "application/octet-stream", expected: [415, { error: "unsupported_media_type" }] },
  ];
  for (const row of rawRows) {
    test(`both posts refuse ${row.name} with a fixed code, and no log line quotes it`, async (t) => {
      const harness = await buildHarness(t);
      for (const url of [PUSH_PATH.SUBSCRIBE, PUSH_PATH.UNSUBSCRIBE]) {
        const response = await harness.app.inject({ method: "POST", url, headers: { ...PAGE, "content-type": row.type }, payload: row.payload });
        assert.deepEqual([response.statusCode, response.json()], row.expected, url);
      }
      assert.deepEqual(harness.calls, []);
      assert.ok(!harness.getLog().includes("/fcm/send/"), "a log line quotes the body");
    });
  }
});

describe("the read", () => {
  test("gives the public key, the counts and each browser of this computer by digest and trouble, never by its row number", async (t) => {
    const digest = { first: getAddressDigest(buildPushAddress(1)), second: getAddressDigest(buildPushAddress(2)), third: getAddressDigest(buildPushAddress(3)) };
    const harness = await buildHarness(t, {
      overview: {
        count: { all: 4, device: 1 },
        browsers: [
          { id: 41_207n, digest: digest.first },
          { id: 41_208n, digest: digest.second },
          { id: 41_209n, digest: digest.third },
        ],
      },
      troubles: new Map([
        [41_208n, "stopped"],
        [41_209n, "retrying"],
      ]),
    });
    const response = await send(harness, "GET", PUSH_PATH.STATE);
    assert.deepEqual(response.json(), {
      key: { state: "ready", publicKey: PUBLIC_KEY },
      count: { all: 4, device: 1 },
      browsers: [
        { digest: digest.first, trouble: null },
        { digest: digest.second, trouble: "stopped" },
        { digest: digest.third, trouble: "retrying" },
      ],
    });
  });

  const heldRows: readonly { name: string; held: PushKeyState<string>; expected: object }[] = [
    { name: "no key exists", held: { state: "absent" }, expected: { state: "absent" } },
    { name: "the key file cannot be used", held: { state: "refused", reason: "file_mode" }, expected: { state: "refused" } },
  ];
  for (const { name, held, expected } of heldRows) {
    test(`says that ${name}`, async (t) => {
      const get = async () => held;
      const response = await send(await buildHarness(t, { key: { get, create: get } }), "GET", PUSH_PATH.STATE);
      assert.deepEqual([response.statusCode, response.json().key], [200, expected]);
    });
  }

  test("refuses a query it does not know, so a mistyped press makes no key unseen", async (t) => {
    const harness = await buildHarness(t);
    for (const query of ["makeKey=1", "makeKey=", "makekey=true"]) {
      assert.equal((await send(harness, "GET", `${PUSH_PATH.STATE}?${query}`)).statusCode, 400, query);
    }
  });
});

describe("making the key pair", () => {
  /** The real key file in a temporary folder; the deletion of old subscriptions and the Time Machine tool are stand-ins. */
  async function buildKeyHarness(t: TestContext): Promise<{ harness: Harness; dir: string; deletions: () => number }> {
    const box = await mkdtemp(path.join(tmpdir(), TEMP_PREFIX));
    t.after(() => deleteTempDirectory(box, TEMP_PREFIX));
    const dir = path.join(box, "web-push");
    let deletions = 0;
    const $queryRaw = async (): Promise<unknown[]> => {
      deletions += 1;
      return [];
    };
    // deleting every subscription is one raw query, the only call the key file makes
    const db = { $queryRaw } as unknown as PrismaClient;
    const harness = await buildHarness(t, { key: { get: () => getPushPublicKey(dir), create: () => createPushKey(db, dir, () => Promise.resolve()) } });
    return { harness, dir, deletions: () => deletions };
  }

  test("a plain page load makes none", async (t) => {
    const { harness, dir } = await buildKeyHarness(t);
    const response = await send(harness, "GET", PUSH_PATH.STATE);
    assert.deepEqual([response.json().key, existsSync(dir)], [{ state: "absent" }, false]);
  });

  test("the read after the owner's press makes it, two at once make it once, and a later plain read shows the same", async (t) => {
    const { harness, dir, deletions } = await buildKeyHarness(t);
    const pressed = await Promise.all([1, 2].map(() => send(harness, "GET", `${PUSH_PATH.STATE}?makeKey=true`)));
    const later = await send(harness, "GET", PUSH_PATH.STATE);
    const [first, second, third] = [...pressed, later].map((response) => response.json().key);
    assert.equal(first.state, "ready");
    assert.deepEqual([second, third], [first, first]);
    assert.deepEqual([await readdir(dir), deletions()], [[PUSH_KEY.FILE], 1]);
  });
});

describe("subscribe", () => {
  test("a stored browser, new or repeated, is sent the test, and the audit names its row and the page's signal", async (t) => {
    const harness = await buildHarness(t);
    for (const _press of [1, 2]) assert.deepEqual((await send(harness, "POST", PUSH_PATH.SUBSCRIBE, BROWSER)).json(), { ok: true });
    assert.deepEqual(harness.calls, ["put", "test 7", "put", "test 7"]);
    const target = { signal: "fetch_metadata", subscriptionId: 7 };
    assert.deepEqual(harness.targets, [target, target]);
  });

  const refusals: readonly { name: string; setup?: Setup; body?: object; status: number; error: string }[] = [
    { name: "another push host", body: { ...BROWSER, address: buildPushAddress(1, "fcm.googleapis.com.push.example") }, status: 400, error: "host_refused" },
    { name: "an address with a user part", body: { ...BROWSER, address: BROWSER.address.replace("https://", "https://owner@") }, status: 400, error: "address_invalid" },
    { name: "a key that is no point of the curve", body: { ...BROWSER, keys: { ...BROWSER.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") } }, status: 400, error: "keys_invalid" },
    { name: "an address stored for a device or with other keys", setup: { storing: { outcome: "address_conflict" } }, status: 409, error: "address_conflict" },
    { name: "one browser more than the list takes", setup: { storing: { outcome: "list_full" } }, status: 409, error: "list_full" },
  ];
  for (const row of refusals) {
    test(`${row.name} is refused by a fixed code, which the audit names too, and no test is sent`, async (t) => {
      const harness = await buildHarness(t, row.setup);
      const response = await send(harness, "POST", PUSH_PATH.SUBSCRIBE, row.body ?? BROWSER);
      assert.deepEqual([response.statusCode, response.json(), harness.calls], [row.status, { error: row.error }, ["put"]]);
      assert.deepEqual(harness.targets, [{ signal: "fetch_metadata", refusal: row.error }]);
    });
  }

  const heldRows: readonly { held: PushKeyState<string>; error: string }[] = [
    { held: { state: "absent" }, error: "key_absent" },
    { held: { state: "refused", reason: "file_form" }, error: "key_refused" },
  ];
  for (const { held, error } of heldRows) {
    test(`nothing is stored while the answer is ${error}`, async (t) => {
      const get = async () => held;
      const harness = await buildHarness(t, { key: { get, create: get } });
      const response = await send(harness, "POST", PUSH_PATH.SUBSCRIBE, BROWSER);
      assert.deepEqual([response.statusCode, response.json(), harness.calls], [409, { error }, []]);
    });
  }
});

describe("unsubscribe", () => {
  test("one address deletes its row, and the audit names the row", async (t) => {
    const harness = await buildHarness(t);
    const response = await send(harness, "POST", PUSH_PATH.UNSUBSCRIBE, { address: BROWSER.address });
    assert.deepEqual([response.json(), harness.calls], [{ ok: true }, ["delete one"]]);
    assert.deepEqual(harness.targets, [{ signal: "fetch_metadata", subscriptionId: 7 }]);
  });

  test("an address this computer does not hold, a device's included, gets one fixed code", async (t) => {
    const harness = await buildHarness(t, { deletedId: null });
    const response = await send(harness, "POST", PUSH_PATH.UNSUBSCRIBE, { address: BROWSER.address });
    assert.deepEqual([response.statusCode, response.json()], [404, { error: "not_subscribed" }]);
    assert.deepEqual(harness.targets, [{ signal: "fetch_metadata", refusal: "not_subscribed" }]);
  });

  test("all deletes every subscription, and the audit holds the counts", async (t) => {
    const harness = await buildHarness(t);
    const response = await send(harness, "POST", PUSH_PATH.UNSUBSCRIBE, { all: true });
    assert.deepEqual([response.json(), harness.calls], [{ ok: true }, ["delete all"]]);
    assert.deepEqual(harness.targets, [{ signal: "fetch_metadata", count: { all: 4, device: 1 } }]);
  });
});

describe("how often the owner may switch", () => {
  test("ten switches a minute, on and off together; a refused caller and the read use none of them", async (t) => {
    const harness = await buildHarness(t);
    const turnOn = () => send(harness, "POST", PUSH_PATH.SUBSCRIBE, BROWSER);
    const turnOff = () => send(harness, "POST", PUSH_PATH.UNSUBSCRIBE, { address: BROWSER.address });
    for (let count = 0; count < 20; count += 1) await send(harness, "POST", PUSH_PATH.SUBSCRIBE, BROWSER, getPageHeaders(MAC_PAGE_HEADER.NAME));
    for (let count = 0; count < 5; count += 1) {
      assert.equal((await turnOn()).statusCode, 200);
      assert.equal((await turnOff()).statusCode, 200);
    }
    const callCount = harness.calls.length;
    for (const press of [turnOn, turnOff]) {
      const response = await press();
      assert.deepEqual([response.statusCode, response.json()], [429, { error: "too_many_requests" }]);
    }
    assert.equal(harness.calls.length, callCount);
    assert.equal((await send(harness, "GET", PUSH_PATH.STATE)).statusCode, 200);
    harness.clock.now += 60_000;
    assert.equal((await turnOn()).statusCode, 200);
  });
});

describe("what never leaves the routes", () => {
  const cause = Object.assign(new Error(`Key (address)=(${SECRETS.join(", ")}) already exists.`), { name: "PrismaClientKnownRequestError", code: "P2002" });
  const failingKey = { get: readyKey, create: () => Promise.reject(new PushKeyError(Object.assign(new Error("EACCES: /Users/owner/web-push"), { code: "EACCES" }))) };
  const rows: readonly { name: string; setup?: Setup; url?: string; body?: object; status: number }[] = [
    { name: "a stored browser", status: 200 },
    { name: "a refused browser", setup: { storing: { outcome: "address_conflict" } }, status: 409 },
    { name: "a body with one key too many, named like the address", body: { ...BROWSER, [BROWSER.address]: BROWSER.address }, status: 400 },
    { name: "a database error that quotes the row", setup: { storing: cause }, status: 503 },
  ];
  for (const row of rows) {
    test(`${row.name}: neither the reply, a log line nor the audit target holds the address or a key`, async (t) => {
      const harness = await buildHarness(t, row.setup);
      const response = await send(harness, "POST", PUSH_PATH.SUBSCRIBE, row.body ?? BROWSER);
      assert.equal(response.statusCode, row.status, response.body);
      const shown = [response.body, harness.getLog(), JSON.stringify(harness.targets)].join("\n");
      for (const secret of SECRETS) assert.ok(!shown.includes(secret), "a secret is shown");
    });
  }

  test("a key file that cannot be made answers 503 with a fixed code, and neither the reply nor the log names its path", async (t) => {
    const harness = await buildHarness(t, { key: failingKey });
    const response = await send(harness, "GET", `${PUSH_PATH.STATE}?makeKey=true`);
    assert.deepEqual([response.statusCode, Object.keys(response.json())], [503, ["error"]]);
    assert.match(harness.getLog(), /push key file not made: EACCES/);
    assert.ok(![response.body, harness.getLog()].join("\n").includes("/Users/owner/web-push"));
  });
});
