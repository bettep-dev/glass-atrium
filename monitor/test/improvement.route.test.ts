// Integration tests for /api/improvement (unified endpoint).
//
// Runner: node:test (built-in) via tsx — MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/improvement.route.test.ts
//
// Coverage:
//   - GET /api/improvement happy path · 200 + shape
//   - GET /api/improvement?tier=auto · 200 + tier filter narrowing
//   - GET /api/improvement actionable_proposals · safety-tier + non-terminal only
//   - GET /api/improvement · a safety-routed row lands in the safety column, an auto row in auto
//   - GET /api/improvement?limit=200 (max) · 200 + bounded
//   - GET /api/improvement invalid query · 400 invalid_param
//   - GET /api/improvement/stats · 200 + shape + cache hit on 2nd call
//   - GET /api/improvement/stats · latest_cycle_started_at = unwindowed last autoagent cycle start
//
// Test infra:
//   - DB: the test database test/lib/select-test-db.ts selects · insert cases scrub
//     their own rows in `finally`.
//   - App: stripped Fastify (improvement route only) + app.inject() — no port binding.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { APPROVE_TOKEN_ENV, getApproveTokenDir } from "../src/server/approve-token.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import {
  buildAgentMembershipFilter,
  loadCanonicalAgentKeys,
  resetAgentRegistryCache,
} from "../src/server/agents/registry.js";
import {
  __resetImprovementStatsCacheForTests,
  registerImprovementRoutes,
} from "../src/server/routes/improvement.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const IMPROVEMENT_APPLY_STUB_DIR_PREFIX = "improvement-apply-stub-";
const IMPROVEMENT_DATA_ROOT_DIR_PREFIX = "improvement-data-root-";

// The page-origin hook gates this route: the monitor page sends same-origin fetch metadata, so these rows do too.
const PAGE_HEADERS = { "sec-fetch-site": "same-origin" } as const;

let app: FastifyInstance;

// Temp dir holding the daemon-apply stub scripts (one per exit-code branch).
// AUTOAGENT_APPLY_SCRIPT points handleApprove at a chosen stub at call-time.
let stubDir: string;

// The approve route writes its one-use record under the data root → every approve below lands in
// this temp root, never the machine's own.
let dataRoot: string;
let dataRootBefore: string | undefined;

