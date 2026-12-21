// readExecFileFailure — the one reader of a rejected promisified execFile (src/server/exec-failure.ts).
// Runner: npx tsx --test test/exec-failure.unit.test.ts — no database; the children are real.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readExecFileFailure } from "../src/server/exec-failure.js";

const execFileAsync = promisify(execFile);

async function failureOf(file: string, args: string[]): Promise<ReturnType<typeof readExecFileFailure>> {
  try {
    await execFileAsync(file, args);
  } catch (error) {
    return readExecFileFailure(error);
  }
  throw new Error(`${file} did not fail`);
}

test("a child that exits non-zero: its code and both streams", async () => {
  const failure = await failureOf("/bin/sh", ["-c", "printf out; printf err >&2; exit 7"]);
  assert.deepEqual(failure, { code: 7, stdout: "out", stderr: "err" });
});

test("a child that fails without a word: the error's message stands in for stderr", async () => {
  const failure = await failureOf("/bin/sh", ["-c", "exit 3"]);
  assert.equal(failure.code, 3);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /Command failed/, "a failure never reads as empty");
});

test("a program that is not there: no exit code, and the spawn error named", async () => {
  const failure = await failureOf("/nonexistent/program-for-this-test", []);
  assert.equal(failure.code, -1);
  assert.match(failure.stderr, /ENOENT/);
});

test("a rejection that is not an execFile error", () => {
  assert.deepEqual(readExecFileFailure("boom"), { code: -1, stdout: "", stderr: "boom" });
  assert.deepEqual(readExecFileFailure(null), { code: -1, stdout: "", stderr: "null" });
  assert.deepEqual(readExecFileFailure({ code: "EACCES" }), { code: -1, stdout: "", stderr: "EACCES" });
  assert.deepEqual(
    readExecFileFailure({ code: 2, stdout: Buffer.from("o"), stderr: Buffer.from("e") }),
    { code: 2, stdout: "o", stderr: "e" },
    "streams handed over as buffers are read as text",
  );
});
