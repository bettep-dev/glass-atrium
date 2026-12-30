// Regression tests for PATCH /api/outcomes/:id/close and the closed_at read exposure.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/outcomes.close-route.route.test.ts
//
// Pinned invariants:
//   read: /search rows carry closed_at; a never-closed row (legacy rows too) reads NULL,
//         so every pre-existing row folds into the open bucket.
//   close: First close stamps the timestamp; a repeat returns success with the SAME
//         stored timestamp (idempotent, never re-stamped).
//   reject: Non-done_with_concerns target → 400 invalid_result, unknown id → 404, and
//         neither writes anything.
//   aggregates: Closing a row moves ONLY the closure-aware counts that cover it — by_result
//         closed_count +1 and writer_open_count -1 for the closed row's result, and
//         by_agent_top_10 writer_open_count -1 for its agent. Every count, every
//         reconstructed_count and every other aggregate stay closure-blind.
//   order: by_agent_result comes back by agent, then result, whichever plan groups the rows —
//         the aggregates check above compares two reads of it row by row.
//
// DB: real Postgres — seed summary carries SUITE_MARKER → ?q-scoped queries, cleanup by cid LIKE.
// The 1000+ live done_with_concerns rows are never touched (only seed rows are closed/deleted).

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import { PrismaPg } from "@prisma/adapter-pg";
import Fastify, { type FastifyInstance } from "fastify";

import { PrismaClient } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { loadCanonicalAgentKeys, resetAgentRegistryCache } from "../src/server/agents/registry.js";
import { buildCrossAnalysisScope, loadCrossAnalysis } from "../src/server/outcomes/cross-analysis.js";
import type { ParsedFilters } from "../src/server/outcomes/filters.js";
import { ALLOWED_RESULTS } from "../src/server/outcomes/literals.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import { assertTestDatabaseSelected } from "../src/server/test-db-guard.js";
import type {
  OutcomeCloseResponse,
  OutcomeCrossAnalysisResponse,
  OutcomeSearchResponse,
} from "../src/server/types/outcomes.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const CLOSE_ROUTE_REGISTRY_DIR_PREFIX = "close-route-registry-";

const SUITE_MARKER = `close-route-test-${randomUUID()}`;
let app: FastifyInstance;

// Seed design — 3 DWC rows to close (first / idempotent repeat / unclosed control) + 1 non-DWC rejection control row.
const SEED_RESULTS = [
  "done_with_concerns",
  "done_with_concerns",
  "done_with_concerns",
  "done",
] as const;

const SEED_CLOSE_TARGET = 0;
const SEED_IDEMPOTENT_TARGET = 1;
const SEED_OPEN_CONTROL = 2;
const SEED_NON_DWC = 3;

let seedIds: number[] = [];

function seedAgent(index: number): string {
  return `close-route-agent-${index}`;
}

// Hermetic registry — by_agent_top_10 ignores include_all, so seed agents reach it only as members here.
function buildRegistryFixture(): unknown {
  const agents: Record<string, unknown> = {};
  SEED_RESULTS.forEach((_, index) => {
    agents[seedAgent(index)] = { domains: ["test"], phase: "implementation", dual_phase: false };
  });
  return { $schema: "agent-registry", version: "1.1", agents };
}

let registryRoot: string;

