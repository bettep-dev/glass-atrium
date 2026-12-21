// The two result cohorts of core.outcomes and their SQL lists (src/server/outcomes/literals.ts).
// Runner: npx tsx --test test/outcomes.result-cohorts.unit.test.ts — no database.

import test from "node:test";
import assert from "node:assert/strict";

import { Prisma } from "../src/generated/prisma/client.js";
import {
  ALLOWED_RESULTS,
  ATTENTION_RESULTS,
  DECIDED_RESULTS,
  DECIDED_RESULTS_SQL,
  FAILURE_RESULTS,
  FAILURE_RESULTS_SQL,
  SUCCESS_RESULTS,
  SUCCESS_RESULTS_SQL,
} from "../src/server/outcomes/literals.js";

test("the cohorts are disjoint parts of the result set, and a context shortage is in neither", () => {
  for (const result of DECIDED_RESULTS) {
    assert.ok(ALLOWED_RESULTS.has(result), `${result} is a stored result`);
  }
  assert.deepEqual(
    SUCCESS_RESULTS.filter((result) => FAILURE_RESULTS.includes(result)),
    [],
    "no result counts as both",
  );
  assert.deepEqual([...DECIDED_RESULTS].sort(), [...SUCCESS_RESULTS, ...FAILURE_RESULTS].sort());
  assert.ok(!DECIDED_RESULTS.includes("needs_context"));
  assert.deepEqual(
    [...ALLOWED_RESULTS].filter((result) => !DECIDED_RESULTS.includes(result)),
    ["needs_context"],
    "every other result is decided one way or the other",
  );
});

test("the attention filter reads the failure cohort", () => {
  assert.deepEqual([...ATTENTION_RESULTS].sort(), [...FAILURE_RESULTS].sort());
});

test("each SQL list is statement text with no bound value, one quoted word per member", () => {
  const cases: Array<[string, Prisma.Sql, readonly string[]]> = [
    ["success", SUCCESS_RESULTS_SQL, SUCCESS_RESULTS],
    ["failure", FAILURE_RESULTS_SQL, FAILURE_RESULTS],
    ["decided", DECIDED_RESULTS_SQL, DECIDED_RESULTS],
  ];
  for (const [name, list, members] of cases) {
    const statement = Prisma.sql`SELECT 1 WHERE result::text IN (${list}) AND agent = ${"a"}`;
    assert.equal(
      statement.text,
      `SELECT 1 WHERE result::text IN (${members.map((member) => `'${member}'`).join(", ")}) AND agent = $1`,
      `${name}: the list is written into the text`,
    );
    assert.deepEqual(statement.values, ["a"], `${name}: the list binds nothing`);
  }
});
