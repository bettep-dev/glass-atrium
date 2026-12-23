// Regression test for FIX-RB1 — the confidence=null filter on /cross-analysis.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/outcomes.confidence-null-filter.route.test.ts
//
// Root fix: buildWhereClause previously carried the "confidence IS NULL" filter
// state in a side-channel WeakSet that DELETED its entry on first read. On
// /cross-analysis the same ParsedFilters object feeds buildWhereClause TWICE
// (base-count query + poisoned-excluded analytics query) — the second call lost
// the IS-NULL fragment, so the two queries scoped DIFFERENT populations and
// excluded_poisoned_count = baseCount − analyticsCount could go NEGATIVE.
//
// Invariant pinned: the confidence=null filter is applied IDEMPOTENTLY to both
// queries → only NULL-confidence rows count BOTH times, and
// excluded_poisoned_count stays >= 0 across repeated requests.
//
// DB: real Postgres — seed summary carries SUITE_MARKER → ?q-scoped queries, cleanup by cid LIKE.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import type { OutcomeCrossAnalysisResponse } from "../src/server/types/outcomes.js";

// SUITE_MARKER — inserted into both summary (filter key) + cid (cleanup key).
const SUITE_MARKER = `confidence-null-filter-test-${randomUUID()}`;
let app: FastifyInstance;

// Seed composition — designed to expose the bug under the confidence=null filter.
//   NULL-confidence, non-poisoned 2 rows → aggregated in both base + analytics.
//   NULL-confidence, poisoned     1 row  → aggregated in base only (excluded from analytics) → +1 to excluded_poisoned_count.
//   high-confidence, non-poisoned 2 rows → rows the IS-NULL filter must exclude on both sides.
// FIX: base=3 (3 NULL rows), analytics=2 (NULL non-poisoned), excluded=3−2=1 (>=0).
// BUG (WeakSet delete-on-read): the 2nd buildWhereClause loses the IS-NULL clause, so
//   analytics includes the 2 high rows too → 4, excluded=3−4=−1 (negative, the reported symptom).
const NULL_CONF_NON_POISONED = 2;
const NULL_CONF_POISONED = 1;
const HIGH_CONF_NON_POISONED = 2;
const NULL_CONF_TOTAL = NULL_CONF_NON_POISONED + NULL_CONF_POISONED;
const ANALYTICS_NULL_CONF = NULL_CONF_NON_POISONED;
const EXPECTED_EXCLUDED = NULL_CONF_TOTAL - ANALYTICS_NULL_CONF;

before(async () => {
  app = Fastify({ logger: false });
  await registerOutcomesRoutes(app);
  await app.ready();
  await seedConfidenceRows();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  // DB scrub — removes only seed rows (SUITE_MARKER in cid). Keeps concurrent session rows.
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM core.outcomes WHERE cid LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    console.error("[confidence-null-filter-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
});

// Loads rows combining confidence (high/null) × poisoned (true/false).
// record_ts/agent/cid distinct → no dedup collision. confidence NULL by leaving the column unspecified.
async function seedConfidenceRows(): Promise<void> {
  const prisma = getPrisma();
  let seq = 0;

  const insertNullConfidence = async (poisoned: boolean): Promise<void> => {
    const i = seq++;
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, poisoned_window, cid)
      VALUES
        (NOW() - (${i + 1}::int * INTERVAL '1 minute'),
         ${`conf-null-agent-${i}`},
         'doc'::core."TaskType",
         'done'::core."OutcomeResult",
         ${`confidence-null seed ${SUITE_MARKER}`},
         ${poisoned},
         ${`${SUITE_MARKER}-${i}`})
    `;
  };

  const insertHighConfidence = async (): Promise<void> => {
    const i = seq++;
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, confidence, summary, poisoned_window, cid)
      VALUES
        (NOW() - (${i + 1}::int * INTERVAL '1 minute'),
         ${`conf-high-agent-${i}`},
         'doc'::core."TaskType",
         'done'::core."OutcomeResult",
         'high'::core."Confidence",
         ${`confidence-null seed ${SUITE_MARKER}`},
         FALSE,
         ${`${SUITE_MARKER}-${i}`})
    `;
  };

  for (let n = 0; n < NULL_CONF_NON_POISONED; n++) await insertNullConfidence(false);
  for (let n = 0; n < NULL_CONF_POISONED; n++) await insertNullConfidence(true);
  for (let n = 0; n < HIGH_CONF_NON_POISONED; n++) await insertHighConfidence();
}

// include_all=1 lifts the O2 registry-membership gate (default-scoped since the
// FIX-RB1 sibling change) — this suite's seed agents (conf-null-agent-*/
// conf-high-agent-*) are synthetic non-registry names, and this test's concern
// (confidence=null filter idempotency) is orthogonal to registry membership.
async function fetchCrossAnalysisNullConfidence(): Promise<OutcomeCrossAnalysisResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&confidence=null&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/cross-analysis must be 200");
  return res.json() as OutcomeCrossAnalysisResponse;
}

// Core regression: runs the same request twice → verifies the IS-NULL clause is kept every time (idempotent)
// even when buildWhereClause is called N times with the same ParsedFilters. With the WeakSet delete-on-read
// bug, the first request may pass, but it diverges on the same-object double call (count+analytics).
test("confidence=null filter applies IS NULL to BOTH cross-analysis queries (run twice)", async () => {
  for (const attempt of [1, 2] as const) {
    const body = await fetchCrossAnalysisNullConfidence();

    // analytics population — only NULL-confidence rows excluding poisoned.
    assert.strictEqual(
      body.total,
      ANALYTICS_NULL_CONF,
      `attempt ${attempt}: analytics total = NULL-confidence non-poisoned rows (high-confidence rows excluded)`,
    );

    // base − analytics = poisoned NULL-confidence rows → can never be negative.
    assert.ok(
      body.excluded_poisoned_count >= 0,
      `attempt ${attempt}: excluded_poisoned_count must be >= 0 (was ${body.excluded_poisoned_count})`,
    );
    assert.strictEqual(
      body.excluded_poisoned_count,
      EXPECTED_EXCLUDED,
      `attempt ${attempt}: excluded_poisoned_count = poisoned NULL-confidence rows`,
    );

    // If the IS NULL clause applied on both sides, the high-confidence cells are all 0 — no leaked rows.
    const highCells = body.cells.filter((c) => c.confidence !== null);
    for (const cell of highCells) {
      assert.strictEqual(
        cell.count,
        0,
        `attempt ${attempt}: non-null confidence cell must be 0 under confidence=null filter (got ${cell.count} for ${cell.confidence})`,
      );
    }

    // Sum of null-confidence cells === analytics total — evidence the filter left only the NULL set.
    const nullCellSum = body.cells
      .filter((c) => c.confidence === null)
      .reduce((acc, c) => acc + c.count, 0);
    assert.strictEqual(
      nullCellSum,
      ANALYTICS_NULL_CONF,
      `attempt ${attempt}: null-confidence cells account for the entire analytics population`,
    );
  }
});

// The filter echo consistently reflects a confidence=null request in the narrow wire type (literal|null).
test("confidence=null cross-analysis echoes confidence as null (narrow wire type preserved)", async () => {
  const body = await fetchCrossAnalysisNullConfidence();
  assert.strictEqual(
    body.filter.confidence,
    null,
    "echo collapses the IS-NULL filter to null (no 'unset'/sentinel leakage into the narrow echo type)",
  );
});
