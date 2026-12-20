// The install root and its updater script (src/server/install-root.ts).
// Runner: npx tsx --test test/install-root.unit.test.ts — no database.

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";

import { resolveAtriumRoot, resolveUpdateScript } from "../src/server/install-root.js";

const KEYS = ["ATRIUM_ROOT", "ATRIUM_UPDATE_SCRIPT"] as const;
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

test("with no override the install is under the home directory", () => {
  setEnv({});
  assert.equal(resolveAtriumRoot(), path.join(homedir(), ".glass-atrium"));
  assert.equal(resolveUpdateScript(), path.join(homedir(), ".glass-atrium", "scripts", "update.sh"));
});

test("a root override moves the updater script with it", () => {
  setEnv({ ATRIUM_ROOT: "/srv/atrium" });
  assert.equal(resolveAtriumRoot(), "/srv/atrium");
  assert.equal(resolveUpdateScript(), path.join("/srv/atrium", "scripts", "update.sh"));
});

test("an empty override counts as none", () => {
  setEnv({ ATRIUM_ROOT: "", ATRIUM_UPDATE_SCRIPT: "" });
  assert.equal(resolveUpdateScript(), path.join(homedir(), ".glass-atrium", "scripts", "update.sh"));
});

test("the script override wins over the root", () => {
  setEnv({ ATRIUM_ROOT: "/srv/atrium", ATRIUM_UPDATE_SCRIPT: "/tmp/stub-update.sh" });
  assert.equal(resolveUpdateScript(), "/tmp/stub-update.sh");
});
