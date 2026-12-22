// Press record (monitor.queue_presses): the write and the read, the database's own guards, and the migration's round trip.
// The write commits by contract and the table refuses a DELETE → rows of the write cases stay in the test database, each
// under a fresh random hash; every other case rolls back.

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { QueueRequestError } from "../src/server/queue/errors.js";
import { createPress, findPress, type Press } from "../src/server/queue/presses.js";

/** Thrown last inside a case's transaction → the transaction rolls back and nothing persists. */
class Rollback extends Error {}

const APPEND_ONLY_REJECTION = /queue_presses is append-only/;
const DEVICE_ID = 7n;
// under the 5 s an interactive transaction may stay open
const BLOCKED_WAIT_MS = 4_000;

after(async () => {
  await disconnectPrisma();
});

function runRolledBack(work: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<void> {
  return getPrisma().$transaction(async (tx) => {
    await work(tx);
    throw new Rollback();
  });
}

/** SHA-256 of a fresh one-time value, as the held-call store keeps it. */
function buildNonceHash(): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(createHash("sha256").update(randomBytes(32).toString("base64url")).digest());
}

function buildPress(fields: Partial<Press> = {}): Press {
  return { nonceHash: buildNonceHash(), pressed: "deny", door: "local", deviceId: null, ...fields };
}

/** The backend waiting for the locked press table; pg_locks is read live, where pg_stat_activity stays frozen for a whole transaction. */
async function getBlockedPid(tx: Prisma.TransactionClient): Promise<number> {
  const deadline = Date.now() + BLOCKED_WAIT_MS;
  while (Date.now() < deadline) {
    const [blocked] = await tx.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_locks WHERE NOT granted AND relation = '"monitor"."queue_presses"'::regclass`;
    if (blocked !== undefined) return blocked.pid;
    await delay(20);
  }
  assert.fail("the write never reached the locked table");
}

describe("writing a press", () => {
  const doors: readonly { name: string; door: Pick<Press, "door" | "deviceId"> }[] = [
    { name: "a press on this Mac reads back as written, with no device", door: { door: "local", deviceId: null } },
    { name: "a press on a registered device reads back with that device", door: { door: "device", deviceId: DEVICE_ID } },
  ];

  for (const row of doors) {
    test(row.name, async () => {
      const press = buildPress(row.door);
      const before = Date.now();

      await createPress(press);

      const stored = await findPress(press.nonceHash);
      assert.ok(stored !== null, "the returned write left no row");
      const { id, pressedAt, ...facts } = stored;
      assert.deepEqual(facts, press);
      assert.ok(id > 0n);
      assert.ok(Math.abs(pressedAt.getTime() - before) < 60_000, `pressed at ${pressedAt.toISOString()}`);
    });
  }

  test("of two presses on one call made at once, one is recorded and the other is refused", async () => {
    const nonceHash = buildNonceHash();
    const presses = [buildPress({ nonceHash }), buildPress({ nonceHash, door: "device", deviceId: DEVICE_ID })];

    const outcomes = await Promise.allSettled(presses.map((press) => createPress(press)));

    const refusals = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
    assert.equal(refusals.length, 1);
    const [refusal] = refusals;
    assert.ok(refusal instanceof QueueRequestError, `expected a QueueRequestError, got ${String(refusal)}`);
    assert.deepEqual([refusal.statusCode, refusal.code], [409, "held_call_pressed"]);
    const recorded = presses[outcomes.findIndex((outcome) => outcome.status === "fulfilled")];
    assert.equal((await findPress(nonceHash))?.door, recorded?.door);
  });

  test("a press whose connection dies during the write is an error and leaves no row", async () => {
    const press = buildPress();
    let write: Promise<PromiseSettledResult<void>[]> | undefined;

    await getPrisma().$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "monitor"."queue_presses" IN SHARE ROW EXCLUSIVE MODE`;
      write = Promise.allSettled([createPress(press)]);
      await tx.$queryRaw`SELECT pg_terminate_backend(${await getBlockedPid(tx)}::int)`;
    });

    const [outcome] = (await write) ?? [];
    assert.equal(outcome?.status, "rejected");
    assert.equal(await findPress(press.nonceHash), null);
  });
});

