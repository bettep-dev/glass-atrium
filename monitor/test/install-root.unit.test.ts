// The install root and its updater script (src/server/install-root.ts).
// Runner: npx tsx --test test/install-root.unit.test.ts — no database.

import test, { afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";

import { buildUpdateScriptEnv, resolveAtriumRoot, resolveUpdateScript } from "../src/server/install-root.js";

const KEYS = ["ATRIUM_ROOT", "GA_ROOT", "ATRIUM_UPDATE_SCRIPT"] as const;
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

test("an empty override counts as none", () => {
  setEnv({ ATRIUM_ROOT: "", GA_ROOT: "", ATRIUM_UPDATE_SCRIPT: "" });
  assert.equal(resolveUpdateScript(), path.join(homedir(), ".glass-atrium", "scripts", "update.sh"));
});

test("the script override wins over the root", () => {
  setEnv({ ATRIUM_ROOT: "/srv/atrium", ATRIUM_UPDATE_SCRIPT: "/tmp/stub-update.sh" });
  assert.equal(resolveUpdateScript(), "/tmp/stub-update.sh");
});

describe("the updater acts on the install the monitor resolved", () => {
  const home = path.join(homedir(), ".glass-atrium");
  const rows = [
    { name: "no override", env: {}, root: home },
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
