// The monitor's reader of the answer settings answers off for everything but a well-formed file in a chain of folders only
// the system account can write, matched by the account's own half. The examples and their list (fixtures/answer-settings)
// are the ones hooks/test/permission-answer.bats holds the hook's reader to; the test account stands in for the system account.
// Only a Mac runs "an access list entry reads as off, also behind an attribute" and the macOS half of "neither the environment
// nor an argument moves what the production entry reads": elsewhere the first is skipped and the entry reads nothing.
// Runner: npx tsx --test test/queue.answer-settings.unit.test.ts

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, open, readFile, readdir, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { type AnswerSettingsSource, getAnswerSettingsFrom } from "../src/server/queue/answer-settings.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const execFileAsync = promisify(execFile);

const MONITOR_ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMPLES = fileURLToPath(new URL("./fixtures/answer-settings", import.meta.url));
const TEMP_PREFIX = "answer-settings-";
const ACCOUNT = process.getuid?.() ?? -1;
const IS_MACOS = process.platform === "darwin";

const OFF = "off - 0 off";
const ON = "deny-and-allow 16145 1 2026-03-14";

// under the account's home folder
const HALVES = ".glass-atrium/data/queue-answer";

let tmpRoot = "";

before(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), TEMP_PREFIX));
});

after(() => {
  deleteTempDirectory(tmpRoot, TEMP_PREFIX);
});

