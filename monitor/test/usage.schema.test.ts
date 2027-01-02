// Usage store tables (monitor.usage_folders, monitor.usage_settings) guards, run by execution against the migrated test database.
// Every case runs in a transaction that never commits → the test database keeps no folder row, and its settings row stays as it was.

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";

import { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";

/** Thrown last inside a case's transaction → the transaction rolls back and nothing persists. */
class Rollback extends Error {}

const DEFAULT_FOLDER = "/Users/owner/.claude";
const ANSWERED_AT = new Date("2027-01-02T02:05:00.000Z");
const FIGURES = [
  { kind: "session", percent: 12.5, resetsAt: "2027-01-02T05:00:00.000Z", modelName: null },
  { kind: "weekly_scoped", percent: 67, resetsAt: "2027-01-06T00:00:00.000Z", modelName: "Example Large" },
];
const UNTOUCHED = {
  label: null,
  position: null,
  isEnabled: false,
  state: null,
  nextAllowedAt: null,
  figures: null,
  figuresAt: null,
};

after(async () => {
  await disconnectPrisma();
});

function runRolledBack(work: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<void> {
  return getPrisma().$transaction(async (tx) => {
    await work(tx);
    throw new Rollback();
  });
}

/** Locked and emptied first → a folder another test file commits meanwhile never meets this case's rows. */
function runOnNoFolders(work: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<void> {
  return runRolledBack(async (tx) => {
    await tx.$executeRaw`LOCK TABLE "monitor"."usage_folders" IN SHARE ROW EXCLUSIVE MODE`;
    await tx.usageFolder.deleteMany();
    await work(tx);
  });
}

describe("monitor.usage_folders new folder", () => {
  test("a folder noted by its path alone starts switched off, with no label, place, state or figures", async () => {
    await assert.rejects(
      runOnNoFolders(async (tx) => {
        const folder = await tx.usageFolder.create({ data: { configDir: DEFAULT_FOLDER }, omit: { id: true } });
        assert.deepEqual(folder, { configDir: DEFAULT_FOLDER, ...UNTOUCHED });
      }),
      Rollback,
    );
  });

  test("a removed folder that is named again starts over, its figures forgotten", async () => {
    await assert.rejects(
      runOnNoFolders(async (tx) => {
        const shown = { label: "Work", position: 1, isEnabled: true, state: "answered", nextAllowedAt: ANSWERED_AT, figures: FIGURES, figuresAt: ANSWERED_AT } as const;
        const { id } = await tx.usageFolder.create({ data: { configDir: DEFAULT_FOLDER, ...shown }, select: { id: true } });

        await tx.usageFolder.delete({ where: { id } });
        await tx.usageFolder.create({ data: { configDir: DEFAULT_FOLDER } });

        const folders = await tx.usageFolder.findMany({ omit: { id: true } });
        assert.deepEqual(folders, [{ configDir: DEFAULT_FOLDER, ...UNTOUCHED }]);
      }),
      Rollback,
    );
  });
});

describe("monitor.usage_folders one row per spelling", () => {
  const pairs: readonly { name: string; first: string | null; second: string | null; isRejected: boolean }[] = [
    { name: "a folder noted a second time is rejected", first: DEFAULT_FOLDER, second: DEFAULT_FOLDER, isRejected: true },
    { name: "no folder named, noted a second time, is rejected", first: null, second: null, isRejected: true },
    { name: "no folder named stands beside the default folder named", first: null, second: DEFAULT_FOLDER, isRejected: false },
    { name: "a trailing slash is a spelling of its own", first: DEFAULT_FOLDER, second: `${DEFAULT_FOLDER}/`, isRejected: false },
    { name: "another letter case is a spelling of its own", first: DEFAULT_FOLDER, second: "/Users/owner/.Claude", isRejected: false },
  ];

  for (const pair of pairs) {
    test(pair.name, async () => {
      const work = runOnNoFolders(async (tx) => {
        await tx.usageFolder.create({ data: { configDir: pair.first } });
        await tx.usageFolder.create({ data: { configDir: pair.second } });
      });
      await assert.rejects(work, pair.isRejected ? expectFolderTaken : Rollback);
    });
  }

  test("unusual folder names read back exactly as spelled", async () => {
    const configDirs = [
      "/Volumes/Data/Claude profiles/work (2)",
      "/Users/owner/클로드 설정",
      "/Users/owner/.claude-\u{1F9EA}",
      "/Users/owner/it's \"quoted\" \\ 100%",
      "/Users/owner/../owner/./.claude-work//",
      "/Users/owner/two\nlines\t",
      // 1024 bytes, macOS's PATH_MAX
      `/${"가".repeat(341)}`,
    ];
    await assert.rejects(
      runOnNoFolders(async (tx) => {
        for (const configDir of configDirs) await tx.usageFolder.create({ data: { configDir } });
        const folders = await tx.usageFolder.findMany({ select: { configDir: true }, orderBy: { id: "asc" } });
        assert.deepEqual(folders, configDirs.map((configDir) => ({ configDir })));
      }),
      Rollback,
    );
  });

  const unrooted: readonly { name: string; configDir: string }[] = [
    { name: "rejects an empty text, which is not the same as no folder named", configDir: "" },
    { name: "rejects a relative path", configDir: ".claude-work" },
  ];

  for (const row of unrooted) {
    test(row.name, async () => {
      await assert.rejects(
        runOnNoFolders((tx) => tx.usageFolder.create({ data: { configDir: row.configDir } })),
        /usage_folders_config_dir_check/,
      );
    });
  }
});

describe("monitor.usage_folders last figures and state", () => {
  const rows: readonly { name: string; folder: Partial<Prisma.UsageFolderCreateInput>; isAccepted: boolean }[] = [
    { name: "accepts figures with their time", folder: { figures: FIGURES, figuresAt: ANSWERED_AT }, isAccepted: true },
    { name: "accepts an answer that held no limit row", folder: { figures: [], figuresAt: ANSWERED_AT }, isAccepted: true },
    { name: "rejects figures with no time", folder: { figures: FIGURES }, isAccepted: false },
    { name: "rejects a time with no figures", folder: { figuresAt: ANSWERED_AT }, isAccepted: false },
    { name: "rejects a single figure outside a list", folder: { figures: FIGURES[0], figuresAt: ANSWERED_AT }, isAccepted: false },
    { name: "rejects a JSON null as figures", folder: { figures: Prisma.JsonNull, figuresAt: ANSWERED_AT }, isAccepted: false },
  ];

  for (const row of rows) {
    test(row.name, async () => {
      const work = runOnNoFolders((tx) => tx.usageFolder.create({ data: { configDir: DEFAULT_FOLDER, ...row.folder } }));
      await assert.rejects(work, row.isAccepted ? Rollback : /usage_folders_figures_check/);
    });
  }

  // Raw SQL → the text reaches Postgres instead of stopping at the typed client.
  test("rejects free text as a state", async () => {
    await assert.rejects(
      runOnNoFolders(async (tx) => {
        const { id } = await tx.usageFolder.create({ data: { configDir: DEFAULT_FOLDER }, select: { id: true } });
        await tx.$executeRaw`UPDATE "monitor"."usage_folders" SET "state" = ${"connection reset by peer"}::"monitor"."UsageFolderState" WHERE "id" = ${id}`;
      }),
      /invalid input value for enum/,
    );
  });
});

describe("monitor.usage_settings", () => {
  test("the migrated database holds exactly one settings row", async () => {
    const rows = await getPrisma().usageSettings.findMany({ select: { id: true } });
    assert.deepEqual(rows, [{ id: 1 }]);
  });

  test("a fresh settings row is switched off and has no accepted notice", async () => {
    await assert.rejects(
      runRolledBack(async (tx) => {
        await tx.usageSettings.deleteMany();
        const settings = await tx.usageSettings.create({ data: {} });
        assert.deepEqual(settings, { id: 1, isEnabled: false, noticeAcceptedAt: null });
      }),
      Rollback,
    );
  });

  test("a second settings row is rejected", async () => {
    await assert.rejects(
      runRolledBack((tx) => tx.usageSettings.create({ data: { id: 2 } })),
      /usage_settings_one_row_check/,
    );
  });

  const switches: readonly { name: string; settings: { isEnabled: boolean; noticeAcceptedAt: Date | null }; isAccepted: boolean }[] = [
    { name: "rejects switching on before the notice is accepted", settings: { isEnabled: true, noticeAcceptedAt: null }, isAccepted: false },
    { name: "accepts switching on beside an accepted notice", settings: { isEnabled: true, noticeAcceptedAt: ANSWERED_AT }, isAccepted: true },
    { name: "keeps the accepted notice while switched off", settings: { isEnabled: false, noticeAcceptedAt: ANSWERED_AT }, isAccepted: true },
  ];

  for (const row of switches) {
    test(row.name, async () => {
      const work = runRolledBack((tx) => tx.usageSettings.update({ where: { id: 1 }, data: row.settings }));
      await assert.rejects(work, row.isAccepted ? Rollback : /usage_settings_notice_check/);
    });
  }
});

describe("monitor.usage_* reversal", () => {
  // The migration's reversal note is three plain drops → it stays valid only while nothing else depends on the store.
  test("dropping both tables and the state type without cascade removes the store", async () => {
    await assert.rejects(
      runRolledBack(async (tx) => {
        await tx.$executeRaw`DROP TABLE "monitor"."usage_settings"`;
        await tx.$executeRaw`DROP TABLE "monitor"."usage_folders"`;
        await tx.$executeRaw`DROP TYPE "monitor"."UsageFolderState"`;
        const [left] = await tx.$queryRaw<Array<{ settings: string | null; folders: string | null; state: string | null }>>`
          SELECT to_regclass('"monitor"."usage_settings"')::text AS "settings",
                 to_regclass('"monitor"."usage_folders"')::text AS "folders",
                 to_regtype('"monitor"."UsageFolderState"')::text AS "state"`;
        assert.deepEqual(left, { settings: null, folders: null, state: null });
      }),
      Rollback,
    );
  });
});

/** Rejection oracle: Prisma P2002 whose Postgres message names the folder key. */
function expectFolderTaken(error: unknown): true {
  assert.ok(error instanceof Prisma.PrismaClientKnownRequestError, `expected a Prisma request error, got ${String(error)}`);
  assert.equal(error.code, "P2002");
  assert.match(JSON.stringify(error.meta), /usage_folders_config_dir_key/);
  return true;
}
