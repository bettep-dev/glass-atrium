// Regression tests for the outcomes API grader-metrics root-fix.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/outcomes.grader-metrics.route.test.ts
//
// Two pinned invariants:
//   (a) 9-type allowlist — the 4 new non-code types (review/diagnosis/doc/cleanup) survive the /search defensive flatMap guard, not silently dropped.
//   (b) /cross-analysis excludes legacy NULL grader_verdict rows from ratio denominators (graded_total), reporting them as `not_measured` → legacy rows can't contaminate the pass/fail metric.
//
// DB: real Postgres — seed summary carries SUITE_MARKER → ?q-scoped queries, cleanup by cid LIKE.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import type {
  OutcomeCrossAnalysisResponse,
  OutcomeSearchResponse,
} from "../src/server/types/outcomes.js";

// SUITE_MARKER — inserted into both summary (filter key) + cid (cleanup key)
const SUITE_MARKER = `grader-metrics-test-${randomUUID()}`;
let app: FastifyInstance;

// 9-type canonical set (SoT: rules/core-outcome-record.md). The last 4 are the core of this
// extension — the guard must not drop them.
const NINE_TASK_TYPES = [
  "bug-fix",
  "feature",
  "refactor",
  "research",
  "plan",
  "review",
  "diagnosis",
  "doc",
  "cleanup",
] as const;

const NEW_TASK_TYPES = ["review", "diagnosis", "doc", "cleanup"] as const;

before(async () => {
  app = Fastify({ logger: false });
  await registerOutcomesRoutes(app);
  await app.ready();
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
    console.error("[grader-metrics-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
});

// Loads 9 rows — 1 row per each of the 9 task_types, summary marked with SUITE_MARKER → ?q-scoped queries.
// grader_verdict: first 3 rows verified_pass/unverified/verified_fail · the other 6 rows NULL (simulating legacy un-graded).
// record_ts/agent/cid distinct → no dedup collision.
// seed set = graded 3 (1 each) + not_measured 6 (NULL, excluded from the ratio denominator).
const GRADED_SEED_TOTAL = 3;
const NOT_MEASURED_SEED_TOTAL = 6;

async function seedNineTaskTypes(): Promise<void> {
  const prisma = getPrisma();
  // Only the first 3 rows get a grader_verdict — the rest are NULL.
  const verdicts: ReadonlyArray<string | null> = [
    "verified_pass",
    "unverified",
    "verified_fail",
    null,
    null,
    null,
    null,
    null,
    null,
  ];
  for (let i = 0; i < NINE_TASK_TYPES.length; i++) {
    const taskType = NINE_TASK_TYPES[i];
    if (taskType === undefined) continue;
    const verdict = verdicts[i] ?? null;
    const cid = `${SUITE_MARKER}-${i}`;
    const minutesAgo = i + 1; // 1..9 minutes ago — window-independent (days unspecified → 'all').
    if (verdict === null) {
      await prisma.$executeRaw`
        INSERT INTO core.outcomes
          (record_ts, agent, task_type, result, summary, cid)
        VALUES
          (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
           ${`grader-metrics-agent-${i}`},
           ${taskType}::core."TaskType",
           'done'::core."OutcomeResult",
           ${`grader-metrics seed ${taskType} ${SUITE_MARKER}`},
           ${cid})
      `;
    } else {
      await prisma.$executeRaw`
        INSERT INTO core.outcomes
          (record_ts, agent, task_type, result, summary, grader_verdict, cid)
        VALUES
          (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
           ${`grader-metrics-agent-${i}`},
           ${taskType}::core."TaskType",
           'done'::core."OutcomeResult",
           ${`grader-metrics seed ${taskType} ${SUITE_MARKER}`},
           ${verdict}::core."GraderVerdict",
           ${cid})
      `;
    }
  }
}

// Helper querying only the seed set via ?q=SUITE_MARKER after seeding. include_all=1 lifts the O2 registry
// gate — this suite's seed agents have synthetic non-registry names (grader-metrics-agent-*),
// so the default (registry-scoped) /search hides them all. This test's concerns (flatMap guard /
// grader columns / poisoned_window field) are orthogonal to the registry gate, so the forensic view is the right answer.
async function fetchSearchSeed(): Promise<OutcomeSearchResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/search?days=all&limit=200&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/search must be 200");
  return res.json() as OutcomeSearchResponse;
}

