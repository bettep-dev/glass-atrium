// Regression tests for GET /api/outcomes/attribution-daily (Outcome analysis ·
// AttributionHealthBlock backing endpoint).
//
// Runner: node:test (built-in) via tsx — MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/outcomes.attribution-daily.route.test.ts
//
// Why this suite exists: the route was committed (BE ae5c8d0) but the running
// monitor served a stale dist → the literal /attribution-daily fell through to
// the /:id parametric handler, 400ing with param='id'. This persistent test
// pins the route registration + the honest 4-category pivot so a future stale
// build or route-order regression is caught.
//
// Coverage:
//   (a) per-row sum invariant: healthy+attribution_loss+literal_omission+
//       synthesized === total for EVERY returned day point (universal property —
//       holds across all rows, not only seeded ones)
//   (b) NULL attribution_source rows excluded from totals (seed delta = 11, not 12)
//   (c) days allowlist gate {7,30,90} accept · out-of-set (45/abc/-7/7.5/91/0)
//       → 400 param='days' · empty → default-accept (200)
//   (d) categorize/pivot mapping: each canonical attribution_source value lands in
//       the correct category, verified via pre/post-seed window summary delta
//       (deterministic — concurrent rows cancel out in the delta)
//   (e) R2 honest attribution_loss: an UNBACKED subagent-stop-missing row
//       (no real core.agent_events SubagentStop near record_ts) is reclassified to
//       'synthesized' (phantom noise), while a BACKED one (real non-sentinel
//       SubagentStop agent_event within ±5min) counts as genuine 'attribution_loss'.
//   (k) window edges: both /attribution-daily and /channel-liveness count whole UTC days —
//       the first day from 00:00, and nothing of the day before it.
//
// Test infrastructure:
//   - DB: real Postgres (DATABASE_URL from .env) — SUITE_MARKER-based cleanup
//   - App: stripped Fastify (only the outcomes route registered) + app.inject() — no port binding
//   - Isolation: seed rows are marked with SUITE_MARKER in the cid column → delta measurement + cleanup. Backing
//     agent_events rows carry SUITE_MARKER in agent_id and are scrubbed the same way.
//   - Determinism: verified via pre/post-seed DELTA of the window summary → concurrent session rows cancel out as constants

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { resetAgentRegistryCache } from "../src/server/agents/registry.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { lockTableWrites, unlockTableWrites } from "./lib/table-write-lock.js";
import {
  buildDevScopeSummary,
  categorizeAttributionSource,
  pivotAttributionDaily,
} from "../src/server/outcomes/attribution-daily.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import { computeBucketTzToday, shiftIsoDay } from "../src/server/timezone.js";
import type {
  AttributionDailyResponse,
  ChannelLivenessResponse,
  OutcomesErrorBody,
} from "../src/server/types/outcomes.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const ATTR_DAILY_REGISTRY_DIR_PREFIX = "attr-daily-registry-";

// SUITE_MARKER — stamped into each seed row's cid column and used as the basis for cleanup + delta measurement.
const SUITE_MARKER = `attr-daily-test-${randomUUID()}`;
let app: FastifyInstance;

// CHECK-canonical attribution_source → expected category (mirror of the route's truth mapping,
// 1:1 with the route's categorizeAttributionSource()).
// The expected category of subagent-stop-missing depends on whether backing agent_events exist:
// this table is based on the default seed without backing → 'synthesized' (phantom noise)
// The genuine attribution_loss path is verified with a separate backing-event seed — test (e) below
type Category = "healthy" | "attribution_loss" | "literal_omission" | "synthesized";

const CANONICAL_SOURCE_CATEGORY: ReadonlyArray<readonly [string, Category]> = [
  ["hook-input", "healthy"],
  // unbacked → 'synthesized' (phantom). The genuine-loss path is verified with backing in (e).
  ["subagent-stop-missing", "synthesized"],
  ["truncated_completion", "literal_omission"],
  ["completion-missing", "literal_omission"],
  ["budget-truncation", "literal_omission"],
  ["completion-synthesized", "synthesized"],
  ["conversation-only", "synthesized"],
  ["cron-derived", "synthesized"],
  ["agent-id-missing", "synthesized"],
  // schema-mode recovery artifact — writer-unverified StructuredOutput emit.
  ["structuredoutput-derived", "synthesized"],
  // schema-mode WRITER recovery — a valid [COMPLETION] recovered from the SO input's
  // completion_block field (writer-emitted, NOT synthesized) → healthy.
  ["structuredoutput-completion", "healthy"],
];

// Expected per-category contribution of the 12-row seed (11 non-null one-each +
// 1 NULL excluded), with NO agent_events backing: healthy 2 (hook-input +
// structuredoutput-completion) · attribution_loss 0 (subagent-stop-missing has no
// backing → reclassified phantom/synthesized) · literal_omission 3 · synthesized 6 ·
// total_attributed delta 11 (NULL never counted).
const EXPECTED_SEED_DELTA: Readonly<Record<Category, number>> & { total: number } = {
  healthy: 2,
  attribution_loss: 0,
  literal_omission: 3,
  synthesized: 6,
  total: 11,
};

