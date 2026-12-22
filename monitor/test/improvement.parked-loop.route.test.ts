// Parked-loop state on GET /api/improvement/learning-log.
//
// The repeat-apply cap terminalizes a learning_log pattern and never self re-arms, and
// a status reset does not re-arm it either — the cap is recomputed each cycle from the
// agent's applied-proposal history, so a reset row simply re-parks. A capped pattern
// therefore parks the loop until that apply evidence is cleared or scoped. The route
// must report how many patterns are parked — NOT how many patterns exist.
//
// Discrimination: every fixture carries a NON-capped control population, so an
// implementation counting all pattern rows returns the wrong number and fails. The
// K=0 case additionally fails any implementation that renders a constant hint.
//
// Hermetic registry — AGENT_REGISTRY_PATH points at a fixture holding only this
// suite's agents, so the registry gate collapses the count to the seeded rows.
//
// DB: real Postgres. Skips gracefully when unreachable.
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/improvement.parked-loop.route.test.ts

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

const IMPR_PARKED_REGISTRY_DIR_PREFIX = "impr-parked-registry-";

const SUITE_MARKER = `impr-parked-${randomUUID().slice(0, 8)}`;
const AGENT_A = `${SUITE_MARKER}-a`;
const AGENT_B = `${SUITE_MARKER}-b`;

// Opening literal of daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE, typed out so a
// monitor prefix that moves away from it goes red here. A reworded template does not: the tie
// to the template itself is autoagent/test/test_apply_cap_record_pin.py.
const CAP_REASON =
  "repeat-apply cap: 3 applied proposals (cap 3) did NOT abate the signal";
// The cap's record under a later reason — still a capped row.
const OVERWRITTEN_CAP_REASON = `held by an operator; was: ${CAP_REASON}`;
// A terminal 'rejected' transition that is NOT a cap — the control that stops a
// status-only implementation from passing.
const NON_CAP_REASON = "superseded by a later pattern";

const CAP_CAUSES = new Set(["repeat-apply-cap", "repeat-apply-cap-overwritten"]);

const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    [AGENT_A]: { domains: ["test"], phase: "implementation", dual_phase: false },
    [AGENT_B]: { domains: ["test"], phase: "implementation", dual_phase: false },
  },
};

interface ApplyCapState {
  capped_patterns: number;
  capped_agents: number;
  rearm_hint: string | null;
}

interface ParkedPatternRow {
  pattern_signature: string;
  agent: string | null;
  cause: string;
}

interface LearningLogBody {
  total_patterns: number;
  apply_cap_state: ApplyCapState;
  loop_suppression_state: { parked_patterns: ParkedPatternRow[] };
}

let app: FastifyInstance;
let tmpRoot: string;
let dbReady = false;

before(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), IMPR_PARKED_REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  await writeFile(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  app = Fastify({ logger: false });
  await registerImprovementRoutes(app);
  await app.ready();

  try {
    await lockTableWrites("learning-log");
    await seedLearningLog();
    dbReady = true;
  } catch (error) {
    dbReady = false;
    console.error("[impr-parked] DB seed failed — tests will skip:", error);
  }
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  if (dbReady) {
    try {
      await getPrisma().$executeRaw`
        DELETE FROM core.learning_log WHERE pattern_signature LIKE ${`%${SUITE_MARKER}%`}
      `;
    } catch (error) {
      console.error("[impr-parked cleanup] DB scrub failed:", error);
    }
  }
  await unlockTableWrites("learning-log");
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, IMPR_PARKED_REGISTRY_DIR_PREFIX);
});

// 6 patterns, none capped at seed time: 4 'identified' plus 2 terminal 'rejected'
// rows carrying a non-cap transition reason. The two rejected rows are the control
// that separates "capped" from "terminal for some other reason".
async function seedLearningLog(): Promise<void> {
  const prisma = getPrisma();
  const rows: Array<{ agent: string; status: string; reason: string | null }> = [
    { agent: AGENT_A, status: "identified", reason: null },
    { agent: AGENT_A, status: "identified", reason: null },
    { agent: AGENT_B, status: "identified", reason: null },
    { agent: AGENT_B, status: "identified", reason: null },
    { agent: AGENT_A, status: "rejected", reason: NON_CAP_REASON },
    { agent: AGENT_B, status: "rejected", reason: NON_CAP_REASON },
  ];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    await prisma.$executeRaw`
      INSERT INTO core.learning_log
        (discovered_date, pattern_signature, frequency, agent, status, approval_tier,
         last_updated, last_transition_reason)
      VALUES
        (CURRENT_DATE,
         ${`${SUITE_MARKER}-sig-${i}`},
         ${i + 1}::int,
         ${row.agent},
         ${row.status}::core."LearningStatus",
         'auto'::core."ApprovalTier",
         NOW(),
         ${row.reason})
    `;
  }
}