// include_all=1 lifts the O2 registry-membership gate (default-scoped since the
// FIX-RB1 sibling change) — this suite's seed agents (grader-metrics-agent-*)
// are synthetic non-registry names, and this suite's concern (grader_verdict
// breakdown / task_type crosstab) is orthogonal to registry membership.
async function fetchCrossAnalysisSeed(): Promise<OutcomeCrossAnalysisResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/cross-analysis must be 200");
  return res.json() as OutcomeCrossAnalysisResponse;
}

// (a) 9-type allowlist — the 4 NEW types pass the /search defensive guard.

test("all 9 task_types (esp. review/diagnosis/doc/cleanup) survive the /search allowlist guard", async () => {
  await seedNineTaskTypes();
  const body = await fetchSearchSeed();

  // The seed set is exactly 9 rows — if the guard dropped even one type, fewer than 9.
  assert.strictEqual(
    body.total,
    NINE_TASK_TYPES.length,
    `seed set total must be ${NINE_TASK_TYPES.length} (no task_type dropped by the guard)`,
  );

  const returnedTypes = new Set(body.rows.map((r) => r.task_type));
  for (const tt of NINE_TASK_TYPES) {
    assert.ok(returnedTypes.has(tt), `task_type '${tt}' must appear in /search rows (not dropped)`);
  }
  // Regression core: explicitly confirm the 4 new types passed exactly.
  for (const tt of NEW_TASK_TYPES) {
    assert.ok(
      returnedTypes.has(tt),
      `NEW task_type '${tt}' must NOT be dropped by the defensive flatMap guard`,
    );
  }
});

// (a') task_type=<new type> filter param accepted (parseFilters allowlist).

test("task_type filter param accepts each of the 4 new types → 200", async () => {
  for (const tt of NEW_TASK_TYPES) {
    const res = await app.inject({
      method: "GET",
      url: `/api/outcomes/search?days=all&limit=1&task_type=${encodeURIComponent(tt)}`,
    });
    assert.strictEqual(res.statusCode, 200, `task_type=${tt} must be 200 (not 400 invalid_param)`);
  }
});

// (a'') new columns are SELECTed + returned + typed on /search rows.

test("/search rows carry grader_verdict + downgrade_origin (graded row has the verdict, legacy row NULL)", async () => {
  const body = await fetchSearchSeed();
  // Every row has both keys — type + SELECT check
  for (const row of body.rows) {
    assert.ok("grader_verdict" in row, "row must carry grader_verdict key");
    assert.ok("downgrade_origin" in row, "row must carry downgrade_origin key");
  }
  // Whether the seed row given verified_pass comes back with exactly that value.
  const graded = body.rows.filter((r) => r.grader_verdict !== null);
  assert.strictEqual(graded.length, GRADED_SEED_TOTAL, "exactly 3 seed rows are graded");
  const verdicts = new Set(graded.map((r) => r.grader_verdict));
  assert.ok(verdicts.has("verified_pass"), "verified_pass seed row returned");
  assert.ok(verdicts.has("unverified"), "unverified seed row returned");
  assert.ok(verdicts.has("verified_fail"), "verified_fail seed row returned");
});

// (b) artifact-vs-quality breakdown — NULL grader_verdict EXCLUDED from ratios.

