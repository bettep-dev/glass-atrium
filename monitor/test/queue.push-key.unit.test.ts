// The key file of the browser push messages, on real files in a temporary folder: made once, never written over, refused in
// every state another program or a fault can leave it in. The database and the Time Machine tool are stand-ins.
// Runner: npx tsx --test test/queue.push-key.unit.test.ts

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import { PushKeyError } from "../src/server/queue/errors.js";
import { PUSH_KEY, createPushKey, getPushPublicKey, getPushSigner, setBackupExclusion } from "../src/server/queue/push-key.js";
import { PushStoreError } from "../src/server/queue/push-subscriptions.js";
import { buildPushKeyDb, buildPushVerifier } from "./lib/push-fixtures.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const TEMP_PREFIX = "push-key-";
const PRESSED_BY = "remote:3@192.168.0.31";
const noExclusion = (): Promise<void> => Promise.resolve();

/** A folder path nothing exists at yet, below a temporary one. */
async function getFreshDir(t: TestContext): Promise<string> {
  const box = await mkdtemp(path.join(tmpdir(), TEMP_PREFIX));
  t.after(() => deleteTempDirectory(box, TEMP_PREFIX));
  return path.join(box, "web-push");
}

const getKeyPath = (dir: string): string => path.join(dir, PUSH_KEY.FILE);

async function createKeyOrFail(dir: string): Promise<string> {
  const made = await createPushKey(buildPushKeyDb().db, dir, PRESSED_BY, noExclusion);
  if (made.state !== "ready") throw new Error(`no key was made: ${made.state}`);
  return made.key;
}

describe("making the key pair", () => {
  test("a read makes nothing; the first creation leaves an owner-only folder and file whose signatures the public key proves", async (t) => {
    const dir = await getFreshDir(t);
    assert.deepEqual([await getPushPublicKey(dir), await getPushSigner(dir)], [{ state: "absent" }, { state: "absent" }]);
    assert.equal(existsSync(dir), false);

    const publicKey = await createKeyOrFail(dir);

    assert.deepEqual([(await stat(dir)).mode & 0o777, (await stat(getKeyPath(dir))).mode & 0o777], [0o700, 0o600]);
    assert.deepEqual(await getPushPublicKey(dir), { state: "ready", key: publicKey });
    const held = await getPushSigner(dir);
    assert.ok(held.state === "ready", `the signer was not read: ${held.state}`);
    const data = Buffer.from("a token's text");
    assert.ok(verify("sha256", data, { key: buildPushVerifier(publicKey), dsaEncoding: "ieee-p1363" }, held.key.sign(data)));
  });

  test("a second creation keeps the file, the public key and every subscription", async (t) => {
    const dir = await getFreshDir(t);
    const publicKey = await createKeyOrFail(dir);
    const before = await readFile(getKeyPath(dir), "utf8");
    const { db, deletions, audits } = buildPushKeyDb();
    const exclude = t.mock.fn(noExclusion);

    assert.deepEqual(await createPushKey(db, dir, PRESSED_BY, exclude), { state: "ready", key: publicKey });

    assert.ok((await readFile(getKeyPath(dir), "utf8")) === before, "the key file changed");
    assert.deepEqual([deletions(), audits, exclude.mock.callCount()], [0, [], 0]);
  });

  test("a new pair leaves one audit row naming who pressed, how many it deleted and the devices among them, written before the key exists", async (t) => {
    const dir = await getFreshDir(t);
    const wasThere: boolean[] = [];
    const { db, audits } = buildPushKeyDb({ stored: [null, 5n, null], onAudit: () => wasThere.push(existsSync(getKeyPath(dir))) });

    await createPushKey(db, dir, PRESSED_BY, noExclusion);

    assert.deepEqual(audits, [{ actor: PRESSED_BY, actionKind: "queue-push.make-key", resultCode: "success", payload: { count: 3, deviceCount: 1 } }]);
    assert.deepEqual(wasThere, [false]);
  });

  test("two creations at once make one key and delete the old subscriptions once", async (t) => {
    const dir = await getFreshDir(t);
    const { db, deletions } = buildPushKeyDb();
    const [first, second] = await Promise.all([createPushKey(db, dir, PRESSED_BY, noExclusion), createPushKey(db, dir, PRESSED_BY, noExclusion)]);
    assert.equal(first.state, "ready");
    assert.deepEqual(second, first);
    assert.equal(deletions(), 1);
  });

  test("after the file was moved away a new pair is made and the old subscriptions go again, before the new key exists", async (t) => {
    const dir = await getFreshDir(t);
    const old = await createKeyOrFail(dir);
    await rename(getKeyPath(dir), `${dir}.moved`);
    const wasThere: boolean[] = [];
    const { db } = buildPushKeyDb({ onDelete: () => wasThere.push(existsSync(getKeyPath(dir))) });

    const made = await createPushKey(db, dir, PRESSED_BY, noExclusion);

    assert.ok(made.state === "ready" && made.key !== old, "the pair is not a new one");
    assert.deepEqual(wasThere, [false]);
  });

  const fail = (): never => {
    throw Object.assign(new Error("the database is away"), { name: "PrismaClientKnownRequestError", code: "P1001" });
  };
  const failures = [
    { name: "a failed deletion", db: buildPushKeyDb({ onDelete: fail }).db },
    { name: "an audit row that cannot be written", db: buildPushKeyDb({ onAudit: fail }).db },
  ];
  for (const { name, db } of failures) {
    test(`${name} makes no key, and the next creation does`, async (t) => {
      const dir = await getFreshDir(t);
      // the database's own class and code, never its text
      await assert.rejects(createPushKey(db, dir, PRESSED_BY, noExclusion), { name: PushStoreError.name, message: "push subscription store failed: PrismaClientKnownRequestError P1001" });
      assert.deepEqual(await getPushPublicKey(dir), { state: "absent" });
      await createKeyOrFail(dir);
    });
  }

  test("a file that comes up between the look and the write is kept, and the error names no path", async (t) => {
    const dir = await getFreshDir(t);
    // the deletion runs after the look and before the write
    const { db } = buildPushKeyDb({ onDelete: () => writeFile(getKeyPath(dir), "another program's file") });

    await assert.rejects(createPushKey(db, dir, PRESSED_BY, noExclusion), (error: Error) => {
      assert.ok(error instanceof PushKeyError);
      assert.match(error.message, /EEXIST/);
      assert.doesNotMatch(inspect(error, { showHidden: true }), new RegExp(path.basename(path.dirname(dir))));
      return true;
    });
    assert.equal(await readFile(getKeyPath(dir), "utf8"), "another program's file");
  });

  test("nothing a caller gets back holds the private key", async (t) => {
    const dir = await getFreshDir(t);
    const made = await createPushKey(buildPushKeyDb().db, dir, PRESSED_BY, noExclusion);
    const answers = [made, await getPushPublicKey(dir), await getPushSigner(dir)];
    const pem = await readFile(getKeyPath(dir), "utf8");
    const secrets = [createPrivateKey(pem).export({ format: "jwk" }).d ?? pem, ...pem.split("\n").slice(1, 3)];
    const shown = answers.map((answer) => `${inspect(answer, { depth: 9, showHidden: true })} ${JSON.stringify(answer)}`).join("\n");
    assert.deepEqual(secrets.map((secret) => shown.includes(secret)), secrets.map(() => false));
  });

  test("the folder sits in the monitor's own data folder", () => {
    assert.ok(existsSync(path.join(PUSH_KEY.DIR, "..", ".gitkeep")), "no data folder above it");
  });
});

