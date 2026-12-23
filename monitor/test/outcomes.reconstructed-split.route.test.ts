// Regression tests for the /cross-analysis reconstructed-row KPI split.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/outcomes.reconstructed-split.route.test.ts
//
// Pinned invariants:
//   (a) by_result rows carry reconstructed_count — a row counts as reconstructed
//       when downgrade_origin='synthesized' OR attribution_source IN
//       (completion-synthesized, budget-truncation, structuredoutput-derived);
//       each OR arm qualifies alone.
//   (b) `count` keeps its original ALL-rows semantics (additive shape change) —
//       0 <= reconstructed_count <= count; writer-emitted = count - reconstructed_count.
//   (c) /search response shape is UNCHANGED — no reconstructed_count leaks onto
//       search rows (the split is /cross-analysis-only per contract).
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
const SUITE_MARKER = `reconstructed-split-test-${randomUUID()}`;
let app: FastifyInstance;

// Seed design — verifies each arm of the discriminator independently:
//   done_with_concerns × 4: writer 2 (hook-input, downgrade_origin NULL)
//     + reconstructed 2 (fully synthesized rows: downgrade_origin+attribution together / budget-truncation arm alone)
//   done × 4: writer 1 (hook-input) + reconstructed 3
//     (downgrade_origin arm alone, attribution NULL
//      / schema-mode real-world shape: both structuredoutput-derived + synthesized fields
//      / structuredoutput-derived attribution arm alone — fold kept even with origin NULL)
interface SeedRow {
  result: "done" | "done_with_concerns";
  attribution_source: string | null;
  downgrade_origin: string | null;
}

const SEED_ROWS: readonly SeedRow[] = [
  { result: "done_with_concerns", attribution_source: "hook-input", downgrade_origin: null },
  { result: "done_with_concerns", attribution_source: "hook-input", downgrade_origin: null },
  {
    result: "done_with_concerns",
    attribution_source: "completion-synthesized",
    downgrade_origin: "synthesized",
  },
  { result: "done_with_concerns", attribution_source: "budget-truncation", downgrade_origin: null },
  { result: "done", attribution_source: "hook-input", downgrade_origin: null },
  { result: "done", attribution_source: null, downgrade_origin: "synthesized" },
  {
    result: "done",
    attribution_source: "structuredoutput-derived",
    downgrade_origin: "synthesized",
  },
  { result: "done", attribution_source: "structuredoutput-derived", downgrade_origin: null },
] as const;

const DWC_TOTAL = 4;
const DWC_RECONSTRUCTED = 2;
const DONE_TOTAL = 4;
const DONE_RECONSTRUCTED = 3;

before(async () => {
  app = Fastify({ logger: false });
  await registerOutcomesRoutes(app);
  await app.ready();
  await seedRows();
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
    console.error("[reconstructed-split-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
});

async function seedRows(): Promise<void> {
  const prisma = getPrisma();
  for (let i = 0; i < SEED_ROWS.length; i++) {
    const row = SEED_ROWS[i];
    if (row === undefined) continue;
    const cid = `${SUITE_MARKER}-${i}`;
    const minutesAgo = i + 1; // 1..6 minutes ago — window-independent (queried with days=all).
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary,
         attribution_source, downgrade_origin, cid)
      VALUES
        (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
         ${`reconstructed-split-agent-${i}`},
         'feature'::core."TaskType",
         ${row.result}::core."OutcomeResult",
         ${`reconstructed-split seed ${row.result} ${SUITE_MARKER}`},
         ${row.attribution_source},
         ${row.downgrade_origin}::core."DowngradeOrigin",
         ${cid})
    `;
  }
}

// include_all=1 — queries synthetic non-registry seed agents (reconstructed-split-agent-*) outside the O2
// registry gate (forensic view). Orthogonal to this suite's concern (the by_result breakdown).
async function fetchCrossAnalysisSeed(): Promise<OutcomeCrossAnalysisResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/cross-analysis must be 200");
  return res.json() as OutcomeCrossAnalysisResponse;
}

// (a) Discriminator — each of the two OR arms alone yields a reconstructed verdict.

test("/cross-analysis by_result splits reconstructed rows per discriminator (both OR arms)", async () => {
  const body = await fetchCrossAnalysisSeed();
  const byResult = new Map(body.by_result.map((r) => [r.result, r]));

  const dwc = byResult.get("done_with_concerns");
  assert.ok(dwc, "done_with_concerns bucket present");
  assert.strictEqual(dwc.count, DWC_TOTAL, "count keeps ALL-rows semantics (writer + reconstructed)");
  // 1 fully synthesized row (both fields) + 1 budget-truncation arm alone = 2 (per-row count, no double counting).
  assert.strictEqual(
    dwc.reconstructed_count,
    DWC_RECONSTRUCTED,
    "reconstructed = synthesized row + budget-truncation-only row (attribution arm alone qualifies)",
  );

  const done = byResult.get("done");
  assert.ok(done, "done bucket present");
  assert.strictEqual(done.count, DONE_TOTAL);
  // 1 downgrade arm alone + 1 schema-mode real-world shape (both fields)
  // + 1 structuredoutput-derived attribution arm alone = 3 (per row, no double counting).
  assert.strictEqual(
    done.reconstructed_count,
    DONE_RECONSTRUCTED,
    "downgrade-origin-only + full schema-mode row + structuredoutput-derived-only rows each fold to reconstructed",
  );
});

// (b) Invariant — 0 <= reconstructed_count <= count on every row (writer derivation safe).

test("/cross-analysis by_result rows all carry 0 <= reconstructed_count <= count", async () => {
  const body = await fetchCrossAnalysisSeed();
  assert.ok(body.by_result.length >= 2, "seed produces at least the 2 result buckets");
  for (const row of body.by_result) {
    assert.strictEqual(
      typeof row.reconstructed_count,
      "number",
      `${row.result}: reconstructed_count is a number on every row`,
    );
    assert.ok(row.reconstructed_count >= 0, `${row.result}: reconstructed_count >= 0`);
    assert.ok(
      row.reconstructed_count <= row.count,
      `${row.result}: reconstructed_count <= count (writer = count - reconstructed stays >= 0)`,
    );
  }
});

// (c) /search response shape unchanged — the split is a /cross-analysis-only contract.

test("/search response shape unchanged — rows carry no reconstructed_count", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/search?days=all&limit=200&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/search must be 200");
  const body = res.json() as OutcomeSearchResponse;

  assert.deepStrictEqual(
    Object.keys(body).sort(),
    ["fetched_at", "filter", "rows", "total"],
    "top-level /search envelope keys unchanged",
  );
  assert.strictEqual(body.total, SEED_ROWS.length, "all seed rows visible in /search");
  for (const row of body.rows) {
    assert.ok(
      !("reconstructed_count" in row),
      "search rows must NOT grow a reconstructed_count field",
    );
    // Existing fields kept — the contract exposing raw attribution_source verbatim.
    assert.ok("attribution_source" in row, "search rows keep attribution_source");
    assert.ok("downgrade_origin" in row, "search rows keep downgrade_origin");
  }
});