async function setRegistryFixture(): Promise<void> {
  registryRoot = await mkdtemp(join(tmpdir(), CLOSE_ROUTE_REGISTRY_DIR_PREFIX));
  const registryPath = join(registryRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(buildRegistryFixture()), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();
}

async function clearRegistryFixture(): Promise<void> {
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(registryRoot, CLOSE_ROUTE_REGISTRY_DIR_PREFIX);
}

before(async () => {
  await setRegistryFixture();
  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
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
    console.error("[close-route-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  await clearRegistryFixture();
});

async function seedRows(): Promise<void> {
  const prisma = getPrisma();
  for (let i = 0; i < SEED_RESULTS.length; i++) {
    const result = SEED_RESULTS[i];
    if (result === undefined) continue;
    const minutesAgo = i + 1;
    const rows = await prisma.$queryRaw<{ id: bigint }[]>`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, cid)
      VALUES
        (NOW() - (${minutesAgo}::int * INTERVAL '1 minute'),
         ${seedAgent(i)},
         'feature'::core."TaskType",
         ${result}::core."OutcomeResult",
         ${`close-route seed ${result} ${SUITE_MARKER}`},
         ${`${SUITE_MARKER}-${i}`})
      RETURNING id
    `;
    const inserted = rows[0];
    assert.ok(inserted, `seed row ${i} inserted`);
    seedIds.push(Number(inserted.id));
  }
}

function seedId(index: number): number {
  const id = seedIds[index];
  assert.ok(id !== undefined, `seed id ${index} present`);
  return id;
}

// include_all=1 — queries non-registry seed agents in the forensic view (orthogonal to this suite's concern).
async function fetchSeedRows(): Promise<OutcomeSearchResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/search?days=all&limit=200&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/search must be 200");
  return res.json() as OutcomeSearchResponse;
}

async function fetchSeedCrossAnalysis(): Promise<OutcomeCrossAnalysisResponse> {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/cross-analysis?days=all&include_all=1&q=${encodeURIComponent(SUITE_MARKER)}`,
  });
  assert.strictEqual(res.statusCode, 200, "/cross-analysis must be 200");
  return res.json() as OutcomeCrossAnalysisResponse;
}

async function close(id: number | string): Promise<Awaited<ReturnType<FastifyInstance["inject"]>>> {
  return app.inject({ method: "PATCH", url: `/api/outcomes/${id}/close`, headers: { "sec-fetch-site": "same-origin" } });
}

// read: exposure — every row has closed_at, NULL before closing.

test("/search rows expose closed_at, NULL on every never-closed row", async () => {
  const body = await fetchSeedRows();
  assert.strictEqual(body.rows.length, SEED_RESULTS.length, "all seed rows visible");
  for (const row of body.rows) {
    assert.ok("closed_at" in row, `row ${row.id} carries closed_at`);
    assert.strictEqual(row.closed_at, null, `row ${row.id} reads open (NULL) before any close`);
  }
});

// close: first close + idempotent repeat.

test("close stamps closed_at once and repeats idempotently with the stored timestamp", async () => {
  const id = seedId(SEED_IDEMPOTENT_TARGET);

  const first = await close(id);
  assert.strictEqual(first.statusCode, 200, "first close must be 200");
  const firstBody = first.json() as OutcomeCloseResponse;
  assert.strictEqual(firstBody.closed, true);
  assert.strictEqual(firstBody.id, id);
  assert.ok(
    !Number.isNaN(Date.parse(firstBody.closed_at)),
    "closed_at is an ISO timestamp on first close",
  );

  const repeat = await close(id);
  assert.strictEqual(repeat.statusCode, 200, "repeat close must also be 200 (idempotent)");
  const repeatBody = repeat.json() as OutcomeCloseResponse;
  assert.strictEqual(repeatBody.closed, true);
  assert.strictEqual(
    repeatBody.closed_at,
    firstBody.closed_at,
    "repeat returns the STORED timestamp — no re-stamp",
  );
});

test("closed row surfaces its closed_at on /search while sibling rows stay open", async () => {
  const closedId = seedId(SEED_CLOSE_TARGET);
  const res = await close(closedId);
  assert.strictEqual(res.statusCode, 200);

  const body = await fetchSeedRows();
  const closedRow = body.rows.find((row) => row.id === closedId);
  assert.ok(closedRow, "closed seed row present in /search");
  assert.ok(closedRow.closed_at !== null, "closed row carries a non-null closed_at");

  const openRow = body.rows.find((row) => row.id === seedId(SEED_OPEN_CONTROL));
  assert.ok(openRow, "open control row present");
  assert.strictEqual(openRow.closed_at, null, "an untouched DWC row stays open");
});

// reject: rejection paths — non-DWC / nonexistent id, and nothing recorded.

test("close rejects a non-done_with_concerns row with 400 invalid_result and writes nothing", async () => {
  const id = seedId(SEED_NON_DWC);
  const res = await close(id);
  assert.strictEqual(res.statusCode, 400, "non-DWC target must be rejected");
  assert.deepStrictEqual(res.json(), {
    error: "invalid_result",
    id,
    result: "done",
  });

  const body = await fetchSeedRows();
  const row = body.rows.find((r) => r.id === id);
  assert.ok(row, "rejected row still present");
  assert.strictEqual(row.closed_at, null, "rejected row was not written");
});

test("close rejects an unknown id with 404 and a malformed id with 400", async () => {
  const prisma = getPrisma();
  const maxRows = await prisma.$queryRaw<{ next_id: bigint }[]>`
    SELECT COALESCE(MAX(id), 0) + 1000 AS next_id FROM core.outcomes
  `;
  const maxRow = maxRows[0];
  assert.ok(maxRow, "max id probe returned a row");
  const unknownId = Number(maxRow.next_id);

  const missing = await close(unknownId);
  assert.strictEqual(missing.statusCode, 404, "unknown id must be 404");
  assert.deepStrictEqual(missing.json(), { error: "not_found", id: unknownId });

  const malformed = await close("not-a-number");
  assert.strictEqual(malformed.statusCode, 400, "malformed id must be 400");
  assert.deepStrictEqual(malformed.json(), { error: "invalid_param", param: "id" });
});

// aggregates: unchanged — the only fields closing moves are the closure-aware counts covering closed rows.

test("a close moves only the closure-aware counts covering the closed row; every other aggregate value is identical", async () => {
  const before = await fetchSeedCrossAnalysis();
  const res = await close(seedId(SEED_OPEN_CONTROL));
  assert.strictEqual(res.statusCode, 200, "control row close must succeed");
  const after = await fetchSeedCrossAnalysis();

  assert.deepStrictEqual(
    after.by_result.map((row) => row.result),
    before.by_result.map((row) => row.result),
    "by_result grouping/order unchanged",
  );
  for (const [index, afterRow] of after.by_result.entries()) {
    const beforeRow = before.by_result[index];
    assert.ok(beforeRow, `by_result row ${index} present before the close`);
    assert.strictEqual(afterRow.count, beforeRow.count, `${afterRow.result} count unchanged`);
    assert.strictEqual(
      afterRow.reconstructed_count,
      beforeRow.reconstructed_count,
      `${afterRow.result} reconstructed_count unchanged`,
    );
    const closedDelta = afterRow.result === "done_with_concerns" ? 1 : 0;
    assert.strictEqual(
      afterRow.closed_count,
      beforeRow.closed_count + closedDelta,
      `${afterRow.result} closed_count reflects the close`,
    );
    assert.strictEqual(
      afterRow.writer_open_count,
      beforeRow.writer_open_count - closedDelta,
      `${afterRow.result} writer_open_count reflects the close`,
    );
    assert.ok(
      afterRow.closed_count >= 0 && afterRow.closed_count <= afterRow.count,
      `${afterRow.result} keeps 0 <= closed_count <= count`,
    );
  }

  assert.deepStrictEqual(after.cells, before.cells, "confidence × metric_pass cells unchanged");
  const closedAgent = seedAgent(SEED_OPEN_CONTROL);
  assert.ok(
    before.by_agent_top_10.some((row) => row.agent === closedAgent),
    "closed row's agent is in by_agent_top_10, so the check below cannot pass vacuously",
  );
  const expectedByAgent = before.by_agent_top_10.map((row) =>
    row.agent === closedAgent ? { ...row, writer_open_count: row.writer_open_count - 1 } : row,
  );
  assert.deepStrictEqual(
    after.by_agent_top_10,
    expectedByAgent,
    "by_agent_top_10 moves only the closed agent's writer_open_count",
  );
  assert.deepStrictEqual(
    after.by_agent_result,
    before.by_agent_result,
    "by_agent_result stays closure-blind",
  );
});

// order: the planner may group by hash or by sort, and only ORDER BY makes both return one order.

describe("by_agent_result comes back by agent, then result", () => {
  // Its own summary marker → the ?q reads of the other tests never count these rows; the cid keeps them in the cleanup.
  const orderMarker = `by-agent-order-test-${randomUUID()}`;
  const agents = SEED_RESULTS.map((_, index) => seedAgent(index));
  const results = [...ALLOWED_RESULTS].sort();
  const expected = agents.flatMap((agent) => results.map((result) => `${agent} ${result}`));

  before(async () => {
    await getPrisma().$executeRaw`
      INSERT INTO core.outcomes
        (record_ts, agent, task_type, result, summary, cid)
      SELECT
        NOW() - (row_number() OVER () * INTERVAL '1 second'),
        agent,
        'feature'::core."TaskType",
        result::core."OutcomeResult",
        ${`by-agent order seed ${orderMarker}`},
        ${`${SUITE_MARKER}-order`}
      FROM unnest(${agents}::text[]) AS agent
      CROSS JOIN unnest(${results}::text[]) AS result
    `;
  });

  // Turning one grouping strategy off leaves the planner the other; an incremental sort is a sort with its own switch.
  const plans = [
    { name: "grouped by hash", disabled: ["enable_sort", "enable_incremental_sort"] },
    { name: "grouped by sort", disabled: ["enable_hashagg"] },
  ];
  for (const plan of plans) {
    test(plan.name, async () => {
      const rows = await loadByAgentResult(orderMarker, plan.disabled);
      assert.deepStrictEqual(rows.map((row) => `${row.agent} ${row.result}`), expected);
    });
  }
});

/** by_agent_result of the rows whose summary holds `marker`, read on a connection with the named planner settings off. */
async function loadByAgentResult(
  marker: string,
  disabledSettings: readonly string[],
): Promise<OutcomeCrossAnalysisResponse["by_agent_result"]> {
  assertTestDatabaseSelected();
  const prisma = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      options: ["timezone=UTC", ...disabledSettings.map((name) => `${name}=off`)].map((option) => `-c ${option}`).join(" "),
    }),
  });
  try {
    const applied = await prisma.$queryRaw<{ name: string }[]>`
      SELECT name FROM pg_settings WHERE name = ANY(${[...disabledSettings]}::text[]) AND setting = 'off'
    `;
    assert.strictEqual(applied.length, disabledSettings.length, `${disabledSettings.join(" and ")} off on this connection`);
    const filters: ParsedFilters = {
      days: "all",
      agent: null,
      task_type: null,
      result: null,
      confidence: undefined,
      metric_pass: undefined,
      review_flag: null,
      q: marker,
      attribution_source: null,
      cid: null,
      needs_attention: false,
    };
    const scope = buildCrossAnalysisScope(filters, false, await loadCanonicalAgentKeys());
    const { byAgentResult } = await loadCrossAnalysis(prisma, filters, false, scope);
    return byAgentResult;
  } finally {
    await prisma.$disconnect();
  }
}