// Registry-membership scope was added to the route's outer query — this suite's
// seeded agent literals are synthetic (not real registered agents), so a
// hermetic AGENT_REGISTRY_PATH fixture registers every literal this file seeds
// as a canonical member; otherwise the real registry would exclude them all and
// collapse every delta in this suite to 0. Closed, enumerable set: the two
// index-templated batches (0..CANONICAL_SOURCE_CATEGORY.length-1) plus the
// fixed literals the other tests seed.
const TEMPLATED_AGENT_NAMES = Array.from(
  { length: CANONICAL_SOURCE_CATEGORY.length },
  (_, i) => `attr-daily-agent-${i}`,
).concat(
  Array.from({ length: CANONICAL_SOURCE_CATEGORY.length }, (_, i) => `attr-daily-b2-agent-${i}`),
);
const FIXTURE_AGENT_NAMES = [
  ...TEMPLATED_AGENT_NAMES,
  "attr-daily-agent-null",
  "attr-daily-b2-agent-null",
  "attr-daily-genuine-agent",
  "attr-daily-phantom-agent",
  "attr-daily-sentinel-agent",
  // literal_omission_breakdown route test (h) seed agents.
  "attr-daily-brk-agent-a",
  "attr-daily-brk-agent-b",
  // budget_truncation_by_agent route test (i) seed agents.
  "attr-daily-cut-agent-a",
  "attr-daily-cut-agent-b",
  // window-edge route test seed agent.
  "attr-daily-edge-agent",
  // dev_scope route test (j) — a DEV-prefixed agent (in the subset) + a non-DEV
  // agent (registered so it counts in the all-agent total, excluded from dev_scope).
  "glass-atrium-dev-attrtest",
  "attr-daily-devscope-nondev",
];
const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: Object.fromEntries(
    FIXTURE_AGENT_NAMES.map((name) => [
      name,
      { domains: ["test"], phase: "implementation", dual_phase: false },
    ]),
  ),
};

let tmpRoot: string;

before(async () => {
  // Held for the whole run: this suite seeds every canonical attribution_source a few
  // hours back, which is a fresh row on the channels /channel-liveness reads as silent.
  await lockTableWrites("outcomes");
  tmpRoot = await mkdtemp(join(tmpdir(), ATTR_DAILY_REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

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
  // DB scrub — removes only seed rows · keeps concurrent session rows. outcomes are marked via cid, backing
  // agent_events via agent_id with SUITE_MARKER → both cleaned up.
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM core.outcomes WHERE cid LIKE ${`%${SUITE_MARKER}%`}
    `;
    await prisma.$executeRaw`
      DELETE FROM core.agent_events WHERE agent_id LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    // surface, never throw — must also attempt disconnect.
    console.error("[attr-daily-test cleanup] DB scrub failed:", error);
  }
  await unlockTableWrites("outcomes");
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, ATTR_DAILY_REGISTRY_DIR_PREFIX);
});

// Window summary fetch helper — reads the endpoint's 7-day window summary for delta measurement.
async function fetchWindowSummary(): Promise<AttributionDailyResponse> {
  const res = await app.inject({
    method: "GET",
    url: "/api/outcomes/attribution-daily?days=7",
  });
  assert.strictEqual(res.statusCode, 200, "attribution-daily?days=7 must be 200");
  return res.json() as AttributionDailyResponse;
}

// Loads the first seed batch. record_ts is inside the 7-day window + not in the future (just before NOW) + distinct per row
// (avoids outcomes_dedup UNIQUE(record_ts, agent, task_type) collisions — agent differs per row too).
// 11 canonical (for category checks) + 1 NULL (for exclusion checks). cid = SUITE_MARKER mark.
async function seedFirstBatch(): Promise<void> {
  const prisma = getPrisma();
  // One row per canonical source — record_ts staggered (NOW - (idx+2) hours) to place them
  // stably inside the window (7 days) + avoid dedup collisions.
  for (let i = 0; i < CANONICAL_SOURCE_CATEGORY.length; i++) {
    const entry = CANONICAL_SOURCE_CATEGORY[i];
    if (entry === undefined) continue;
    const [source] = entry;
    const cid = `${SUITE_MARKER}-canon-${i}`;
    const hoursAgo = i + 2; // 2..12 hours ago — all inside the 7-day window.
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, attribution_source, cid)
      VALUES
        (NOW() - (${hoursAgo}::int * INTERVAL '1 hour'),
         ${`attr-daily-agent-${i}`},
         'feature'::core."TaskType",
         'done'::core."OutcomeResult",
         'attribution-daily regression seed',
         ${source},
         ${cid})
    `;
  }
  // NULL attribution_source row — must be excluded from total (not reflected in the delta).
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, attribution_source, cid)
    VALUES
      (NOW() - (1::int * INTERVAL '1 hour'),
       'attr-daily-agent-null',
       'feature'::core."TaskType",
       'done'::core."OutcomeResult",
       'attribution-daily regression seed (null source)',
       NULL,
       ${`${SUITE_MARKER}-null`})
  `;
}

