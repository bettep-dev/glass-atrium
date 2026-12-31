// Browser push subscriptions without a database: which address and which browser keys a row may hold, and what a failed
// database call may say.
// Runner: npx tsx --test test/queue.push-subscriptions.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";

import type { PrismaClient } from "../src/generated/prisma/client.js";
import { CONNECTION_TIMEOUT_MS, STATEMENT_TIMEOUT_MS } from "../src/server/db.js";
import { getPushSenderDeps } from "../src/server/queue/push-sender.js";
import {
  PUSH,
  deleteAllSubscriptions,
  deleteBrowserSubscription,
  deleteDeviceSubscriptions,
  deleteEveryDeviceSubscription,
  deleteForNewKey,
  deleteOwnDeviceSubscription,
  deleteSubscription,
  findDeviceSubscription,
  findSubscription,
  findSubscriptions,
  getAddressRefusal,
  getSubscriptionOverview,
  putDeviceSubscription,
  putSubscription,
  setLastAnnouncedItem,
} from "../src/server/queue/push-subscriptions.js";
import type { AccessState } from "../src/server/remote/start.js";
import { APPLE_PUSH_HOST, COMPUTER_PUSH_HOST, buildBrowserKeys, buildPushAddress, buildPushInput } from "./lib/push-fixtures.js";

/** A client whose every call fails with `error` → a function that answers all the same never reached the database. */
function buildFailingDb(error: Error): PrismaClient {
  const fail = () => Promise.reject(error);
  const model = new Proxy({}, { get: () => fail });
  // the store reaches a client through its models, its raw queries and $transaction alone; each of them fails here
  return new Proxy({}, { get: (_, name) => (String(name).startsWith("$") ? fail : model) }) as PrismaClient;
}

/** Whose row a door writes → each door judges an address by its own host. */
const DOORS = [
  { door: "this computer's", remoteDeviceId: null },
  { door: "a registered device's", remoteDeviceId: 4n },
] as const;

function buildAddressOfLength(length: number): string {
  const start = buildPushAddress(1);
  return start + "a".repeat(length - start.length);
}

describe("the address a row may hold", () => {
  const own = buildPushAddress(1);
  const path = new URL(own).pathname;
  const rows: readonly { name: string; address: string; refusal: "address_invalid" | "host_refused" | null }[] = [
    { name: "the ruled host", address: own, refusal: null },
    { name: "the longest address", address: buildAddressOfLength(PUSH.ADDRESS_LENGTH_MAX), refusal: null },
    { name: "one character past the longest", address: buildAddressOfLength(PUSH.ADDRESS_LENGTH_MAX + 1), refusal: "address_invalid" },
    { name: "a host that ends in the ruled one", address: buildPushAddress(1, `x${COMPUTER_PUSH_HOST}`), refusal: "host_refused" },
    { name: "a name below the ruled host", address: buildPushAddress(1, `x.${COMPUTER_PUSH_HOST}`), refusal: "host_refused" },
    { name: "a host that starts with the ruled one", address: buildPushAddress(1, `${COMPUTER_PUSH_HOST}.example`), refusal: "host_refused" },
    { name: "the ruled host with a trailing dot", address: buildPushAddress(1, `${COMPUTER_PUSH_HOST}.`), refusal: "host_refused" },
    { name: "Apple's push host", address: buildPushAddress(1, APPLE_PUSH_HOST), refusal: "host_refused" },
    { name: "a name below Apple's push host", address: buildPushAddress(1, `x.${APPLE_PUSH_HOST}`), refusal: "host_refused" },
    { name: "a host that starts with Apple's", address: buildPushAddress(1, `${APPLE_PUSH_HOST}.example`), refusal: "host_refused" },
    { name: "an IP literal", address: buildPushAddress(1, "127.0.0.1"), refusal: "host_refused" },
    { name: "the ruled host as a user part", address: buildPushAddress(1, `${COMPUTER_PUSH_HOST}@example.org`), refusal: "address_invalid" },
    { name: "a user part before the ruled host", address: buildPushAddress(1, `user@${COMPUTER_PUSH_HOST}`), refusal: "address_invalid" },
    { name: "an empty user part", address: buildPushAddress(1, `@${COMPUTER_PUSH_HOST}`), refusal: "address_invalid" },
    { name: "a backslash before a user part", address: `https://${COMPUTER_PUSH_HOST}\\@example.org${path}`, refusal: "address_invalid" },
    { name: "another port", address: buildPushAddress(1, `${COMPUTER_PUSH_HOST}:8443`), refusal: "address_invalid" },
    { name: "plain http", address: own.replace("https:", "http:"), refusal: "address_invalid" },
    { name: "no scheme", address: own.replace("https:", ""), refusal: "address_invalid" },
    { name: "a fragment", address: `${own}#part`, refusal: "address_invalid" },
    { name: "an empty fragment", address: `${own}#`, refusal: "address_invalid" },
    { name: "a line break inside", address: own.replace("/send/", "/se\nnd/"), refusal: "address_invalid" },
    { name: "a space after it", address: `${own} `, refusal: "address_invalid" },
    { name: "a second spelling of the ruled host", address: own.replace("fcm.g", "FCM.G"), refusal: "address_invalid" },
    { name: "no text", address: "", refusal: "address_invalid" },
  ];
  for (const { door, remoteDeviceId } of DOORS) {
    for (const row of rows) {
      test(`${door} door: ${row.name} → ${row.refusal ?? "allowed"}`, () => {
        assert.equal(getAddressRefusal(row.address, remoteDeviceId), row.refusal);
      });
    }
  }
});

