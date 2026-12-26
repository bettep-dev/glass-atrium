// The install root, its updater script and its updater's state folder (src/server/install-root.ts).
// Runner: npx tsx --test test/install-root.unit.test.ts — no database.

import test, { after, afterEach, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildUpdateScriptEnv, getUpdateStateDir, resolveAtriumRoot, resolveUpdateScript } from "../src/server/install-root.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const INSTALL_DIR_PREFIX = "install-root-test-";

const KEYS = ["ATRIUM_ROOT", "GA_ROOT", "ATRIUM_UPDATE_SCRIPT", "ATRIUM_UPDATE_STATE_DIR"] as const;
const saved = new Map<string, string | undefined>(KEYS.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof KEYS)[number], string>>): void {
  for (const key of KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("the script override wins over the root", () => {
  setEnv({ ATRIUM_ROOT: "/srv/atrium", ATRIUM_UPDATE_SCRIPT: "/tmp/stub-update.sh" });
  assert.equal(resolveUpdateScript(), "/tmp/stub-update.sh");
});

describe("the updater acts on the install the monitor resolved", () => {
  const home = path.join(homedir(), ".glass-atrium");
  const rows = [
    { name: "no override", env: {}, root: home },
    { name: "empty overrides", env: { ATRIUM_ROOT: "", GA_ROOT: "", ATRIUM_UPDATE_SCRIPT: "" }, root: home },
    { name: "ATRIUM_ROOT alone", env: { ATRIUM_ROOT: "/srv/atrium" }, root: "/srv/atrium" },
    { name: "GA_ROOT alone", env: { GA_ROOT: "/srv/shared" }, root: "/srv/shared" },
    { name: "ATRIUM_ROOT over GA_ROOT", env: { ATRIUM_ROOT: "/srv/atrium", GA_ROOT: "/srv/shared" }, root: "/srv/atrium" },
  ];
  for (const row of rows) {
    test(row.name, () => {
      setEnv(row.env);
      assert.equal(resolveAtriumRoot(), row.root);
      assert.equal(resolveUpdateScript(), path.join(row.root, "scripts", "update.sh"));
      assert.equal(buildUpdateScriptEnv().GA_ROOT, row.root);
    });
  }
});

describe("the updater's state folder is the one the resolved install's own updater library names", () => {
  let install: { moved: string; bare: string };

  before(() => {
    const root = mkdtempSync(path.join(tmpdir(), INSTALL_DIR_PREFIX));
    install = { moved: root, bare: path.join(root, "bare") };
    mkdirSync(path.join(install.moved, "scripts", "lib"), { recursive: true });
    mkdirSync(install.bare);
    writeFileSync(path.join(install.moved, "scripts", "lib", "apply-spine.sh"), "spine_baseline_dir() { printf '%s\\n' '/srv/moved state/update'; }\n", "utf8");
  });

  after(() => deleteTempDirectory(install.moved, INSTALL_DIR_PREFIX));

  const rows = [
    { name: "the shipped library with the updater's override set", getEnv: () => ({ ATRIUM_ROOT: REPO_ROOT, ATRIUM_UPDATE_STATE_DIR: "/srv/update-state" }), expected: "/srv/update-state" },
    { name: "a library that keeps the folder elsewhere", getEnv: () => ({ ATRIUM_ROOT: install.moved }), expected: "/srv/moved state/update" },
    { name: "an install without the library", getEnv: () => ({ ATRIUM_ROOT: install.bare }), expected: null },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      setEnv(row.getEnv());
      assert.equal(await getUpdateStateDir(), row.expected);
    });
  }
});
