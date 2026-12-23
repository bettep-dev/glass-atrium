// Regression tests for the /cross-analysis synthesized-row exclusion from the
// quality signal (DWC-share numerator + denominator).
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/outcomes.synthesized-quality-exclusion.route.test.ts
//
// Pinned invariants:
//   (a) `reconstructed_total` — the response-level denominator subtrahend — is exactly
//       the population named by downgrade_origin='synthesized'; the writer-emitted
//       denominator is total - reconstructed_total.
//   (b) by_result rows carry `writer_open_count` — writer-emitted AND unclosed — so a
//       result bucket whose whole population is synthesized contributes nothing to the
//       quality numerator.
//   (c) The structuredoutput-derived exception (result='done', origin='synthesized')
//       needs no special case: one predicate covers both synthesis channels.
//   (d) by_agent_top_10 rows carry the same `writer_open_count` under the same predicate, so
//       the per-agent attention count never counts a synthesized or closed row.
//
// Expectations are derived from SEED_ROWS on both sides — no maintained literal counts.
//
// DB: real Postgres — seed summary carries SUITE_MARKER → ?q-scoped queries, cleanup by cid LIKE.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { resetAgentRegistryCache } from "../src/server/agents/registry.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import type { OutcomeCrossAnalysisResponse } from "../src/server/types/outcomes.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const SYNTHESIZED_QUALITY_REGISTRY_DIR_PREFIX = "synthesized-quality-registry-";

const SUITE_MARKER = `synthesized-quality-test-${randomUUID()}`;
const SYNTHESIZED_ORIGIN = "synthesized";
let app: FastifyInstance;

// Seed design — 3 synthesized channels + a writer control group. Every synthesized row carries downgrade_origin
// to reproduce exactly the premise buildReconstructedRowFilter() relies on:
// downgrade_origin='synthesized' and the synthesized channel set (attribution-sources.ts's
// RECONSTRUCTED_ATTRIBUTION_SOURCES) agree in both directions — i.e. the discriminator is locked to provenance,
// not attribution. Whether this premise still holds live is re-derived with two opposite-direction queries
// (not a count census — confirming absence, 0 rows on both sides):
//   (i)  attribution_source ∈ channel set AND downgrade_origin IS DISTINCT FROM 'synthesized'
//   (ii) downgrade_origin = 'synthesized' AND attribution_source NOT IN channel set
// (i) at 0 → provenance is a necessary condition, (ii) at 0 → a sufficient condition. If either side yields rows,
// the two OR arms of buildReconstructedRowFilter() have diverged and this seed's premise breaks.
//   done_with_concerns: writer + synthesized (completion-synthesized)
//   done              : writer + synthesized (structuredoutput-derived — the documented exception)
//   blocked           : synthesized only (no writer control) — the result picked by track-outcome.sh's
//                       rate-limit/timeout/quota keyword branch
interface SeedRow {
  result: "done" | "done_with_concerns" | "blocked";
  attribution_source: string;
  downgrade_origin: string | null;
}

const SEED_ROWS: readonly SeedRow[] = [
  { result: "done_with_concerns", attribution_source: "hook-input", downgrade_origin: null },
  {
    result: "done_with_concerns",
    attribution_source: "completion-synthesized",
    downgrade_origin: SYNTHESIZED_ORIGIN,
  },
  { result: "done", attribution_source: "hook-input", downgrade_origin: null },
  {
    result: "done",
    attribution_source: "structuredoutput-derived",
    downgrade_origin: SYNTHESIZED_ORIGIN,
  },
  {
    result: "blocked",
    attribution_source: "completion-synthesized",
    downgrade_origin: SYNTHESIZED_ORIGIN,
  },
] as const;

// Seed index ↔ agent name — one row per agent, so a by_agent row maps back to its seed.
function getSeedAgent(index: number): string {
  return `synthesized-quality-agent-${index}`;
}

function writerSeeds(): readonly SeedRow[] {
  return SEED_ROWS.filter((row) => row.downgrade_origin !== SYNTHESIZED_ORIGIN);
}

// Hermetic registry — by_agent_top_10 stays registry-scoped even under include_all,
// so the seed agents reach that dimension only by being canonical members here.
function buildRegistryFixture(): unknown {
  const agents: Record<string, unknown> = {};
  for (const agent of SEED_ROWS.map((_row, index) => getSeedAgent(index))) {
    agents[agent] = { domains: ["test"], phase: "implementation", dual_phase: false };
  }
  return { $schema: "agent-registry", version: "1.1", agents };
}

let registryRoot: string;