// (c) days allowlist gate — accept {7,30,90} + default · reject out-of-set
test("days={7,30,90} accepted → 200 + days echoed", async () => {
  for (const days of [7, 30, 90] as const) {
    const res = await app.inject({
      method: "GET",
      url: `/api/outcomes/attribution-daily?days=${days}`,
    });
    assert.strictEqual(res.statusCode, 200, `days=${days} must be 200`);
    const body = res.json() as AttributionDailyResponse;
    assert.strictEqual(body.days, days, `response.days must echo ${days}`);
  }
});

test("days omitted (empty) → 200, defaults to 30", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/outcomes/attribution-daily",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as AttributionDailyResponse;
  assert.strictEqual(body.days, 30, "default window is 30 days");
});

test("days out-of-set (45/abc/-7/7.5/91/0) → 400 invalid_param param='days'", async () => {
  for (const bad of ["45", "abc", "-7", "7.5", "91", "0"]) {
    const res = await app.inject({
      method: "GET",
      url: `/api/outcomes/attribution-daily?days=${encodeURIComponent(bad)}`,
    });
    assert.strictEqual(res.statusCode, 400, `days=${bad} must be 400`);
    const body = res.json() as OutcomesErrorBody;
    assert.strictEqual(body.error, "invalid_param", `days=${bad} error envelope`);
    assert.ok("param" in body && body.param === "days", `days=${bad} param='days'`);
  }
});

// (a) per-row sum invariant — universal property across ALL returned day points
test("every day point satisfies healthy+attribution_loss+literal_omission+synthesized === total", async () => {
  // Measured after seeding so an active day is guaranteed to exist (prevents an empty-series vacuous pass).
  await seedFirstBatch();
  const body = await fetchWindowSummary();
  assert.ok(body.days_series.length > 0, "seed guarantees at least one active day");
  for (const point of body.days_series) {
    const parts = point.healthy + point.attribution_loss + point.literal_omission + point.synthesized;
    assert.strictEqual(
      parts,
      point.total,
      `sum invariant violated on day ${point.day}: ${parts} !== ${point.total}`,
    );
  }
});

// (d) categorize/pivot mapping + (b) NULL exclusion — via pre/post-seed delta
test("seed delta: each canonical source → correct category · NULL excluded · total delta = 11", async () => {
  // pre-seed snapshot. Concurrent session rows exist identically in pre/post → cancel out in the delta.
  // (seedFirstBatch was already called by an earlier test — for idempotent measurement, instead of cleanup and re-measure,
  //  load 12 more rows and measure the increment · record_ts/agent/cid are distinct, so no dedup collision)
  const before = sumCategories(await fetchWindowSummary());

  // Second seed batch (another cid suffix round) — keeps the existing SUITE_MARKER but distinct rows.
  await seedSecondBatch();

  const after = sumCategories(await fetchWindowSummary());

  const delta: Record<Category, number> = {
    healthy: after.healthy - before.healthy,
    attribution_loss: after.attribution_loss - before.attribution_loss,
    literal_omission: after.literal_omission - before.literal_omission,
    synthesized: after.synthesized - before.synthesized,
  };
  const totalDelta = after.total_attributed - before.total_attributed;

  assert.strictEqual(
    delta.healthy,
    EXPECTED_SEED_DELTA.healthy,
    "healthy delta (hook-input + structuredoutput-completion)",
  );
  assert.strictEqual(
    delta.attribution_loss,
    EXPECTED_SEED_DELTA.attribution_loss,
    "attribution_loss delta (subagent-stop-missing)",
  );
  assert.strictEqual(
    delta.literal_omission,
    EXPECTED_SEED_DELTA.literal_omission,
    "literal_omission delta (truncated_completion + completion-missing + budget-truncation)",
  );
  assert.strictEqual(
    delta.synthesized,
    EXPECTED_SEED_DELTA.synthesized,
    "synthesized delta (completion-synthesized + conversation-only + cron-derived + agent-id-missing + structuredoutput-derived)",
  );
  // NULL rows aren't reflected in total_attributed → 12 rows loaded but the delta is 11.
  assert.strictEqual(totalDelta, EXPECTED_SEED_DELTA.total, "total_attributed delta = 11 (NULL excluded)");
});

