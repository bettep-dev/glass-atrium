// GET /api/improvement/learning-log — a capped row whose reason was stamped over.
//
// The repeat-apply cap closes a row with a reason that opens with its own record, and a
// later reason stamped over the row can keep that record further on. A closed row that
// carries the record is classified and counted by it, whatever its opening words are.
//
// Controls: a retired-rule row with no record, one that only mentions the cap in prose,
// and an open row whose reason holds a record — none may be read as capped.
//
// Hermetic registry, so the gated counts are exactly the seeded rows. DB: real Postgres.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/improvement.cap-overwritten.route.test.ts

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

const REGISTRY_DIR_PREFIX = "impr-cap-over-registry-";
const SUITE_MARKER = `impr-cap-over-${randomUUID().slice(0, 8)}`;
const AGENT_A = `${SUITE_MARKER}-a`;
const AGENT_B = `${SUITE_MARKER}-b`;

// Head of daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE, typed out so a monitor
// pattern that moves away from the daemon's format goes red here. A reworded template
// does not: the tie to the template itself is autoagent/test/test_apply_cap_record_pin.py.
const capStamp = (applied: number) =>
  `repeat-apply cap: ${applied} applied proposals (cap 3) did NOT abate the signal`;
const RETIRED_RULE_REASON =
  "non-promptable signal: an operational counter no agent-body sentence can abate";

const SEED_ROWS = [
  { agent: AGENT_A, status: "rejected", reason: capStamp(3) },
  { agent: AGENT_A, status: "rejected", reason: `${RETIRED_RULE_REASON} — earlier record: ${capStamp(5)}` },
  { agent: AGENT_B, status: "rejected", reason: `${RETIRED_RULE_REASON} — earlier record: ${capStamp(11)}` },
  { agent: AGENT_B, status: "rejected", reason: RETIRED_RULE_REASON },
  { agent: AGENT_B, status: "rejected", reason: `${RETIRED_RULE_REASON}; the repeat-apply cap fired on this family before` },
  { agent: AGENT_A, status: "identified", reason: `reopened by hand; was: ${capStamp(4)}` },
];
const signature = (index: number) => `${SUITE_MARKER}-sig-${index}`;

interface Bucket {
  cause: string;
  label: string;
  count: number;
  agents: number;
  hint: string;
}

interface ParkedRow {
  pattern_signature: string;
  cause: string;
  cap_record: { applied_proposals: number; overwritten_by: string | null } | null;
}

interface LearningLogBody {
  apply_cap_state: {
    capped_patterns: number;
    capped_agents: number;
    overwritten_patterns: number;
    rearm_hint: string | null;
  };
  loop_suppression_state: { parked: Bucket[]; parked_patterns: ParkedRow[] };
}

let app: FastifyInstance;
let tmpRoot: string;
let dbReady = false;
let body: LearningLogBody;

