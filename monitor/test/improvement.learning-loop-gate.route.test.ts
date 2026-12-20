// T10 registry-membership gating for the two orphan-table read surfaces:
//   - GET /api/improvement/learning-log  (core.learning_log)
//   - GET /api/improvement/loop-events   (core.autoagent_loop_events)
//
// The gate is applied CONSISTENTLY across every query per feed (total + status/
// result distribution + list), so the rendered KPI totals AGREE with the
// registry-scoped list (no total≠list mismatch).
//
// Hermetic registry — AGENT_REGISTRY_PATH points at a fixture holding ONLY this
// suite's canonical agent (uuid-unique), so the gate collapses each feed to that
// agent; seeded noise + a NULL-agent learning_log row prove exclusion.
//
// T10 has NO existing seed precedent for these two tables, so this suite ships
// FRESH seeders. learning_log is scrubbed by suite-marker pattern_signature LIKE;
// autoagent_loop_events carries no marker column (noise agents are shared
// literals), so its rows are tracked by RETURNING id and deleted by id — never a
// timestamp-window scrub that could delete production rows.
//
// DB: real Postgres. The skip gate covers ONLY an unreachable/unprovisioned
// database — a seed failure or a non-200 route answer reds this suite, because it
// is the sole guard on the T10 registry gate and a self-skipping guard guards
// nothing.
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/improvement.learning-loop-gate.route.test.ts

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
import { registerImprovementRoutes } from "../src/server/routes/improvement.js";
import { lockTableWrites, unlockTableWrites } from "./lib/table-write-lock.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const IMPR_LLGATE_REGISTRY_DIR_PREFIX = "impr-llgate-registry-";

const SUITE_MARKER = `impr-llgate-${randomUUID().slice(0, 8)}`;
const CANONICAL_AGENT = `${SUITE_MARKER}-canon`;
const NOISE_UNIQUE = `${SUITE_MARKER}-noise`;
const NOISE_LITERALS = ["orchestrator", "subagent_stop_missing", "cron:daemon-cycle"];
const ALL_NOISE = [NOISE_UNIQUE, ...NOISE_LITERALS];

const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    [CANONICAL_AGENT]: { domains: ["test"], phase: "implementation", dual_phase: false },
  },
};

// A terminal transition reason that is NOT the apply cap — the parked population is
// keyed on any terminal transition, so the cheapest one exercises the gate.
const PARK_REASON = "superseded by a later pattern";

let app: FastifyInstance;
let tmpRoot: string;
let dbReady = false;
// autoagent_loop_events has no scrub-marker column → track inserted ids.
const loopEventIds: bigint[] = [];

before(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), IMPR_LLGATE_REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  app = Fastify({ logger: false });
  await registerImprovementRoutes(app);
  await app.ready();

  // The skip gate covers exactly ONE condition: no database available. Everything
  // past this probe — both seeds and both route calls — propagates as a FAILURE.
  // This suite is the only guard on the T10 registry gate, so a gate wide enough to
  // catch a unique violation or a 500 would let a broken route report green by
  // skipping itself.
  try {
    const prisma = getPrisma();
    await prisma.$queryRaw`SELECT 1 FROM core.learning_log LIMIT 1`;
    await prisma.$queryRaw`SELECT 1 FROM core.autoagent_loop_events LIMIT 1`;
    dbReady = true;
  } catch (error) {
    console.error("[impr-llgate] Postgres unreachable or unprovisioned — tests will skip:", error);
    return;
  }

  // Deliberately UNGUARDED — a seed failure reds the suite instead of skipping it.
  await lockTableWrites("learning-log");
  await seedLearningLog();
  await seedLoopEvents();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  if (dbReady) {
    const prisma = getPrisma();
    try {
      await prisma.$executeRaw`
        DELETE FROM core.learning_log WHERE pattern_signature LIKE ${`%${SUITE_MARKER}%`}
      `;
      for (const id of loopEventIds) {
        await prisma.$executeRaw`DELETE FROM core.autoagent_loop_events WHERE id = ${id}`;
      }
    } catch (error) {
      console.error("[impr-llgate cleanup] DB scrub failed:", error);
    }
  }
  await unlockTableWrites("learning-log");
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, IMPR_LLGATE_REGISTRY_DIR_PREFIX);
});

// learning_log: 2 canonical + one row per noise token + a NULL-agent row. All
// discovered_date = CURRENT_DATE (inside the 7-day list window). pattern_signature
// carries the suite marker (UNIQUE @@unique([pattern_signature])). status ∈
// LearningStatus, approval_tier ∈ ApprovalTier (enum casts).
async function seedLearningLog(): Promise<void> {
  const prisma = getPrisma();
  // Every row but canon-a carries a terminal transition, so the window-free parked
  // population has a noise and a NULL-agent candidate to leak if its gate is missing.
  const rows: Array<{ agent: string | null; tag: string; parked: boolean }> = [
    { agent: CANONICAL_AGENT, tag: "canon-a", parked: false },
    { agent: CANONICAL_AGENT, tag: "canon-b", parked: true },
    ...ALL_NOISE.map((a, i) => ({ agent: a, tag: `noise-${i}`, parked: true })),
    { agent: null, tag: "null-agent", parked: true },
  ];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    await prisma.$executeRaw`
      INSERT INTO core.learning_log
        (discovered_date, pattern_signature, frequency, agent, status, approval_tier,
         last_updated, last_transition_at, last_transition_reason)
      VALUES
        (CURRENT_DATE,
         ${`${SUITE_MARKER}-sig-${i}`},
         ${i + 1}::int,
         ${row.agent},
         ${row.parked ? "rejected" : "identified"}::core."LearningStatus",
         'auto'::core."ApprovalTier",
         NOW(),
         ${row.parked ? new Date() : null},
         ${row.parked ? PARK_REASON : null})
    `;
  }
}