// Helper extracting the window summary's 4 categories + total.
function sumCategories(body: AttributionDailyResponse): {
  healthy: number;
  attribution_loss: number;
  literal_omission: number;
  synthesized: number;
  total_attributed: number;
} {
  // window_summary exposes only rates (fractions) → category counts are reconstructed from the days_series sum.
  let healthy = 0;
  let attribution_loss = 0;
  let literal_omission = 0;
  let synthesized = 0;
  for (const p of body.days_series) {
    healthy += p.healthy;
    attribution_loss += p.attribution_loss;
    literal_omission += p.literal_omission;
    synthesized += p.synthesized;
  }
  return {
    healthy,
    attribution_loss,
    literal_omission,
    synthesized,
    total_attributed: body.window_summary.total_attributed,
  };
}

// Empty-band search for phantom-expected seeds — if a real SubagentStop exists within ±5 min of a subagent-stop-missing
// record_ts, the route promotes it to a genuine loss and the phantom expectation breaks
// (a fixed offset can collide with real past activity — an environment-coupled flake). agent_events is
// appended only at NOW → a past band empty at seed time stays empty afterwards. ±6 min probe
// (qualification ±5 min + headroom for inter-query clock drift) · the total Stop count (including
// sentinels) is a conservative superset of the non-sentinel-only qualification.
async function findUnbackedMinutesOffset(fromMinutes: number): Promise<number> {
  const prisma = getPrisma();
  // step 17 — adjacent probe bands (±6 min) don't overlap. Six days back is inside the 7-day window at any time of day.
  for (let offset = fromMinutes; offset + 6 < 6 * 24 * 60; offset += 17) {
    const lowerMinutes = offset + 6;
    const upperMinutes = offset - 6;
    const rows = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT COUNT(*)::bigint AS n
      FROM core.agent_events
      WHERE event_name = 'SubagentStop'
        AND event_ts BETWEEN NOW() - (${lowerMinutes}::int * INTERVAL '1 minute')
                         AND NOW() - (${upperMinutes}::int * INTERVAL '1 minute')
    `;
    if ((rows[0]?.n ?? 0n) === 0n) {
      return offset;
    }
  }
  throw new Error("no SubagentStop-free band in the last six days");
}

// Second seed batch — same composition as the first (11 canonical + 1 NULL) but record_ts/agent/cid
// all distinct, so no dedup collision. The delta measurement target.
async function seedSecondBatch(): Promise<void> {
  const prisma = getPrisma();
  for (let i = 0; i < CANONICAL_SOURCE_CATEGORY.length; i++) {
    const entry = CANONICAL_SOURCE_CATEGORY[i];
    if (entry === undefined) continue;
    const [source] = entry;
    const cid = `${SUITE_MARKER}-b2-canon-${i}`;
    // subagent-stop-missing is expected phantom (=synthesized) → an empty band is required. The other
    // sources are classified regardless of backing → keep a fixed offset (not overlapping the first batch's hour units).
    const minutesAgo =
      source === "subagent-stop-missing" ? await findUnbackedMinutesOffset(620) : i + 600;
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, attribution_source, cid)
      VALUES
        (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
         ${`attr-daily-b2-agent-${i}`},
         'feature'::core."TaskType",
         'done'::core."OutcomeResult",
         'attribution-daily regression seed b2',
         ${source},
         ${cid})
    `;
  }
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, attribution_source, cid)
    VALUES
      (NOW() - (599::int * INTERVAL '1 minute'),
       'attr-daily-b2-agent-null',
       'feature'::core."TaskType",
       'done'::core."OutcomeResult",
       'attribution-daily regression seed b2 (null source)',
       NULL,
       ${`${SUITE_MARKER}-b2-null`})
  `;
}

// (e) R2 honest attribution_loss — genuine (backed) vs phantom (unbacked) split
test("subagent-stop-missing: unbacked → synthesized, backed by real SubagentStop → attribution_loss", async () => {
  const before = sumCategories(await fetchWindowSummary());

  await seedGenuineAndPhantomLoss();

  const after = sumCategories(await fetchWindowSummary());

  // Only one row has a backing agent_event (genuine) → attribution_loss +1.
  assert.strictEqual(
    after.attribution_loss - before.attribution_loss,
    1,
    "only the BACKED subagent-stop-missing row counts as genuine attribution_loss",
  );
  // The unbacked subagent-stop-missing + sentinel-backed rows are phantom → synthesized +2.
  assert.strictEqual(
    after.synthesized - before.synthesized,
    2,
    "unbacked + sentinel-agent-backed subagent-stop-missing rows fold to synthesized",
  );
  // All 3 outcomes are non-NULL → total_attributed +3.
  assert.strictEqual(
    after.total_attributed - before.total_attributed,
    3,
    "3 non-null subagent-stop-missing outcomes counted in total",
  );
});

// 3 outcomes + 1 backing agent_event seed for genuine/phantom checks:
//   (1) backed: subagent-stop-missing + a real SubagentStop at the same time (±5min) (non-sentinel
//       agent_type) → genuine attribution_loss.
//   (2) unbacked: subagent-stop-missing, no matching agent_event → phantom → synthesized.
//   (3) sentinel-backed: subagent-stop-missing + SubagentStop(agent_type=
//       'subagent_stop_missing' sentinel) → not a real subagent → phantom → synthesized.
async function seedGenuineAndPhantomLoss(): Promise<void> {
  const prisma = getPrisma();

  // (1) genuine — outcome + a backing SubagentStop 1 minute earlier (non-sentinel agent_type).
  const genuineCid = `${SUITE_MARKER}-genuine`;
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, attribution_source, cid)
    VALUES
      (NOW() - (120::int * INTERVAL '1 minute'),
       'attr-daily-genuine-agent',
       'feature'::core."TaskType",
       'done'::core."OutcomeResult",
       'attribution-daily genuine loss seed',
       'subagent-stop-missing',
       ${genuineCid})
  `;
  // Inside the ±5min window (119 minutes before the outcome record_ts) · non-sentinel agent_type · SUITE_MARKER in
  // agent_id → cleanup mark. event_name='SubagentStop'.
  await prisma.$executeRaw`
    INSERT INTO core.agent_events (event_ts, event_name, agent_id, agent_type)
    VALUES
      (NOW() - (119::int * INTERVAL '1 minute'),
       'SubagentStop',
       ${`${SUITE_MARKER}-genuine-evt`},
       'dev-nestjs')
  `;

  // (2) unbacked — outcome only (no matching agent_event). Expected phantom → an empty band is required.
  const phantomMinutes = await findUnbackedMinutesOffset(200);
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, attribution_source, cid)
    VALUES
      (NOW() - (${phantomMinutes}::int * INTERVAL '1 minute'),
       'attr-daily-phantom-agent',
       'feature'::core."TaskType",
       'done'::core."OutcomeResult",
       'attribution-daily phantom loss seed',
       'subagent-stop-missing',
       ${`${SUITE_MARKER}-phantom`})
  `;

  // (3) sentinel-backed — outcome + SubagentStop but agent_type is the sentinel → not genuine.
  // Expected phantom → an empty band is required (+17 non-overlapping with the (2) band — its own sentinel event
  // doesn't enter (2)'s qualification band).
  const sentinelMinutes = await findUnbackedMinutesOffset(phantomMinutes + 17);
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, attribution_source, cid)
    VALUES
      (NOW() - (${sentinelMinutes}::int * INTERVAL '1 minute'),
       'attr-daily-sentinel-agent',
       'feature'::core."TaskType",
       'done'::core."OutcomeResult",
       'attribution-daily sentinel-backed loss seed',
       'subagent-stop-missing',
       ${`${SUITE_MARKER}-sentinel`})
  `;
  const sentinelEventMinutes = sentinelMinutes - 1;
  await prisma.$executeRaw`
    INSERT INTO core.agent_events (event_ts, event_name, agent_id, agent_type)
    VALUES
      (NOW() - (${sentinelEventMinutes}::int * INTERVAL '1 minute'),
       'SubagentStop',
       ${`${SUITE_MARKER}-sentinel-evt`},
       'subagent_stop_missing')
  `;
}