describe("a refused subscribe", () => {
  const untouched = buildFailingDb(new Error("the database was reached"));
  const good = buildBrowserKeys(1);
  const point = Buffer.from(good.p256dh, "base64url");
  const rows: readonly { name: string; address?: string; keys?: Partial<typeof good>; outcome: string }[] = [
    { name: "another host", address: buildPushAddress(1, "push.example.org"), outcome: "host_refused" },
    { name: "a malformed address", address: "fcm", outcome: "address_invalid" },
    { name: "a point off the curve", keys: { p256dh: Buffer.concat([point.subarray(0, 64), Buffer.of(point[64]! ^ 1)]).toString("base64url") }, outcome: "keys_invalid" },
    { name: "a compressed point", keys: { p256dh: Buffer.concat([Buffer.of(2), point.subarray(1, 33)]).toString("base64url") }, outcome: "keys_invalid" },
    { name: "the point's hybrid form", keys: { p256dh: Buffer.concat([Buffer.of(6 + (point[64]! & 1)), point.subarray(1)]).toString("base64url") }, outcome: "keys_invalid" },
    { name: "a shared secret one byte short", keys: { auth: Buffer.alloc(15, 1).toString("base64url") }, outcome: "keys_invalid" },
    { name: "a shared secret one byte long", keys: { auth: Buffer.alloc(17, 1).toString("base64url") }, outcome: "keys_invalid" },
    { name: "a key with a character outside its alphabet", keys: { auth: `${good.auth}!` }, outcome: "keys_invalid" },
    { name: "a padded key", keys: { auth: `${good.auth}==` }, outcome: "keys_invalid" },
    { name: "an empty key", keys: { p256dh: "" }, outcome: "keys_invalid" },
  ];
  for (const { door, remoteDeviceId } of DOORS) {
    for (const row of rows) {
      test(`${door} door: ${row.name} → ${row.outcome}, without a database call`, async () => {
        const input = { address: row.address ?? buildPushAddress(1), keys: { ...good, ...row.keys } };
        const stored = remoteDeviceId === null ? putSubscription(untouched, input) : putDeviceSubscription(untouched, remoteDeviceId, input);
        assert.deepEqual(await stored, { outcome: row.outcome });
      });
    }
  }
});