describe("a key file that is not as the monitor made it", () => {
  const writeKeyText = (dir: string, text: string): Promise<void> => writeFile(getKeyPath(dir), text);
  const moveKey = async (dir: string): Promise<string> => {
    await rename(getKeyPath(dir), `${dir}.moved`);
    return `${dir}.moved`;
  };
  const rows: readonly { name: string; reason: string; change: (dir: string, t: TestContext) => Promise<unknown> }[] = [
    { name: "the folder is a link", reason: "folder_type", change: async (dir) => { await rename(dir, `${dir}.moved`); await symlink(`${dir}.moved`, dir); } },
    { name: "the folder belongs to another user", reason: "folder_owner", change: async (_dir, t) => setOtherUser(t, 0) },
    { name: "others may open the folder", reason: "folder_mode", change: (dir) => chmod(dir, 0o710) },
    { name: "the file is a link to the key", reason: "file_type", change: async (dir) => symlink(await moveKey(dir), getKeyPath(dir)) },
    { name: "the file is a folder", reason: "file_type", change: async (dir) => { await moveKey(dir); await mkdir(getKeyPath(dir), { mode: 0o700 }); } },
    { name: "the file is a pipe nobody writes to", reason: "file_type", change: async (dir) => { await moveKey(dir); execFileSync("/usr/bin/mkfifo", ["-m", "600", getKeyPath(dir)]); } },
    { name: "the file belongs to another user", reason: "file_owner", change: async (_dir, t) => setOtherUser(t, 1) },
    { name: "the group may read the file", reason: "file_mode", change: (dir) => chmod(getKeyPath(dir), 0o640) },
    { name: "the file has a second name", reason: "file_links", change: (dir) => link(getKeyPath(dir), `${dir}.second`) },
    { name: "the owner may not read the file", reason: "unreadable", change: (dir) => chmod(getKeyPath(dir), 0o200) },
    { name: "the file is too long", reason: "file_size", change: async (dir) => writeKeyText(dir, `${await readFile(getKeyPath(dir), "utf8")}${"\n".repeat(1024)}`) },
    { name: "the file is empty", reason: "file_form", change: (dir) => writeKeyText(dir, "") },
    { name: "the file is cut short", reason: "file_form", change: async (dir) => writeKeyText(dir, (await readFile(getKeyPath(dir), "utf8")).slice(0, 100)) },
    { name: "the private half is another key's", reason: "file_form", change: async (dir) => writeKeyText(dir, getMixedPair(await readFile(getKeyPath(dir), "utf8"))) },
    { name: "the key is of another curve", reason: "file_form", change: (dir) => writeKeyText(dir, generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()) },
    { name: "the key is of another kind", reason: "file_form", change: (dir) => writeKeyText(dir, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString()) },
  ];
  for (const row of rows) {
    for (const [reader, read] of [["the sender", getPushSigner], ["a creation", createOverRefused]] as const) {
      test(`${row.name} → refused as ${row.reason} for ${reader}, nothing replaced`, async (t) => {
        const dir = await getFreshDir(t);
        await createKeyOrFail(dir);
        await row.change(dir, t);
        const before = await getTree(dir);
        assert.deepEqual(await read(dir), { state: "refused", reason: row.reason });
        assert.deepEqual(await getTree(dir), before);
      });
    }
  }
});