// (f) budget-truncation categorization — a subagent hard-killed at its tool_use budget
// ceiling is recorded as 'budget-truncation'; it MUST bucket into 'literal_omission'
// (a named cause of a truncated completion), NOT the generic 'synthesized'
// catch-all, so budget-kills stay distinguishable from ordinary
// completion-synthesized rows.
test("budget-truncation → literal_omission (not the synthesized catch-all)", () => {
  assert.strictEqual(
    categorizeAttributionSource("budget-truncation"),
    "literal_omission",
    "budget-truncation must be a distinguishable literal_omission, not synthesized",
  );
});

// Regression guard — the budget-truncation addition must not perturb the existing
// named-source mappings, and an unlisted value must still fold to the catch-all
// (sum-completeness preserved). subagent-stop-missing is omitted here: its category
// is query-qualified against agent_events backing (covered by the (e) route test).
test("existing named sources keep categories; unknown still → synthesized", () => {
  assert.strictEqual(categorizeAttributionSource("hook-input"), "healthy");
  assert.strictEqual(categorizeAttributionSource("truncated_completion"), "literal_omission");
  assert.strictEqual(categorizeAttributionSource("completion-missing"), "literal_omission");
  assert.strictEqual(categorizeAttributionSource("completion-synthesized"), "synthesized");
  assert.strictEqual(categorizeAttributionSource("conversation-only"), "synthesized");
  assert.strictEqual(categorizeAttributionSource("cron-derived"), "synthesized");
  assert.strictEqual(categorizeAttributionSource("agent-id-missing"), "synthesized");
  // schema-mode recovery artifact — explicit member, NOT catch-all-reliant.
  assert.strictEqual(categorizeAttributionSource("structuredoutput-derived"), "synthesized");
  assert.strictEqual(categorizeAttributionSource("some-future-unknown-source"), "synthesized");
});

