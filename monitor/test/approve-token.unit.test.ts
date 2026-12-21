// The approve-record folder and the data root it stands under (src/server/approve-token.ts).
// Runner: npx tsx --test test/approve-token.unit.test.ts — no database.

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import {
  RELATIVE_DATA_ROOT_REASON,
  RelativeDataRootError,
  getApproveTokenDir,
  issueApproveToken,
} from "../src/server/approve-token.js";

const saved = process.env.GA_DATA_ROOT;
const sandboxes: string[] = [];

afterEach(() => {
  if (saved === undefined) delete process.env.GA_DATA_ROOT;
  else process.env.GA_DATA_ROOT = saved;
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the folder stands under an absolute data root, or under the home directory when none is set", () => {
  process.env.GA_DATA_ROOT = "/srv/atrium-data";
  assert.equal(getApproveTokenDir(), path.join("/srv/atrium-data", "data", "approve-tokens"));

  for (const unset of [undefined, ""]) {
    if (unset === undefined) delete process.env.GA_DATA_ROOT;
    else process.env.GA_DATA_ROOT = unset;
    assert.equal(getApproveTokenDir(), path.join(homedir(), ".glass-atrium", "data", "approve-tokens"));
  }
});

test("a relative data root is refused by name, in the words the apply script uses", () => {
  for (const relative of ["data-root", "./data-root", "../data-root"]) {
    process.env.GA_DATA_ROOT = relative;
    assert.throws(() => getApproveTokenDir(), (error: unknown) => {
      assert.ok(error instanceof RelativeDataRootError, `${relative}: the error names its kind`);
      assert.equal(error.message, RELATIVE_DATA_ROOT_REASON);
      return true;
    });
  }
  assert.match(RELATIVE_DATA_ROOT_REASON, /^GA_DATA_ROOT is not an absolute path/);
});

test("no record is written under a relative data root", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "approve-token-relative-"));
  sandboxes.push(cwd);
  const before = process.cwd();
  process.chdir(cwd);
  try {
    process.env.GA_DATA_ROOT = "data-root";
    await assert.rejects(issueApproveToken(7), RelativeDataRootError);
    assert.deepEqual(readdirSync(cwd), [], "nothing was created under the working directory");
  } finally {
    process.chdir(before);
  }
});

test("under an absolute data root the record is written and released", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "approve-token-absolute-"));
  sandboxes.push(root);
  process.env.GA_DATA_ROOT = root;
  const token = await issueApproveToken(7);
  assert.equal(readdirSync(getApproveTokenDir()).length, 1);
  await token.release();
  assert.deepEqual(readdirSync(getApproveTokenDir()), []);
  assert.ok(existsSync(getApproveTokenDir()));
});