// Writes an executable stub that echoes its argv to stderr then exits `code`.
// Used to drive each approve exit-code branch deterministically (no real daemon).
function writeExitStub(name: string, code: number): string {
  const scriptPath = path.join(stubDir, name);
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nprintf 'stub %s args: %s\\n' "${name}" "$*" >&2\nexit ${code}\n`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

// Like writeExitStub but with a caller-supplied extra stderr line — drives the
// exit-13 (regen-invalid) branch, whose response parses the failing pre-verify
// axes out of daemon-apply.sh's loud-fail stderr line.
function writeStderrStub(name: string, code: number, stderrLine: string): string {
  const scriptPath = path.join(stubDir, name);
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nprintf '%s\\n' "${stderrLine}" >&2\nexit ${code}\n`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

// Like writeExitStub but records the argv it was handed. The approve route's actor
// hand-off never reaches the HTTP response, so the spawn boundary is the only place
// it is observable.
function writeArgvCaptureStub(name: string, code: number): { script: string; argvPath: string } {
  const scriptPath = path.join(stubDir, name);
  const argvPath = `${scriptPath}.argv`;
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >${JSON.stringify(argvPath)}\nexit ${code}\n`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return { script: scriptPath, argvPath };
}

before(async () => {
  __resetImprovementStatsCacheForTests();
  stubDir = mkdtempSync(path.join(tmpdir(), IMPROVEMENT_APPLY_STUB_DIR_PREFIX));
  dataRoot = mkdtempSync(path.join(tmpdir(), IMPROVEMENT_DATA_ROOT_DIR_PREFIX));
  dataRootBefore = process.env.GA_DATA_ROOT;
  process.env.GA_DATA_ROOT = dataRoot;
  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  await registerImprovementRoutes(app);
  await app.ready();
});

after(async () => {
  delete process.env.AUTOAGENT_APPLY_SCRIPT;
  if (dataRootBefore === undefined) {
    delete process.env.GA_DATA_ROOT;
  } else {
    process.env.GA_DATA_ROOT = dataRootBefore;
  }
  if (stubDir) {
    deleteTempDirectory(stubDir, IMPROVEMENT_APPLY_STUB_DIR_PREFIX);
  }
  if (dataRoot) {
    deleteTempDirectory(dataRoot, IMPROVEMENT_DATA_ROOT_DIR_PREFIX);
  }
  try {
    await app.close();
  } catch {
    // best-effort
  }
  await disconnectPrisma();
});

// GET /api/improvement
test("GET /api/improvement: happy path — 200 + complete shape", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?limit=10" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    fetched_at: string;
    window_days: number;
    filter: {
      limit: number;
      window_days: number;
      tier: string | null;
      agent: string | null;
    };
    tier_distribution: { auto: number; safety: number };
    outcome_summary: {
      total_records: number;
      by_metric: Record<string, number>;
      by_result: Record<string, number>;
      review_flag_count: number;
    };
    ctm_epm_buckets: { ctm_count: number; epm_count: number };
    proposals: Array<{
      id: number;
      cycle_date: string;
      approval_tier: string;
      status: string;
      target_agent: string | null;
      pattern_label: string;
    }>;
    join_meta: {
      linked_agent_count: number;
      orphan_proposals: number;
    };
  };

  // Top-level shape — every documented key present.
  assert.ok(/\d{4}-\d{2}-\d{2}T/.test(body.fetched_at), "fetched_at is ISO");
  assert.strictEqual(body.window_days, 30, "window_days defaults to 30");
  assert.strictEqual(body.filter.limit, 10);
  assert.strictEqual(body.filter.tier, null);
  assert.strictEqual(body.filter.agent, null);

  // tier_distribution always has both keys (zero-init).
  assert.ok(typeof body.tier_distribution.auto === "number");
  assert.ok(typeof body.tier_distribution.safety === "number");
  assert.ok(body.tier_distribution.auto >= 0);
  assert.ok(body.tier_distribution.safety >= 0);

  // outcome_summary skeleton — 9 task_type keys (canonical set) + 5 result keys
  // always present (zero-init).
  for (const k of [
    "bug-fix", "feature", "refactor", "research", "plan",
    "review", "diagnosis", "doc", "cleanup",
  ]) {
    assert.ok(k in body.outcome_summary.by_metric, `by_metric.${k} present`);
  }
  for (const k of ["done", "done_with_concerns", "blocked", "needs_context", "fail"]) {
    assert.ok(k in body.outcome_summary.by_result, `by_result.${k} present`);
  }
  assert.ok(body.outcome_summary.total_records >= 0);
  assert.ok(body.outcome_summary.review_flag_count >= 0);

  // CTM/EPM buckets — non-negative integers.
  assert.ok(body.ctm_epm_buckets.ctm_count >= 0);
  assert.ok(body.ctm_epm_buckets.epm_count >= 0);

  // proposals bounded by limit.
  assert.ok(Array.isArray(body.proposals));
  assert.ok(body.proposals.length <= 10);

  // join_meta — DISTINCT-agent count; record-level linkage is unmeasurable (no
  // proposal→outcome FK), so only an agent-level counter is exposed.
  assert.ok(Number.isInteger(body.join_meta.linked_agent_count));
  assert.ok(body.join_meta.linked_agent_count >= 0);
  assert.ok(body.join_meta.orphan_proposals >= 0);
  assert.ok(body.join_meta.orphan_proposals <= body.proposals.length);

  // Each proposal row carries the 2-tier surface (auto or safety only).
  for (const p of body.proposals) {
    assert.ok(["auto", "safety"].includes(p.approval_tier), `tier in 2-tier set: ${p.approval_tier}`);
  }
});

test("GET /api/improvement?tier=auto: filter narrows to auto-tier proposals", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?tier=auto&limit=50" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    filter: { tier: string | null };
    proposals: Array<{ approval_tier: string }>;
  };
  assert.strictEqual(body.filter.tier, "auto");
  for (const p of body.proposals) {
    assert.strictEqual(p.approval_tier, "auto", `proposals filtered to tier=auto`);
  }
});

test("GET /api/improvement?tier=safety: filter narrows to safety-tier proposals", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?tier=safety&limit=50" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    filter: { tier: string | null };
    proposals: Array<{ approval_tier: string }>;
  };
  assert.strictEqual(body.filter.tier, "safety");
  for (const p of body.proposals) {
    assert.strictEqual(p.approval_tier, "safety", `proposals filtered to tier=safety`);
  }
});

// actionable_proposals feeds ONLY the "Awaiting approval" (safety) column.
// Auto-tier is terminal by construction (daemon resolve_floor_terminalization),
// so the former auto+pending "New suggestions" limbo no longer exists — the
// actionable feed is hard-gated to the safety tier set regardless of the `tier`
// param. Invariant: every actionable row is safety-tier AND non-terminal status.
test("GET /api/improvement: actionable_proposals is safety-tier + non-terminal only", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?limit=50" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    actionable_proposals: Array<{ approval_tier: string; status: string }>;
  };
  assert.ok(Array.isArray(body.actionable_proposals), "actionable_proposals is an array");
  for (const p of body.actionable_proposals) {
    assert.strictEqual(
      p.approval_tier,
      "safety",
      `actionable row folds to safety tier (no auto): ${p.approval_tier}`,
    );
    assert.ok(
      ["pending", "snoozed"].includes(p.status),
      `actionable row is non-terminal: ${p.status}`,
    );
  }
});

// The actionable feed ignores the `tier=auto` param — auto has no actionable
// surface, so requesting it must still yield zero auto rows (never re-open the
// removed "New suggestions" column via a query param).
test("GET /api/improvement?tier=auto: actionable_proposals stays empty of auto rows", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?tier=auto&limit=50" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    actionable_proposals: Array<{ approval_tier: string }>;
  };
  for (const p of body.actionable_proposals) {
    assert.strictEqual(
      p.approval_tier,
      "safety",
      `tier=auto must not surface auto actionable rows: ${p.approval_tier}`,
    );
  }
});

// The dual-write writer stores a safety-routed proposal under 'user', never 'auto'
// (scripts/_pg_dual_write_daemon.py → _APPROVAL_TIER_TO_ENUM).
// A one-agent registry fixture scopes every surface to this test's two rows.
test("GET /api/improvement: a safety-routed proposal counts in the safety column, an auto one in auto", async () => {
  const prisma = getPrisma();
  const agent = `__test_safety_column_${process.pid}__`;
  const registryPath = path.join(stubDir, "agent-registry.json");
  writeFileSync(registryPath, JSON.stringify({ agents: { [agent]: { domains: ["test"] } } }), "utf8");
  const priorRegistryPath = process.env.AGENT_REGISTRY_PATH;
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();
  const insert = async (
    tier: "user" | "auto",
    status: "pending" | "applied",
  ): Promise<number> => {
    const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO core.autoagent_proposals
        (cycle_date, pattern_label, target_file, target_agent, classification,
         approval_tier, status, pre_verify_passed, source_file, source_file_mtime)
      VALUES
        (CURRENT_DATE, ${agent}, ${`/__test__/safety-column-${tier}.md`}, ${agent},
         'apply'::core."ProposalClassification", CAST(${tier} AS core."ApprovalTier"),
         CAST(${status} AS core."ProposalStatus"), TRUE, '/__test__/source.md', 0)
      RETURNING id
    `;
    const inserted = rows[0];
    assert.ok(inserted !== undefined, "fixture insert returned a row");
    return Number(inserted.id);
  };
  try {
    const id = {
      safety: await insert("user", "pending"),
      auto: await insert("auto", "applied"),
    };
    const res = await app.inject({ method: "GET", url: "/api/improvement?limit=50" });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as {
      tier_distribution: { auto: number; safety: number };
      proposals: Array<{ id: number; approval_tier: string }>;
      actionable_proposals: Array<{ id: number; approval_tier: string }>;
    };
    const buildTierById = (rows: Array<{ id: number; approval_tier: string }>): Record<number, string> =>
      Object.fromEntries(rows.map((p) => [p.id, p.approval_tier]));
    assert.deepStrictEqual(body.tier_distribution, { auto: 1, safety: 1 }, "tier_distribution");
    assert.deepStrictEqual(
      buildTierById(body.proposals),
      { [id.safety]: "safety", [id.auto]: "auto" },
      "proposals[].approval_tier",
    );
    assert.deepStrictEqual(
      buildTierById(body.actionable_proposals),
      { [id.safety]: "safety" },
      "the Awaiting approval feed",
    );
  } finally {
    await prisma.$executeRaw`DELETE FROM core.autoagent_proposals WHERE target_agent = ${agent}`;
    if (priorRegistryPath === undefined) {
      delete process.env.AGENT_REGISTRY_PATH;
    } else {
      process.env.AGENT_REGISTRY_PATH = priorRegistryPath;
    }
    resetAgentRegistryCache();
  }
});

test("GET /api/improvement?window=30d: trailing-d window form accepted", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?window=30d&limit=5" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { window_days: number };
  assert.strictEqual(body.window_days, 30);
});

// Poisoned-window exclusion — rows flagged poisoned_window must never feed an
// outcome aggregate. Ground truth is computed live from PG immediately before
// AND after the API call (bracket) so a concurrent outcome insert/age-out
// during the test cannot flake the equality.
interface NonPoisonedCounts {
  total: number;
  reviewFlagged: number;
  codeFail30d: number;
}

async function countNonPoisoned30d(): Promise<NonPoisonedCounts> {
  const prisma = getPrisma();
  // T9 — the tier_breakdown cohort scopes to the POSITIVE registry allowlist
  // (agent IN loadAgentRegistry()) rather than the retired 3-item infra denylist.
  // outcome_summary (total / review_flagged) is now ALSO registry-scoped by
  // default — the outcomeWhere AND-tail added alongside T9 closes the gap this
  // helper's comment used to describe as intentionally ungated — so every bucket
  // here mirrors the API by reusing the same shared helper + keys (fixed 30d
  // window, poisoned_window=FALSE).
  const agentAllowlist = buildAgentMembershipFilter(await loadCanonicalAgentKeys());
  const rows = await prisma.$queryRaw<
    Array<{ total: bigint; review_flagged: bigint; code_fail_30d: bigint }>
  >`
    SELECT
      COUNT(*) FILTER (WHERE poisoned_window = FALSE ${agentAllowlist})::bigint AS total,
      COUNT(*) FILTER (
        WHERE poisoned_window = FALSE AND review_flag = TRUE
          ${agentAllowlist}
      )::bigint AS review_flagged,
      COUNT(*) FILTER (
        WHERE poisoned_window = FALSE AND metric_pass = FALSE AND baseline_pre_3tier IS NULL
          ${agentAllowlist}
      )::bigint AS code_fail_30d
    FROM core.outcomes
    WHERE record_ts > NOW() - INTERVAL '30 days'
  `;
  const row = rows[0];
  assert.ok(row !== undefined, "non-poisoned aggregate row present");
  return {
    total: Number(row.total),
    reviewFlagged: Number(row.review_flagged),
    codeFail30d: Number(row.code_fail_30d),
  };
}

