// Document streams table (monitor.document_streams) guards, run by execution against the migrated test database.
// Every case runs in a transaction that never commits → the test database keeps no rows.

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

import "dotenv/config";

import { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";

/** Thrown last inside a case's transaction → the transaction rolls back and nothing persists. */
class Rollback extends Error {}

const LOOKED_AT = new Date("2026-12-30T06:20:00.000Z");
const PULL_REQUEST = "https://git.example.com/acme/harness/pull/1204";

after(async () => {
  await disconnectPrisma();
});

function runRolledBack(work: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<void> {
  return getPrisma().$transaction(async (tx) => {
    await work(tx);
    throw new Rollback();
  });
}

async function createPlan(tx: Prisma.TransactionClient): Promise<bigint> {
  const slug = `plan-${randomUUID()}`;
  const { id } = await tx.claudedDoc.create({
    data: {
      title: slug,
      author: "glass-atrium-intel-planner",
      createdAt: new Date(0),
      contentHash: createHash("sha256").update(slug).digest("hex"),
      htmlPath: `/dev/null/${slug}.html`,
      indexableText: slug,
    },
    select: { id: true },
  });
  return id;
}

describe("monitor.document_streams of one document", () => {
  test("a plan reads its streams back, one with its reference and one without", async () => {
    await assert.rejects(
      runRolledBack(async (tx) => {
        const documentId = await createPlan(tx);
        const landed = { name: "S1 Stored records", reference: PULL_REQUEST, referenceState: "merged", lookedAt: LOOKED_AT } as const;
        await tx.claudedDocStream.create({ data: { documentId, ...landed } });
        await tx.claudedDocStream.create({ data: { documentId, name: "S2 Approvals in the monitor" } });

        const plan = await tx.claudedDoc.findUniqueOrThrow({
          where: { id: documentId },
          select: { streams: { select: { name: true, reference: true, referenceState: true, lookedAt: true }, orderBy: { id: "asc" } } },
        });

        assert.deepEqual(plan.streams, [landed, { name: "S2 Approvals in the monitor", reference: null, referenceState: null, lookedAt: null }]);
      }),
      Rollback,
    );
  });

  test("a stream name already standing on the document is rejected", async () => {
    await assert.rejects(
      runRolledBack(async (tx) => {
        const documentId = await createPlan(tx);
        await tx.claudedDocStream.create({ data: { documentId, name: "S1 Stored records" } });
        await tx.claudedDocStream.create({ data: { documentId, name: "S1 Stored records", reference: PULL_REQUEST } });
      }),
      (error) => {
        assert.ok(error instanceof Prisma.PrismaClientKnownRequestError, `expected a Prisma request error, got ${String(error)}`);
        assert.equal(error.code, "P2002");
        assert.match(JSON.stringify(error.meta), /document_streams_document_id_name_key/);
        return true;
      },
    );
  });

  test("a deleted document takes its own streams along and leaves another's of the same name", async () => {
    await assert.rejects(
      runRolledBack(async (tx) => {
        const [deletedId, keptId] = [await createPlan(tx), await createPlan(tx)];
        for (const documentId of [deletedId, keptId]) await tx.claudedDocStream.create({ data: { documentId, name: "S1 Stored records" } });

        await tx.$executeRaw`DELETE FROM "monitor"."documents" WHERE "id" = ${deletedId}`;

        const left = await tx.claudedDocStream.findMany({ where: { documentId: { in: [deletedId, keptId] } }, select: { documentId: true } });
        assert.deepEqual(left, [{ documentId: keptId }]);
      }),
      Rollback,
    );
  });
});

describe("monitor.document_streams reference and look", () => {
  const rows: readonly { name: string; stream: Omit<Prisma.ClaudedDocStreamUncheckedCreateInput, "documentId" | "name"> & { name?: string }; error?: RegExp }[] = [
    { name: "accepts a reference nobody looked up", stream: { reference: PULL_REQUEST } },
    { name: "accepts a look that learned no state", stream: { reference: PULL_REQUEST, lookedAt: LOOKED_AT } },
    { name: "rejects a state with no time of the look", stream: { reference: PULL_REQUEST, referenceState: "merged" }, error: /document_streams_look_check/ },
    { name: "rejects a state with no reference", stream: { referenceState: "merged", lookedAt: LOOKED_AT }, error: /document_streams_look_check/ },
    { name: "rejects a look with no reference", stream: { lookedAt: LOOKED_AT }, error: /document_streams_look_check/ },
    { name: "rejects a blank reference", stream: { reference: "  " }, error: /document_streams_text_check/ },
    { name: "rejects a blank name", stream: { name: "  " }, error: /document_streams_text_check/ },
  ];

  for (const row of rows) {
    test(row.name, async () => {
      const work = runRolledBack(async (tx) =>
        tx.claudedDocStream.create({ data: { documentId: await createPlan(tx), name: "S1 Stored records", ...row.stream } }),
      );
      if (row.error === undefined) await assert.rejects(work, Rollback);
      else await assert.rejects(work, row.error);
    });
  }
});
