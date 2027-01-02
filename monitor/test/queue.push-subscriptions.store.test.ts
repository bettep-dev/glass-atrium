// Browser push subscriptions against the migrated test database: one row per address and per device, the limit of this
// computer's browsers, the last announced item, which rows a read and a delete reach, and the page's routes and the sender on the stored rows.
// Cases run in a transaction that never commits; only the races, and what runs on the monitor's own client, commit rows, and delete them.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.push-subscriptions.store.test.ts

import test, { type TestContext, after, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import Fastify from "fastify";

import { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { getCount, findWaitingItems } from "../src/server/queue/items.js";
import type { PushAnswer } from "../src/server/queue/push-call.js";
import { createPushKey } from "../src/server/queue/push-key.js";
import type { PushMessage } from "../src/server/queue/push-message.js";
import { PUSH_PACE, PushSender, getPushSenderDeps } from "../src/server/queue/push-sender.js";
import {
  PUSH,
  type PushTransactions,
  deleteAllSubscriptions,
  deleteBrowserSubscription,
  deleteDeviceSubscriptions,
  deleteEveryDeviceSubscription,
  deleteOwnDeviceSubscription,
  deleteSubscription,
  findDeviceSubscription,
  findSubscription,
  findSubscriptions,
  getAddressDigest,
  getSubscriptionOverview,
  putDeviceSubscription,
  putSubscription,
  setLastAnnouncedItem,
} from "../src/server/queue/push-subscriptions.js";
import { MAC_PAGE_HEADER } from "../src/server/remote/admin-routes.js";
import { revokeAllDevices, revokeDevice } from "../src/server/remote/devices.js";
import { getRemotePushParts } from "../src/server/remote/push-routes.js";
import { PUSH_PATH, registerPushRoutes } from "../src/server/routes/queue-push.js";
import { withDeviceRowsAlone } from "./lib/device-rows-lock.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { IDLE_REMOTE_PUSH, buildBrowserKeys, buildPushAddress, buildPushInput, buildPushRow, openPushBody } from "./lib/push-fixtures.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

type Tx = Prisma.TransactionClient;

const TEMP_PREFIX = "push-key-";

/** Thrown last inside a case's transaction → the transaction rolls back and nothing persists. */
class Rollback extends Error {}

after(async () => {
  await disconnectPrisma();
});

function runRolledBack(work: (tx: Tx) => Promise<unknown>, options: { isolationLevel?: Prisma.TransactionIsolationLevel } = {}): Promise<void> {
  return assert.rejects(
    getPrisma().$transaction(async (tx) => {
      await work(tx);
      throw new Rollback();
    }, options),
    Rollback,
  );
}

/** A subscribe and a new key pair open their own transaction → here it runs inside the case's. */
function within(tx: Tx): PushTransactions {
  return { $transaction: (work) => work(tx) };
}

async function putOrFail(tx: Tx, seed: number): Promise<bigint> {
  const stored = await putSubscription(within(tx), buildPushInput(seed));
  if (stored.outcome !== "stored") throw new Error(`browser ${seed} was not stored: ${stored.outcome}`);
  return stored.id;
}

async function createDevice(tx: Tx, seed: number): Promise<bigint> {
  const tokenHash = Uint8Array.from(createHash("sha256").update(`device ${seed} ${randomUUID()}`).digest());
  return (await tx.remoteDevice.create({ data: { label: `phone ${seed}`, tokenHash } })).id;
}

function buildRow(seed: number, remoteDeviceId: bigint | null = null): Prisma.QueuePushSubscriptionUncheckedCreateInput {
  return { ...buildPushRow(seed), remoteDeviceId };
}

/** A registered device with its subscription. */
async function createDeviceRow(tx: Tx, seed: number): Promise<{ id: bigint; deviceId: bigint }> {
  const deviceId = await createDevice(tx, seed);
  return { id: (await tx.queuePushSubscription.create({ data: buildRow(seed, deviceId) })).id, deviceId };
}

async function createReport(tx: Tx, sessionId: string): Promise<bigint> {
  const item = await tx.queueItem.create({ data: { kind: "report", sessionId, title: "Nightly backup finished", body: "Every table was dumped." } });
  return item.id;
}

async function createSession(tx: Tx, isProbe = false): Promise<string> {
  const session = await tx.queueSession.create({
    data: {
      sessionId: randomUUID(),
      isConfigDirSet: true,
      configDir: "/Users/owner/.claude-work",
      profileLabel: ".claude-work",
      cwd: "/Users/owner/Desktop/git/project",
      worktreeRoot: "/Users/owner/Desktop/git/project",
      pid: 41_207,
      processStartTime: "Mon Nov  9 08:01:12 2026",
      socketPath: "/private/tmp/cc-socks/41207.sock",
      permissionHint: "default",
      state: "live",
      isProbe,
      lastSeenAt: new Date("2026-11-09T08:10:00.250Z"),
    },
  });
  return session.sessionId;
}

async function getStoredIds(tx: Tx): Promise<bigint[]> {
  return (await tx.queuePushSubscription.findMany({ orderBy: { id: "asc" }, select: { id: true } })).map((row) => row.id);
}

describe("monitor.queue_push_subscriptions guards", () => {
  const uniqueRows: readonly { name: string; index: string; build: (deviceId: bigint) => Prisma.QueuePushSubscriptionUncheckedCreateInput }[] = [
    { name: "a second row with one address", index: "queue_push_subscriptions_address_key", build: () => ({ ...buildRow(2), address: buildPushAddress(1) }) },
    { name: "a second row for one device", index: "queue_push_subscriptions_remote_device_id_key", build: (deviceId) => buildRow(2, deviceId) },
  ];
  for (const row of uniqueRows) {
    test(`${row.name} is rejected`, async () => {
      await assert.rejects(
        getPrisma().$transaction(async (tx) => {
          const { deviceId } = await createDeviceRow(tx, 1);
          await tx.queuePushSubscription.create({ data: row.build(deviceId) });
          throw new Rollback();
        }),
        (error) => {
          assert.ok(error instanceof Prisma.PrismaClientKnownRequestError, "expected a Prisma request error");
          assert.equal(error.code, "P2002");
          assert.match(JSON.stringify(error.meta), new RegExp(row.index));
          return true;
        },
      );
    });
  }

  const sizes: readonly { name: string; change: Partial<Prisma.QueuePushSubscriptionUncheckedCreateInput>; refusal: RegExp | null }[] = [
    { name: "an address at the store's own limit", change: { address: "a".repeat(PUSH.ADDRESS_LENGTH_MAX) }, refusal: null },
    { name: "an address past the store's own limit", change: { address: "a".repeat(PUSH.ADDRESS_LENGTH_MAX + 1) }, refusal: /too long/ },
    { name: "a browser key one byte short", change: { p256dh: new Uint8Array(PUSH.KEY_BYTES.p256dh - 1) }, refusal: /queue_push_subscriptions_keys_check/ },
    { name: "a shared secret one byte long", change: { auth: new Uint8Array(PUSH.KEY_BYTES.auth + 1) }, refusal: /queue_push_subscriptions_keys_check/ },
  ];
  for (const row of sizes) {
    test(`${row.name} is ${row.refusal === null ? "accepted" : "rejected"}`, async () => {
      const work = getPrisma().$transaction(async (tx) => {
        await tx.queuePushSubscription.create({ data: { ...buildRow(1), ...row.change } });
        throw new Rollback();
      });
      await assert.rejects(work, row.refusal ?? Rollback);
    });
  }

  test("a deleted device takes its subscription with it and leaves this computer's", async () => {
    await runRolledBack(async (tx) => {
      const own = await putOrFail(tx, 1);
      const { deviceId } = await createDeviceRow(tx, 2);
      await tx.remoteDevice.delete({ where: { id: deviceId } });
      assert.deepEqual(await getStoredIds(tx), [own]);
    });
  });
});

describe("subscribing a browser of this computer", () => {
  test("a new browser starts at the newest item of that moment, before every later one", async () => {
    await runRolledBack(async (tx) => {
      const sessionId = await createSession(tx);
      const earlier = await createReport(tx, sessionId);
      await putOrFail(tx, 1);
      const later = await createReport(tx, sessionId);
      const [target] = await findSubscriptions(tx);
      assert.ok(target !== undefined, "the browser was not stored");
      // other suites commit items meanwhile → a range, not one number
      assert.ok(target.lastAnnouncedItemId >= earlier && target.lastAnnouncedItemId < later);
    });
  });

  test("the sender reads back the address and the key bytes the browser reported", async () => {
    await runRolledBack(async (tx) => {
      const id = await putOrFail(tx, 1);
      const [target] = await findSubscriptions(tx);
      assert.ok(target !== undefined, "the browser was not stored");
      const { address, keys } = buildPushInput(1);
      assert.deepEqual(
        { id: target.id, deviceId: target.remoteDeviceId, address: target.address, p256dh: Buffer.from(target.p256dh).toString("base64url"), auth: Buffer.from(target.auth).toString("base64url") },
        { id, deviceId: null, address, ...keys },
      );
    });
  });

  test("a repeat keeps the row and its last announced item", async () => {
    await runRolledBack(async (tx) => {
      const id = await putOrFail(tx, 1);
      const [before] = await findSubscriptions(tx);
      const announced = (before?.lastAnnouncedItemId ?? 0n) + 5n;
      await setLastAnnouncedItem(tx, id, announced);
      assert.equal(await putOrFail(tx, 1), id);
      assert.deepEqual((await findSubscriptions(tx)).map((row) => [row.id, row.lastAnnouncedItemId]), [[id, announced]]);
    });
  });

  test("a stored address with other keys is refused and changes nothing", async () => {
    await runRolledBack(async (tx) => {
      await putOrFail(tx, 1);
      const before = await findSubscriptions(tx);
      const keys = { own: buildBrowserKeys(1), other: buildBrowserKeys(2) };
      for (const changed of [{ ...keys.own, auth: keys.other.auth }, { ...keys.own, p256dh: keys.other.p256dh }]) {
        assert.deepEqual(await putSubscription(within(tx), { address: buildPushAddress(1), keys: changed }), { outcome: "address_conflict" });
      }
      assert.deepEqual(await findSubscriptions(tx), before);
    });
  });

  test("an address stored for a device is refused, even with the same keys, and stays the device's", async () => {
    await runRolledBack(async (tx) => {
      const { deviceId } = await createDeviceRow(tx, 1);
      assert.deepEqual(await putSubscription(within(tx), buildPushInput(1)), { outcome: "address_conflict" });
      assert.deepEqual((await findSubscriptions(tx)).map((row) => row.remoteDeviceId), [deviceId]);
    });
  });

  test("a full list refuses one more browser, keeps every stored one and still takes a repeat; a device is not counted", async () => {
    await runRolledBack(async (tx) => {
      await createDeviceRow(tx, 200);
      for (let seed = 1; seed <= PUSH.BROWSERS_MAX; seed += 1) await putOrFail(tx, seed);
      const full = await getStoredIds(tx);
      assert.deepEqual(await putSubscription(within(tx), buildPushInput(PUSH.BROWSERS_MAX + 1)), { outcome: "list_full" });
      await putOrFail(tx, 1);
      assert.deepEqual(await getStoredIds(tx), full);
    });
  });

  test("two subscribes of one address at once store one row", async (t) => {
    deleteRowsAfter(t);
    const [first, second] = await Promise.all([1, 1].map((seed) => putSubscription(getPrisma(), buildPushInput(seed))));
    assert.equal(first?.outcome, "stored");
    assert.deepEqual(second, first);
  });

  test("two browsers at once at the last free place store one of them", async (t) => {
    deleteRowsAfter(t);
    for (let seed = 1; seed < PUSH.BROWSERS_MAX; seed += 1) await putSubscription(getPrisma(), buildPushInput(seed));
    const raced = await Promise.all([101, 102].map((seed) => putSubscription(getPrisma(), buildPushInput(seed))));
    assert.deepEqual(raced.map((result) => result.outcome).sort(), ["list_full", "stored"]);
  });
});

describe("subscribing a registered device", () => {
  const readRows = async (tx: Tx) => (await findSubscriptions(tx)).map(({ id, remoteDeviceId, address, lastAnnouncedItemId }) => ({ id, remoteDeviceId, address, lastAnnouncedItemId }));

  async function putDeviceOrFail(tx: Tx, deviceId: bigint, seed: number): Promise<bigint> {
    const stored = await putDeviceSubscription(within(tx), deviceId, buildPushInput(seed));
    if (stored.outcome !== "stored") throw new Error(`browser ${seed} was not stored for the device: ${stored.outcome}`);
    return stored.id;
  }

  test("a new device starts at the newest item of that moment, also beside a full list of this computer's browsers", async () => {
    await runRolledBack(async (tx) => {
      for (let seed = 1; seed <= PUSH.BROWSERS_MAX; seed += 1) await putOrFail(tx, seed);
      const sessionId = await createSession(tx);
      const earlier = await createReport(tx, sessionId);
      const deviceId = await createDevice(tx, 1);
      const id = await putDeviceOrFail(tx, deviceId, 101);
      const later = await createReport(tx, sessionId);
      const row = (await readRows(tx)).at(-1);
      assert.deepEqual([row?.id, row?.remoteDeviceId, row?.address], [id, deviceId, buildPushAddress(101)]);
      // other suites commit items meanwhile → a range, not one number
      assert.ok(row !== undefined && row.lastAnnouncedItemId >= earlier && row.lastAnnouncedItemId < later);
    });
  });

  test("the same browser again keeps its row and its last announced item", async () => {
    await runRolledBack(async (tx) => {
      const { id, deviceId } = await createDeviceRow(tx, 1);
      await setLastAnnouncedItem(tx, id, 7n);
      const before = await readRows(tx);
      assert.equal(await putDeviceOrFail(tx, deviceId, 1), id);
      assert.deepEqual(await readRows(tx), before);
    });
  });

  test("another address replaces the device's own: one row under a new number, which goes on from the last announced item; no other row changes", async () => {
    await runRolledBack(async (tx) => {
      await putOrFail(tx, 1);
      await createDeviceRow(tx, 2);
      const others = await readRows(tx);
      const { id, deviceId } = await createDeviceRow(tx, 3);
      await setLastAnnouncedItem(tx, id, 7n);
      const replacing = await putDeviceOrFail(tx, deviceId, 4);
      assert.notEqual(replacing, id);
      assert.deepEqual(await readRows(tx), [...others, { id: replacing, remoteDeviceId: deviceId, address: buildPushAddress(4), lastAnnouncedItemId: 7n }]);
    });
  });

  test("an address of another device moves with the same two keys: it keeps its last announced item, and the caller's old row goes", async () => {
    await runRolledBack(async (tx) => {
      const other = await createDeviceRow(tx, 1);
      await setLastAnnouncedItem(tx, other.id, 7n);
      const caller = await createDeviceRow(tx, 2);
      assert.equal(await putDeviceOrFail(tx, caller.deviceId, 1), other.id);
      assert.deepEqual(await readRows(tx), [{ id: other.id, remoteDeviceId: caller.deviceId, address: buildPushAddress(1), lastAnnouncedItemId: 7n }]);
    });
  });

  const keys = { own: buildBrowserKeys(1), other: buildBrowserKeys(9) };
  const changedKeys = [
    { part: "another shared secret", keys: { ...keys.own, auth: keys.other.auth } },
    { part: "another public key", keys: { ...keys.own, p256dh: keys.other.p256dh } },
  ];
  const holders: readonly { holder: string; create: (tx: Tx, callerId: bigint) => Promise<unknown>; keys: typeof keys.own }[] = [
    { holder: "this computer's address, with the same two keys", create: (tx) => putOrFail(tx, 1), keys: keys.own },
    ...changedKeys.flatMap((changed) => [
      { holder: `another device's address with ${changed.part}`, create: (tx: Tx) => createDeviceRow(tx, 1), keys: changed.keys },
      { holder: `its own address with ${changed.part}`, create: (tx: Tx, callerId: bigint) => tx.queuePushSubscription.create({ data: buildRow(1, callerId) }), keys: changed.keys },
    ]),
  ];
  for (const row of holders) {
    test(`${row.holder} is refused and changes nothing`, async () => {
      await runRolledBack(async (tx) => {
        const callerId = await createDevice(tx, 2);
        await row.create(tx, callerId);
        const before = await findSubscriptions(tx);
        assert.deepEqual(await putDeviceSubscription(within(tx), callerId, { address: buildPushAddress(1), keys: row.keys }), { outcome: "address_conflict" });
        assert.deepEqual(await findSubscriptions(tx), before);
      });
    });
  }

  test("a removed device and an unknown one store nothing", async () => {
    await runRolledBack(async (tx) => {
      const removed = await createDevice(tx, 1);
      await tx.remoteDevice.update({ where: { id: removed }, data: { revokedAt: new Date() } });
      for (const deviceId of [removed, removed + 1_000_000n]) {
        assert.deepEqual(await putDeviceSubscription(within(tx), deviceId, buildPushInput(1)), { outcome: "device_removed" });
      }
      assert.deepEqual(await getStoredIds(tx), []);
    });
  });
});

function deleteRowsAfter(t: TestContext): void {
  t.after(async () => {
    await deleteAllSubscriptions(getPrisma());
  });
}

describe("the last announced item", () => {
  test("moves forward only, and for its own browser alone", async () => {
    await runRolledBack(async (tx) => {
      const [first, second] = [await putOrFail(tx, 1), await putOrFail(tx, 2)];
      const [start] = await findSubscriptions(tx);
      const base = start?.lastAnnouncedItemId ?? 0n;
      await setLastAnnouncedItem(tx, second, base + 9n);
      await setLastAnnouncedItem(tx, first, base + 5n);
      await setLastAnnouncedItem(tx, first, base + 3n);
      assert.deepEqual((await findSubscriptions(tx)).map((row) => [row.id, row.lastAnnouncedItemId]), [
        [first, base + 5n],
        [second, base + 9n],
      ]);
    });
  });
});

describe("reading the subscriptions", () => {
  test("the sender gets no row of a removed device", async () => {
    await runRolledBack(async (tx) => {
      const own = await putOrFail(tx, 1);
      const kept = await createDeviceRow(tx, 2);
      const removed = await createDeviceRow(tx, 3);
      await tx.remoteDevice.update({ where: { id: removed.deviceId }, data: { revokedAt: new Date() } });
      assert.deepEqual((await findSubscriptions(tx)).map((row) => row.id), [own, kept.id]);
      const again = await Promise.all([own, kept.id, removed.id].map((id) => findSubscription(tx, id)));
      assert.deepEqual(again.map((row) => row?.id ?? null), [own, kept.id, null]);
    });
  });

  test("the overview counts every browser and names this computer's by digest alone, never a device's", async () => {
    await runRolledBack(async (tx) => {
      const own = [await putOrFail(tx, 1), await putOrFail(tx, 2)];
      await createDeviceRow(tx, 3);
      assert.deepEqual(await getSubscriptionOverview(tx), {
        count: { all: 3, device: 1 },
        browsers: own.map((id, index) => ({ id, digest: createHash("sha256").update(buildPushAddress(index + 1)).digest("hex") })),
      });
    });
  });

  test("a device's own read names its row alone, and none for a device without one", async () => {
    await runRolledBack(async (tx) => {
      await putOrFail(tx, 1);
      const phone = await createDeviceRow(tx, 2);
      await createDeviceRow(tx, 3);
      const without = await createDevice(tx, 4);
      assert.deepEqual(await findDeviceSubscription(tx, phone.deviceId), { id: phone.id, digest: getAddressDigest(buildPushAddress(2)) });
      assert.equal(await findDeviceSubscription(tx, without), null);
    });
  });
});

describe("deleting subscriptions", () => {
  /** Two browsers of this computer and two devices. */
  async function createFour(tx: Tx) {
    const browser = { first: await putOrFail(tx, 1), second: await putOrFail(tx, 2) };
    const device = { first: await createDeviceRow(tx, 3), second: await createDeviceRow(tx, 4) };
    return { browser, device };
  }

  test("one by its number: that row alone, and a second time none", async () => {
    await runRolledBack(async (tx) => {
      const { browser, device } = await createFour(tx);
      assert.deepEqual([await deleteSubscription(tx, browser.first), await deleteSubscription(tx, browser.first)], [true, false]);
      assert.deepEqual(await getStoredIds(tx), [browser.second, device.first.id, device.second.id]);
    });
  });

  test("one by its address: a browser of this computer goes, a device's address deletes nothing", async () => {
    await runRolledBack(async (tx) => {
      const { browser, device } = await createFour(tx);
      assert.equal(await deleteBrowserSubscription(tx, buildPushAddress(3)), null);
      assert.equal(await deleteBrowserSubscription(tx, buildPushAddress(2)), browser.second);
      assert.deepEqual(await getStoredIds(tx), [browser.first, device.first.id, device.second.id]);
    });
  });

  test("a device's own: that row alone, the device stays registered, and a second time none", async () => {
    await runRolledBack(async (tx) => {
      const { browser, device } = await createFour(tx);
      const { id, deviceId } = device.first;
      assert.deepEqual([await deleteOwnDeviceSubscription(tx, deviceId), await deleteOwnDeviceSubscription(tx, deviceId)], [id, null]);
      assert.deepEqual(await getStoredIds(tx), [browser.first, browser.second, device.second.id]);
      assert.equal((await tx.remoteDevice.findUniqueOrThrow({ where: { id: deviceId } })).revokedAt, null);
    });
  });

  test("those of the devices named: their rows alone, whether or not a device is removed yet", async () => {
    await runRolledBack(async (tx) => {
      const { browser, device } = await createFour(tx);
      await tx.remoteDevice.update({ where: { id: device.first.deviceId }, data: { revokedAt: new Date() } });
      await deleteDeviceSubscriptions(tx, [device.first.deviceId]);
      assert.deepEqual(await getStoredIds(tx), [browser.first, browser.second, device.second.id]);
      await deleteDeviceSubscriptions(tx, []);
      assert.deepEqual(await getStoredIds(tx), [browser.first, browser.second, device.second.id]);
    });
  });

  test("every device's: theirs go, a removed device's too, this computer's stay", async () => {
    await runRolledBack(async (tx) => {
      const { browser, device } = await createFour(tx);
      await tx.remoteDevice.update({ where: { id: device.first.deviceId }, data: { revokedAt: new Date() } });
      await deleteEveryDeviceSubscription(tx, () => true);
      assert.deepEqual(await getStoredIds(tx), [browser.first, browser.second]);
    });
  });

  test("all: every row goes and is counted, the devices stay registered", async () => {
    await runRolledBack(async (tx) => {
      const { device } = await createFour(tx);
      assert.deepEqual(await deleteAllSubscriptions(tx), { all: 4, device: 2 });
      assert.deepEqual(await getStoredIds(tx), []);
      const deviceIds = [device.first.deviceId, device.second.deviceId];
      assert.equal(await tx.remoteDevice.count({ where: { id: { in: deviceIds }, revokedAt: null } }), deviceIds.length);
    });
  });

  test("a new key pair: every row goes, a device's too, and one audit row counts them; a creation that finds the key leaves the rows stored since", async (t) => {
    const PRESSED_BY = "remote:3@192.168.0.31";
    const box = await mkdtemp(path.join(tmpdir(), TEMP_PREFIX));
    t.after(() => deleteTempDirectory(box, TEMP_PREFIX));
    const createKey = (tx: Tx) => createPushKey(within(tx), path.join(box, "web-push"), PRESSED_BY, () => Promise.resolve());
    await runRolledBack(async (tx) => {
      await createFour(tx);
      const made = await createKey(tx);
      assert.equal(made.state, "ready");
      assert.deepEqual(await getStoredIds(tx), []);
      const later = await putOrFail(tx, 1);
      assert.deepEqual(await createKey(tx), made);
      assert.deepEqual(await getStoredIds(tx), [later]);
      // no suite commits a row of this kind
      const audits = await tx.auditLog.findMany({ where: { actionKind: "queue-push.make-key" }, select: { actor: true, resultCode: true, payload: true } });
      assert.deepEqual(audits, [{ actor: PRESSED_BY, resultCode: "success", payload: { count: 4, deviceCount: 2 } }]);
    });
  });
});

describe("removing a device on the monitor's own client", () => {
  const removals: readonly { name: string; remove: (db: Tx, id: bigint) => Promise<unknown>; answer: (id: bigint) => unknown }[] = [
    { name: "one device", remove: revokeDevice, answer: () => true },
    { name: "every device", remove: (db) => revokeAllDevices(db), answer: (id) => [id] },
  ];

  /** Commits a device beside a browser of this computer, and deletes both after `work`. */
  function runCommitted(work: (deviceId: bigint) => Promise<void>): Promise<void> {
    return withDeviceRowsAlone(async () => {
      const deviceId = await createDevice(getPrisma(), 2);
      try {
        await putSubscription(getPrisma(), buildPushInput(1));
        await work(deviceId);
      } finally {
        await getPrisma().remoteDevice.delete({ where: { id: deviceId } });
        await deleteAllSubscriptions(getPrisma());
      }
    });
  }

  /** Whether the device is still registered, and whose subscriptions are stored, this computer's as null. */
  async function readLeft(deviceId: bigint): Promise<{ isRegistered: boolean; subscribed: (bigint | null)[] }> {
    const { revokedAt } = await getPrisma().remoteDevice.findUniqueOrThrow({ where: { id: deviceId } });
    const rows = await getPrisma().queuePushSubscription.findMany({ orderBy: { id: "asc" }, select: { remoteDeviceId: true } });
    return { isRegistered: revokedAt === null, subscribed: rows.map((row) => row.remoteDeviceId) };
  }

  /** Runs `work` in a transaction that stays open until `commit`. */
  async function openTransaction(work: (tx: Tx) => Promise<unknown>): Promise<{ commit: () => Promise<void> }> {
    let markWorked = () => undefined as void;
    let release = () => undefined as void;
    const worked = new Promise<void>((resolve) => (markWorked = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const ended = getPrisma().$transaction(async (tx) => {
      await work(tx);
      markWorked();
      await released;
    });
    // work that fails ends the transaction → its error is thrown here, never waited for
    await Promise.race([worked, ended]);
    return {
      commit: async () => {
        release();
        await ended;
      },
    };
  }

  const WAIT_FOR = {
    deviceRow: Prisma.sql`wait_event <> 'advisory' AND query LIKE ${'%"remote_devices"%'}`,
    /** the lock every subscribe takes */
    storing: Prisma.sql`wait_event = 'advisory' AND query LIKE ${"%monitor.queue_push_subscriptions.put%"}`,
  } as const;

  /** Until another connection waits for that lock. */
  async function waitForWaiter(lock: keyof typeof WAIT_FOR): Promise<void> {
    for (let turn = 0; turn < 200; turn += 1) {
      const waiting = await getPrisma().$queryRaw<unknown[]>`
        SELECT 1 AS "one" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${WAIT_FOR[lock]}`;
      if (waiting.length > 0) return;
      await delay(10);
    }
    throw new Error(`nothing waits for the lock: ${lock}`);
  }

  for (const { name, remove, answer } of removals) {
    test(`${name}: gone with its subscription, this computer's stays`, async () => {
      await runCommitted(async (deviceId) => {
        await putDeviceSubscription(getPrisma(), deviceId, buildPushInput(2));
        assert.deepEqual([await remove(getPrisma(), deviceId), await readLeft(deviceId)], [answer(deviceId), { isRegistered: false, subscribed: [null] }]);
      });
    });

    test(`${name}: a subscription that cannot be deleted fails the removal, and the device keeps both`, async () => {
      await runCommitted(async (deviceId) => {
        await putDeviceSubscription(getPrisma(), deviceId, buildPushInput(2));
        const failing = getPrisma().$extends({ query: { queuePushSubscription: { deleteMany: () => Promise.reject(new Error("down")) } } });
        // an extended client is no TransactionClient by type; the removal calls the same two models on it
        await assert.rejects(remove(failing as unknown as Tx, deviceId), /push subscription store failed/);
        assert.deepEqual(await readLeft(deviceId), { isRegistered: true, subscribed: [null, deviceId] });
      });
    });

    test(`${name}: a turning on that waits for the removal stores nothing`, async () => {
      await runCommitted(async (deviceId) => {
        const removal = await openTransaction((tx) => remove(tx, deviceId));
        const turningOn = putDeviceSubscription(getPrisma(), deviceId, buildPushInput(2));
        await waitForWaiter("deviceRow");
        await removal.commit();
        assert.deepEqual([await turningOn, await readLeft(deviceId)], [{ outcome: "device_removed" }, { isRegistered: false, subscribed: [null] }]);
      });
    });

    test(`${name}: a removal that waits for a turning on deletes the row it stored`, async () => {
      await runCommitted(async (deviceId) => {
        const turningOn = await openTransaction((tx) => putDeviceSubscription(tx, deviceId, buildPushInput(2)));
        const removal = remove(getPrisma(), deviceId);
        await waitForWaiter("deviceRow");
        await turningOn.commit();
        assert.deepEqual([await removal, await readLeft(deviceId)], [answer(deviceId), { isRegistered: false, subscribed: [null] }]);
      });
    });

    test(`${name}: a removal that meets a deletion of every device's subscription waits for it before it locks one, and both end`, async () => {
      await runCommitted(async (deviceId) => {
        await putDeviceSubscription(getPrisma(), deviceId, buildPushInput(2));
        const deletion = await openTransaction((tx) => deleteEveryDeviceSubscription(tx, () => true));
        const removal = remove(getPrisma(), deviceId);
        await waitForWaiter("storing");
        await deletion.commit();
        assert.deepEqual([await removal, await readLeft(deviceId)], [answer(deviceId), { isRegistered: false, subscribed: [null] }]);
      });
    });
  }

  const deletions: readonly { name: string; remove: (db: Tx) => Promise<unknown>; left: (bigint | null)[] }[] = [
    { name: "every device's subscription", remove: (db) => deleteEveryDeviceSubscription(db, () => true), left: [null] },
    { name: "every subscription", remove: deleteAllSubscriptions, left: [] },
  ];
  for (const { name, remove, left } of deletions) {
    test(`a deletion of ${name} waits, before it locks a row, for a turning on that moves another device's row, and takes that row too`, async () => {
      await runCommitted(async (deviceId) => {
        const otherId = await createDevice(getPrisma(), 3);
        try {
          await putDeviceSubscription(getPrisma(), deviceId, buildPushInput(2));
          await putDeviceSubscription(getPrisma(), otherId, buildPushInput(3));
          const turningOn = await openTransaction((tx) => putDeviceSubscription(tx, deviceId, buildPushInput(3)));
          const deletion = remove(getPrisma());
          await waitForWaiter("storing");
          await turningOn.commit();
          await deletion;
          assert.deepEqual(await readLeft(deviceId), { isRegistered: true, subscribed: left });
        } finally {
          await getPrisma().remoteDevice.delete({ where: { id: otherId } });
        }
      });
    });
  }

  test("a device's turning off that meets its own turning on waits for it and deletes the row it stored", async () => {
    await runCommitted(async (deviceId) => {
      const turningOn = await openTransaction((tx) => putDeviceSubscription(tx, deviceId, buildPushInput(2)));
      const turningOff = deleteOwnDeviceSubscription(getPrisma(), deviceId);
      await waitForWaiter("storing");
      await turningOn.commit();
      assert.notEqual(await turningOff, null);
      assert.deepEqual(await readLeft(deviceId), { isRegistered: true, subscribed: [null] });
    });
  });

  test("the store handed to a device's own routes puts, finds and deletes that device's row, and this computer's stays", async () => {
    await runCommitted(async (deviceId) => {
      const { store } = getRemotePushParts(IDLE_REMOTE_PUSH.sender, "/no-key-folder");
      const input = buildPushInput(2);
      const stored = await store.put(deviceId, input);
      if (stored.outcome !== "stored") throw new Error(`the device's browser was not stored: ${stored.outcome}`);
      assert.deepEqual(await store.find(deviceId), { id: stored.id, digest: getAddressDigest(input.address) });
      assert.deepEqual([await store.delete(deviceId), await store.find(deviceId)], [stored.id, null]);
      assert.deepEqual(await readLeft(deviceId), { isRegistered: true, subscribed: [null] });
    });
  });

  test("a deletion of every device's subscription that began while remote access was off and waited past an on leaves the row stored meanwhile", async () => {
    await runCommitted(async (deviceId) => {
      let isOff = true;
      const turningOn = await openTransaction((tx) => putDeviceSubscription(tx, deviceId, buildPushInput(2)));
      const deletion = deleteEveryDeviceSubscription(getPrisma(), () => isOff);
      await waitForWaiter("storing");
      isOff = false;
      await turningOn.commit();
      await deletion;
      assert.deepEqual(await readLeft(deviceId), { isRegistered: true, subscribed: [null, deviceId] });
    });
  });
});

describe("the page's routes on the stored rows", () => {
  /** The routes over the case's transaction; the key and the sender are stand-ins, and no session is asked for. */
  async function buildRoutes(tx: Tx, t: TestContext) {
    const app = Fastify({ logger: false });
    t.after(() => app.close());
    askForNoOwnerSession(app);
    const getKey = async () => ({ state: "ready", key: buildBrowserKeys(9).p256dh }) as const;
    await registerPushRoutes(app, {
      sender: { requestTest: () => undefined, getTrouble: () => null },
      key: { get: getKey, create: getKey },
      store: {
        getOverview: () => getSubscriptionOverview(tx),
        put: (input) => putSubscription(within(tx), input),
        delete: (address) => deleteBrowserSubscription(tx, address),
        deleteAll: () => deleteAllSubscriptions(tx),
      },
    });
    const headers = { "sec-fetch-site": "same-origin", [MAC_PAGE_HEADER.NAME]: MAC_PAGE_HEADER.VALUE };
    return {
      read: async () => (await app.inject({ method: "GET", url: PUSH_PATH.STATE, headers })).json(),
      post: async (url: string, payload: object) => {
        const response = await app.inject({ method: "POST", url, headers, payload });
        return [response.statusCode, response.json()];
      },
    };
  }

  test("a browser turned on twice shows once in the read, and its own address turns it off", async (t) => {
    await runRolledBack(async (tx) => {
      const { read, post } = await buildRoutes(tx, t);
      const input = buildPushInput(1);
      for (const _press of [1, 2]) assert.deepEqual(await post(PUSH_PATH.SUBSCRIBE, input), [200, { ok: true }]);
      const digest = createHash("sha256").update(input.address).digest("hex");
      const { count, browsers } = await read();
      assert.deepEqual({ count, browsers }, { count: { all: 1, device: 0 }, browsers: [{ digest, trouble: null }] });
      assert.deepEqual(await post(PUSH_PATH.UNSUBSCRIBE, { address: input.address }), [200, { ok: true }]);
      assert.deepEqual((await read()).browsers, []);
    });
  });

  test("a device's address is neither taken over nor deleted, and the read counts the device alone", async (t) => {
    await runRolledBack(async (tx) => {
      const device = await createDeviceRow(tx, 3);
      const { read, post } = await buildRoutes(tx, t);
      assert.deepEqual(await post(PUSH_PATH.SUBSCRIBE, buildPushInput(3)), [409, { error: "address_conflict" }]);
      assert.deepEqual(await post(PUSH_PATH.UNSUBSCRIBE, { address: buildPushAddress(3) }), [404, { error: "not_subscribed" }]);
      const row = await tx.queuePushSubscription.findUnique({ where: { id: device.id }, select: { remoteDeviceId: true } });
      assert.deepEqual(row, { remoteDeviceId: device.deviceId });
      const { count, browsers } = await read();
      assert.deepEqual({ count, browsers }, { count: { all: 1, device: 1 }, browsers: [] });
    });
  });
});

describe("the sender on the stored rows", () => {
  // one snapshot → what other suites commit meanwhile shows in neither of two reads compared
  const SNAPSHOT = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead };
  const QUESTION = { kind: "decision", options: ["R1", "R2"].map((code) => ({ code, label: `Way ${code}`, pros: "", cons: "" })), recommendedCode: "R1" } as const;

  /** One open item of each kind, and beside them what never waits for the owner. */
  async function createItems(tx: Tx): Promise<bigint[]> {
    const [sessionId, probeId] = [await createSession(tx), await createSession(tx, true)];
    const shared = { sessionId, title: "Release the fix?", body: "The suite is green." };
    const waiting = [
      { ...shared, ...QUESTION, isApprovalClass: true },
      { ...shared, kind: "report", promptReportId: randomUUID(), promptCalls: [] },
      { ...shared, ...QUESTION },
      { ...shared, kind: "report" },
    ] as const;
    const ids: bigint[] = [];
    for (const data of waiting) ids.push((await tx.queueItem.create({ data })).id);
    await tx.queueItem.create({ data: { ...shared, kind: "report", status: "seen" } });
    await tx.queueItem.create({ data: { ...shared, kind: "report", sessionId: probeId } });
    return ids;
  }

  test("what is counted as waiting equals the badge's own number, kind by kind", async () => {
    await runRolledBack(async (tx) => {
      const before = { badge: (await getCount(tx)).awaiting, items: await findWaitingItems(tx) };
      const ids = await createItems(tx);
      const added = (await findWaitingItems(tx)).slice(before.items.length);
      assert.deepEqual(added, ids.map((id, index) => ({ id, kind: (["approval", "prompt", "decision", "report"] as const)[index] })));
      assert.equal((await getCount(tx)).awaiting - before.badge, added.length);
    }, SNAPSHOT);
  });

  test("a secret approval whose request the store does not hold is not counted as waiting", async () => {
    await runRolledBack(async (tx) => {
      const before = await findWaitingItems(tx);
      const data = { sessionId: await createSession(tx), title: "Approve one write?", body: "Fixed text.", ...QUESTION, isApprovalClass: true, secretRequestId: randomUUID() } as const;
      await tx.queueItem.create({ data });
      assert.deepEqual(await findWaitingItems(tx), before);
    }, SNAPSHOT);
  });

  const answers: readonly { name: string; answer: PushAnswer; isKept: boolean }[] = [
    { name: "an accepted message stores the newest item it announced", answer: { status: 201, retryAfterMs: 0 }, isKept: true },
    { name: "a browser its service no longer knows loses its row", answer: { status: 410, retryAfterMs: 0 }, isKept: false },
  ];
  for (const { name, answer, isKept } of answers) {
    test(name, async () => {
      await runRolledBack(async (tx) => {
        const browser = await putOrFail(tx, 1);
        const ids = await createItems(tx);
        let clock = Date.parse("2026-12-27T09:30:15.250Z");
        const messages: PushMessage[] = [];
        const sender = new PushSender({
          ...getPushSenderDeps(() => "on", () => tx),
          now: () => clock,
          getSigner: async () => ({ state: "ready", key: { publicKey: buildBrowserKeys(9).p256dh, sign: () => Buffer.alloc(64, 1) } }),
          call: async ({ body }) => {
            messages.push(JSON.parse(openPushBody(body, 1).content));
            return answer;
          },
        });
        await sender.runPass();
        clock += PUSH_PACE.SETTLE_MS;
        await sender.runPass();
        assert.deepEqual(messages.map((message) => message.newCount), [ids.length]);
        assert.deepEqual((await findSubscriptions(tx)).map((row) => [row.id, row.lastAnnouncedItemId]), isKept ? [[browser, ids.at(-1)]] : []);
      }, SNAPSHOT);
    });
  }
});