async function setRegistryFixture(): Promise<void> {
  registryRoot = await mkdtemp(join(tmpdir(), SYNTHESIZED_QUALITY_REGISTRY_DIR_PREFIX));
  const registryPath = join(registryRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(buildRegistryFixture()), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();
}

async function clearRegistryFixture(): Promise<void> {
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(registryRoot, SYNTHESIZED_QUALITY_REGISTRY_DIR_PREFIX);
}

before(async () => {
  await setRegistryFixture();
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
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM core.outcomes WHERE cid LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    console.error("[synthesized-quality-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  await clearRegistryFixture();
});

async function seedRows(): Promise<void> {
  const prisma = getPrisma();
  for (let i = 0; i < SEED_ROWS.length; i++) {
    const row = SEED_ROWS[i];
    if (row === undefined) continue;
    const minutesAgo = i + 1; // window-independent (queried with days=all).
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary,
         attribution_source, downgrade_origin, cid)
      VALUES
        (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
         ${getSeedAgent(i)},
         'feature'::core."TaskType",
         ${row.result}::core."OutcomeResult",
         ${`synthesized-quality seed ${row.result} ${SUITE_MARKER}`},
         ${row.attribution_source},
         ${row.downgrade_origin}::core."DowngradeOrigin",
         ${`${SUITE_MARKER}-${i}`})
    `;
  }
}

// include_all=1 — queries synthetic non-registry seed agents in the forensic view (orthogonal to the registry gate).
async function fetchCrossAnalysisSeed(): Promise<OutcomeCrossAnalysisResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/cross-analysis must be 200");
  return res.json() as OutcomeCrossAnalysisResponse;
}

// (a) Denominator — the excluded population is the 'synthesized' provenance itself.

test("/cross-analysis reconstructed_total names the synthesized provenance as the excluded population", async () => {
  const body = await fetchCrossAnalysisSeed();

  assert.strictEqual(
    body.reconstructed_total,
    body.downgrade_breakdown.synthesized,
    "the excluded population is exactly the rows whose downgrade_origin is 'synthesized'",
  );
  assert.strictEqual(
    body.total - body.reconstructed_total,
    writerSeeds().length,
    "writer-emitted denominator = total minus every synthesized row",
  );
});

// (b) Numerator — writer-originated unresolved counts per result bucket.

test("/cross-analysis by_result writer_open_count excludes synthesized rows from every bucket", async () => {
  const body = await fetchCrossAnalysisSeed();
  assert.ok(body.by_result.length > 0, "seed produces at least one result bucket");

  for (const row of body.by_result) {
    const writerRowsForResult = writerSeeds().filter((seed) => seed.result === row.result);
    assert.strictEqual(
      row.writer_open_count,
      writerRowsForResult.length,
      `${row.result}: numerator counts writer-emitted open rows only`,
    );
    assert.ok(
      row.writer_open_count <= row.count - row.reconstructed_count,
      `${row.result}: writer_open_count never exceeds the writer-emitted population`,
    );
  }
});

test("/cross-analysis a wholly synthesized result bucket contributes nothing to the numerator", async () => {
  const body = await fetchCrossAnalysisSeed();
  const byResult = new Map(body.by_result.map((row) => [row.result, row]));

  // The blocked seed is synthesized only — the real path where the rate-limit truncation branch picks a result other than DWC.
  const blocked = byResult.get("blocked");
  assert.ok(blocked, "blocked bucket present");
  assert.strictEqual(blocked.writer_open_count, 0, "no writer-emitted blocked row exists in the seed");
});

// (c) Documented exception — structuredoutput-derived (result=done) is excluded by the same discriminator too.

test("/cross-analysis excludes the structuredoutput-derived done row by the same predicate", async () => {
  const body = await fetchCrossAnalysisSeed();
  const done = body.by_result.find((row) => row.result === "done");
  assert.ok(done, "done bucket present");

  const syntheticDoneSeeds = SEED_ROWS.filter(
    (seed) => seed.result === "done" && seed.downgrade_origin === SYNTHESIZED_ORIGIN,
  );
  assert.ok(
    syntheticDoneSeeds.some((seed) => seed.attribution_source === "structuredoutput-derived"),
    "the seed carries the documented done-result synthesis exception",
  );
  assert.strictEqual(
    done.count - done.writer_open_count,
    syntheticDoneSeeds.length,
    "the schema-mode recovery row is excluded without a result-specific special case",
  );
});

// (d) Per-agent numerator — the same discriminator applies as is to per-agent rows.

test("/cross-analysis by_agent_top_10 writer_open_count applies the same exclusion per agent", async () => {
  const body = await fetchCrossAnalysisSeed();
  const seedByAgent = new Map(SEED_ROWS.map((row, i) => [getSeedAgent(i), row]));

  const matched = body.by_agent_top_10.filter((row) => seedByAgent.has(row.agent));
  assert.strictEqual(matched.length, SEED_ROWS.length, "every seed agent appears once");

  for (const row of matched) {
    const seed = seedByAgent.get(row.agent);
    assert.ok(seed, `${row.agent}: seed resolved`);
    const isOpenWriterCaveat =
      seed.downgrade_origin !== SYNTHESIZED_ORIGIN && seed.result === "done_with_concerns";
    assert.strictEqual(
      row.writer_open_count,
      isOpenWriterCaveat ? 1 : 0,
      `${row.agent}: only a writer-emitted unclosed caveat row counts`,
    );
    assert.ok(
      row.writer_open_count <= row.count - row.reconstructed_count,
      `${row.agent}: writer_open_count never exceeds the writer-emitted population`,
    );
  }
});