describe("a deletion of many rows beside a subscribe", () => {
  interface Seen {
    /** the statements of each transaction in order: the text of a lock, `rows` for a read or a deletion */
    readonly steps: string[];
    readonly limits: { maxWait?: number; timeout?: number }[];
  }

  /**
   * What `work` asks of a client; a statement outside a transaction fails the case.
   * @param onLock - what happens while the lock is waited for
   */
  async function see(work: (db: PrismaClient) => Promise<unknown>, onLock: () => void = () => undefined): Promise<Seen> {
    const seen: Seen = { steps: [], limits: [] };
    const getRows = <T>(answer: T) => async (): Promise<T> => {
      seen.steps.push("rows");
      return answer;
    };
    const tx = {
      $executeRaw: async (text: TemplateStringsArray) => {
        seen.steps.push(text.join("?"));
        onLock();
      },
      $queryRaw: getRows([]),
      queuePushSubscription: { deleteMany: getRows({ count: 0 }), count: async () => 0, create: async () => ({ id: 1n }) },
      queueItem: { aggregate: async () => ({ _max: { id: null } }) },
      auditLog: { create: async () => ({ id: 1n }) },
    };
    const db = {
      $transaction: (run: (client: typeof tx) => Promise<unknown>, given: Seen["limits"][number] = {}) => {
        seen.limits.push(given);
        return run(tx);
      },
    };
    // the store asks a client for nothing but these
    await work(db as unknown as PrismaClient);
    return seen;
  }

  const deletions = {
    deleteAllSubscriptions,
    deleteForNewKey: (db: PrismaClient) => deleteForNewKey(db, "monitor-web"),
    deleteEveryDeviceSubscription: (db: PrismaClient) => deleteEveryDeviceSubscription(db, () => true),
    deleteOwnDeviceSubscription: (db: PrismaClient) => deleteOwnDeviceSubscription(db, 3n),
  };
  // the caller's transaction, which has written the devices' rows and has its own limits
  const ofRemovedDevices = (db: PrismaClient): Promise<void> => db.$transaction((tx) => deleteDeviceSubscriptions(tx, [3n, 4n]));
  for (const [name, remove] of Object.entries({ ...deletions, deleteDeviceSubscriptions: ofRemovedDevices })) {
    test(`${name} takes a subscribe's own lock before it touches a row → the two never lock rows in opposite order`, async () => {
      const [lock = ""] = (await see((db) => putSubscription(db, buildPushInput(1)))).steps;
      assert.match(lock, /pg_advisory_xact_lock/);
      assert.deepEqual((await see(remove)).steps, [lock, "rows"]);
    });
  }

  for (const [name, remove] of Object.entries(deletions)) {
    test(`${name} has as long for a connection and for its work as one statement of the pool has`, async () => {
      assert.deepEqual((await see(remove)).limits, [{ maxWait: CONNECTION_TIMEOUT_MS, timeout: STATEMENT_TIMEOUT_MS }]);
    });
  }

  const meanwhile: readonly { state: AccessState; stepCount: number }[] = [
    { state: "on", stepCount: 1 },
    { state: "unknown", stepCount: 1 },
    { state: "off", stepCount: 2 },
  ];
  for (const { state, stepCount } of meanwhile) {
    test(`the sender's deletion begins while remote access is off and waits for the lock; ${state} by then → ${stepCount === 1 ? "no row is touched" : "the devices' rows go"}`, async () => {
      let current: AccessState = "off";
      const remove = (db: PrismaClient): Promise<void> => getPushSenderDeps(() => current, () => db).store.deleteEveryDeviceSubscription();
      const { steps } = await see(remove, () => (current = state));
      assert.equal(steps.length, stepCount);
    });
  }
});

describe("a failed database call", () => {
  const input = buildPushInput(3);
  const secrets = [input.address, input.keys.p256dh, input.keys.auth, Buffer.from(input.keys.auth, "base64url").toString("hex")];
  const cause = Object.assign(new Error(`Key (address)=(${secrets.join(", ")}) already exists.`), {
    name: "PrismaClientKnownRequestError",
    code: "P2002",
    meta: { driverAdapterError: { cause: { originalCode: "23505", originalMessage: secrets.join(" ") } } },
  });
  const db = buildFailingDb(cause);
  const calls: Readonly<Record<string, () => Promise<unknown>>> = {
    putSubscription: () => putSubscription(db, input),
    putDeviceSubscription: () => putDeviceSubscription(db, 4n, input),
    findSubscriptions: () => findSubscriptions(db),
    findSubscription: () => findSubscription(db, 7n),
    findDeviceSubscription: () => findDeviceSubscription(db, 4n),
    getSubscriptionOverview: () => getSubscriptionOverview(db),
    setLastAnnouncedItem: () => setLastAnnouncedItem(db, 7n, 12n),
    deleteSubscription: () => deleteSubscription(db, 7n),
    deleteBrowserSubscription: () => deleteBrowserSubscription(db, input.address),
    deleteAllSubscriptions: () => deleteAllSubscriptions(db),
    deleteOwnDeviceSubscription: () => deleteOwnDeviceSubscription(db, 4n),
    deleteDeviceSubscriptions: () => deleteDeviceSubscriptions(db, [4n]),
    deleteEveryDeviceSubscription: () => deleteEveryDeviceSubscription(db, () => true),
  };
  for (const [name, call] of Object.entries(calls)) {
    test(`${name} fails with the error's class and code, never the address or a key`, async () => {
      await assert.rejects(call(), (error) => {
        const shown = inspect(error, { depth: null, showHidden: true });
        assert.match(shown, /PrismaClientKnownRequestError P2002/);
        for (const secret of secrets) assert.ok(!shown.includes(secret), "the error quotes the row");
        return true;
      });
    });
  }
});