before(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), REGISTRY_DIR_PREFIX));
  const registryPath = join(tmpRoot, "agent-registry.json");
  const entry = { domains: ["test"], phase: "implementation", dual_phase: false };
  await writeFile(
    registryPath,
    JSON.stringify({ $schema: "agent-registry", version: "1.1", agents: { [AGENT_A]: entry, [AGENT_B]: entry } }),
    "utf8",
  );
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  app = Fastify({ logger: false });
  await registerImprovementRoutes(app);
  await app.ready();

  // The skip gate covers one condition only: no database. The seed and the route call
  // below propagate as failures, so a broken read cannot report green by skipping.
  try {
    await getPrisma().$queryRaw`SELECT 1 FROM core.learning_log LIMIT 1`;
    dbReady = true;
  } catch (error) {
    console.error("[impr-cap-over] Postgres unreachable — tests will skip:", error);
    return;
  }
  await lockTableWrites("learning-log");
  await seed();
  const res = await app.inject({ method: "GET", url: "/api/improvement/learning-log?limit=200" });
  assert.strictEqual(res.statusCode, 200, "must be 200");
  body = res.json() as LearningLogBody;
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
        DELETE FROM core.learning_log WHERE pattern_signature LIKE ${`${SUITE_MARKER}%`}
      `;
    } catch (error) {
      console.error("[impr-cap-over cleanup] DB scrub failed:", error);
    }
  }
  await unlockTableWrites("learning-log");
  await disconnectPrisma();
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, REGISTRY_DIR_PREFIX);
});

async function seed(): Promise<void> {
  const prisma = getPrisma();
  for (const [i, row] of SEED_ROWS.entries()) {
    await prisma.$executeRaw`
      INSERT INTO core.learning_log
        (discovered_date, pattern_signature, frequency, agent, status, approval_tier,
         last_updated, last_transition_reason)
      VALUES
        (CURRENT_DATE, ${signature(i)}, ${i + 1}::int, ${row.agent},
         ${row.status}::core."LearningStatus", 'auto'::core."ApprovalTier", NOW(), ${row.reason})
    `;
  }
}

function parkedRow(index: number): ParkedRow | undefined {
  return body.loop_suppression_state.parked_patterns.find(
    (row) => row.pattern_signature === signature(index),
  );
}

function bucket(cause: string): Bucket | undefined {
  return body.loop_suppression_state.parked.find((b) => b.cause === cause);
}

test("a closed row is classified by the cap record its reason still carries", (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  assert.deepStrictEqual(
    [0, 1, 2, 3, 4].map((index) => parkedRow(index)?.cause),
    [
      "repeat-apply-cap",
      "repeat-apply-cap-overwritten",
      "repeat-apply-cap-overwritten",
      "non-promptable",
      "non-promptable",
    ],
    "the record decides for rows 1 and 2; a row without one keeps its opening words' cause",
  );
  assert.strictEqual(parkedRow(5), undefined, "an open row is not a held row, record or not");
});

test("the overwritten rows have a bucket of their own that asks for an owner decision", (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  const overwritten = bucket("repeat-apply-cap-overwritten");
  assert.strictEqual(overwritten?.count, 2);
  assert.strictEqual(overwritten?.agents, 2);
  assert.match(overwritten?.hint ?? "", /owner decides/, "the open decision is named");
  assert.doesNotMatch(overwritten?.hint ?? "", /nothing to do/i);
  assert.strictEqual(bucket("non-promptable")?.count, 2, "the retired rule keeps its own rows");
  assert.match(bucket("non-promptable")?.hint ?? "", /Nothing to do/, "and its own text");
  assert.strictEqual(bucket("repeat-apply-cap")?.count, 1);
});

test("the cap counter counts the overwritten rows and says how many they are", (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  assert.strictEqual(body.apply_cap_state.capped_patterns, 3, "one plain cap and two overwritten");
  assert.strictEqual(body.apply_cap_state.capped_agents, 2);
  assert.strictEqual(body.apply_cap_state.overwritten_patterns, 2);
  assert.ok(body.apply_cap_state.rearm_hint, "a capped row keeps the banner's warning");
});

test("a held row carries its cap record: the applied count and the rule stamped over it", (t) => {
  if (!dbReady) return t.skip("DB unavailable");
  assert.deepStrictEqual(parkedRow(1)?.cap_record, {
    applied_proposals: 5,
    overwritten_by: "Non-promptable signal (retired)",
  });
  assert.strictEqual(parkedRow(2)?.cap_record?.applied_proposals, 11);
  assert.deepStrictEqual(
    parkedRow(0)?.cap_record,
    { applied_proposals: 3, overwritten_by: null },
    "nothing is stamped over a record that opens its reason",
  );
  assert.strictEqual(parkedRow(3)?.cap_record, null);
  assert.strictEqual(parkedRow(4)?.cap_record, null, "prose about the cap is not a record");
});