// Terminalize one seeded pattern, by default with the daemon's own cap stamp.
async function capPattern(index: number, reason: string = CAP_REASON): Promise<void> {
  await getPrisma().$executeRaw`
    UPDATE core.learning_log
    SET status = 'rejected'::core."LearningStatus",
        last_transition_reason = ${reason},
        last_transition_at = NOW()
    WHERE pattern_signature = ${`${SUITE_MARKER}-sig-${index}`}
  `;
}

async function fetchState(): Promise<LearningLogBody> {
  const res = await app.inject({
    method: "GET",
    url: "/api/improvement/learning-log?limit=200",
  });
  assert.strictEqual(res.statusCode, 200, "must be 200");
  return res.json() as LearningLogBody;
}

test("K=0: nothing capped → zero count and no re-arm hint (non-capped population present)", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  const body = await fetchState();
  assert.strictEqual(body.total_patterns, 6, "the non-capped control population exists");
  assert.strictEqual(body.apply_cap_state.capped_patterns, 0, "no pattern is capped");
  assert.strictEqual(body.apply_cap_state.capped_agents, 0, "no agent is parked");
  assert.strictEqual(
    body.apply_cap_state.rearm_hint,
    null,
    "the hint must be absent at K=0 — a constant string would fail here",
  );
});

test("K=2: capped count is the capped subset, not the pattern total", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  await capPattern(0); // AGENT_A
  await capPattern(2); // AGENT_B
  const body = await fetchState();
  assert.strictEqual(body.apply_cap_state.capped_patterns, 2, "exactly K=2 capped");
  assert.notStrictEqual(
    body.apply_cap_state.capped_patterns,
    body.total_patterns,
    "a count over every pattern row must not satisfy this",
  );
  assert.strictEqual(body.apply_cap_state.capped_agents, 2, "two distinct agents parked");
  // Presence only — what the text must claim is pinned in improvement.rearm-hint.unit.test.ts.
  assert.ok(
    typeof body.apply_cap_state.rearm_hint === "string" &&
      body.apply_cap_state.rearm_hint.includes("identified"),
    "the parked-pattern hint is on the payload when K>0",
  );
});

test("K=3: a second cap on one agent moves the pattern count, not the agent count", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  await capPattern(1); // AGENT_A again
  const body = await fetchState();
  assert.strictEqual(body.apply_cap_state.capped_patterns, 3, "K=3 capped patterns");
  assert.strictEqual(
    body.apply_cap_state.capped_agents,
    2,
    "still two parked agents — patterns and agents are counted separately",
  );
});

// The cap COUNTS and the parked ROWS are computed by separate queries over separate
// predicates — the counts off the cap's record, the rows off any terminal transition.
// The relation: the counter equals the rows of both cap causes, the plain and the
// overwritten one. Both directions are asserted, because each fails differently — rows
// narrowed to the cap predicate lose the non-cap parks, and counts widened to the row
// predicate over-report the cap.
test("the parked rows carry every capped pattern, over a population wider than the cap", async (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  await capPattern(3, OVERWRITTEN_CAP_REASON); // AGENT_B again
  const body = await fetchState();
  const mine = body.loop_suppression_state.parked_patterns.filter((row) =>
    row.pattern_signature.startsWith(SUITE_MARKER),
  );
  const capped = mine.filter((row) => CAP_CAUSES.has(row.cause));

  assert.deepStrictEqual(
    new Set(capped.map((row) => row.cause)),
    CAP_CAUSES,
    "the population holds a row of each cap cause",
  );
  assert.strictEqual(
    capped.length,
    body.apply_cap_state.capped_patterns,
    "one cap-caused row per counted capped pattern",
  );
  assert.strictEqual(
    new Set(capped.map((row) => row.agent)).size,
    body.apply_cap_state.capped_agents,
    "the distinct agents behind those rows are the parked agents",
  );
  assert.strictEqual(
    mine.length,
    capped.length + 2,
    "plus the two terminal non-cap rows — a row set narrowed to the cap predicate fails here",
  );
});
