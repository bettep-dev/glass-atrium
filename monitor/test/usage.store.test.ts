// Usage store: listing, switching and removing Claude config folders, their two limits and the main switch, run against the migrated test database.
// Every case runs in a transaction that never commits → the test database keeps no folder row, and its settings row stays as it was.

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import type { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { USAGE_FOLDER_LIMIT, deleteUsageFolder, findUsageFolders, getUsageSettings, putUsageFolder, setUsageFolderEnabled } from "../src/server/usage/store.js";

type Work = (tx: Prisma.TransactionClient) => Promise<unknown>;

/** Thrown last inside a case's transaction → the transaction rolls back and nothing persists. */
class Rollback extends Error {}

const ANSWERED_AT = new Date("2027-01-02T02:05:00.250Z");

after(async () => {
  await disconnectPrisma();
});

function runRolledBack(work: Work): Promise<void> {
  return getPrisma().$transaction(async (tx) => {
    await work(tx);
    throw new Rollback();
  });
}

/** Locked in the store's own order, settings first → a folder another test file lists meanwhile waits and never deadlocks. */
function runOnEmptyStore(work: Work): Promise<void> {
  const run = runRolledBack(async (tx) => {
    await tx.$executeRaw`LOCK TABLE "monitor"."usage_settings", "monitor"."usage_folders" IN EXCLUSIVE MODE`;
    await tx.usageFolder.deleteMany();
    await work(tx);
  });
  return assert.rejects(run, Rollback);
}

/** Lists this many folders and returns their ids, oldest first. */
async function putFolders(tx: Prisma.TransactionClient, count: number): Promise<bigint[]> {
  for (let index = 0; index < count; index += 1) await putUsageFolder(tx, `/Users/owner/.claude-${index}`);
  return (await findUsageFolders(tx)).map((folder) => folder.id);
}

describe("listing a folder", () => {
  test("every folder named is listed once, as spelled and switched off, however often it is named", async () => {
    await runOnEmptyStore(async (tx) => {
      const named = [null, "/Users/owner/.claude", "/Users/owner/.claude/", "/Volumes/Data/Claude profiles/it's work (2)", "/Users/owner/클로드 설정"];

      const answers = [];
      for (const configDir of [...named, ...named]) answers.push(await putUsageFolder(tx, configDir));

      const folders = await findUsageFolders(tx);
      assert.ok(answers.every((isListed) => isListed), `answers: ${answers.join()}`);
      assert.deepEqual(folders.map(({ configDir, isEnabled }) => ({ configDir, isEnabled })), named.map((configDir) => ({ configDir, isEnabled: false })));
    });
  });

  test("a full list takes a new folder only after one is removed, and still knows the folders on it", async () => {
    await runOnEmptyStore(async (tx) => {
      const [oldest] = await putFolders(tx, USAGE_FOLDER_LIMIT.LISTED);
      assert.ok(oldest !== undefined);

      const answers = [await putUsageFolder(tx, "/Users/owner/.claude-new"), await putUsageFolder(tx, "/Users/owner/.claude-0")];
      await deleteUsageFolder(tx, oldest);
      answers.push(await putUsageFolder(tx, "/Users/owner/.claude-new"));

      assert.deepEqual(answers, [false, true, true], "a new folder · a listed one · the new one after a removal");
      assert.equal(await tx.usageFolder.count(), USAGE_FOLDER_LIMIT.LISTED);
    });
  });

  test("folders a person placed come first in their order, the others after them, oldest first", async () => {
    await runOnEmptyStore(async (tx) => {
      const ids = await putFolders(tx, 4);
      await tx.usageFolder.update({ where: { id: ids[3] }, data: { position: 1 } });
      await tx.usageFolder.update({ where: { id: ids[1] }, data: { position: 2 } });

      const folders = await findUsageFolders(tx);

      assert.deepEqual(folders.map((folder) => folder.id), [ids[3], ids[1], ids[0], ids[2]]);
    });
  });
});

describe("switching a folder on", () => {
  test("the folder past the limit is refused until another is switched off, and one already on may be set again", async () => {
    await runOnEmptyStore(async (tx) => {
      const ids = await putFolders(tx, USAGE_FOLDER_LIMIT.ENABLED + 1);
      const [first, last] = [ids[0], ids.at(-1)];
      assert.ok(first !== undefined && last !== undefined);
      for (const id of ids.slice(0, -1)) await setUsageFolderEnabled(tx, id, true);

      const answers = [await setUsageFolderEnabled(tx, last, true), await setUsageFolderEnabled(tx, first, true)];
      await setUsageFolderEnabled(tx, first, false);
      answers.push(await setUsageFolderEnabled(tx, last, true));

      const enabled = (await findUsageFolders(tx)).filter((folder) => folder.isEnabled).map((folder) => folder.id);
      assert.deepEqual(answers, ["limit_reached", "set", "set"], "one too many · one already on · the refused one after another went off");
      assert.deepEqual(enabled, ids.slice(1));
    });
  });
});

describe("removing a folder", () => {
  test("its figures go with it: the next removal and switch find nothing, and the folder named again starts over", async () => {
    await runOnEmptyStore(async (tx) => {
      const [id] = await putFolders(tx, 1);
      assert.ok(id !== undefined);
      const figures = [{ kind: "session", percent: 12.5, resetsAt: "2027-01-02T05:00:00.000Z", modelName: null }];
      await tx.usageFolder.update({ where: { id }, data: { label: "Work", position: 1, isEnabled: true, state: "answered", nextAllowedAt: ANSWERED_AT, figures, figuresAt: ANSWERED_AT } });

      const answers = [await deleteUsageFolder(tx, id), await deleteUsageFolder(tx, id), await setUsageFolderEnabled(tx, id, true)];
      await putFolders(tx, 1);

      const folders = (await findUsageFolders(tx)).map(({ id: _id, ...folder }) => folder);
      assert.deepEqual(answers, [true, false, "unknown_folder"]);
      assert.deepEqual(folders, [
        { configDir: "/Users/owner/.claude-0", label: null, position: null, isEnabled: false, state: null, nextAllowedAt: null, figures: null, figuresAt: null },
      ]);
    });
  });
});

describe("two changes to the list at once", () => {
  const changes: readonly { name: string; change: Work }[] = [
    { name: "listing a new folder", change: (tx) => putUsageFolder(tx, `/Users/owner/.claude-${randomUUID()}`) },
    { name: "switching a folder on", change: (tx) => setUsageFolderEnabled(tx, 1n, true) },
  ];

  // Each counts before it writes → two that overlapped could both pass a limit.
  for (const row of changes) {
    test(`${row.name} waits for the other change to end`, async () => {
      const first = runRolledBack(async (held) => {
        await putUsageFolder(held, `/Users/owner/.claude-${randomUUID()}`);
        const second = runRolledBack(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
          await row.change(tx);
        });
        await assert.rejects(second, /lock timeout/);
      });
      await assert.rejects(first, Rollback);
    });
  }
});

describe("the main switch", () => {
  const rows: readonly { name: string; stored: { isEnabled: boolean; noticeAcceptedAt: Date | null } | null; read: { isEnabled: boolean; noticeAcceptedAt: Date | null } }[] = [
    { name: "reads as stored", stored: { isEnabled: true, noticeAcceptedAt: ANSWERED_AT }, read: { isEnabled: true, noticeAcceptedAt: ANSWERED_AT } },
    { name: "reads as off, its notice not accepted, when its row is missing", stored: null, read: { isEnabled: false, noticeAcceptedAt: null } },
  ];

  for (const row of rows) {
    test(row.name, async () => {
      await runOnEmptyStore(async (tx) => {
        await tx.usageSettings.deleteMany();
        if (row.stored !== null) await tx.usageSettings.create({ data: row.stored });

        assert.deepEqual(await getUsageSettings(tx), row.read);
      });
    });
  }
});