test("a call nobody pressed has no press", async () => {
  assert.equal(await findPress(buildNonceHash()), null);
});

describe("append-only trigger", () => {
  const mutations: readonly { name: string; mutate: (tx: Prisma.TransactionClient, id: bigint) => Promise<unknown> }[] = [
    { name: "rejects an UPDATE of a press", mutate: (tx, id) => tx.queuePress.update({ where: { id }, data: { deviceId: 8n } }) },
    { name: "rejects a DELETE of a press", mutate: (tx, id) => tx.queuePress.delete({ where: { id } }) },
    { name: "rejects a TRUNCATE of the record", mutate: (tx) => tx.$executeRaw`TRUNCATE "monitor"."queue_presses"` },
  ];

  for (const row of mutations) {
    test(row.name, async () => {
      // Reaching Rollback means the mutation went through → the regex mismatch fails the case.
      await assert.rejects(
        runRolledBack(async (tx) => {
          const { id } = await tx.queuePress.create({ data: buildPress({ door: "device", deviceId: DEVICE_ID }), select: { id: true } });
          await row.mutate(tx, id);
        }),
        APPEND_ONLY_REJECTION,
      );
    });
  }
});

describe("what a press row may hold", () => {
  const refused: readonly { name: string; fields: Partial<Press>; constraint: RegExp }[] = [
    { name: "rejects a device press that names no device", fields: { door: "device" }, constraint: /queue_presses_device_check/ },
    { name: "rejects a press on this Mac that names a device", fields: { deviceId: DEVICE_ID }, constraint: /queue_presses_device_check/ },
    {
      name: "rejects the one-time value itself in place of its digest",
      fields: { nonceHash: new TextEncoder().encode(randomBytes(32).toString("base64url")) },
      constraint: /queue_presses_nonce_hash_check/,
    },
  ];

  for (const row of refused) {
    test(row.name, async () => {
      await assert.rejects(
        runRolledBack((tx) => tx.queuePress.create({ data: buildPress(row.fields) })),
        row.constraint,
      );
    });
  }

  test("has no column that could carry a call's text", async () => {
    const columns = await getPrisma().$queryRaw<Array<{ name: string; type: string }>>`
      SELECT column_name AS name, udt_name AS type FROM information_schema.columns
      WHERE table_schema = 'monitor' AND table_name = 'queue_presses'`;

    assert.ok(columns.length > 0, "the table is missing");
    const closedTypes = new Set(["int8", "bytea", "timestamptz", "QueuePressAction", "QueuePressDoor"]);
    assert.deepEqual(columns.filter(({ type }) => !closedTypes.has(type)), []);
  });
});

describe("the press record's migration", () => {
  const sql = readFileSync(new URL("../prisma/migrations/20261223000000_add_queue_presses/migration.sql", import.meta.url), "utf8");
  const reversal = [...sql.matchAll(/^-- {3}(DROP .*;)$/gm)].map(([, statement]) => statement ?? "");

  test("its reversal note removes everything it made, and it applies again on what is left", async () => {
    await assert.rejects(
      runRolledBack(async (tx) => {
        for (const statement of reversal) await tx.$executeRaw(Prisma.raw(statement));
        const [left] = await tx.$queryRaw<Array<{ count: bigint }>>`
          SELECT (SELECT count(*) FROM pg_class WHERE relname LIKE 'queue_presses%')
               + (SELECT count(*) FROM pg_proc WHERE proname LIKE 'queue_presses%')
               + (SELECT count(*) FROM pg_type WHERE typname LIKE 'QueuePress%') AS count`;
        assert.equal(left?.count, 0n);

        await tx.$executeRaw(Prisma.raw(sql));
        const { id } = await tx.queuePress.create({ data: buildPress(), select: { id: true } });
        await tx.queuePress.delete({ where: { id } });
      }),
      APPEND_ONLY_REJECTION,
    );
  });
});