// (g) literal_omission_breakdown split — pure-fn (pivot) level. A budget-truncation
// row increments ONLY the budget_truncation sub-count (never truncated_completion /
// completion_missing), and the three sub-counts SUM to the literal_omission total.
test("pivot breakdown: budget-truncation increments budget_truncation only; sub-counts sum to literal_omission", () => {
  const { totals, breakdown } = pivotAttributionDaily([
    { day: "2026-07-01", attribution_source: "budget-truncation", cnt: 3n },
    { day: "2026-07-01", attribution_source: "truncated_completion", cnt: 2n },
    { day: "2026-07-01", attribution_source: "completion-missing", cnt: 1n },
    { day: "2026-07-01", attribution_source: "hook-input", cnt: 5n },
  ]);
  assert.strictEqual(breakdown.budget_truncation, 3, "budget-truncation rows land in budget_truncation");
  assert.strictEqual(
    breakdown.truncated_completion,
    2,
    "truncated_completion sub-count unperturbed by budget-truncation",
  );
  assert.strictEqual(
    breakdown.completion_missing,
    1,
    "completion_missing sub-count unperturbed by budget-truncation",
  );
  const sum = breakdown.truncated_completion + breakdown.completion_missing + breakdown.budget_truncation;
  assert.strictEqual(sum, totals.literal_omission, "breakdown sub-counts sum to the literal_omission total");
  assert.strictEqual(totals.literal_omission, 6, "literal_omission = 3 + 2 + 1 (hook-input not counted)");
});

// literal_omission_breakdown route seed — 2 truncated_completion + 1
// completion-missing + 1 budget-truncation. distinct record_ts/agent/cid → no dedup
// collision; 30..33min ago → inside the 7-day window.
async function seedBreakdownRows(): Promise<void> {
  const prisma = getPrisma();
  const rows: ReadonlyArray<readonly [string, string]> = [
    ["attr-daily-brk-agent-a", "truncated_completion"],
    ["attr-daily-brk-agent-a", "truncated_completion"],
    ["attr-daily-brk-agent-b", "completion-missing"],
    ["attr-daily-brk-agent-b", "budget-truncation"],
  ];
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    if (entry === undefined) continue;
    const [agent, source] = entry;
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, attribution_source, cid)
      VALUES
        (NOW() - (${i + 30}::int * INTERVAL '1 minute'),
         ${agent},
         'feature'::core."TaskType",
         'done'::core."OutcomeResult",
         'attribution-daily breakdown seed',
         ${source},
         ${`${SUITE_MARKER}-brk-${i}`})
    `;
  }
}

// (h) route literal_omission_breakdown — window_summary carries the raw-literal
// split of the literal_omission category. Regression lock: the sub-count deltas
// SUM to the literal_omission category delta, so literal_omission_rate is
// unperturbed by the additive breakdown field. Delta-measured (concurrent rows cancel).
test("route literal_omission_breakdown sub-counts sum to the literal_omission delta (regression lock)", async () => {
  const before = await fetchWindowSummary();
  await seedBreakdownRows();
  const after = await fetchWindowSummary();

  const loDelta = sumCategories(after).literal_omission - sumCategories(before).literal_omission;

  const b = before.window_summary.literal_omission_breakdown;
  const a = after.window_summary.literal_omission_breakdown;
  const tcDelta = a.truncated_completion - b.truncated_completion;
  const cmDelta = a.completion_missing - b.completion_missing;
  const btDelta = a.budget_truncation - b.budget_truncation;

  assert.strictEqual(tcDelta, 2, "2 truncated_completion rows increment truncated_completion");
  assert.strictEqual(cmDelta, 1, "1 completion-missing row increments completion_missing");
  assert.strictEqual(btDelta, 1, "1 budget-truncation row increments budget_truncation");
  // Regression lock: the breakdown is a pure decomposition — the sub-count deltas
  // sum to the literal_omission category delta, so the existing total/rate is intact.
  assert.strictEqual(tcDelta + cmDelta + btDelta, loDelta, "breakdown deltas sum to the literal_omission delta");
  assert.strictEqual(loDelta, 4, "literal_omission increased by exactly the 4 seeded rows");
});

// (i) budget_truncation_by_agent — per-agent counts of the budget-truncation rows
// alone, busiest agent first. Agent a also carries a truncated_completion row: counting
// it would tie the two agents and put a first.
test("budget_truncation_by_agent counts each agent's budget-truncation rows only, busiest first", async () => {
  await seedBudgetTruncationRows();

  const { window_summary } = await fetchWindowSummary();

  const seeded = window_summary.budget_truncation_by_agent.filter((r) => r.agent.startsWith("attr-daily-cut-agent-"));
  assert.deepStrictEqual(seeded, [
    { agent: "attr-daily-cut-agent-b", count: 2 },
    { agent: "attr-daily-cut-agent-a", count: 1 },
  ]);
});

// budget_truncation_by_agent route seed — distinct record_ts/cid → no dedup collision;
// 50..53min ago → inside the window.
async function seedBudgetTruncationRows(): Promise<void> {
  const prisma = getPrisma();
  const rows: ReadonlyArray<readonly [string, string]> = [
    ["attr-daily-cut-agent-a", "budget-truncation"],
    ["attr-daily-cut-agent-a", "truncated_completion"],
    ["attr-daily-cut-agent-b", "budget-truncation"],
    ["attr-daily-cut-agent-b", "budget-truncation"],
  ];
  for (const [i, [agent, source]] of rows.entries()) {
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, attribution_source, cid)
      VALUES
        (NOW() - (${i + 50}::int * INTERVAL '1 minute'),
         ${agent},
         'feature'::core."TaskType",
         'done'::core."OutcomeResult",
         'attribution-daily by-agent seed',
         ${source},
         ${`${SUITE_MARKER}-cut-${i}`})
    `;
  }
}