function assertWithinBracket(actual: number, a: number, b: number, label: string): void {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  assert.ok(
    actual >= lo && actual <= hi,
    `${label}=${actual} expected within non-poisoned ground-truth bracket [${lo}, ${hi}]`,
  );
}

test("GET /api/improvement: outcome aggregates exclude poisoned_window rows", async () => {
  const before = await countNonPoisoned30d();
  const res = await app.inject({ method: "GET", url: "/api/improvement?limit=5" });
  assert.strictEqual(res.statusCode, 200);
  const after = await countNonPoisoned30d();
  const body = res.json() as {
    outcome_summary: { total_records: number; review_flag_count: number };
    tier_breakdown_30d: { code_based_fail_30d: number };
  };
  assertWithinBracket(
    body.outcome_summary.total_records,
    before.total,
    after.total,
    "total_records",
  );
  assertWithinBracket(
    body.outcome_summary.review_flag_count,
    before.reviewFlagged,
    after.reviewFlagged,
    "review_flag_count",
  );
  assertWithinBracket(
    body.tier_breakdown_30d.code_based_fail_30d,
    before.codeFail30d,
    after.codeFail30d,
    "code_based_fail_30d",
  );
});

test("GET /api/improvement?tier=bogus: 400 invalid_param", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?tier=bogus" });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; param: string };
  assert.strictEqual(body.error, "invalid_param");
  assert.strictEqual(body.param, "tier");
});

test("GET /api/improvement?limit=999: 400 invalid_param (over cap)", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?limit=999" });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; param: string };
  assert.strictEqual(body.error, "invalid_param");
  assert.strictEqual(body.param, "limit");
});

test("GET /api/improvement?window=999: 400 invalid_param (over cap)", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?window=999" });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; param: string };
  assert.strictEqual(body.param, "window");
});

// findUnknownQueryKey / IMPROVEMENT_QUERY_KEYS — an unrecognized querystring key
// (e.g. a misspelled or legacy `window_days`) must be rejected loudly rather
// than silently falling through with the `window` default in effect.
test("GET /api/improvement?window_days=30: 400 invalid_param naming the unknown key", async () => {
  const res = await app.inject({ method: "GET", url: "/api/improvement?window_days=30" });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; param: string };
  assert.strictEqual(body.error, "invalid_param");
  assert.strictEqual(body.param, "window_days");
});

// Happy-path regression guard — the 4 accepted keys together must never trip
// the unknown-key rejection just added above.
test("GET /api/improvement?limit&window&tier&agent: accepted keys still parse — 200", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/improvement?limit=5&window=30d&tier=safety&agent=dev-node",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { window_days: number };
  assert.strictEqual(body.window_days, 30);
});

