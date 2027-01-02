// Removing a registered device without a database: the device and its push subscription end in one step, or neither does.
// The same on committed rows, and against a turning on at the same moment → queue.push-subscriptions.store.test.ts.
// Runner: npx tsx --test test/remote-devices.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";

import type { Prisma } from "../src/generated/prisma/client.js";
import { CONNECTION_TIMEOUT_MS, STATEMENT_TIMEOUT_MS } from "../src/server/db.js";
import { revokeAllDevices, revokeDevice } from "../src/server/remote/devices.js";

interface Rows {
  /** the registered devices */
  devices: bigint[];
  /** whose subscriptions are stored, this computer's as null */
  subscriptions: (bigint | null)[];
}

/**
 * A client over `rows`: a call of its own is a commit of its own, the calls of a transaction land together at its end or not at all.
 * @param steps - what was asked of it, in order; a raw statement is the store's lock
 */
function buildDb(rows: Rows, isDeletionDown: boolean, steps: ("device" | "lock" | "subscription")[] = []): Prisma.TransactionClient {
  const revoke = (isMeant: (id: bigint) => boolean): { id: bigint }[] => {
    steps.push("device");
    const revoked = rows.devices.filter(isMeant);
    rows.devices = rows.devices.filter((id) => !isMeant(id));
    return revoked.map((id) => ({ id }));
  };
  const client = {
    $transaction: async <R>(work: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R> => {
      const pending = structuredClone(rows);
      const result = await work(buildDb(pending, isDeletionDown, steps));
      Object.assign(rows, pending);
      return result;
    },
    $executeRaw: async () => steps.push("lock"),
    remoteDevice: {
      updateMany: async ({ where }: { where: { id: bigint } }) => ({ count: revoke((id) => id === where.id).length }),
      updateManyAndReturn: async () => revoke(() => true),
    },
    queuePushSubscription: {
      deleteMany: async ({ where }: { where: { remoteDeviceId: { in: bigint[] } } }) => {
        steps.push("subscription");
        if (isDeletionDown) throw new Error("down");
        const kept = rows.subscriptions.filter((id) => id === null || !where.remoteDeviceId.in.includes(id));
        const count = rows.subscriptions.length - kept.length;
        rows.subscriptions = kept;
        return { count };
      },
    },
  };
  return client as unknown as Prisma.TransactionClient;
}

const buildRows = (): Rows => ({ devices: [1n, 2n], subscriptions: [null, 1n, 2n] });

describe("removing a device", () => {
  const removals: readonly { name: string; remove: (db: Prisma.TransactionClient) => Promise<unknown>; answer: unknown; left: Rows }[] = [
    { name: "one", remove: (db) => revokeDevice(db, 1n), answer: true, left: { devices: [2n], subscriptions: [null, 2n] } },
    { name: "all", remove: revokeAllDevices, answer: [1n, 2n], left: { devices: [], subscriptions: [null] } },
  ];
  for (const { name, remove, answer, left } of removals) {
    test(`${name}: the subscription goes with its device, this computer's stays`, async () => {
      const rows = buildRows();
      assert.deepEqual([await remove(buildDb(rows, false)), rows], [answer, left]);
    });

    test(`${name}: a subscription that cannot be deleted fails the removal, and nothing has changed`, async () => {
      const rows = buildRows();
      await assert.rejects(remove(buildDb(rows, true)), /push subscription store failed/);
      assert.deepEqual(rows, buildRows());
    });

    test(`${name}: the device's row, the store's lock, then the subscription, as a turning on asks for them → no two of them wait for each other`, async () => {
      const steps: ("device" | "lock" | "subscription")[] = [];
      await remove(buildDb(buildRows(), false, steps));
      assert.deepEqual(steps, ["device", "lock", "subscription"]);
    });

    test(`${name}: has as long for a connection and for its work as one statement of the pool has`, async () => {
      const limits: unknown[] = [];
      const db = buildDb(buildRows(), false);
      const $transaction = (work: () => Promise<unknown>, given: unknown) => {
        limits.push(given);
        return db.$transaction(work);
      };
      await remove({ ...db, $transaction } as unknown as Prisma.TransactionClient);
      assert.deepEqual(limits, [{ maxWait: CONNECTION_TIMEOUT_MS, timeout: STATEMENT_TIMEOUT_MS }]);
    });
  }

  test("an unknown or removed device: nothing is removed and no subscription goes", async () => {
    const rows = buildRows();
    assert.deepEqual([await revokeDevice(buildDb(rows, false), 9n), rows], [false, buildRows()]);
  });
});
