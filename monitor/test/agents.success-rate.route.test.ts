// /api/agents/success-rate matrix 9-type allowlist regression test.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/agents.success-rate.route.test.ts
//
// Pinned invariant: the 4 non-code types (review/diagnosis/doc/cleanup) are not dropped by the defensive guard
// and are exposed as matrix rows — a reproduction probe of the 124 rows silently missing in the 5-type allowlist era.
//
// DB: real Postgres — seed agent names are suite-unique → responses scoped by agent, cleanup by cid LIKE.

import test, { after, before, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

// first local import → the zone is set before timezone.ts resolves it
import { PINNED_BUCKET_TIMEZONE } from "./lib/pin-bucket-timezone.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { resetAgentRegistryCache } from "../src/server/agents/registry.js";
import { SUCCESS_RATE_LIMIT } from "../src/server/agents/outcome-stats.js";
import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import { TASK_TYPES } from "../src/server/task-types.js";
import { computeBucketTzToday, DAY_BUCKET_TIMEZONE } from "../src/server/timezone.js";
import type { AgentSuccessRateResponse } from "../src/server/types/agents.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const SR_MATRIX_REGISTRY_DIR_PREFIX = "sr-matrix-registry-";

// SUITE_MARKER — inserted into both agent (response filter key) + cid (cleanup key).
const SUITE_MARKER = `sr-matrix-test-${randomUUID().slice(0, 8)}`;
// window-edge probe seeds a second agent — it must pass the registry gate too.
const BOUNDARY_AGENT = `${SUITE_MARKER}-win`;

// Registry fixture — puts both seed agents in as members so the regular membership gate
// (loadAgentRegistry → buildAgentMembershipFilter) keeps seed rows based on this fixture instead of
// the real ~/.claude registry (hermeticity).
const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    [SUITE_MARKER]: { domains: ["test"], phase: "implementation", dual_phase: false },
    [BOUNDARY_AGENT]: { domains: ["test"], phase: "implementation", dual_phase: false },
  },
};

let app: FastifyInstance;
let tmpRoot: string;