// GET /api/improvement/stats
test("GET /api/improvement/stats: happy path — 200 + complete shape", async () => {
  __resetImprovementStatsCacheForTests();
  const res = await app.inject({ method: "GET", url: "/api/improvement/stats" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    fetched_at: string;
    tier_distribution: { auto: number; safety: number };
    applied_last_7d: number;
    rejected_last_7d: number;
    applied_all_time: number;
    rejected_all_time: number;
    review_flag_last_7d: number;
    haiku_skipped_rate: number;
    zero_apply_cycle_rate: number;
    cycle_total_7d: number;
    cycles_generated_applied_7d: number;
    cycles_generated_not_applied_7d: number;
    cycles_nothing_generated_7d: number;
  };
  assert.ok(/\d{4}-\d{2}-\d{2}T/.test(body.fetched_at));
  assert.ok(typeof body.tier_distribution.auto === "number");
  assert.ok(typeof body.tier_distribution.safety === "number");
  assert.ok(body.applied_last_7d >= 0);
  assert.ok(body.rejected_last_7d >= 0);
  // No-window lifetime counts are present and integral; each is a superset of its
  // 7d window (no date restriction), so all-time >= last_7d for both statuses.
  assert.ok(Number.isInteger(body.applied_all_time) && body.applied_all_time >= 0);
  assert.ok(Number.isInteger(body.rejected_all_time) && body.rejected_all_time >= 0);
  assert.ok(
    body.applied_all_time >= body.applied_last_7d,
    "applied_all_time is a superset of applied_last_7d",
  );
  assert.ok(
    body.rejected_all_time >= body.rejected_last_7d,
    "rejected_all_time is a superset of rejected_last_7d",
  );
  assert.ok(body.review_flag_last_7d >= 0);
  // haiku_skipped_rate is a [0, 1] ratio; zero_apply_cycle_rate is its honest rename (F13).
  assert.ok(body.haiku_skipped_rate >= 0 && body.haiku_skipped_rate <= 1);
  assert.strictEqual(
    body.zero_apply_cycle_rate,
    body.haiku_skipped_rate,
    "zero_apply_cycle_rate alias equals haiku_skipped_rate",
  );
  // 3-way cycle decomposition partitions cycle_total_7d exactly (F13).
  assert.ok(Number.isInteger(body.cycle_total_7d) && body.cycle_total_7d >= 0);
  assert.strictEqual(
    body.cycles_generated_applied_7d +
      body.cycles_generated_not_applied_7d +
      body.cycles_nothing_generated_7d,
    body.cycle_total_7d,
    "3-way decomposition partitions total cycles",
  );
  // zero-apply numerator = the two zero-applied buckets.
  if (body.cycle_total_7d > 0) {
    const expectedRate =
      (body.cycles_generated_not_applied_7d + body.cycles_nothing_generated_7d) /
      body.cycle_total_7d;
    assert.ok(
      Math.abs(body.zero_apply_cycle_rate - expectedRate) < 1e-3,
      "zero_apply_cycle_rate consistent with decomposition buckets",
    );
  }
});

// The status tile answers "when did the loop last run". The day-truncated
// latest-cycle date the corpus-audit payload carries cannot: a cycle that ran at
// 04:00 and one that has not run at all today render as the same string. Window-free
// on purpose — a windowed timestamp goes silent exactly when the loop has been quiet
// longest, which is when the answer matters.
test("GET /api/improvement/stats: latest_cycle_started_at is the last autoagent cycle start, unwindowed", async () => {
  __resetImprovementStatsCacheForTests();
  const prisma = getPrisma();
  const maxStartedAt = async (): Promise<string | null> => {
    const rows = await prisma.$queryRaw<Array<{ started_at: Date | null }>>`
      SELECT MAX(started_at) AS started_at
      FROM core.daemon_runs
      WHERE daemon_name = 'autoagent'
    `;
    const value = rows[0]?.started_at ?? null;
    return value === null ? null : value.toISOString();
  };
  // Bracketed like review_flag_last_7d — a live cycle row may land mid-test.
  const startBefore = await maxStartedAt();
  const res = await app.inject({ method: "GET", url: "/api/improvement/stats" });
  assert.strictEqual(res.statusCode, 200);
  const startAfter = await maxStartedAt();
  const body = res.json() as { latest_cycle_started_at: string | null };
  assert.ok(
    body.latest_cycle_started_at === startBefore || body.latest_cycle_started_at === startAfter,
    `latest_cycle_started_at ${body.latest_cycle_started_at} matches neither the pre (${startBefore}) ` +
      `nor the post (${startAfter}) MAX(started_at) of the autoagent cycles`,
  );
  if (body.latest_cycle_started_at !== null) {
    // Time of day present — a day-truncated date is the state this field replaces.
    assert.match(body.latest_cycle_started_at, /T\d{2}:\d{2}:\d{2}/);
    assert.ok(
      Date.parse(body.latest_cycle_started_at) <= Date.now(),
      "a cycle cannot have started in the future",
    );
  }
});

test("GET /api/improvement/stats: review_flag_last_7d excludes poisoned_window rows", async () => {
  __resetImprovementStatsCacheForTests();
  const prisma = getPrisma();
  const countReviewFlag7d = async (): Promise<number> => {
    const rows = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(*)::bigint AS total
      FROM core.outcomes
      WHERE record_ts > NOW() - INTERVAL '7 days'
        AND poisoned_window = FALSE
        AND review_flag = TRUE
    `;
    return Number(rows[0]?.total ?? 0n);
  };
  const before = await countReviewFlag7d();
  const res = await app.inject({ method: "GET", url: "/api/improvement/stats" });
  assert.strictEqual(res.statusCode, 200);
  const after = await countReviewFlag7d();
  const body = res.json() as { review_flag_last_7d: number };
  assertWithinBracket(body.review_flag_last_7d, before, after, "review_flag_last_7d");
});

// Verdict-only counts: an unadjudicated row reached no verdict → never counted.
// The rejected row beside it fails a reader stuck at 0.
// Siblings insert + delete rejected rows mid-read → a SHARE lock holds writers off.
// The before/after bracket absorbs only a midnight crossing.
test("GET /api/improvement/stats: rejected counts take a rejected row and never an unadjudicated one", async () => {
  const prisma = getPrisma();
  const label = `__test_stats_verdict_${process.pid}__`;
  const insertToday = async (status: "rejected" | "unadjudicated"): Promise<void> => {
    await prisma.$executeRaw`
      INSERT INTO core.autoagent_proposals
        (cycle_date, pattern_label, target_file, classification, approval_tier, status,
         source_file, source_file_mtime)
      VALUES
        (CURRENT_DATE, ${label}, ${`/__test__/stats-verdict-${status}.md`},
         'reject'::core."ProposalClassification", 'auto'::core."ApprovalTier",
         CAST(${status} AS core."ProposalStatus"), '/__test__/source.md', 0)
    `;
  };
  try {
    await insertToday("unadjudicated");
    await insertToday("rejected");
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE core.autoagent_proposals IN SHARE MODE`;
        // statement_timestamp, not CURRENT_DATE: the latter is frozen at transaction start.
        const countVerdictOnly = async (): Promise<[number, number]> => {
          const rows = await tx.$queryRaw<Array<{ last_7d: bigint; all_time: bigint }>>`
            SELECT
              COUNT(*) FILTER (
                WHERE cycle_date >= statement_timestamp()::date - INTERVAL '7 days'
              )::bigint AS last_7d,
              COUNT(*)::bigint AS all_time
            FROM core.autoagent_proposals
            WHERE status = 'rejected'::core."ProposalStatus"
          `;
          return [Number(rows[0]?.last_7d ?? 0n), Number(rows[0]?.all_time ?? 0n)];
        };
        const [last7dBefore, allTimeBefore] = await countVerdictOnly();
        __resetImprovementStatsCacheForTests();
        const res = await app.inject({ method: "GET", url: "/api/improvement/stats" });
        const [last7dAfter, allTimeAfter] = await countVerdictOnly();
        assert.strictEqual(res.statusCode, 200);
        const body = res.json() as { rejected_last_7d: number; rejected_all_time: number };
        assertWithinBracket(body.rejected_last_7d, last7dBefore, last7dAfter, "rejected_last_7d");
        assert.strictEqual(allTimeAfter, allTimeBefore, "the SHARE lock holds every writer off");
        assert.strictEqual(body.rejected_all_time, allTimeBefore, "rejected_all_time");
      },
      { maxWait: 30_000, timeout: 30_000 },
    );
  } finally {
    await prisma.$executeRaw`DELETE FROM core.autoagent_proposals WHERE pattern_label = ${label}`;
    __resetImprovementStatsCacheForTests();
  }
});

test("GET /api/improvement/stats: 30s in-process cache returns identical payload", async () => {
  __resetImprovementStatsCacheForTests();
  const first = await app.inject({ method: "GET", url: "/api/improvement/stats" });
  assert.strictEqual(first.statusCode, 200);
  const second = await app.inject({ method: "GET", url: "/api/improvement/stats" });
  assert.strictEqual(second.statusCode, 200);
  // Same fetched_at on cached hit — cache returns identical object reference.
  const firstBody = first.json() as { fetched_at: string };
  const secondBody = second.json() as { fetched_at: string };
  assert.strictEqual(secondBody.fetched_at, firstBody.fetched_at, "cached payload reused");
});

// POST /api/improvement/:id/approve (exit-code branches).
// The handler shells out to daemon-apply.sh --proposal-id; we point it at a
// per-test stub (AUTOAGENT_APPLY_SCRIPT) that exits with the branch code. The
// stub does NOT touch PG — the daemon's own status flip is out of this route's
// scope (these tests verify the exit-code → HTTP mapping, not the apply).

test("POST approve: an apply script still running past the timeout is ended with its children → 504 apply_error", async () => {
  const scriptPath = path.join(stubDir, "apply-hangs.sh");
  // the script's own child holds the output pipes, as a real apply's python and git children do
  writeFileSync(scriptPath, "#!/usr/bin/env bash\nsleep 6\nexit 0\n", "utf8");
  chmodSync(scriptPath, 0o755);
  process.env.AUTOAGENT_APPLY_SCRIPT = scriptPath;
  process.env.AUTOAGENT_APPLY_TIMEOUT_MS = "300";
  const started = Date.now();
  try {
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 504, res.body);
    assert.strictEqual((res.json() as { status: string }).status, "apply_error");
    assert.ok(Date.now() - started < 4000, "the route answers at the timeout, not when the child's children exit");
  } finally {
    delete process.env.AUTOAGENT_APPLY_TIMEOUT_MS;
  }
});

test("POST approve: exit 0 → 200 { status: 'applied' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-ok.sh", 0);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { id: number; status: string };
  assert.strictEqual(body.id, 4242);
  assert.strictEqual(body.status, "applied");
});

test("POST approve: exit 8 → 409 { status: 'noop' } (already terminal / idempotent)", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-noop.sh", 8);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 409);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "noop");
  assert.strictEqual(body.id, 4242);
  assert.match(body.reason, /already terminal/, "exit 8 means already terminal only");
  assert.doesNotMatch(body.reason, /not found/, "a missing id is exit 19, never folded into exit 8");
});

test("POST approve: exit 9 → 422 { status: 'apply_failed', reason: 'needs_regen' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-fail.sh", 9);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 422);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "apply_failed");
  assert.strictEqual(body.reason, "needs_regen");
});

