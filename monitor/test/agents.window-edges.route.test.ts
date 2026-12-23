// Agents reads that take the shared bucket-tz day window: each counts the rows on both edge days of a 7-day
// window and none on the day before it or the day after it, with the clock frozen just after the bucket-tz
// midnight (still the previous day in UTC). The success-rate matrix's own edge rows live in
// agents.success-rate.route.test.ts; these cover the remaining handlers that share the helper.
// DB: real Postgres — every seed row carries a suite-unique agent name or id, and is deleted by it.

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
import { computeCompositeUtility } from "../src/server/agents/outcome-stats.js";
import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import { computeBucketTzToday, DAY_BUCKET_TIMEZONE, shiftIsoDay } from "../src/server/timezone.js";
import type {
  AgentBudgetOveragesResponse,
  AgentFailureReasonsResponse,
  AgentLatencyResponse,
  AgentLifecycleStatsResponse,
  AgentSuccessRateResponse,
  AgentSummaryResponse,
} from "../src/server/types/agents.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const WIN_EDGE_REGISTRY_DIR_PREFIX = "win-edge-registry-";

const SUITE_MARKER = `win-edge-test-${randomUUID().slice(0, 8)}`;
const AGENT = `${SUITE_MARKER}-agent`;
const WINDOW_DAYS = 7;

// 00:30 in the pinned zone, still the previous day in UTC → the bucket-tz today and the UTC date differ
const EDGE_NOW = Date.parse("2026-04-14T15:30:00Z");
const EDGE_TODAY = computeBucketTzToday(new Date(EDGE_NOW));

// One seed per offset from the bucket-tz today; -6 and 0 are the window's edge days, -7 and 1 lie just outside.
// Each offset carries its own values, so a row from outside the window moves the asserted figure.
interface EdgeSeed {
  offset: number;
  isInside: boolean;
  // Start → Stop minutes of the agent_events pair
  spawnMinutes: number;
  crossedPct: number;
  tokens: number;
  durationMs: number;
}

const EDGE_SEEDS: readonly EdgeSeed[] = [
  { offset: -7, isInside: false, spawnMinutes: 40, crossedPct: 300, tokens: 100_000, durationMs: 500_000 },
  { offset: -6, isInside: true, spawnMinutes: 10, crossedPct: 100, tokens: 1_000, durationMs: 1_000 },
  { offset: 0, isInside: true, spawnMinutes: 20, crossedPct: 105, tokens: 3_000, durationMs: 3_000 },
  { offset: 1, isInside: false, spawnMinutes: 80, crossedPct: 400, tokens: 100_000, durationMs: 500_000 },
];
const INSIDE_SEEDS = EDGE_SEEDS.filter((seed) => seed.isInside);

// The registry fixture names only the seed agent, so the membership gate keeps the seeds and nothing else.
const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: { [AGENT]: { domains: ["test"], phase: "implementation", dual_phase: false } },
};

let app: FastifyInstance;
let tmpRoot: string;

