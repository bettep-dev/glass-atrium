// /api/agents/review-flag-timeseries gap-day regression — a defect where, on the LEFT JOIN gap-fill phantom
// (all-NULL o) rows of zero-activity days, metric_pass IS NULL was TRUE and
// empty_metric_count inflated to 1. With the o.id IS NOT NULL guard, gap days are 0.
// DB: real Postgres — seeds use suite-unique agent/cid, cleanup by cid LIKE.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/agents.review-flag-gap-day.route.test.ts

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
import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import type { AgentReviewFlagTimeseriesResponse } from "../src/server/types/agents.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const RF_GAP_REGISTRY_DIR_PREFIX = "rf-gap-registry-";

const SUITE_MARKER = `rf-gap-test-${randomUUID().slice(0, 8)}`;

// Only the single seed agent is a registry member, so the membership gate is scoped to this agent →
// other agents' activity can't contaminate the gap days (hermeticity).
const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    [SUITE_MARKER]: { domains: ["test"], phase: "implementation", dual_phase: false },
  },
};

let app: FastifyInstance;
let tmpRoot: string;

before(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), RF_GAP_REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  app = Fastify({ logger: false });
  await registerAgentsRoutes(app);
  await app.ready();

  // Loads 1 row only for today (metric_pass NULL = a real empty metric) → the other 6 days are gaps.
  const prisma = getPrisma();
  await prisma.$executeRaw`
    INSERT INTO core.outcomes
      (record_ts, agent, task_type, result, summary, metric_pass, cid)
    VALUES
      (NOW(), ${SUITE_MARKER}, 'feature'::core."TaskType",
       'done'::core."OutcomeResult", 'rf gap-day seed', NULL,
       ${`${SUITE_MARKER}-today`})
  `;
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`DELETE FROM core.outcomes WHERE cid LIKE ${`%${SUITE_MARKER}%`}`;
  } catch (error) {
    console.error("[rf-gap-day cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, RF_GAP_REGISTRY_DIR_PREFIX);
});

test("review-flag-timeseries: gap day empty_metric_count/ratio == 0 (phantom excluded)", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/agents/review-flag-timeseries?days=7",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as AgentReviewFlagTimeseriesResponse;

  const gapDays = body.rows.filter((r) => r.total_count === 0);
  assert.ok(gapDays.length > 0, "days=7, 1 active day → at least 1 gap day exists");
  for (const day of gapDays) {
    assert.strictEqual(day.empty_metric_count, 0, `gap ${day.event_date} empty_metric_count 0`);
    assert.strictEqual(day.empty_metric_ratio, 0, `gap ${day.event_date} empty_metric_ratio 0`);
  }
});

test("review-flag-timeseries: real empty-metric days are still counted (the guard doesn't over-exclude)", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/agents/review-flag-timeseries?days=7",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as AgentReviewFlagTimeseriesResponse;

  const activeDay = body.rows.find((r) => r.total_count === 1);
  assert.ok(activeDay !== undefined, "the 1 active day row exists");
  assert.strictEqual(activeDay.empty_metric_count, 1, "the 1 metric_pass NULL run stays counted");
});