// --- regen-on-accept exit-code branches (10/11/12/13/14) ---------------------

test("POST approve: exit 10 → 200 { status: 'applied', regenerated: true }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-after-regen.sh", 10);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { id: number; status: string; regenerated?: boolean };
  assert.strictEqual(body.id, 4242);
  assert.strictEqual(body.status, "applied");
  assert.strictEqual(body.regenerated, true);
});

test("POST approve: exit 12 → 200 { status: 'applied', already_applied: true }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-already.sh", 12);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { id: number; status: string; already_applied?: boolean };
  assert.strictEqual(body.status, "applied");
  assert.strictEqual(body.already_applied, true);
});

test("POST approve: exit 11 → 422 { status: 'regen_failed' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-regen-failed.sh", 11);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 422);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "regen_failed");
  assert.strictEqual(body.id, 4242);
  assert.ok(body.reason.length > 0, "regen_failed carries a human reason");
});

test("POST approve: exit 13 → 422 { status: 'regen_invalid', axes: {C3:false} } (parsed from stderr)", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-regen-invalid.sh",
    13,
    "[daemon-apply] auto-regen: id=4242 INVALID — pre-verify failed, row left pending (axes: C1=true,C2=true,C3=false,C4=true)",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 422);
  const body = res.json() as {
    status: string;
    id: number;
    reason: string;
    axes?: { C1?: boolean; C2?: boolean; C3?: boolean; C4?: boolean };
  };
  assert.strictEqual(body.status, "regen_invalid");
  assert.strictEqual(body.reason, "pre-verify failed");
  assert.deepStrictEqual(body.axes, { C1: true, C2: true, C3: false, C4: true });
});

test("POST approve: exit 13 with no parseable axes → 422 { status: 'regen_invalid' } (axes omitted)", async () => {
  // Garbled / axes-free stderr → the parser yields undefined → `axes` is omitted
  // gracefully (no empty object, no crash).
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-regen-invalid-noaxes.sh",
    13,
    "[daemon-apply] auto-regen: id=4242 INVALID — pre-verify failed (no axis dump)",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 422);
  const body = res.json() as { status: string; reason: string; axes?: unknown };
  assert.strictEqual(body.status, "regen_invalid");
  assert.strictEqual(body.reason, "pre-verify failed");
  assert.strictEqual(body.axes, undefined, "axes omitted when not parseable");
});

test("POST approve: exit 14 → 422 { status: 'unrecoverable' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-unrecoverable.sh", 14);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 422);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "unrecoverable");
  assert.ok(body.reason.length > 0, "unrecoverable carries a human reason");
});

// --- parked-pattern guard refusal (exit 18) ----------------------------------

test("POST approve: exit 18 → 409 { status: 'parked_pattern' } naming the parked rows and the Reject way out", async () => {
  // daemon-apply.sh set_parked_verdict's refusal line verbatim — a drifted parse fails here.
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-parked-pattern.sh",
    18,
    "[daemon-apply] parked-pattern guard REFUSED proposal id=4242 — every covering pattern row is terminal (rows 5120:rejected, 7:applied); nothing applied, proposal left as it was. Reject it from the monitor if it should not stay queued.",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 409);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "parked_pattern");
  assert.strictEqual(body.id, 4242);
  assert.ok(body.reason.includes("5120:rejected, 7:applied"), "reason names every parked row");
  assert.match(body.reason, /\bReject\b/, "reason points to the Reject action");
});

test("POST approve: exit 18 with no parseable rows → 409 { status: 'parked_pattern' } still pointing to Reject", async () => {
  // A rows tail that is not id:status tokens — stderr text must not ride into the reason.
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-parked-pattern-norows.sh",
    18,
    "[daemon-apply] parked-pattern guard REFUSED proposal id=4242 — every covering pattern row is terminal (rows <unreadable>); nothing applied",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 409);
  const body = res.json() as { status: string; reason: string };
  assert.strictEqual(body.status, "parked_pattern");
  assert.match(body.reason, /\bReject\b/, "the way out survives a garbled line");
  assert.doesNotMatch(body.reason, /\(rows /, "no rows tail is appended from an unparseable line");
});

// --- single-path lookup and generation-outcome exits (19/20/21/23) -----------

test("POST approve: exit 19 → 404 { status: 'not_found' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-not-found.sh", 19);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 404);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "not_found");
  assert.strictEqual(body.id, 4242);
  assert.match(body.reason, /not found/);
});

test("POST approve: exit 20 → 409 { status: 'generation_not_ok' } leading with Reject and naming the stored outcome", async () => {
  // assert_generation_outcome's refusal line verbatim; <none> is how it prints a NULL haiku_status
  const outcomes = ["skipped:chronic-timeout-backoff", "<none>"];
  for (const [index, outcome] of outcomes.entries()) {
    process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
      `apply-generation-not-ok-${index}.sh`,
      20,
      `[daemon-apply] use Reject — proposal id=4242 generation outcome haiku_status=${outcome} is not ok-prefixed, so its diff was never quality-screened; nothing applied, row left as it was (operator override: AUTOAGENT_ALLOW_HAIKU_SKIP=1)`,
    );
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 409, `outcome ${outcome}`);
    const body = res.json() as { status: string; id: number; reason: string };
    assert.strictEqual(body.status, "generation_not_ok");
    assert.strictEqual(body.id, 4242);
    assert.ok(body.reason.startsWith("use Reject"), "the way out leads, since the approve toast truncates");
    assert.ok(body.reason.includes(`haiku_status=${outcome}`), `reason names outcome ${outcome}`);
    assert.ok(body.reason.includes("AUTOAGENT_ALLOW_HAIKU_SKIP"), "reason names the operator override");
  }
});

test("POST approve: exit 20 with no parseable outcome → 409 { status: 'generation_not_ok' } still leading with Reject", async () => {
  // A value token the parser rejects — stderr text must not ride into the reason.
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-generation-not-ok-garbled.sh",
    20,
    "[daemon-apply] use Reject — proposal id=4242 generation outcome haiku_status=skipped garbled tail is not ok-prefixed",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 409);
  const body = res.json() as { status: string; reason: string };
  assert.strictEqual(body.status, "generation_not_ok");
  assert.ok(body.reason.startsWith("use Reject"), "the way out survives a garbled line");
  assert.ok(body.reason.includes("AUTOAGENT_ALLOW_HAIKU_SKIP"), "the override survives a garbled line");
  assert.doesNotMatch(body.reason, /garbled/, "no stderr text is copied from an unparseable line");
});

test("POST approve: exit 21 → 503 { status: 'apply_error' } naming the failed DB query", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-query-failed.sh",
    21,
    "[daemon-apply] FATAL: proposal id=4242 lookup failed — nothing applied (DB query error, not a no-op)",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 503, "a DB outage is unavailable, not the generic infra 500");
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "apply_error");
  assert.strictEqual(body.id, 4242);
  assert.match(body.reason, /DB query failed/);
  assert.match(body.reason, /\bretry\b/, "an outage clears, so retrying is the remedy");
  assert.ok(body.reason.includes("lookup failed"), "the daemon's stderr rides along for diagnosis");
});