test("/cross-analysis grader_breakdown excludes NULL rows from graded_total + ratio denominators", async () => {
  const body = await fetchCrossAnalysisSeed();
  const b = body.grader_breakdown;

  // seed set: graded 3 (1 each) + not_measured 6 (NULL).
  assert.strictEqual(b.verified_pass, 1, "verified_pass count");
  assert.strictEqual(b.unverified, 1, "unverified count");
  assert.strictEqual(b.verified_fail, 1, "verified_fail count");
  assert.strictEqual(
    b.not_measured,
    NOT_MEASURED_SEED_TOTAL,
    "legacy NULL rows reported as not_measured (not folded into fail)",
  );

  // Core invariant — graded_total excludes NULL → 3, NOT 9
  assert.strictEqual(
    b.graded_total,
    GRADED_SEED_TOTAL,
    "graded_total excludes NULL grader_verdict rows (3, not 9)",
  );

  // ratio denominator = graded_total (3) — had not_measured (6) mixed into the denominator, 1/3 ≠ the value.
  assert.ok(b.verified_pass_rate !== null, "verified_pass_rate defined (graded_total > 0)");
  assert.strictEqual(
    b.verified_pass_rate,
    Math.round((1 / GRADED_SEED_TOTAL) * 1_000_000) / 1_000_000,
    "verified_pass_rate = 1/3 (denominator is graded_total, NOT graded_total + not_measured)",
  );
  assert.strictEqual(
    b.verified_fail_rate,
    Math.round((1 / GRADED_SEED_TOTAL) * 1_000_000) / 1_000_000,
    "verified_fail_rate = 1/3 (NULL rows NOT in the fail-rate denominator)",
  );

  // Sum of the 3 rates ≈ 1.0 (consistent graded_total denominator) · the 6-dp rounding of 1/3 (0.333333)
  // accumulated 3 times → 0.999999 · rounding noise tolerance slightly larger than 3 × 0.5e-6 = 1.5e-6
  const rateSum =
    (b.verified_pass_rate ?? 0) + (b.unverified_rate ?? 0) + (b.verified_fail_rate ?? 0);
  assert.ok(Math.abs(rateSum - 1) < 5e-6, "the 3 graded rates sum to ~1.0 over graded_total");
});

// (b') ratio is null when graded_total is 0 — un-graded-only filtered set.

test("/cross-analysis grader_breakdown rates are null when no graded rows match", async () => {
  // Narrowed to task_type=doc but scoped to the seed by q → the 1 doc seed row has a NULL grader_verdict.
  // include_all=1 — synthetic non-registry seed agent, orthogonal to the O2 gate.
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&task_type=doc&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as OutcomeCrossAnalysisResponse;
  const b = body.grader_breakdown;
  assert.strictEqual(b.graded_total, 0, "doc seed row is un-graded → graded_total 0");
  assert.strictEqual(b.not_measured, 1, "the un-graded doc seed row is counted as not_measured");
  assert.strictEqual(b.verified_pass_rate, null, "rate is null (undefined) when graded_total is 0");
  assert.strictEqual(b.verified_fail_rate, null, "fail rate null when graded_total is 0");
});

// (c) poisoned_window — exposed on /search rows + excluded from /cross-analysis aggregates (F11).