// (j-pure) buildDevScopeSummary — exact rates over a known total, plus the
// empty-window null-rate contract. Fed off the exported pivot so the denominator
// matches the parent aggregation exactly.
test("buildDevScopeSummary: rates over the sum-complete total; budget-truncation feeds the truncation rate", () => {
  const { totals, breakdown } = pivotAttributionDaily([
    { day: "2026-07-01", attribution_source: "budget-truncation", cnt: 2n },
    { day: "2026-07-01", attribution_source: "completion-synthesized", cnt: 3n },
    { day: "2026-07-01", attribution_source: "hook-input", cnt: 5n },
  ]);
  const dev = buildDevScopeSummary(totals, breakdown);
  // total = 2 (literal_omission) + 3 (synthesized) + 5 (healthy) = 10.
  assert.strictEqual(dev.total_attributed, 10, "total is the sum-complete denominator");
  assert.strictEqual(dev.budget_truncation_count, 2, "budget-truncation feeds the count");
  assert.strictEqual(dev.budget_truncation_rate, 0.2, "budget_truncation_rate = 2/10");
  assert.strictEqual(dev.synthesized_rate, 0.3, "synthesized_rate = 3/10");
  assert.strictEqual(dev.literal_omission_rate, 0.2, "literal_omission_rate = 2/10");
});

test("buildDevScopeSummary: empty DEV window → zero count + null rates (never fabricated 0)", () => {
  const { totals, breakdown } = pivotAttributionDaily([]);
  const dev = buildDevScopeSummary(totals, breakdown);
  assert.strictEqual(dev.total_attributed, 0, "empty window total is 0");
  assert.strictEqual(dev.budget_truncation_count, 0, "no rows → 0 count");
  assert.strictEqual(dev.budget_truncation_rate, null, "0 denominator → null rate");
  assert.strictEqual(dev.synthesized_rate, null, "0 denominator → null rate");
  assert.strictEqual(dev.literal_omission_rate, null, "0 denominator → null rate");
});