test("POST approve: exit 23 → 422 { status: 'row_unreadable' } leading with Reject, never retry", async () => {
  // select_single_proposal's unreadable-row line verbatim — the row answered, so a retry reads the same bytes
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-row-unreadable.sh",
    23,
    "[daemon-apply] FATAL: proposal id=4242 row is unreadable — nothing applied (stored row data, not a DB outage)",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 422, "stored row data is unprocessable, not an outage or the generic 500");
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "row_unreadable");
  assert.strictEqual(body.id, 4242);
  assert.ok(body.reason.startsWith("use Reject"), "the way out leads, since the approve toast truncates");
  assert.match(body.reason.slice(0, 80), /not a DB outage/, "the cause survives the 80-char toast cut");
  assert.doesNotMatch(body.reason, /\bretry/i, "a data problem is never offered a retry");
  assert.ok(body.reason.includes("row is unreadable"), "the daemon's stderr rides along for diagnosis");
});

test("POST approve: exit 25 → 503 { status: 'apply_error' } leading with the pending-migration remedy", async () => {
  // assert_apply_record_table's refusal line verbatim — checked before the first apply, so nothing moved
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-record-table-unconfirmed.sh",
    25,
    "[daemon-apply] FATAL: core.autoagent_apply_records not confirmed (probe rc=0 answer=f err=) — nothing applied; run the pending monitor migration",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 503, "nothing changed and a retry after the migration succeeds — never the generic 500");
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "apply_error");
  assert.strictEqual(body.id, 4242);
  assert.ok(body.reason.startsWith("nothing applied"), "the outcome leads, since the approve toast truncates");
  assert.match(body.reason.slice(0, 80), /run the pending monitor migration/, "the remedy survives the 80-char toast cut");
  assert.ok(body.reason.includes("not confirmed"), "the daemon's stderr rides along for diagnosis");
});

test("POST approve: exit 26 → 200 { status: 'applied', record_missing: true } naming the cause and the JSONL record", async () => {
  // create_apply_record's refusal line verbatim — raised after the bytes landed and the row flipped applied
  const causes = ["psql_not_found", "digest_or_diff_missing", "insert_failed"];
  for (const cause of causes) {
    process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
      `apply-record-failed-${cause}.sh`,
      26,
      `[daemon-apply] FATAL: apply record NOT written cause=${cause} target=agents/glass-atrium-dev-shell.md pattern=p-shell — the row is applied and its JSONL applied row holds the record`,
    );
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 200, `cause ${cause}: the row is applied, so the answer is a success the card refreshes on`);
    const body = res.json() as { id: number; status: string; record_missing?: boolean; reason?: string };
    assert.strictEqual(body.id, 4242);
    assert.strictEqual(body.status, "applied");
    assert.strictEqual(body.record_missing, true, `cause ${cause}`);
    assert.ok(body.reason?.includes(`cause=${cause}`), `reason names cause ${cause}`);
    assert.ok(body.reason?.includes("JSONL applied row"), "reason names where the record survives");
  }
});

test("POST approve: exit 26 with no parseable cause → 200 record_missing, no stderr text copied into the reason", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-record-failed-garbled.sh",
    26,
    "[daemon-apply] FATAL: apply record NOT written cause=Garbled tail",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { status: string; record_missing?: boolean; reason?: string };
  assert.strictEqual(body.status, "applied");
  assert.strictEqual(body.record_missing, true);
  assert.ok(body.reason?.includes("JSONL applied row"), "the record's location survives a garbled line");
  assert.doesNotMatch(body.reason ?? "", /Garbled|cause=/, "no stderr text is copied from an unparseable line");
});

// --- policy refusals (27/28): nothing applied, the row stays as it was -----------

test("POST approve: exit 27 → 409 { status: 'live_trial' } naming the trial state that decides the actor", async () => {
  // assert_trial_decision_state's refusal lines verbatim, one per state that refuses the click
  const legs = [
    ["won", "won — only the graduation actor daemon-apply-flip applies it"],
    ["open", "open — no decision yet, no actor applies it"],
    ["decided", "decided without a win — no actor applies it"],
  ];
  for (const [state, leg] of legs) {
    process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
      `apply-live-trial-${state}.sh`,
      27,
      `[daemon-apply] REFUSED proposal id=4242 actor=monitor-user — its live trial is ${leg}; nothing applied, row left as it was`,
    );
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 409, `state ${state}: a policy refusal, never the infra 500`);
    const body = res.json() as { status: string; id: number; reason: string };
    assert.strictEqual(body.status, "live_trial");
    assert.strictEqual(body.id, 4242);
    assert.ok(body.reason.startsWith("nothing applied"), "the outcome leads, since the approve toast truncates");
    assert.ok(body.reason.includes(`live trial is ${state}`), `reason names state ${state}`);
  }
});

test("POST approve: exit 27 on an unread trial state → 500 { status: 'apply_error' }, a failed read and no refusal", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
    "apply-live-trial-unread.sh",
    27,
    "[daemon-apply] FATAL: proposal id=4242 live-trial decision state could not be read — nothing applied (never read as no trial)",
  );
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 500);
  const body = res.json() as { status: string; reason: string };
  assert.strictEqual(body.status, "apply_error");
  assert.ok(body.reason.includes("could not be read"), "the daemon's stderr rides along for diagnosis");
});

test("POST approve: exit 28 → 409 { status: 'tier_not_auto' } naming the stored tier, or that it could not be read", async () => {
  // assert_approval_tier's refusal lines verbatim
  const legs = [
    ["safety tier", "approval tier is user, not auto; only monitor-user applies it", "approval tier is user"],
    ["unread tier", "approval tier could not be read — no actor applies it", "approval tier could not be read"],
  ];
  for (const [name, leg, named] of legs) {
    process.env.AUTOAGENT_APPLY_SCRIPT = writeStderrStub(
      `apply-tier-${name.replace(" ", "-")}.sh`,
      28,
      `[daemon-apply] REFUSED proposal id=4242 actor=monitor-user — its ${leg}; nothing applied, row left as it was`,
    );
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 409, `${name}: a policy refusal, never the infra 500`);
    const body = res.json() as { status: string; id: number; reason: string };
    assert.strictEqual(body.status, "tier_not_auto");
    assert.strictEqual(body.id, 4242);
    assert.ok(body.reason.startsWith("nothing applied"), "the outcome leads, since the approve toast truncates");
    assert.ok(body.reason.includes(named), `reason names the ${name}`);
  }
});

test("POST approve: exit 2 (bad arg) → 500 { status: 'apply_error' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-badarg.sh", 2);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 500);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "apply_error");
  assert.ok(body.reason.includes("2"), "reason carries the exit code");
});

test("POST approve: spawn error (script missing / ENOENT) → 500 { status: 'apply_error' }", async () => {
  // Non-existent path → execFile rejects with a string code (ENOENT), no numeric
  // exit code → infra sentinel → 500 (defense-in-depth: never silently 200).
  process.env.AUTOAGENT_APPLY_SCRIPT = path.join(stubDir, "does-not-exist.sh");
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 500);
  const body = res.json() as { status: string };
  assert.strictEqual(body.status, "apply_error");
});