test("/search rows carry poisoned_window; /cross-analysis excludes poisoned rows from aggregates", async () => {
  // Adds 1 poisoned seed row — SUITE_MARKER in summary → joins the same ?q set.
  const prisma = getPrisma();
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, poisoned_window, cid)
    VALUES
      (NOW() - INTERVAL '30 seconds', 'grader-metrics-agent-poisoned',
       'bug-fix'::core."TaskType", 'done'::core."OutcomeResult",
       ${`grader-metrics seed poisoned ${SUITE_MARKER}`}, TRUE,
       ${`${SUITE_MARKER}-poisoned`})
  `;

  // /search — poisoned rows are visible too (row badge source); the boolean field exists on every row. include_all=1
  // lifts the O2 gate — keeps synthetic non-registry seed agents in the forensic view (same as the helper above).
  const searchRes = await app.inject({
    method: "GET",
    url: `/api/outcomes/search?days=all&limit=200&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(searchRes.statusCode, 200);
  const searchBody = searchRes.json() as OutcomeSearchResponse;
  for (const row of searchBody.rows) {
    assert.ok(typeof row.poisoned_window === "boolean", "poisoned_window is boolean on every row");
  }
  const poisonedRows = searchBody.rows.filter((r) => r.poisoned_window);
  assert.strictEqual(poisonedRows.length, 1, "poisoned seed row visible in /search");

  // /cross-analysis — total excludes poisoned: 9, excluded_poisoned_count is 1.
  // include_all=1 — synthetic non-registry seed agents, orthogonal to the O2 gate.
  const crossRes = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(crossRes.statusCode, 200);
  const crossBody = crossRes.json() as OutcomeCrossAnalysisResponse;
  assert.strictEqual(crossBody.total, 9, "aggregate population excludes the poisoned row");
  assert.strictEqual(crossBody.excluded_poisoned_count, 1, "exclusion disclosed for the chip");
  // The by_result sum also matches the poisoned-excluded population — checks the same predicate in the pre-aggregation query.
  const byResultSum = crossBody.by_result.reduce((acc, r) => acc + r.count, 0);
  assert.strictEqual(byResultSum, 9, "by_result aggregates run on the excluded population");
});

// (d) task_type × grader_verdict crosstab — supports the 'measurement distribution' 9-type render (F16).
// Runs after test (c) — verifies crosstab exclusion together while a poisoned bug-fix row exists.

test("/cross-analysis task_type_grader_breakdown: fixed 9 rows + verdict mapping + poisoned excluded", async () => {
  const body = await fetchCrossAnalysisSeed();
  const rows = body.task_type_grader_breakdown;

  // Always exactly 9 rows, in fixed TASK_TYPES order — empty types exist too via zero-fill.
  assert.strictEqual(rows.length, NINE_TASK_TYPES.length, "always exactly 9 rows");
  assert.deepStrictEqual(
    rows.map((r) => r.task_type),
    [...NINE_TASK_TYPES],
    "rows follow the canonical TASK_TYPES order",
  );

  // seed mapping: bug-fix→verified_pass · feature→unverified · refactor→verified_fail · the other 6 NULL→not_measured.
  const byType = new Map(rows.map((r) => [r.task_type, r]));
  assert.strictEqual(byType.get("bug-fix")?.verified_pass, 1, "bug-fix verified_pass seed");
  assert.strictEqual(byType.get("feature")?.unverified, 1, "feature unverified seed");
  assert.strictEqual(byType.get("refactor")?.verified_fail, 1, "refactor verified_fail seed");
  for (const tt of ["research", "plan", "review", "diagnosis", "doc", "cleanup"] as const) {
    assert.strictEqual(byType.get(tt)?.not_measured, 1, `${tt}: NULL verdict → not_measured`);
  }

  // The poisoned bug-fix row (test (c) seed) is excluded from the crosstab too — total 1, NOT 2.
  assert.strictEqual(byType.get("bug-fix")?.total, 1, "poisoned row excluded from the crosstab");

  // Sum invariant: Σ row.total === response total (poisoned-excluded population).
  const rowTotalSum = rows.reduce((acc, r) => acc + r.total, 0);
  assert.strictEqual(rowTotalSum, body.total, "crosstab row totals sum to the aggregate population");

  // by_design_unverified — true only for the 4 non-code types (server-declared; FE hard-coding forbidden by contract).
  const byDesignSet = new Set<string>(NEW_TASK_TYPES);
  for (const r of rows) {
    assert.strictEqual(
      r.by_design_unverified,
      byDesignSet.has(r.task_type),
      `${r.task_type}: by_design_unverified flags exactly the 4 non-code types`,
    );
  }
});