before(async () => {
  assert.strictEqual(DAY_BUCKET_TIMEZONE, PINNED_BUCKET_TIMEZONE);
  tmpRoot = await mkdtemp(join(tmpdir(), WIN_EDGE_REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  app = Fastify({ logger: false });
  await registerAgentsRoutes(app);
  await app.ready();
  await seedEdgeRows();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`DELETE FROM core.outcomes WHERE cid LIKE ${`${SUITE_MARKER}%`}`;
    await prisma.$executeRaw`DELETE FROM core.agent_events WHERE agent_type = ${AGENT}`;
    await prisma.$executeRaw`DELETE FROM core.budget_overages WHERE agent_type = ${AGENT}`;
    await prisma.$executeRaw`DELETE FROM core.cost_events WHERE session_id LIKE ${`${SUITE_MARKER}%`}`;
  } catch (error) {
    console.error("[window-edge-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, WIN_EDGE_REGISTRY_DIR_PREFIX);
});

// The seed's bucket-tz wall clock: its day at `minutes` past midnight, read in the pinned zone by the SQL.
function atWallClock(offset: number, minutes: number): string {
  const clock = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  return `${shiftIsoDay(EDGE_TODAY, offset)} ${clock}`;
}

async function seedEdgeRows(): Promise<void> {
  const prisma = getPrisma();
  for (const seed of EDGE_SEEDS) {
    const day = shiftIsoDay(EDGE_TODAY, seed.offset);
    const startAt = atWallClock(seed.offset, 10);
    const stopAt = atWallClock(seed.offset, 10 + seed.spawnMinutes);
    // one success and one failure per day → summary runs, failure-reasons totals and a non-null success rate
    await prisma.$executeRaw`
      INSERT INTO core.outcomes (record_ts, agent, task_type, result, summary, cid)
      VALUES (${startAt}::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text, ${AGENT},
              'feature'::core."TaskType", 'done'::core."OutcomeResult", 'window edge seed', ${`${SUITE_MARKER}-done${seed.offset}`}),
             (${startAt}::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text, ${AGENT},
              'bug-fix'::core."TaskType", 'fail'::core."OutcomeResult", 'window edge seed', ${`${SUITE_MARKER}-fail${seed.offset}`})
    `;
    await prisma.$executeRaw`
      INSERT INTO core.agent_events (event_ts, event_name, agent_id, agent_type)
      VALUES (${startAt}::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text, 'SubagentStart', ${`${SUITE_MARKER}${seed.offset}`}, ${AGENT}),
             (${stopAt}::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text, 'SubagentStop', ${`${SUITE_MARKER}${seed.offset}`}, ${AGENT})
    `;
    await prisma.$executeRaw`
      INSERT INTO core.budget_overages (agent_id, agent_type, tool_use_count, budget, crossed_pct, ts)
      VALUES (${`${SUITE_MARKER}${seed.offset}`}, ${AGENT}, ${seed.crossedPct}, 100, ${seed.crossedPct},
              ${startAt}::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)
    `;
    await prisma.$executeRaw`
      INSERT INTO core.cost_events
        (event_date, event_time, session_id, kind, dedup_key, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, num_turns, parse_error)
      VALUES (${day}::date, TIME '00:10', ${`${SUITE_MARKER}${seed.offset}`}, 'turn', ${`${SUITE_MARKER}${seed.offset}`},
              ${seed.tokens}, 0, 0, 0, 0, ${seed.durationMs}, 1, FALSE)
    `;
  }
}

async function getAtEdgeNow<T>(t: TestContext, url: string): Promise<T> {
  t.mock.timers.enable({ apis: ["Date"], now: EDGE_NOW });
  try {
    const res = await app.inject({ method: "GET", url });
    assert.strictEqual(res.statusCode, 200, res.body);
    return res.json() as T;
  } finally {
    t.mock.timers.reset();
  }
}

function getAverage(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// PERCENTILE_CONT over the inside spawn durations, in ms
function getPercentileMs(fraction: number): number {
  const sorted = INSIDE_SEEDS.map((seed) => seed.spawnMinutes * 60_000).sort((a, b) => a - b);
  const rank = fraction * (sorted.length - 1);
  const low = sorted[Math.floor(rank)] ?? 0;
  const high = sorted[Math.ceil(rank)] ?? 0;
  return Math.round(low + (high - low) * (rank - Math.floor(rank)));
}

test("budget-overages counts the crossings on both edge days and none outside them", async (t) => {
  const body = await getAtEdgeNow<AgentBudgetOveragesResponse>(t, `/api/agents/budget-overages?days=${WINDOW_DAYS}`);
  const row = body.rows.find((overage) => overage.agent_type === AGENT);
  assert.deepStrictEqual(
    row && { overage_count: row.overage_count, max_crossed_pct: row.max_crossed_pct },
    { overage_count: INSIDE_SEEDS.length, max_crossed_pct: Math.max(...INSIDE_SEEDS.map((seed) => seed.crossedPct)) },
  );
});

test("lifecycle-stats counts the spawns on both edge days and none outside them", async (t) => {
  const body = await getAtEdgeNow<AgentLifecycleStatsResponse>(t, `/api/agents/lifecycle-stats?days=${WINDOW_DAYS}`);
  const row = body.rows.find((stats) => stats.agent_type === AGENT);
  assert.deepStrictEqual(
    row && { start_count: row.start_count, stop_count: row.stop_count, max_duration_sec: row.max_duration_sec },
    {
      start_count: INSIDE_SEEDS.length,
      stop_count: INSIDE_SEEDS.length,
      max_duration_sec: Math.max(...INSIDE_SEEDS.map((seed) => seed.spawnMinutes * 60)),
    },
  );
});

test("summary counts the runs and spawns on both edge days and none outside them", async (t) => {
  const body = await getAtEdgeNow<AgentSummaryResponse>(t, `/api/agents/summary?days=${WINDOW_DAYS}&limit=50`);
  const item = body.agents.find((agent) => agent.agent_name === AGENT);
  assert.ok(item, "the seed agent has a summary row");
  // two outcomes per inside day; the latest run is the edge-day seed at 00:10 today
  assert.strictEqual(item.runs, INSIDE_SEEDS.length * 2);
  assert.strictEqual(item.p95_ms, getPercentileMs(0.95));
  // the pinned zone keeps no daylight saving → a fixed +09:00
  assert.strictEqual(item.last_run_at, new Date(`${EDGE_TODAY}T00:10:00+09:00`).toISOString());
});

test("latency takes its percentiles from the spawns on both edge days alone", async (t) => {
  const body = await getAtEdgeNow<AgentLatencyResponse>(t, `/api/agents/latency?days=${WINDOW_DAYS}`);
  const item = body.agents.find((agent) => agent.agent_name === AGENT);
  assert.deepStrictEqual(
    item && { p50_ms: item.p50_ms, p95_ms: item.p95_ms, p99_ms: item.p99_ms },
    { p50_ms: getPercentileMs(0.5), p95_ms: getPercentileMs(0.95), p99_ms: getPercentileMs(0.99) },
  );
});

test("failure-reasons classifies the failures on both edge days and none outside them", async (t) => {
  const body = await getAtEdgeNow<AgentFailureReasonsResponse>(
    t,
    `/api/agents/failure-reasons?agent=${encodeURIComponent(AGENT)}&days=${WINDOW_DAYS}`,
  );
  assert.strictEqual(body.meta.total_failures, INSIDE_SEEDS.length);
  assert.strictEqual(
    body.reasons.reduce((sum, reason) => sum + reason.count, 0),
    INSIDE_SEEDS.length,
  );
});

test("the success-rate efficiency average reads the cost rows of both edge days alone", async (t) => {
  // the average is taken over every turn row in the window, whoever wrote it → a row of another suite inside the
  // window would move the figure below, so its absence is asserted first, with the reason
  const foreign = await getPrisma().$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*) AS count FROM core.cost_events
    WHERE event_date BETWEEN ${shiftIsoDay(EDGE_TODAY, 1 - WINDOW_DAYS)}::date AND ${EDGE_TODAY}::date
      AND kind = 'turn' AND duration_ms >= 0
      AND session_id NOT LIKE ${`${SUITE_MARKER}%`}
  `;
  assert.strictEqual(Number(foreign[0]?.count), 0, "cost rows of another suite lie inside this suite's window");
  const body = await getAtEdgeNow<AgentSuccessRateResponse>(t, `/api/agents/success-rate?days=${WINDOW_DAYS}`);
  const cell = body.rows.find((row) => row.agent === AGENT && row.task_type === "feature" && row.event_date === EDGE_TODAY);
  assert.ok(cell, "the seed agent's success cell on the bucket-tz today");
  const efficiency = {
    avgTokens: getAverage(INSIDE_SEEDS.map((seed) => seed.tokens)),
    avgDurationMs: getAverage(INSIDE_SEEDS.map((seed) => seed.durationMs)),
  };
  assert.strictEqual(cell.composite_utility, computeCompositeUtility(1, efficiency));
});