test("POST approve: non-integer :id → 400 { status: 'invalid_param' }", async () => {
  // No stub needed — the id guard rejects before any shell-out.
  const res = await app.inject({ method: "POST", url: "/api/improvement/abc/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { status: string; param: string };
  assert.strictEqual(body.status, "invalid_param");
  assert.strictEqual(body.param, "id");
});

test("POST approve: zero :id → 400 { status: 'invalid_param' }", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/0/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { status: string; param: string };
  assert.strictEqual(body.status, "invalid_param");
});

// POST /api/improvement/:id/reject (200 + 409 already-terminal).
// reject is a real status-only UPDATE — it needs a disposable PG row. We insert
// one pending proposal, reject it (200), re-reject it (409 already_terminal),
// then clean up. A clearly-marked pattern_label + unique target_file avoids
// the (cycle_date, pattern_label, target_file) unique-constraint collision.

const REJECT_TEST_LABEL = "__test_reject_doc6324__";
const REJECT_TEST_TARGET = "/__test__/doc6324-reject-fixture.md";

async function insertPendingFixture(): Promise<number> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    INSERT INTO core.autoagent_proposals
      (cycle_date, pattern_label, target_file, classification, approval_tier, status,
       source_file, source_file_mtime)
    VALUES
      (CURRENT_DATE, ${REJECT_TEST_LABEL}, ${REJECT_TEST_TARGET},
       'reject'::core."ProposalClassification", 'auto'::core."ApprovalTier",
       'pending'::core."ProposalStatus", '/__test__/source.md', 0)
    RETURNING id
  `;
  const inserted = rows[0];
  assert.ok(inserted !== undefined, "fixture insert returned a row");
  return Number(inserted.id);
}

async function deleteFixture(id: number): Promise<void> {
  const prisma = getPrisma();
  await prisma.$executeRaw`DELETE FROM core.autoagent_proposals WHERE id = ${BigInt(id)}`;
}

test("POST reject: pending → 200 { status: 'rejected' } + reviewed_at stamped", async () => {
  const id = await insertPendingFixture();
  try {
    const res = await app.inject({ method: "POST", url: `/api/improvement/${id}/reject`, headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as { id: number; status: string; reviewed_at: string };
    assert.strictEqual(body.id, id);
    assert.strictEqual(body.status, "rejected");
    assert.ok(/\d{4}-\d{2}-\d{2}T/.test(body.reviewed_at), "reviewed_at is ISO8601");

    // Verify DB side-effect — status flipped + reviewed_by stamped.
    const prisma = getPrisma();
    const check = await prisma.$queryRaw<Array<{ status: string; reviewed_by: string | null }>>`
      SELECT status::text AS status, reviewed_by
      FROM core.autoagent_proposals WHERE id = ${BigInt(id)}
    `;
    assert.strictEqual(check[0]?.status, "rejected");
    assert.strictEqual(check[0]?.reviewed_by, "monitor-user");
  } finally {
    await deleteFixture(id);
  }
});

test("POST reject: re-reject already-terminal → 409 { status: 'already_terminal' }", async () => {
  const id = await insertPendingFixture();
  try {
    const first = await app.inject({ method: "POST", url: `/api/improvement/${id}/reject`, headers: PAGE_HEADERS });
    assert.strictEqual(first.statusCode, 200, "first reject transitions pending → rejected");

    // Second reject — predicate now matches 0 rows (status='rejected' terminal).
    const second = await app.inject({ method: "POST", url: `/api/improvement/${id}/reject`, headers: PAGE_HEADERS });
    assert.strictEqual(second.statusCode, 409);
    const body = second.json() as { status: string; id: number; reason: string };
    assert.strictEqual(body.status, "already_terminal");
    assert.strictEqual(body.id, id);
    assert.ok(body.reason.length > 0);
  } finally {
    await deleteFixture(id);
  }
});

test("POST reject: non-integer :id → 400 { status: 'invalid_param' }", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/xyz/reject", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { status: string; param: string };
  assert.strictEqual(body.status, "invalid_param");
  assert.strictEqual(body.param, "id");
});

// --- Review provenance (core.autoagent_proposals.reviewed_by) ---------------
// The operator token of the closed actor set declared at
// monitor/prisma/schema.prisma -> AutoagentProposal. The reject route stamps this
// same literal directly in SQL; the approve route has to carry it across the spawn
// boundary into daemon-apply.sh, which is the leg asserted below.
const OPERATOR_ACTOR = "monitor-user";

test("POST approve: hands the operator actor to daemon-apply instead of letting the machine default stand", async () => {
  const stub = writeArgvCaptureStub("apply-argv.sh", 0);
  process.env.AUTOAGENT_APPLY_SCRIPT = stub.script;

  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 200);

  const argv = readFileSync(stub.argvPath, "utf8").split("\n").filter((a) => a.length > 0);
  const at = argv.indexOf("--actor");
  assert.notStrictEqual(at, -1, `approve argv carries --actor (got: ${argv.join(" ")})`);
  assert.strictEqual(
    argv[at + 1],
    OPERATOR_ACTOR,
    "an operator approval is filed under the operator, never the daemon default",
  );
});

// --- The approve record (the one-use file behind --actor monitor-user) ------
// daemon-apply.sh run as monitor-user takes the record the route wrote for this proposal, or exits 30.
// The record and the value never reach the HTTP response, so the spawn boundary is where they show.

// Writes a stub that notes what the route handed it — the value, the record folder's entries, the
// record's content and which of them are private — then exits `code`. `takes` → it removes the
// record first, as the real script does.
function writeRecordCaptureStub(
  name: string,
  code: number,
  takes: boolean,
): { script: string; seenPath: string } {
  const scriptPath = path.join(stubDir, name);
  const seenPath = `${scriptPath}.seen`;
  const lines = [
    "#!/usr/bin/env bash",
    // an empty data root would turn the delete below into one under the filesystem root → the stub stops there instead
    'dir="${GA_DATA_ROOT:?the stub needs the suite data root}/data/approve-tokens"',
    "{",
    `  printf 'value=%s\\n' "\${${APPROVE_TOKEN_ENV}:-}"`,
    "  printf 'argv=%s\\n' \"$*\"",
    '  for f in "${dir}"/*; do',
    `    printf 'entry=%s\\n' "\${f##*/}"`,
    `    printf 'content=%s\\n' "$(cat "\${f}")"`,
    "  done",
    `  printf 'private-dir=%s\\n' "$(find "\${dir}" -maxdepth 0 -type d -perm 700 | wc -l | tr -d ' ')"`,
    `  printf 'private-file=%s\\n' "$(find "\${dir}" -type f -perm 600 | wc -l | tr -d ' ')"`,
    `} >${JSON.stringify(seenPath)}`,
    ...(takes ? ['rm -f -- "${dir}"/*'] : []),
    `exit ${code}`,
    "",
  ];
  writeFileSync(scriptPath, lines.join("\n"), "utf8");
  chmodSync(scriptPath, 0o755);
  return { script: scriptPath, seenPath };
}

function readSeen(seenPath: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  for (const line of readFileSync(seenPath, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at === -1) continue;
    const key = line.slice(0, at);
    seen.set(key, [...(seen.get(key) ?? []), line.slice(at + 1)]);
  }
  return seen;
}

test("POST approve: backs each run with its own one-use record for that proposal and leaves none behind", async () => {
  // name | the script's exit | it takes the record itself | the route's answer
  const rows: Array<[string, number, boolean, number]> = [
    ["the script applies and takes the record", 0, true, 200],
    ["the script stops before it takes the record", 9, false, 422],
  ];
  const values: string[] = [];
  for (const [name, code, takes, expected] of rows) {
    const stub = writeRecordCaptureStub(`apply-record-${code}.sh`, code, takes);
    process.env.AUTOAGENT_APPLY_SCRIPT = stub.script;

    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, expected, name);

    const seen = readSeen(stub.seenPath);
    const value = seen.get("value")?.[0] ?? "";
    assert.match(value, /^[0-9a-f]{64}$/, `${name}: the script is handed a 64-hex value`);
    assert.deepStrictEqual(
      seen.get("entry"),
      [createHash("sha256").update(value, "ascii").digest("hex")],
      `${name}: the one record is named by the value's digest, never the value`,
    );
    assert.deepStrictEqual(seen.get("content"), ["4242"], `${name}: the record names the approved proposal`);
    assert.deepStrictEqual(seen.get("private-dir"), ["1"], `${name}: the record folder is the owner's alone`);
    assert.deepStrictEqual(seen.get("private-file"), ["1"], `${name}: the record is the owner's alone`);
    assert.ok(!(seen.get("argv")?.[0] ?? "").includes(value), `${name}: the value is not an argument`);
    assert.ok(!res.body.includes(value), `${name}: the value is not in the answer`);
    assert.deepStrictEqual(readdirSync(getApproveTokenDir()), [], `${name}: no record outlives the run`);
    values.push(value);
  }
  assert.notStrictEqual(values[0], values[1], "two approves never share a value");
});