describe("every shared example gets the answer its row states", () => {
  const rows = readFileSync(path.join(EXAMPLES, "examples.tsv"), "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split("\t"));
  assert.ok(rows.length > 0, "the list holds rows");
  for (const [settings = "", half = "", ...answer] of rows) {
    test(`${settings} with ${half}`, async () => {
      assert.equal(await getAnswer(await createSource(settings, half)), answer.join(" "));
    });
  }
});

test("the keys and the check come back as the file holds them", async () => {
  const keys = await getAnswerSettingsFrom(await createSource("keys-active-and-pending"));
  assert.ok(keys.level !== "off");
  assert.deepEqual(
    keys.keys.map((key) => `${key.state} ${key.id} ${key.publicKey}`),
    await getFieldValues("keys-active-and-pending", "key"),
  );
  const check = await getAnswerSettingsFrom(await createSource("host-check"));
  assert.ok(check.level !== "off");
  assert.deepEqual([check.hostCheck?.date], await getFieldValues("host-check", "host-check-date"));
  assert.deepEqual([check.hostCheck?.filesDigest], await getFieldValues("host-check", "host-check-files"));
});

test("a settings file cut off at any byte reads as off", async () => {
  const source = await createSource();
  const bytes = await readFile(source.file);
  for (let length = 0; length < bytes.length; length += 1) {
    await writeFile(source.file, bytes.subarray(0, length));
    assert.equal(await getAnswer(source), OFF, `the first ${length} bytes`);
  }
  await writeFile(source.file, bytes);
  assert.equal(await getAnswer(source), ON, "the whole file");
});

describe("owner, mode and access list", () => {
  test("a settings file or folder of another account reads as off", async () => {
    const source = await createSource();
    const other = ACCOUNT + 1;
    // / belongs to the system account, the scratch file to the test account: one of the two is always wrong
    const rows = [
      { name: "file and folders", source: { ...source, uid: { system: other, account: ACCOUNT } } },
      { name: "the file alone", source: { ...source, uid: { system: 0, account: ACCOUNT }, folders: ["/"] } },
      { name: "a folder alone", source: { ...source, folders: ["/"] } },
    ];
    assert.equal(await getAnswer(source), ON, "the account's own");
    for (const row of rows) assert.equal(await getAnswer(row.source), OFF, row.name);
  });

  test("write access for group or others on the file or a folder above it reads as off", async () => {
    const source = await createSource();
    for (const target of getJudgedPaths(source)) {
      const mode = target === source.file ? 0o644 : 0o755;
      for (const extra of [0o020, 0o002]) {
        await chmod(target, mode | extra);
        assert.equal(await getAnswer(source), OFF, `${(mode | extra).toString(8)} on ${path.basename(target)}`);
      }
      await chmod(target, mode);
    }
    assert.equal(await getAnswer(source), ON, "no such access");
  });

  test("an access list entry reads as off, also behind an attribute", { skip: !IS_MACOS && "access lists of this form are macOS's own" }, async () => {
    const source = await createSource();
    for (const target of getJudgedPaths(source)) {
      for (const entry of ["everyone allow write", "everyone deny delete"]) {
        const place = `${entry} on ${path.basename(target)}`;
        await execFileAsync("/bin/chmod", ["+a", entry, target]);
        assert.equal(await getAnswer(source), OFF, place);
        await execFileAsync("/usr/bin/xattr", ["-w", "com.example.note", "1", target]);
        assert.equal(await getAnswer(source), OFF, `${place}, behind an attribute`);
        await execFileAsync("/bin/chmod", ["-N", target]);
        assert.equal(await getAnswer(source), ON, `the attribute alone on ${path.basename(target)}`);
        await execFileAsync("/usr/bin/xattr", ["-d", "com.example.note", target]);
      }
    }
  });

  test("a half open to others, or of another account, switches off what it stands for", async () => {
    const source = await createSource();
    const half = path.join(source.halves, "switch");
    for (const mode of [0o640, 0o620, 0o604, 0o602]) {
      await chmod(half, mode);
      assert.equal(await getAnswer(source), OFF, `switch at ${mode.toString(8)}`);
    }
    await chmod(half, 0o600);
    assert.equal(await getAnswer({ ...source, uid: { system: ACCOUNT, account: ACCOUNT + 1 } }), OFF, "another account's halves");
    await chmod(path.join(source.halves, "host-check-switch"), 0o644);
    assert.equal(await getAnswer(source), "deny-and-allow 16145 1 off", "host-check-switch at 644");
  });
});

describe("what stands at the path", () => {
  test("a symbolic link in place of the file, a folder or a half reads as off", async () => {
    const source = await createSource();
    for (const target of [...getJudgedPaths(source), path.join(source.halves, "switch")]) {
      await rename(target, `${target}.real`);
      await setLink(target);
      assert.equal(await getAnswer(source), OFF, `a link at ${path.basename(target)}`);
      await unlink(target);
      await rename(`${target}.real`, target);
    }
    assert.equal(await getAnswer(source), ON, "no link");
  });

  test("an unreadable settings file reads as off", { skip: ACCOUNT === 0 && "root reads a file of mode 000" }, async () => {
    const source = await createSource();
    await chmod(source.file, 0o000);
    assert.equal(await getAnswer(source), OFF);
  });

  test("an absent settings file, or a folder in its place, reads as off", async () => {
    const source = await createSource();
    await unlink(source.file);
    assert.equal(await getAnswer(source), OFF, "absent");
    await mkdir(source.file, { mode: 0o755 });
    assert.equal(await getAnswer(source), OFF, "a folder");
  });

  test("a pipe in place of the settings file reads as off without waiting for its other end", { timeout: 5_000 }, async (t) => {
    const source = await createSource();
    await unlink(source.file);
    await execFileAsync("/usr/bin/mkfifo", ["-m", "644", source.file]);
    // both ends opened at once → a reader left waiting is released, and the run can end
    t.after(async () => (await open(source.file, constants.O_RDWR | constants.O_NONBLOCK)).close());
    assert.equal(await getAnswer(source), OFF);
  });

  test("a second name for the settings file changes nothing", async () => {
    const source = await createSource();
    await link(source.file, `${source.halves}-second-name`);
    assert.equal(await getAnswer(source), ON);
  });
});

describe("what a project can set", () => {
  // an installed settings file may itself read as on or as off → an example of each, so one of them differs from it
  const rows = [
    { name: "an example that reads as on", settings: "host-check", answer: ON },
    { name: "an example that reads as off", settings: "level-off", answer: OFF },
  ];
  for (const row of rows) {
    test(`neither the environment nor an argument moves what the production entry reads: ${row.name}`, async () => {
      const source = await createSource(row.settings);
      assert.equal(await getAnswer(source), row.answer, "the example itself");
      const steering = await createSteering(source);
      const unset = Object.fromEntries(Object.keys(steering).map((name) => [name, undefined]));
      const [steered, plain] = await Promise.all([getEntryOutput(source, steering), getEntryOutput(null, unset)]);
      assert.deepEqual(steered.source, await getExpectedSource());
      // assert.equal would print both answers
      assert.ok(steered.answer === plain.answer, "the answer differs from the one given without the variables and the argument");
    });
  }

  test("a program planted first in the search path is not run", async () => {
    const source = await createSource();
    const bin = path.join(path.dirname(source.halves), "bin");
    await mkdir(bin);
    for (const name of ["ls", "env", "id"]) {
      await writeFile(path.join(bin, name), `#!/bin/sh\n: >"${bin}/ran"\n`, { mode: 0o755 });
    }
    const code = `import { getAnswerSettingsFrom } from "./src/server/queue/answer-settings.ts";
      console.log((await getAnswerSettingsFrom(JSON.parse(process.argv[1]))).level);`;
    assert.equal(await getChildOutput(code, source, { PATH: `${bin}:${process.env.PATH ?? ""}` }), "deny-and-allow\n");
    assert.deepEqual((await readdir(bin)).sort(), ["env", "id", "ls"]);
  });
});

/** One example in a scratch folder of its own, with the owner and modes the owner command gives it. */
async function createSource(settings = "host-check", half = "own"): Promise<AnswerSettingsSource> {
  const scratch = await mkdtemp(path.join(tmpRoot, "source-"));
  const top = path.join(scratch, "system");
  const folder = path.join(top, "glass-atrium");
  const file = path.join(folder, "answer-settings");
  const halves = path.join(scratch, "halves");
  await mkdir(folder, { recursive: true });
  await mkdir(halves, { mode: 0o700 });
  await Promise.all([chmod(top, 0o755), chmod(folder, 0o755)]);
  await setCopy(path.join(EXAMPLES, `${settings}.txt`), file, 0o644);
  for (const name of await readdir(path.join(EXAMPLES, "halves", half))) {
    await setCopy(path.join(EXAMPLES, "halves", half, name), path.join(halves, name), 0o600);
  }
  return { uid: { system: ACCOUNT, account: ACCOUNT }, folders: [top, folder], file, halves };
}

/**
 * A link at `target` to `<target>.real` that differs from a real file in the listing's type letter alone: no access for
 * others, and a target text as long as the file, since a link's listed size is the length of that text.
 */
async function setLink(target: string): Promise<void> {
  const real = await stat(`${target}.real`);
  const name = `${path.basename(target)}.real`;
  const mask = process.umask(0o077);
  try {
    await symlink(`.${name.padStart((real.isFile() ? real.size : 64) - 1, "/")}`, target);
  } finally {
    process.umask(mask);
  }
  assert.equal((await stat(target)).ino, real.ino, "the link leads to the real one");
}

async function setCopy(from: string, to: string, mode: number): Promise<void> {
  await copyFile(from, to);
  await chmod(to, mode);
}

/** The answer as one line, in the columns of examples.tsv. */
async function getAnswer(source: AnswerSettingsSource): Promise<string> {
  const answer = await getAnswerSettingsFrom(source);
  if (answer.level === "off") return OFF;
  return [answer.level, answer.port, answer.keys.length, answer.hostCheck?.date ?? "off"].join(" ");
}

function getJudgedPaths(source: AnswerSettingsSource): string[] {
  return [source.file, ...[...source.folders].reverse()];
}

async function getFieldValues(settings: string, name: string): Promise<string[]> {
  const lines = (await readFile(path.join(EXAMPLES, `${settings}.txt`), "utf8")).split("\n");
  return lines.filter((line) => line.startsWith(`${name}=`)).map((line) => line.slice(name.length + 1));
}

/**
 * Every word of the module as a variable that names the example, so that no name it spells out is left out; then the
 * names with a meaning of their own, whose shared home folder holds the example's halves in their place.
 */
async function createSteering(source: AnswerSettingsSource): Promise<Record<string, string>> {
  const home = path.join(path.dirname(source.halves), "home");
  const root = path.join(home, ".glass-atrium");
  const halves = path.join(home, HALVES);
  await mkdir(path.dirname(halves), { recursive: true });
  await symlink(source.halves, halves);
  const text = await readFile(path.join(MONITOR_ROOT, "src/server/queue/answer-settings.ts"), "utf8");
  const words = Object.fromEntries(Array.from(text.matchAll(/[A-Za-z_]\w*/g), ([word]) => [word, source.file]));
  // a path in LC_ALL ends Node itself, before the entry runs
  const named = { LC_ALL: "C", HOME: home, USER: "nobody", LOGNAME: "nobody", GA_ROOT: root, GA_DATA_ROOT: root, ATRIUM_ROOT: root, ANSWER_SETTINGS_FILE: source.file };
  return { ...words, ...named };
}

/** What the production entry gives in a process of its own; its answer as a digest, since a failed child's output is printed. */
async function getEntryOutput(source: AnswerSettingsSource | null, env: NodeJS.ProcessEnv): Promise<{ source: AnswerSettingsSource | null; answer: string }> {
  const code = `import { createHash } from "node:crypto";
    import { getAnswerSettings, getAnswerSettingsSource } from "./src/server/queue/answer-settings.ts";
    const steer = process.argv[1] && JSON.parse(process.argv[1]);
    const answer = createHash("sha256").update(JSON.stringify(await getAnswerSettings(steer))).digest("hex");
    console.log(JSON.stringify({ source: getAnswerSettingsSource(steer), answer }));`;
  return JSON.parse(await getChildOutput(code, source, env));
}

async function getChildOutput(code: string, source: AnswerSettingsSource | null, env: NodeJS.ProcessEnv): Promise<string> {
  const args = ["--import", "tsx", "--input-type=module", "--eval", code, ...(source === null ? [] : [JSON.stringify(source)])];
  const { stdout } = await execFileAsync(process.execPath, args, { cwd: MONITOR_ROOT, env: { ...process.env, ...env } });
  return stdout;
}

async function getExpectedSource(): Promise<AnswerSettingsSource | null> {
  if (!IS_MACOS) return null;
  const { stdout } = await execFileAsync("/usr/bin/id", ["-P"]);
  return {
    uid: { system: 0, account: ACCOUNT },
    folders: ["/", "/private", "/private/etc", "/private/etc/glass-atrium"],
    file: "/private/etc/glass-atrium/answer-settings",
    halves: `${stdout.split(":")[8]}/${HALVES}`,
  };
}