// dev_scope route seed — 2 completion-synthesized + 1 budget-truncation row for a
// DEV-prefixed agent, and one of each for a non-DEV (but registered) agent.
// distinct record_ts/cid → no dedup collision; 44..48min ago → inside the window.
async function seedDevScopeRows(): Promise<void> {
  const prisma = getPrisma();
  const rows: ReadonlyArray<readonly [string, number, string]> = [
    ["glass-atrium-dev-attrtest", 44, "completion-synthesized"],
    ["glass-atrium-dev-attrtest", 45, "completion-synthesized"],
    ["attr-daily-devscope-nondev", 46, "completion-synthesized"],
    ["glass-atrium-dev-attrtest", 47, "budget-truncation"],
    ["attr-daily-devscope-nondev", 48, "budget-truncation"],
  ];
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    if (entry === undefined) continue;
    const [agent, minutesAgo, source] = entry;
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, attribution_source, cid)
      VALUES
        (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
         ${agent},
         'feature'::core."TaskType",
         'done'::core."OutcomeResult",
         'attribution-daily dev_scope seed',
         ${source},
         ${`${SUITE_MARKER}-dev-${i}`})
    `;
  }
}

// (j-route) dev_scope filter — the DEV-scoped subset counts ONLY registry DEV
// agents (glass-atrium-dev-* prefix). A non-DEV agent's row lands in the all-agent
// total but is EXCLUDED from dev_scope, so the two total deltas differ by exactly
// the non-DEV rows, and the cut-run count takes the DEV agent's alone.
// Delta-measured (concurrent rows cancel). Also asserts the dev_scope object shape is
// present + well-typed.
test("dev_scope excludes non-DEV agents: all-total delta - dev-total delta === non-DEV rows", async () => {
  const before = await fetchWindowSummary();
  const beforeAll = Number(before.window_summary.total_attributed);
  const beforeDev = Number(before.window_summary.dev_scope.total_attributed);

  await seedDevScopeRows();

  const after = await fetchWindowSummary();
  const afterAll = Number(after.window_summary.total_attributed);
  const afterDev = Number(after.window_summary.dev_scope.total_attributed);

  assert.strictEqual(afterAll - beforeAll, 5, "all-agent total counts all 5 seeded rows");
  assert.strictEqual(afterDev - beforeDev, 3, "dev_scope total counts only the 3 DEV-agent rows");
  assert.strictEqual(
    afterAll - beforeAll - (afterDev - beforeDev),
    2,
    "the 2 non-DEV rows are excluded from dev_scope",
  );
  assert.strictEqual(
    after.window_summary.dev_scope.budget_truncation_count -
      before.window_summary.dev_scope.budget_truncation_count,
    1,
    "dev_scope counts the DEV agent's cut run and not the non-DEV one",
  );

  // Shape lock — the 5 dev_scope fields are present + correctly typed.
  const dev = after.window_summary.dev_scope;
  assert.strictEqual(typeof dev.total_attributed, "number", "total_attributed is a number");
  assert.strictEqual(typeof dev.budget_truncation_count, "number", "budget_truncation_count is a number");
  for (const rateField of ["synthesized_rate", "literal_omission_rate", "budget_truncation_rate"] as const) {
    const value = dev[rateField];
    assert.ok(value === null || typeof value === "number", `${rateField} is number | null`);
  }
});

// (k) window edges — both reads bucket by UTC calendar day, so a cut at the current time of
// day would leave the oldest bucket holding only part of its day.
describe("a 7-day window is seven whole UTC days, today included", () => {
  const FIRST_DAY_OFFSET = -6;

  test("attribution-daily counts the first day from 00:05 and nothing of the day before", async () => {
    const firstDay = shiftIsoDay(computeBucketTzToday(new Date(), "UTC"), FIRST_DAY_OFFSET);
    const before = await fetchWindowSummary();
    await seedUtcRows({ day: firstDay, time: "00:05", agent: "attr-daily-edge-agent", source: "budget-truncation", count: 1 });
    await seedUtcRows({ day: shiftIsoDay(firstDay, -1), time: "23:58", agent: "attr-daily-edge-agent", source: "budget-truncation", count: 1 });

    const after = await fetchWindowSummary();

    assert.strictEqual(getDayTotal(after, firstDay) - getDayTotal(before, firstDay), 1, "the 00:05 row counts on the first day");
    assert.deepStrictEqual(
      after.days_series.filter((point) => point.day < firstDay),
      [],
      "no day before the first is in the series",
    );
    assert.deepStrictEqual(
      after.window_summary.budget_truncation_by_agent.find((row) => row.agent === "attr-daily-edge-agent"),
      { agent: "attr-daily-edge-agent", count: 1 },
      "the by-agent list covers the same days as the series",
    );
  });

  test("channel-liveness takes its peak from the first day, not from the busier day before", async () => {
    const source = "budget-truncation";
    const firstDay = shiftIsoDay(computeBucketTzToday(new Date(), "UTC"), FIRST_DAY_OFFSET);
    // Above whatever the channel already holds → the seeded first day is the window's peak.
    const firstDayRows = (await fetchPeakDailyCount(source)) + 20;
    // Not in the registry fixture → no other test of this suite counts these rows.
    const agent = "attr-daily-unregistered-edge-agent";
    await seedUtcRows({ day: firstDay, time: "00:05", agent, source, count: firstDayRows });
    await seedUtcRows({ day: shiftIsoDay(firstDay, -1), time: "23:58", agent, source, count: firstDayRows + 20 });

    const peak = await fetchPeakDailyCount(source);

    // The first day also holds the row of the test above, when that one ran.
    assert.ok(peak >= firstDayRows, "every row of the first day counts");
    assert.ok(peak < firstDayRows + 20, "the day before the first is outside the window");
  });
});

interface UtcSeed {
  day: string;
  time: string;
  agent: string;
  source: string;
  count: number;
}

// `count` rows of one source from `time` UTC on `day`, a millisecond apart → distinct under the dedup index, same minute.
async function seedUtcRows({ day, time, agent, source, count }: UtcSeed): Promise<void> {
  await getPrisma().$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, attribution_source, cid)
    SELECT
      ((${day}::date + ${time}::time) AT TIME ZONE 'UTC') + (g * INTERVAL '1 millisecond'),
      ${agent},
      'feature'::core."TaskType",
      'done'::core."OutcomeResult",
      'attribution-daily window edge seed',
      ${source},
      ${`${SUITE_MARKER}-edge`}
    FROM generate_series(1, ${count}::int) AS g
  `;
}

function getDayTotal(body: AttributionDailyResponse, day: string): number {
  return body.days_series.find((point) => point.day === day)?.total ?? 0;
}

async function fetchPeakDailyCount(source: string): Promise<number> {
  const res = await app.inject({ method: "GET", url: "/api/outcomes/channel-liveness?days=7" });
  assert.strictEqual(res.statusCode, 200, "channel-liveness?days=7 must be 200");
  const { channels } = res.json() as ChannelLivenessResponse;
  return channels.find((channel) => channel.attribution_source === source)?.peak_daily_count ?? 0;
}