test("POST approve: exit 30 (the script did not take the record) → 500 { status: 'apply_error' }", async () => {
  process.env.AUTOAGENT_APPLY_SCRIPT = writeExitStub("apply-no-record.sh", 30);
  const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
  assert.strictEqual(res.statusCode, 500);
  const body = res.json() as { status: string; id: number; reason: string };
  assert.strictEqual(body.status, "apply_error");
  assert.strictEqual(body.id, 4242);
  assert.ok(body.reason.includes("30"), "reason carries the exit code");
  assert.deepStrictEqual(readdirSync(getApproveTokenDir()), [], "the record is removed all the same");
});

test("POST approve: a record that cannot be written → 500 { status: 'apply_error' } and the script never starts", async () => {
  const stub = writeRecordCaptureStub("apply-unwritable.sh", 0, false);
  process.env.AUTOAGENT_APPLY_SCRIPT = stub.script;
  // a data root under a regular file: no folder can be made there, whoever runs the test
  const blocker = path.join(stubDir, "not-a-folder");
  writeFileSync(blocker, "", "utf8");
  process.env.GA_DATA_ROOT = path.join(blocker, "root");
  try {
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 500);
    const body = res.json() as { status: string; id: number; reason: string };
    assert.strictEqual(body.status, "apply_error");
    assert.strictEqual(body.id, 4242);
    assert.match(body.reason, /approve record could not be written/);
    assert.match(body.reason, /nothing was applied/);
    assert.ok(!existsSync(stub.seenPath), "the apply script is not started without its record");
  } finally {
    process.env.GA_DATA_ROOT = dataRoot;
  }
});

test("POST approve: a relative data root → 500 { status: 'apply_error' } that names it, and the script never starts", async () => {
  const stub = writeRecordCaptureStub("apply-relative-root.sh", 0, false);
  process.env.AUTOAGENT_APPLY_SCRIPT = stub.script;
  process.env.GA_DATA_ROOT = "relative-data-root";
  try {
    const res = await app.inject({ method: "POST", url: "/api/improvement/4242/approve", headers: PAGE_HEADERS });
    assert.strictEqual(res.statusCode, 500);
    const body = res.json() as { status: string; id: number; reason: string };
    assert.strictEqual(body.status, "apply_error");
    assert.strictEqual(body.id, 4242);
    assert.match(body.reason, /GA_DATA_ROOT is not an absolute path/);
    assert.match(body.reason, /nothing was applied/);
    assert.ok(!existsSync(stub.seenPath), "the apply script is not started without its record");
    assert.ok(!existsSync("relative-data-root"), "nothing is created under the working directory");
  } finally {
    process.env.GA_DATA_ROOT = dataRoot;
  }
});

// Who set a proposal's status reaches both proposal feeds, beside the verdict instant and
// without one. A one-agent registry fixture scopes every surface to this test's two rows.
test("GET /api/improvement: each proposal row names the actor behind its status, with or without a verdict instant", async () => {
  const prisma = getPrisma();
  const agent = `__test_status_actor_${process.pid}__`;
  const registryPath = path.join(stubDir, "agent-registry.json");
  writeFileSync(registryPath, JSON.stringify({ agents: { [agent]: { domains: ["test"] } } }), "utf8");
  const priorRegistryPath = process.env.AGENT_REGISTRY_PATH;
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();
  const insert = async (
    tier: "user" | "auto",
    status: "pending" | "applied",
    reviewedAt: Date | null,
    reviewedBy: string,
  ): Promise<number> => {
    const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO core.autoagent_proposals
        (cycle_date, pattern_label, target_file, target_agent, classification,
         approval_tier, status, pre_verify_passed, reviewed_at, reviewed_by,
         source_file, source_file_mtime)
      VALUES
        (CURRENT_DATE, ${agent}, ${`/__test__/status-actor-${tier}.md`}, ${agent},
         'apply'::core."ProposalClassification", CAST(${tier} AS core."ApprovalTier"),
         CAST(${status} AS core."ProposalStatus"), TRUE, ${reviewedAt}, ${reviewedBy},
         '/__test__/source.md', 0)
      RETURNING id
    `;
    const inserted = rows[0];
    assert.ok(inserted !== undefined, "fixture insert returned a row");
    return Number(inserted.id);
  };
  const appliedAt = new Date("2026-05-19T03:04:05.000Z");
  try {
    const id = {
      // a row a machine step left waiting: an actor, no verdict instant
      waiting: await insert("user", "pending", null, "daemon-cycle-parked-guard"),
      // a row the apply flip settled: both
      applied: await insert("auto", "applied", appliedAt, "daemon-apply-flip"),
    };
    const res = await app.inject({ method: "GET", url: "/api/improvement?limit=50" });
    assert.strictEqual(res.statusCode, 200);
    type ProvenanceRow = { id: number; reviewed_at: string | null; reviewed_by: string | null };
    const body = res.json() as { proposals: ProvenanceRow[]; actionable_proposals: ProvenanceRow[] };
    const buildProvenanceById = (rows: ProvenanceRow[]): Record<number, [string | null, string | null]> =>
      Object.fromEntries(rows.map((p) => [p.id, [p.reviewed_at, p.reviewed_by]]));
    assert.deepStrictEqual(
      buildProvenanceById(body.proposals),
      {
        [id.waiting]: [null, "daemon-cycle-parked-guard"],
        [id.applied]: [appliedAt.toISOString(), "daemon-apply-flip"],
      },
      "proposals[] carries the instant and the actor",
    );
    assert.deepStrictEqual(
      buildProvenanceById(body.actionable_proposals),
      { [id.waiting]: [null, "daemon-cycle-parked-guard"] },
      "the Awaiting approval feed carries them too",
    );
  } finally {
    await prisma.$executeRaw`DELETE FROM core.autoagent_proposals WHERE target_agent = ${agent}`;
    if (priorRegistryPath === undefined) {
      delete process.env.AGENT_REGISTRY_PATH;
    } else {
      process.env.AGENT_REGISTRY_PATH = priorRegistryPath;
    }
    resetAgentRegistryCache();
  }
});