before(async () => {
  // Hermetic registry — points the gate at the fixture, set before route registration so loadAgentRegistry
  // caches the fixture rather than the ambient ~/.claude registry.
  tmpRoot = await mkdtemp(join(tmpdir(), SR_MATRIX_REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  app = Fastify({ logger: false });
  await registerAgentsRoutes(app);
  await app.ready();
  await seedNineTaskTypes();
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
    console.error("[success-rate-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, SR_MATRIX_REGISTRY_DIR_PREFIX);
});

// Loads 9 rows — single seed agent × 1 row (done) per each of the 9 task_types → 9 cells in one matrix row.
// record_ts minute offsets — no dedup (record_ts, agent, task_type) collision + inside the 90d window.
async function seedNineTaskTypes(): Promise<void> {
  const prisma = getPrisma();
  for (let i = 0; i < TASK_TYPES.length; i++) {
    const taskType = TASK_TYPES[i];
    if (taskType === undefined) continue;
    await prisma.$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, cid)
      VALUES
        (NOW() - (${i + 1}::int * INTERVAL '1 minute'),
         ${SUITE_MARKER},
         ${taskType}::core."TaskType",
         'done'::core."OutcomeResult",
         ${`success-rate matrix seed ${taskType}`},
         ${`${SUITE_MARKER}-${i}`})
    `;
  }
}

test("success-rate: all 9 canonical task_types exposed in the response (blocks the silent-drop regression of the 4 non-code types)", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/agents/success-rate?days=90",
  });
  assert.strictEqual(res.statusCode, 200, "/success-rate must be 200");
  const body = res.json() as AgentSuccessRateResponse;

  const seedRows = body.rows.filter((r) => r.agent === SUITE_MARKER);
  assert.strictEqual(
    seedRows.length,
    TASK_TYPES.length,
    `seed agent row count ${TASK_TYPES.length} (no silent drop)`,
  );

  const returnedTypes = new Set(seedRows.map((r) => r.task_type));
  for (const tt of TASK_TYPES) {
    assert.ok(returnedTypes.has(tt), `task_type '${tt}' exposed in the matrix`);
  }
});

test("success-rate: seed row aggregates (success/total=1 · success_rate=1)", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/agents/success-rate?days=90",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as AgentSuccessRateResponse;

  for (const row of body.rows.filter((r) => r.agent === SUITE_MARKER)) {
    assert.strictEqual(row.success_count, 1, `${row.task_type} success_count`);
    assert.strictEqual(row.failure_count, 0, `${row.task_type} failure_count`);
    assert.strictEqual(row.total_count, 1, `${row.task_type} total_count`);
    assert.strictEqual(row.success_rate, 1, `${row.task_type} success_rate`);
  }
});

test("success-rate: truncated flag — boolean always emitted + matches the live group count oracle", async () => {
  // FE matrix disclosure contract — the flag is always emitted as a boolean regardless of row count.
  const res = await app.inject({
    method: "GET",
    url: "/api/agents/success-rate?days=90",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as AgentSuccessRateResponse;
  assert.strictEqual(
    typeof body.truncated,
    "boolean",
    "truncated field always present as a boolean",
  );

  // oracle — group count of (agent, task_type, bucket-tz day) in the same window (days=90 → bucket-tz today-89d..today).
  // truncated = LIMIT saturation (rows.length >= cap) ⇔ group count >= cap.
  const prisma = getPrisma();
  const today = computeBucketTzToday(new Date());
  const groupRows = await prisma.$queryRaw<Array<{ total: bigint }>>`
    SELECT COUNT(*)::bigint AS total FROM (
      SELECT 1
      FROM core.outcomes
      WHERE (record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date BETWEEN ${today}::date - 89 AND ${today}::date
      GROUP BY agent, task_type, (record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date
    ) g
  `;
  const groupCount = Number(groupRows[0]?.total ?? 0n);
  assert.strictEqual(
    body.truncated,
    groupCount >= SUCCESS_RATE_LIMIT,
    `truncated = (group count ${groupCount} >= cap ${SUCCESS_RATE_LIMIT})`,
  );
});

// Outcomes on each side of both 7-day window edges, at 00:10 bucket-tz wall clock (still the previous UTC day).
// Two on the lower edge day → a UTC-instant cut, which trades the -6 seeds for the +1 seed, changes the count.
const EDGE_OFFSETS = [-7, -6, -6, 0, 1];
const EDGE_INSIDE_COUNT = 3;
// 00:30 in Seoul, still the previous day in UTC → the bucket-tz today and the UTC CURRENT_DATE differ
const EDGE_NOW = Date.parse("2026-07-17T15:30:00Z");
const EDGE_TODAY = computeBucketTzToday(new Date(EDGE_NOW));
const EDGE_DAYS_INSIDE = [addDays(EDGE_TODAY, -6), EDGE_TODAY];

function addDays(isoDay: string, offset: number): string {
  const day = new Date(`${isoDay}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}

async function seedEdgeOutcomes(): Promise<void> {
  for (const [index, offset] of EDGE_OFFSETS.entries()) {
    await getPrisma().$executeRaw`
      INSERT INTO core.outcomes (record_ts, agent, task_type, result, summary, cid)
      VALUES ((${addDays(EDGE_TODAY, offset)}::date + TIME '00:10') AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text,
              ${BOUNDARY_AGENT}, ${TASK_TYPES[index]}::core."TaskType", 'fail'::core."OutcomeResult",
              'window edge seed', ${`${SUITE_MARKER}-edge${index}`})
    `;
  }
}

async function clearEdgeOutcomes(): Promise<void> {
  await getPrisma().$executeRaw`DELETE FROM core.outcomes WHERE cid LIKE ${`${SUITE_MARKER}-edge%`}`;
}

async function getAtEdgeNow(t: TestContext, url: string): Promise<unknown> {
  assert.strictEqual(DAY_BUCKET_TIMEZONE, PINNED_BUCKET_TIMEZONE, "edge rows run under the pinned bucket zone");
  assert.notStrictEqual(EDGE_TODAY, new Date(EDGE_NOW).toISOString().slice(0, 10), "bucket-tz today differs from the UTC day");
  t.mock.timers.enable({ apis: ["Date"], now: EDGE_NOW });
  try {
    const res = await app.inject({ method: "GET", url });
    assert.strictEqual(res.statusCode, 200, res.body);
    return res.json();
  } finally {
    t.mock.timers.reset();
  }
}

// each body is that route's JSON payload → the cast names only the fields its row reads
for (const row of [
  {
    name: "success-rate",
    getSeededCount: (body: unknown): number =>
      (body as AgentSuccessRateResponse).rows
        .filter((cell) => cell.agent === BOUNDARY_AGENT && EDGE_DAYS_INSIDE.includes(cell.event_date))
        .reduce((sum, cell) => sum + cell.total_count, 0),
  },
  {
    name: "revision-distribution",
    getSeededCount: (body: unknown): number =>
      (body as { rows: Array<{ agent: string; occurrence_count: number }> }).rows
        .filter((bucket) => bucket.agent === BOUNDARY_AGENT)
        .reduce((sum, bucket) => sum + bucket.occurrence_count, 0),
  },
  {
    name: "review-flag-by-agent",
    getSeededCount: (body: unknown): number | undefined =>
      (body as { rows: Array<{ agent: string; total_count: number }> }).rows.find(
        (agentRow) => agentRow.agent === BOUNDARY_AGENT,
      )?.total_count,
  },
  {
    name: "failure-patterns",
    getSeededCount: (body: unknown): number | undefined =>
      (body as { rows: Array<{ agent: string; total_breakages: number }> }).rows.find(
        (agentRow) => agentRow.agent === BOUNDARY_AGENT,
      )?.total_breakages,
  },
]) {
  test(`GET /api/agents/${row.name} counts the outcomes on both bucket-tz edge days and none outside them`, async (t) => {
    await seedEdgeOutcomes();
    t.after(clearEdgeOutcomes);
    const body = await getAtEdgeNow(t, `/api/agents/${row.name}?days=7`);
    assert.strictEqual(row.getSeededCount(body), EDGE_INSIDE_COUNT);
  });
}

test("GET /api/agents/review-flag-timeseries spans the bucket-tz today and the 6 days before it, edge-day outcomes on their own day", async (t) => {
  await seedEdgeOutcomes();
  t.after(clearEdgeOutcomes);
  const body = (await getAtEdgeNow(t, "/api/agents/review-flag-timeseries?days=7")) as {
    rows: Array<{ event_date: string; total_count: number }>;
  };
  assert.deepStrictEqual(
    body.rows.map((day) => [day.event_date, day.total_count]),
    [-6, -5, -4, -3, -2, -1, 0].map((offset) => [
      addDays(EDGE_TODAY, offset),
      EDGE_OFFSETS.filter((seedOffset) => seedOffset === offset).length,
    ]),
  );
});