// autoagent_loop_events: 2 canonical + one row per noise token. agent is NOT NULL.
// eval_result is free-text VarChar(32) (mirror daemon-emitted values). Dedup is two
// partial UNIQUEs; subject is left NULL here, so these are census rows under
// (event_ts, agent, eval_result) WHERE subject IS NULL → vary event_ts per row.
// RETURNING id so cleanup deletes precisely (no window scrub that could hit production).
async function seedLoopEvents(): Promise<void> {
  const prisma = getPrisma();
  const rows: Array<{ agent: string; result: string }> = [
    { agent: CANONICAL_AGENT, result: "applied" },
    { agent: CANONICAL_AGENT, result: "rejected" },
    ...ALL_NOISE.map((a) => ({ agent: a, result: "skipped" })),
  ];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const inserted = await prisma.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO core.autoagent_loop_events
        (event_ts, agent, rice, eval_result, changes_added, changes_removed)
      VALUES
        (NOW() - (${i}::int * INTERVAL '1 minute'),
         ${row.agent}, NULL, ${row.result}, ${i}::int, 0)
      RETURNING id
    `;
    const created = inserted[0];
    if (created !== undefined) {
      loopEventIds.push(created.id);
    }
  }
}

test("T10 learning-log: list + total + status-dist registry-gated (NULL-agent + noise excluded)", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  const res = await app.inject({ method: "GET", url: "/api/improvement/learning-log?limit=200" });
  assert.strictEqual(res.statusCode, 200, "must be 200");
  const body = res.json() as {
    total_patterns: number;
    patterns: Array<{ agent: string | null }>;
    status_distribution: Array<{ count: number }>;
  };

  for (const noise of ALL_NOISE) {
    assert.ok(
      !body.patterns.some((p) => p.agent === noise),
      `non-registry agent '${noise}' must be excluded from learning-log patterns`,
    );
  }
  assert.ok(
    !body.patterns.some((p) => p.agent === null),
    "NULL-agent pattern must be excluded (not a registry agent)",
  );
  const canon = body.patterns.filter((p) => p.agent === CANONICAL_AGENT);
  assert.strictEqual(canon.length, 2, "exactly the 2 canonical patterns present");

  // Consistent gating (not list-only): total + status-dist agree with the list.
  assert.strictEqual(body.total_patterns, 2, "total_patterns registry-scoped (agrees with list)");
  const distSum = body.status_distribution.reduce((acc, r) => acc + r.count, 0);
  assert.strictEqual(distSum, 2, "status_distribution registry-scoped (agrees with total)");
});

test("T10 loop-events: event-list + total + result-dist registry-gated (noise excluded)", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  const res = await app.inject({ method: "GET", url: "/api/improvement/loop-events?limit=200" });
  assert.strictEqual(res.statusCode, 200, "must be 200");
  const body = res.json() as {
    total_events: number;
    events: Array<{ agent: string }>;
    result_distribution: Array<{ eval_result: string; count: number }>;
  };

  for (const noise of ALL_NOISE) {
    assert.ok(
      !body.events.some((e) => e.agent === noise),
      `non-registry agent '${noise}' must be excluded from loop-events`,
    );
  }
  const canon = body.events.filter((e) => e.agent === CANONICAL_AGENT);
  assert.strictEqual(canon.length, 2, "exactly the 2 canonical events present");

  // Consistent gating (not list-only): total + result-dist agree with the list.
  assert.strictEqual(body.total_events, 2, "total_events registry-scoped (agrees with list)");
  const distSum = body.result_distribution.reduce((acc, r) => acc + r.count, 0);
  assert.strictEqual(distSum, 2, "result_distribution registry-scoped (agrees with total)");
});

// The parked population is the one learning-log query that is window-FREE, so it is
// also the one whose gate no other assertion reaches: the list, total and status
// distribution above are all bounded by the 7-day discovery window. A parked row names
// an agent to an operator, so a leaked non-registry or NULL agent is a visible defect,
// not just a count.
test("T10 learning-log: the window-free parked rows are registry-gated too", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  const res = await app.inject({ method: "GET", url: "/api/improvement/learning-log?limit=200" });
  assert.strictEqual(res.statusCode, 200, "must be 200");
  const body = res.json() as {
    loop_suppression_state: { parked_patterns: Array<{ pattern_signature: string; agent: string | null }> };
  };

  const mine = body.loop_suppression_state.parked_patterns.filter((row) =>
    row.pattern_signature.startsWith(SUITE_MARKER),
  );
  for (const noise of ALL_NOISE) {
    assert.ok(
      !mine.some((row) => row.agent === noise),
      `non-registry agent '${noise}' must be excluded from the parked rows`,
    );
  }
  assert.ok(
    !mine.some((row) => row.agent === null),
    "NULL-agent parked row must be excluded (not a registry agent)",
  );
  assert.strictEqual(
    mine.length,
    1,
    "exactly the one canonical parked row — the seeded noise and NULL parks are all excluded",
  );
});