/** A creation that must reach neither the database nor Time Machine. */
function createOverRefused(dir: string): ReturnType<typeof createPushKey> {
  const refuse = (): never => {
    throw new Error("a refused key file led to a new one");
  };
  return createPushKey(buildPushKeyDb({ onDelete: refuse }).db, dir, PRESSED_BY, refuse);
}

/** @param nth - which owner check sees another user: the folder is checked first, then the file */
function setOtherUser(t: TestContext, nth: number): void {
  const own = process.getuid?.() ?? 0;
  // the types call getuid optional; every system these tests run on has it
  const system = process as { getuid: () => number };
  t.mock.method(system, "getuid", () => own).mock.mockImplementationOnce(() => own + 1, nth);
}

/** Every name beside and in the folder with its inode, size and change time → a replaced or rewritten file shows. */
async function getTree(dir: string): Promise<string[]> {
  const box = path.dirname(dir);
  const names = (await readdir(box, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const { ino, size, mtimeMs } = await stat(path.join(box, name));
    return [name, ino, size, mtimeMs].join(" ");
  }));
}

/** The same file with the private half of another pair; its public half stays. */
function getMixedPair(pem: string): string {
  const getHalf = (key: ReturnType<typeof createPrivateKey>): Buffer => Buffer.from(key.export({ format: "jwk" }).d ?? "", "base64url");
  const [first = "", ...rest] = pem.trimEnd().split("\n");
  const bytes = Buffer.from(rest.slice(0, -1).join(""), "base64");
  getHalf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey).copy(bytes, bytes.indexOf(getHalf(createPrivateKey(pem))));
  return [first, bytes.toString("base64"), rest.at(-1), ""].join("\n");
}

describe("keeping the folder out of Time Machine", () => {
  test("it is asked for once the folder exists and before a key is in it, and never waited for", async (t) => {
    const dir = await getFreshDir(t);
    const seen: boolean[][] = [];
    const neverEnds = (folder: string): Promise<void> => {
      seen.push([existsSync(folder), existsSync(getKeyPath(folder))]);
      return new Promise(() => undefined);
    };
    assert.equal((await createPushKey(buildPushKeyDb().db, dir, PRESSED_BY, neverEnds)).state, "ready");
    assert.deepEqual(seen, [[true, false]]);
  });

  const outcomes: readonly { name: string; run: () => Promise<unknown>; state: string }[] = [
    { name: "a success", run: () => Promise.resolve(), state: "excluded\n" },
    { name: "a failure", run: () => Promise.reject(new Error("the tool failed")), state: "exclusion_failed\n" },
  ];
  for (const outcome of outcomes) {
    test(`${outcome.name} of the system's own tool is left beside the key as a fixed word`, async (t) => {
      const dir = await getFreshDir(t);
      const publicKey = await createKeyOrFail(dir);
      const run = t.mock.fn((_file: string, _args: readonly string[]) => outcome.run());

      await setBackupExclusion(dir, run);

      assert.deepEqual(run.mock.calls.map((call) => call.arguments), [["/usr/bin/tmutil", ["addexclusion", dir]]]);
      assert.equal(await readFile(path.join(dir, PUSH_KEY.BACKUP_STATE_FILE), "utf8"), outcome.state);
      assert.deepEqual(await getPushPublicKey(dir), { state: "ready", key: publicKey });
    });
  }

  test("a word that cannot be written ends quietly: nobody waits for it, so a rejection would end the monitor", async (t) => {
    const dir = await getFreshDir(t);
    assert.equal(await setBackupExclusion(dir, () => Promise.resolve()), undefined);
    assert.equal(existsSync(dir), false);
  });
});
