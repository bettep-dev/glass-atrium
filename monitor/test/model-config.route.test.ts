// Integration tests for GET/PUT /api/model-config (spec doc 36166 AC-1..AC-6, AC-9).
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/model-config.route.test.ts
//
// Test infra:
//   - DB: real Postgres, the test-only database MONITOR_TEST_DATABASE_URL names
//     → select-test-db.ts swaps it into DATABASE_URL; unset → the run refuses to start.
//     monitor.model_config rows: snapshotted in before(), restored byte-for-byte in after() (updated_at included).
//   - External surfaces (daemon-config.json / agents dir / apply-lock)
//     are tmpdir fixtures injected via the MODEL_CONFIG_* env seams — the live harness
//     files are never touched. The release copies come from an ATRIUM_UPDATE_STATE_DIR
//     fixture and the manifest beside the agents dir fixture. The pricing SoT roster is a tmpdir fixture too
//     (PRICING_SOT_PATH seam; the roster is read per request, no server-side cache).
//   - Audit single-writer (AC-9): the real audit-log middleware is registered on the
//     test app; rows are scrubbed by target_table in after().

import test, { after, before, beforeEach, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as waitFor } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { resetAgentRegistryCache } from "../src/server/agents/registry.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { loadScreenModule } from "./lib/render-screen.js";
import { AGENT_PIN_WRITE_LIMIT, registerModelConfigRoutes, renderDaemonConfig, resetAgentPinWriteState } from "../src/server/routes/model-config.js";
import type {
  AgentPinPutResponse,
  AgentPinRefusalCode,
  AgentPinResult,
  BudgetDomainStatus,
  DomainStatus,
  ModelConfigGetResponse,
  ModelConfigPutResponse,
  SurfaceResult,
  TierDomainStatus,
} from "../src/server/types/model-config.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteDirectory, deleteTempDirectory } from "./lib/remove-dir.js";

const MODEL_CONFIG_TEST_DIR_PREFIX = "model-config-test-";

// Install root whose updater library names the release-copy folder → this checkout's, never the live install's
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

// Suite baseline — every test starts from (or restores toward) this state; mirrors the migration seed's shipped defaults.
const BASELINE: ReadonlyArray<[string, string]> = [
  ["model.daemon_cycle_worker", "claude-haiku-4-5"],
  ["budget.worker_max_usd", "10.00"],
  ["budget.pre_verify_max_usd", "10.00"],
];

const DAEMON_CONFIG_FIXTURE = {
  _comment: "fixture comment — must survive every render",
  worker_max_budget_usd: "10.00",
  pre_verify_max_budget_usd: "10.00",
  worker_model: "claude-haiku-4-5",
  // Deprecated aggregate-limit keys the monitor no longer manages — renderDaemonConfig
  // must strip these so a live file still carrying them self-heals on the next PUT.
  cost_daily_limit_usd: "10.00",
  cost_monthly_limit_usd: "300.00",
};

// pricing SoT fixture (PRICING_SOT_PATH seam) — known_models must derive from THIS
// file's `models` key set, never a hardcoded server mirror (deleted in the SoT rework).
const PRICING_SOT_FIXTURE = {
  schema_version: 1,
  models: {
    "claude-fable-5": { input: 10.0, output: 50.0, cache_read: 1.0, cache_creation: 12.5 },
    "claude-opus-4-8": { input: 5.0, output: 25.0, cache_read: 0.5, cache_creation: 6.25 },
    "claude-sonnet-5": { input: 2.0, output: 10.0, cache_read: 0.2, cache_creation: 2.5 },
    "claude-sonnet-4-6": { input: 3.0, output: 15.0, cache_read: 0.3, cache_creation: 3.75 },
    "claude-haiku-4-5": { input: 1.0, output: 5.0, cache_read: 0.1, cache_creation: 1.25 },
  },
};

let app: FastifyInstance;
let dir: { fixture: string; agents: string; realAgents: string; releaseCopy: string };
let daemonConfigPath: string;
let applyLockPath: string;
let registryPath: string;
let pricingSotPath: string;
let manifestPath: string;

// Registry fixture — glass-atrium-zz-hand-added.md is on disk only, an agent file added by hand.
const REGISTRY_FIXTURE = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    "glass-atrium-dev-alpha": { domains: ["test"], phase: "implementation", dual_phase: false },
    "glass-atrium-dev-beta": { domains: ["test"], phase: "implementation", dual_phase: false },
    "glass-atrium-dev-broken": { domains: ["test"], phase: "implementation", dual_phase: false },
    "glass-atrium-design-designer": { domains: ["test"], phase: "implementation", dual_phase: false },
    "glass-atrium-intel-researcher": { domains: ["test"], phase: "research", dual_phase: false },
  },
};

// A pinned agent with other keys, a quoted value and a body line shaped like a model line → a write may change one line only.
const RESEARCHER_TEXT = [
  "---",
  "name: glass-atrium-intel-researcher",
  'description: "Web research with cited sources. Use for evidence gathering."',
  "tools: [Read, WebSearch]",
  "model: claude-sonnet-5",
  "scope: INTEL",
  "---",
  "",
  "model: this body line is prose, never the pin",
  "Research body.",
  "",
].join("\n");

// The release ships this agent with an effort line; the trailing note tells the shipped line from a plain `effort: high`.
const RELEASE_EFFORT_LINE = "effort: high # reads many sources";
const RELEASED_RESEARCHER_TEXT = [
  "---",
  "name: glass-atrium-intel-researcher",
  'description: "Web research with cited sources. Use for evidence gathering."',
  RELEASE_EFFORT_LINE,
  "tools: [Read, WebSearch]",
  "scope: INTEL",
  "---",
  "",
  "effort: this body line is prose, never the level",
  "Research body.",
  "",
].join("\n");

const RESEARCHER = "glass-atrium-intel-researcher";
const SHIPS_NO_LEVEL = "glass-atrium-dev-beta";
const STALE_COPY = "glass-atrium-design-designer";
const USER_OWN = "glass-atrium-zz-hand-added";

const getAgentPath = (name: string): string => path.join(dir.agents, `${name}.md`);

interface SavedConfigRow {
  config_key: string;
  config_value: string;
  updated_at: Date;
  updated_by: string;
}
let savedRows: SavedConfigRow[] = [];

/** Of the named variables only those in `env` stay set, until the test ends. */
function setEnvironment(t: TestContext, variables: readonly string[], env: Record<string, string>): void {
  const saved = variables.map((variable) => [variable, process.env[variable]] as const);
  t.after(() => {
    for (const [variable, value] of saved) {
      if (value === undefined) delete process.env[variable];
      else process.env[variable] = value;
    }
  });
  for (const variable of variables) delete process.env[variable];
  Object.assign(process.env, env);
}

function agentMarkdown(name: string, extraFrontmatterLines: string[] = []): string {
  return ["---", `name: ${name}`, ...extraFrontmatterLines, "tools: [Read]", "---", "", `${name} body.`, ""].join("\n");
}

/** Every agent fixture rewritten to its starting bytes and mode → each write test starts from the same folder. */
function writeAgentFixtures(): void {
  for (const entry of readdirSync(dir.agents)) {
    rmSync(path.join(dir.agents, entry), { force: true });
  }
  // glass-atrium-dev-alpha is reached through a symlink to a file outside the folder.
  writeFileSync(path.join(dir.realAgents, "glass-atrium-dev-alpha.md"), agentMarkdown("glass-atrium-dev-alpha"), "utf8");
  symlinkSync(path.join(dir.realAgents, "glass-atrium-dev-alpha.md"), path.join(dir.agents, "glass-atrium-dev-alpha.md"));
  writeFileSync(path.join(dir.agents, "glass-atrium-dev-beta.md"), agentMarkdown("glass-atrium-dev-beta"), "utf8");
  writeFileSync(path.join(dir.agents, "glass-atrium-dev-broken.md"), "no frontmatter here\njust text\n", "utf8");
  writeFileSync(getAgentPath(RESEARCHER), RESEARCHER_TEXT, { encoding: "utf8", mode: 0o644 });
  chmodSync(getAgentPath(RESEARCHER), 0o644);
  // The owner's hand pin, quoted with a trailing note → shown cut, never rewritten unless written to.
  writeFileSync(
    path.join(dir.agents, "glass-atrium-design-designer.md"),
    agentMarkdown("glass-atrium-design-designer", [
      "description: Visual design and theme work. Use when styling a screen.",
      'model: "claude-opus-5-5 <b>hand note</b>"',
    ]),
    "utf8",
  );
  writeFileSync(path.join(dir.agents, "glass-atrium-zz-hand-added.md"), agentMarkdown("glass-atrium-zz-hand-added"), "utf8");
  writeFileSync(
    path.join(dir.agents, "glass-atrium-zz-odd-pin.md"),
    agentMarkdown("glass-atrium-zz-odd-pin", ['model: "<b>opus</b>"']),
    "utf8",
  );
}

/** Installed manifest and stored release copies: one agent shipped with a level, one without, one whose stored copy is of another release. */
function writeReleaseFixtures(): void {
  const shipped: Record<string, string> = {
    [RESEARCHER]: RELEASED_RESEARCHER_TEXT,
    [SHIPS_NO_LEVEL]: agentMarkdown(SHIPS_NO_LEVEL),
    [STALE_COPY]: agentMarkdown(STALE_COPY, ["effort: medium"]),
  };
  const getHashRow = ([name, text]: [string, string]) => [`agents/${name}.md`, createHash("sha256").update(text).digest("hex")];
  writeFileSync(manifestPath, JSON.stringify({ version: "9.9.9", hashes: Object.fromEntries(Object.entries(shipped).map(getHashRow)) }), "utf8");
  mkdirSync(dir.releaseCopy, { recursive: true });
  const stored = { ...shipped, [STALE_COPY]: agentMarkdown(STALE_COPY, ["effort: low"]) };
  for (const [name, text] of Object.entries(stored)) {
    writeFileSync(path.join(dir.releaseCopy, `${name}.md`), text, "utf8");
  }
}

/** Every agents-folder entry's bytes by name, the symlink target included. */
function readAgentFolder(): Record<string, string> {
  const files: Record<string, string> = { "real:glass-atrium-dev-alpha.md": readFileSync(path.join(dir.realAgents, "glass-atrium-dev-alpha.md"), "utf8") };
  for (const entry of readdirSync(dir.agents).sort()) {
    files[entry] = readFileSync(path.join(dir.agents, entry), "utf8");
  }
  return files;
}

function writeDaemonConfigFixture(): void {
  writeFileSync(daemonConfigPath, `${JSON.stringify(DAEMON_CONFIG_FIXTURE, null, 2)}\n`, "utf8");
}

async function resetDbBaseline(): Promise<void> {
  const prisma = getPrisma();
  for (const [key, value] of BASELINE) {
    await prisma.modelConfig.upsert({
      where: { configKey: key },
      update: { configValue: value, updatedBy: "test-baseline" },
      create: { configKey: key, configValue: value, updatedBy: "test-baseline" },
    });
  }
}

async function getDbValue(key: string): Promise<string | null> {
  const prisma = getPrisma();
  const row = await prisma.modelConfig.findUnique({ where: { configKey: key } });
  return row?.configValue ?? null;
}

function domainOf(body: ModelConfigGetResponse, key: string): DomainStatus {
  const found = body.domains.find((d) => d.domain === key);
  assert.ok(found, `domain ${key} present`);
  return found;
}

function budgetOf(body: ModelConfigGetResponse, key: string): BudgetDomainStatus {
  const found = body.budgets.find((b) => b.domain === key);
  assert.ok(found, `budget ${key} present`);
  return found;
}

function surfaceOf(body: ModelConfigPutResponse, name: SurfaceResult["surface"]): SurfaceResult {
  const found = body.surfaces.find((s) => s.surface === name);
  assert.ok(found, `surface ${name} present`);
  return found;
}

before(async () => {
  const fixture = mkdtempSync(path.join(tmpdir(), MODEL_CONFIG_TEST_DIR_PREFIX));
  dir = {
    fixture,
    agents: path.join(fixture, "agents"),
    realAgents: path.join(fixture, "agents-real"),
    releaseCopy: path.join(fixture, "update", "base-agents"),
  };
  daemonConfigPath = path.join(dir.fixture, "daemon-config.json");
  applyLockPath = path.join(dir.fixture, ".apply-lock");
  registryPath = path.join(dir.fixture, "agent-registry.json");
  pricingSotPath = path.join(dir.fixture, "pricing.json");
  manifestPath = path.join(dir.fixture, "manifest.json");
  mkdirSync(dir.agents);
  mkdirSync(dir.realAgents);

  // SoT roster seam: the fixture pricing.json feeds known_models + pricing_known.
  writeFileSync(pricingSotPath, `${JSON.stringify(PRICING_SOT_FIXTURE, null, 2)}\n`, "utf8");
  process.env.PRICING_SOT_PATH = pricingSotPath;

  writeDaemonConfigFixture();

  writeAgentFixtures();
  writeReleaseFixtures();

  // Registry fixture co-located with the agents dir (loadAgentRegistry derives the .md dir from dirname(AGENT_REGISTRY_PATH)/agents).
  writeFileSync(registryPath, JSON.stringify(REGISTRY_FIXTURE), "utf8");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();

  process.env.MODEL_CONFIG_DAEMON_CONFIG_PATH = daemonConfigPath;
  process.env.MODEL_CONFIG_AGENTS_DIR = dir.agents;
  process.env.MODEL_CONFIG_APPLY_LOCK_PATH = applyLockPath;
  process.env.ATRIUM_ROOT = REPO_ROOT;
  process.env.ATRIUM_UPDATE_STATE_DIR = path.dirname(dir.releaseCopy);

  const prisma = getPrisma();
  savedRows = await prisma.$queryRaw<SavedConfigRow[]>`
    SELECT config_key, config_value, updated_at, updated_by FROM monitor.model_config
  `;
  await resetDbBaseline();

  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  registerAuditLogHook(app);
  await registerModelConfigRoutes(app);
  await app.ready();
});

// The suite sends more agent writes than one rate window admits → each test starts with its own
beforeEach(() => resetAgentPinWriteState());

after(async () => {
  delete process.env.MODEL_CONFIG_DAEMON_CONFIG_PATH;
  delete process.env.MODEL_CONFIG_AGENTS_DIR;
  delete process.env.MODEL_CONFIG_APPLY_LOCK_PATH;
  delete process.env.ATRIUM_ROOT;
  delete process.env.ATRIUM_UPDATE_STATE_DIR;
  delete process.env.AGENT_REGISTRY_PATH;
  delete process.env.PRICING_SOT_PATH;
  resetAgentRegistryCache();
  try {
    await app.close();
  } catch {
    // best-effort
  }
  try {
    const prisma = getPrisma();
    // Restore the pre-suite rows byte-for-byte (updated_at included — raw SQL bypasses @updatedAt).
    await prisma.$executeRaw`DELETE FROM monitor.model_config`;
    for (const row of savedRows) {
      await prisma.$executeRaw`
        INSERT INTO monitor.model_config (config_key, config_value, updated_at, updated_by)
        VALUES (${row.config_key}, ${row.config_value}, ${row.updated_at}, ${row.updated_by})
      `;
    }
    await prisma.$executeRaw`
      DELETE FROM monitor.audit_log
      WHERE target_table = 'model-config'
        AND event_ts >= NOW() - INTERVAL '30 minutes'
    `;
  } catch (error) {
    console.error("[model-config-test cleanup] DB restore failed:", error);
  }
  deleteTempDirectory(dir.fixture, MODEL_CONFIG_TEST_DIR_PREFIX);
  await disconnectPrisma();
});

// ----- GET -----------------------------------------------------------------------

test("GET: 200 + full matrix shape, drift-free on baseline", async () => {
  const res = await app.inject({ method: "GET", url: "/api/model-config" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as ModelConfigGetResponse;

  assert.deepStrictEqual(body.domains.map((d) => d.domain), ["model.daemon_cycle_worker"], "the daemon cycle helper is the one model domain");
  assert.strictEqual(typeof body.fetched_at, "string");

  // known_models = the SoT fixture's `models` key set (order-agnostic set equality).
  assert.ok(Array.isArray(body.known_models), "known_models present");
  assert.deepStrictEqual(
    [...body.known_models].sort(),
    Object.keys(PRICING_SOT_FIXTURE.models).sort(),
    "known_models derives from the pricing SoT",
  );

  const haiku = domainOf(body, "model.daemon_cycle_worker");
  assert.strictEqual(haiku.apply_mode, "next-cycle");
  assert.strictEqual(haiku.actual, "claude-haiku-4-5");
  assert.strictEqual(haiku.drift, false);

  // Per-call hard-cap budgets mirror the daemon-config.json fixture (no drift on baseline).
  assert.strictEqual(body.budgets.length, 2);
  const haikuBudget = budgetOf(body, "budget.worker_max_usd");
  assert.strictEqual(haikuBudget.desired, "10.00");
  assert.strictEqual(haikuBudget.actual, "10.00");
  assert.strictEqual(haikuBudget.drift, false);
  assert.strictEqual(haikuBudget.apply_mode, "next-cycle");
  const preVerifyBudget = budgetOf(body, "budget.pre_verify_max_usd");
  assert.strictEqual(preVerifyBudget.desired, "10.00");
  assert.strictEqual(preVerifyBudget.actual, "10.00");
  assert.strictEqual(preVerifyBudget.drift, false);

  assert.strictEqual(body.daemon_config_sync, "ok");
});

test("GET: agents carries every agent file by name with its role line, pin cut to the id pattern and registry mark, never a path", async () => {
  const res = await app.inject({ method: "GET", url: "/api/model-config" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as ModelConfigGetResponse;

  const names = body.agents.map((a) => a.name);
  assert.deepStrictEqual(names, [...names].sort(), "agents sorted by name");
  assert.deepStrictEqual(body.agents.find((a) => a.name === "glass-atrium-design-designer"), {
    name: "glass-atrium-design-designer",
    file: "glass-atrium-design-designer.md",
    role: "Visual design and theme work",
    pin: "claude-opus-5-5",
    effort: { level: null, release_level: null, source: "unverified" },
    registered: true,
  });
  assert.deepStrictEqual(body.agents.find((a) => a.name === "glass-atrium-zz-hand-added"), {
    name: "glass-atrium-zz-hand-added",
    file: "glass-atrium-zz-hand-added.md",
    role: null,
    pin: null,
    effort: { level: null, release_level: null, source: "unset" },
    registered: false,
  });
  assert.deepStrictEqual(body.unreadable, [
    { file: "glass-atrium-dev-alpha.md", reason: "File is outside the agents folder", code: "outside_folder" },
    { file: "glass-atrium-dev-broken.md", reason: "No frontmatter block" },
    { file: "glass-atrium-zz-odd-pin.md", reason: "Model line is not a model id" },
  ]);
  assert.ok(!res.body.includes(dir.fixture), "no filesystem path in the response");
});

describe("the agents folder follows the install the server's environment names", () => {
  const MOVED_AGENT = "glass-atrium-zz-moved";
  const FOLDER_VARIABLES = ["MODEL_CONFIG_AGENTS_DIR", "ATRIUM_ROOT", "GA_ROOT"] as const;
  const rows = [
    { name: "ATRIUM_ROOT alone", getEnv: (root: string) => ({ ATRIUM_ROOT: root }) },
    { name: "GA_ROOT alone", getEnv: (root: string) => ({ GA_ROOT: root }) },
    { name: "MODEL_CONFIG_AGENTS_DIR, the folder itself, over an install root", getEnv: (root: string) => ({ ATRIUM_ROOT: dir.fixture, MODEL_CONFIG_AGENTS_DIR: path.join(root, "agents") }) },
  ];
  for (const row of rows) {
    test(row.name, async (t) => {
      const root = path.join(dir.fixture, "other-install");
      mkdirSync(path.join(root, "agents"), { recursive: true });
      writeFileSync(path.join(root, "agents", `${MOVED_AGENT}.md`), agentMarkdown(MOVED_AGENT), "utf8");
      setEnvironment(t, FOLDER_VARIABLES, row.getEnv(root));

      const res = await app.inject({ method: "GET", url: "/api/model-config" });
      assert.strictEqual(res.statusCode, 200, res.body);
      assert.deepStrictEqual((res.json() as ModelConfigGetResponse).agents.map((agent) => agent.name), [MOVED_AGENT]);
    });
  }
});

test("drift compare is variant-suffix-normalized ('claude-haiku-4-5[1m]' == 'claude-haiku-4-5')", async () => {
  // The daemon-config fixture renders 'claude-haiku-4-5' → a bracket-variant desired compares equal after normalization.
  const prisma = getPrisma();
  await prisma.modelConfig.update({ where: { configKey: "model.daemon_cycle_worker" }, data: { configValue: "claude-haiku-4-5[1m]" } });
  try {
    const res = await app.inject({ method: "GET", url: "/api/model-config" });
    const body = res.json() as ModelConfigGetResponse;
    assert.strictEqual(domainOf(body, "model.daemon_cycle_worker").drift, false);
  } finally {
    await prisma.modelConfig.update({ where: { configKey: "model.daemon_cycle_worker" }, data: { configValue: "claude-haiku-4-5" } });
  }
});

test("GET tolerates a legacy alias on the DB and file surfaces — display only, never validated", async () => {
  // An alias PUT 400s (D2) → the legacy state is installed out-of-band and restored in finally; GET renders it verbatim.
  const prisma = getPrisma();
  await prisma.modelConfig.update({ where: { configKey: "model.daemon_cycle_worker" }, data: { configValue: "sonnet" } });
  writeFileSync(daemonConfigPath, `${JSON.stringify({ ...DAEMON_CONFIG_FIXTURE, worker_model: "sonnet" }, null, 2)}\n`, "utf8");
  try {
    const res = await app.inject({ method: "GET", url: "/api/model-config" });
    assert.strictEqual(res.statusCode, 200);
    const worker = domainOf(res.json() as ModelConfigGetResponse, "model.daemon_cycle_worker");
    assert.strictEqual(worker.desired, "sonnet");
    assert.strictEqual(worker.actual, "sonnet");
    assert.strictEqual(worker.drift, false);
    assert.strictEqual(worker.pricing_known, false);
  } finally {
    await prisma.modelConfig.update({ where: { configKey: "model.daemon_cycle_worker" }, data: { configValue: "claude-haiku-4-5" } });
    writeDaemonConfigFixture();
  }
});

test("D3 fail-open: missing pricing SoT → GET 200 with known_models [] — next GET recovers", async () => {
  // The roster is read per request — pointing the seam at a nonexistent file breaks
  // the very next GET, and restoring it heals the one after (no cache to reset).
  process.env.PRICING_SOT_PATH = path.join(dir.fixture, "missing-pricing.json");
  try {
    const res = await app.inject({ method: "GET", url: "/api/model-config" });
    assert.strictEqual(res.statusCode, 200, "unreadable SoT must degrade, never 500");
    const body = res.json() as ModelConfigGetResponse;
    assert.deepStrictEqual(body.known_models, [], "roster degrades to []");
    // A concrete SoT id is unknown against the empty roster.
    assert.strictEqual(domainOf(body, "model.daemon_cycle_worker").pricing_known, false);
  } finally {
    process.env.PRICING_SOT_PATH = pricingSotPath;
  }

  // Transient-error recovery: the next GET retries the read and serves the fixture
  // roster — this assertion also guards against a reintroduced roster cache.
  const res2 = await app.inject({ method: "GET", url: "/api/model-config" });
  assert.strictEqual(res2.statusCode, 200);
  assert.deepStrictEqual(
    [...(res2.json() as ModelConfigGetResponse).known_models].sort(),
    Object.keys(PRICING_SOT_FIXTURE.models).sort(),
    "roster recovers on the next GET once the SoT is readable again",
  );
});

// ----- PUT validation (AC-2 / AC-3) -------------------------------------------------

test("a model value outside the id pattern → 400 field-level error + zero writes", async () => {
  const rows = [
    { name: "upper case", value: "Claude-Opus" },
    { name: "a leading hyphen", value: "-claude-opus-4-8" },
    { name: "a leading bracket", value: "[1m]" },
  ] as const;
  const daemonConfigBefore = readFileSync(daemonConfigPath, "utf8");
  for (const row of rows) {
    const res = await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: { models: { "model.daemon_cycle_worker": row.value } } });
    assert.strictEqual(res.statusCode, 400, row.name);
    assert.strictEqual((res.json() as { field: string }).field, "models.model.daemon_cycle_worker", row.name);
  }
  assert.strictEqual(await getDbValue("model.daemon_cycle_worker"), "claude-haiku-4-5", "DB row unchanged");
  assert.strictEqual(readFileSync(daemonConfigPath, "utf8"), daemonConfigBefore, "daemon-config untouched");
});

test("a bare alias PUT → 400 with remediation message", async () => {
  // The words still match FREE_TEXT_MODEL_PATTERN — only the explicit reject-list stands between a bare alias and a silent 200.
  for (const value of ["sonnet", "opus", "haiku"]) {
    const res = await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: { models: { "model.daemon_cycle_worker": value } } });
    assert.strictEqual(res.statusCode, 400, `${value} must 400`);
    const body = res.json() as { error: string; field: string; reason: string };
    assert.strictEqual(body.field, "models.model.daemon_cycle_worker");
    assert.ok(body.reason.includes("use a concrete id"), "remediation message present");
  }
  assert.strictEqual(await getDbValue("model.daemon_cycle_worker"), "claude-haiku-4-5", "DB unchanged after rejects");
});

test("PUT: a key only another group knows → 400 naming the group-qualified field with that group's reason", async () => {
  const rows: ReadonlyArray<{ name: string; payload: object; field: string; reason: string }> = [
    {
      name: "a budget key under models",
      payload: { models: { "budget.worker_max_usd": "2.00" } },
      field: "models.budget.worker_max_usd",
      reason: "unknown domain key",
    },
    {
      name: "a tier key under budgets",
      payload: { budgets: { "tier.worker_effort": "high" } },
      field: "budgets.tier.worker_effort",
      reason: "unknown budget key",
    },
    {
      name: "a model key under tiers",
      payload: { tiers: { "model.daemon_cycle_worker": "claude-haiku-4-5" } },
      field: "tiers.model.daemon_cycle_worker",
      reason: "unknown tier key",
    },
  ];
  for (const row of rows) {
    const res = await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: row.payload });
    assert.strictEqual(res.statusCode, 400, `${row.name} must 400: ${res.body}`);
    assert.deepStrictEqual(
      res.json(),
      { error: "invalid_body", field: row.field, reason: row.reason },
      row.name,
    );
  }
});

test("PUT: a group that is not an object, a key beside the three groups, or a body with no group → 400 naming it, and nothing is written", async () => {
  // Each malformed group or extra key rides beside a valid one — a write has something to land.
  const rows: ReadonlyArray<{ name: string; payload: object; field: string; reason: string }> = [
    {
      name: "tiers null",
      payload: { budgets: { "budget.worker_max_usd": "2.00" }, tiers: null },
      field: "tiers",
      reason: "must be an object",
    },
    {
      name: "tiers an array",
      payload: { budgets: { "budget.worker_max_usd": "2.00" }, tiers: [] },
      field: "tiers",
      reason: "must be an object",
    },
    {
      name: "budgets a string",
      payload: { models: { "model.daemon_cycle_worker": "claude-sonnet-4-6" }, budgets: "x" },
      field: "budgets",
      reason: "must be an object",
    },
    {
      name: "a key beside the groups",
      payload: { budgets: { "budget.worker_max_usd": "2.00" }, agents: { "glass-atrium-dev-beta": "claude-sonnet-5" } },
      field: "agents",
      reason: "unknown settings group",
    },
    {
      name: "an empty body",
      payload: {},
      field: "body",
      reason: "must contain 'models', 'budgets' and/or 'tiers'",
    },
  ];
  const getConfigRows = () => getPrisma().modelConfig.findMany({ orderBy: { configKey: "asc" } });
  const rowsBefore = await getConfigRows();
  const fileBefore = readFileSync(daemonConfigPath, "utf8");
  for (const row of rows) {
    const res = await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: row.payload });
    assert.strictEqual(res.statusCode, 400, `${row.name} must 400: ${res.body}`);
    assert.deepStrictEqual(
      res.json(),
      { error: "invalid_body", field: row.field, reason: row.reason },
      row.name,
    );
    assert.deepStrictEqual(await getConfigRows(), rowsBefore, `${row.name}: no model_config row written`);
    assert.strictEqual(readFileSync(daemonConfigPath, "utf8"), fileBefore, `${row.name}: daemon-config.json untouched`);
  }
});

test("AC-3: per-call budget format → 400 atomic (no cross-field invariant)", async () => {
  // Each cap validates INDEPENDENTLY — no daily≤monthly pair semantics for single-call caps.
  for (const [value, label] of [
    ["0.5", "1 decimal place"],
    ["0.500", "3 decimal places"],
    ["0.04", "below min floor (0.05)"],
    ["50.01", "above max ceiling (50.00)"],
    ["99999999999999999999.00", "over integer-digit cap (1e20)"],
    ["1000000.00", "7 integer digits"],
  ] as const) {
    const res = await app.inject({
      method: "PUT",
      url: "/api/model-config", headers: PAGE_HEADERS,
      payload: { budgets: { "budget.worker_max_usd": value } },
    });
    assert.strictEqual(res.statusCode, 400, `budget.worker_max_usd=${value} (${label}) must 400`);
    assert.strictEqual((res.json() as { field: string }).field, "budgets.budget.worker_max_usd");
  }
  assert.strictEqual(await getDbValue("budget.worker_max_usd"), "10.00", "DB unchanged after rejects");
});

// ----- PUT render: daemon-config.json (AC-4) ----------------------------------------

test("AC-4: daemon-key change rewrites daemon-config.json — unknown keys + budget string survive", async () => {
  const res = await app.inject({
    method: "PUT",
    url: "/api/model-config", headers: PAGE_HEADERS,
    payload: {
      models: { "model.daemon_cycle_worker": "claude-sonnet-4-6" },
      budgets: { "budget.worker_max_usd": "1.50" },
    },
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as ModelConfigPutResponse;
  assert.strictEqual(surfaceOf(body, "daemon-config.json").status, "ok");
  assert.strictEqual(body.daemon_config_sync, "ok");
  assert.strictEqual(domainOf(body, "model.daemon_cycle_worker").actual, "claude-sonnet-4-6");
  assert.strictEqual(budgetOf(body, "budget.worker_max_usd").actual, "1.50");

  const raw = readFileSync(daemonConfigPath, "utf8");
  const rendered = JSON.parse(raw) as Record<string, unknown>;
  assert.strictEqual(rendered.worker_model, "claude-sonnet-4-6");
  // The per-call cap renders verbatim under the real key daemon_config.py reads.
  assert.strictEqual(rendered.worker_max_budget_usd, "1.50");
  assert.strictEqual(rendered.pre_verify_max_budget_usd, "10.00", "untouched budget key preserved");
  assert.strictEqual(rendered._comment, DAEMON_CONFIG_FIXTURE._comment, "_comment preserved");
  // Deprecated aggregate-limit keys the monitor dropped are stripped on render → live file self-heals.
  assert.ok(!("cost_daily_limit_usd" in rendered), "deprecated cost_daily_limit_usd stripped");
  assert.ok(!("cost_monthly_limit_usd" in rendered), "deprecated cost_monthly_limit_usd stripped");
  // Trailing-zero STRING survives — a JSON number 1.5 would break the --max-budget-usd cap.
  assert.ok(raw.includes('"worker_max_budget_usd": "1.50"'), "'1.50' trailing zero byte-exact");
  // Removed domains no longer write into daemon-config.json.
  assert.ok(!("autoagent_repl_model" in rendered), "removed domain key absent from render");
  assert.ok(!("wiki_repl_model" in rendered), "removed domain key absent from render");
});

test("PUT: caps, knobs and the daemon model write daemon-config.json and their rows only — every agent file stays byte-identical", async () => {
  const before = readAgentFolder();
  const prior = { worker: await getDbValue("model.daemon_cycle_worker"), cap: await getDbValue("budget.worker_max_usd") };
  const res = await app.inject({
    method: "PUT",
    url: "/api/model-config", headers: PAGE_HEADERS,
    payload: { models: { "model.daemon_cycle_worker": "claude-sonnet-5" }, budgets: { "budget.worker_max_usd": "2.00" }, tiers: { "tier.worker_effort": "high" } },
  });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.deepStrictEqual((res.json() as ModelConfigPutResponse).surfaces.map((surface) => surface.surface), ["daemon-config.json"]);
  assert.deepStrictEqual(readAgentFolder(), before);

  await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: { models: { "model.daemon_cycle_worker": prior.worker }, budgets: { "budget.worker_max_usd": prior.cap }, tiers: { "tier.worker_effort": "inherit" } } });
});

// many times one save's run time → a second save that is not kept waiting has answered by then
const SECOND_SAVE_HOLD_MS = 1_000;

test("PUT: a save sent on the other listener while one is being written waits — both changes are stored, and the file holds the rows as stored", async (t) => {
  const other = await buildOtherListener();
  const save = async (listener: FastifyInstance, payload: object) => listener.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload });
  const openFile = promises.open;
  let second: ReturnType<typeof save> | undefined;
  // the first open is the first save's temp file, its rows already read → a second save let in now would be written over
  t.mock.method(promises, "open", async (...args: Parameters<typeof promises.open>) => {
    if (second === undefined) {
      second = save(other, { budgets: { "budget.pre_verify_max_usd": "2.20" }, tiers: { "tier.cycle_max_budget_usd": "2.30" } });
      await Promise.race([second, waitFor(SECOND_SAVE_HOLD_MS)]);
    }
    return openFile(...args);
  });
  try {
    const answers = [await save(app, { budgets: { "budget.worker_max_usd": "1.10" }, tiers: { "tier.cycle_max_budget_usd": "1.30" } }), await second];
    for (const answer of answers) {
      assert.strictEqual(answer?.statusCode, 200, answer?.body);
      assert.deepStrictEqual((answer.json() as ModelConfigPutResponse).surfaces, [{ surface: "daemon-config.json", status: "ok" }]);
    }
    const stored = {
      worker: await getDbValue("budget.worker_max_usd"),
      preVerify: await getDbValue("budget.pre_verify_max_usd"),
      cycle: await getDbValue("tier.cycle_max_budget_usd"),
    };
    assert.deepStrictEqual(stored, { worker: "1.10", preVerify: "2.20", cycle: "2.30" }, "each save's own change is stored, the later one's where both name a setting");
    const rendered = JSON.parse(readFileSync(daemonConfigPath, "utf8")) as Record<string, unknown>;
    assert.deepStrictEqual(
      { worker: rendered.worker_max_budget_usd, preVerify: rendered.pre_verify_max_budget_usd, cycle: rendered.cycle_max_budget_usd },
      stored,
      "file and rows agree",
    );
  } finally {
    await other.close();
    await resetTierState();
  }
});

test("daemon-config.json: renders started in the same millisecond each finish, and leave no temp file", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const entriesBefore = readdirSync(dir.fixture).sort();
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => renderDaemonConfig(new Map([["budget.worker_max_usd", "3.00"]]))));
    assert.deepStrictEqual(results.map((result) => result.status), Array(8).fill("ok"));
    assert.deepStrictEqual(readdirSync(dir.fixture).sort(), entriesBefore);
  } finally {
    writeDaemonConfigFixture();
  }
});

// ----- audit single-writer (AC-9) ----------------------------------------------------

test("AC-9: successful PUT → exactly 1 audit row (middleware-written) with old→new payload", async () => {
  const prisma = getPrisma();
  // The row's own start value → `old` never rests on what an earlier test left; an equal-value PUT would carry no diff.
  await prisma.modelConfig.update({ where: { configKey: "model.daemon_cycle_worker" }, data: { configValue: "claude-sonnet-4-6" } });
  const res = await app.inject({
    method: "PUT",
    url: "/api/model-config", headers: PAGE_HEADERS,
    payload: { models: { "model.daemon_cycle_worker": "claude-opus-4-8" } },
  });
  assert.strictEqual(res.statusCode, 200);

  // Fire-and-forget INSERT — poll for the row carrying THIS PUT's diff key (immune to
  // late-landing rows from earlier tests). Exactly 1 matching row = single-writer proof:
  // a second writer (the abandoned in-handler INSERT path) would produce 2 rows.
  type AuditRow = {
    action_kind: string;
    payload: { change?: { changes?: Record<string, { old: string | null; new: string }> } };
  };
  let rows: AuditRow[] = [];
  for (let attempt = 0; attempt < 20 && rows.length === 0; attempt += 1) {
    rows = await prisma.$queryRaw<AuditRow[]>`
      SELECT action_kind, payload
      FROM monitor.audit_log
      WHERE target_table = 'model-config'
        AND payload->'change'->'changes'->'model.daemon_cycle_worker'->>'new' = 'claude-opus-4-8'
        AND event_ts >= NOW() - INTERVAL '2 minutes'
    `;
    if (rows.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.strictEqual(rows.length, 1, "exactly 1 audit row for this PUT");
  assert.strictEqual(rows[0].action_kind, "model-config.update");
  assert.deepStrictEqual(rows[0].payload.change?.changes?.["model.daemon_cycle_worker"], {
    old: "claude-sonnet-4-6",
    new: "claude-opus-4-8",
  });

  const restore = await app.inject({
    method: "PUT",
    url: "/api/model-config", headers: PAGE_HEADERS,
    payload: { models: { "model.daemon_cycle_worker": "claude-sonnet-4-6" } },
  });
  assert.strictEqual(restore.statusCode, 200);
});

// ----- daemon_config_sync states ------------------------------------------------------

test("daemon_config_sync: rendered-view mismatch → 'drift', missing file → 'file-missing'", async () => {
  writeFileSync(
    daemonConfigPath,
    `${JSON.stringify({ ...DAEMON_CONFIG_FIXTURE, worker_model: "claude-haiku-4-5" }, null, 2)}\n`,
    "utf8",
  );
  await getPrisma().modelConfig.update({ where: { configKey: "model.daemon_cycle_worker" }, data: { configValue: "claude-sonnet-4-6" } });
  const res = await app.inject({ method: "GET", url: "/api/model-config" });
  assert.strictEqual((res.json() as ModelConfigGetResponse).daemon_config_sync, "drift");

  rmSync(daemonConfigPath);
  const res2 = await app.inject({ method: "GET", url: "/api/model-config" });
  assert.strictEqual((res2.json() as ModelConfigGetResponse).daemon_config_sync, "file-missing");

  // Re-save heals: a PUT touching a daemon key re-renders the full desired state.
  const res3 = await app.inject({
    method: "PUT",
    url: "/api/model-config", headers: PAGE_HEADERS,
    payload: { models: { "model.daemon_cycle_worker": "claude-haiku-4-5" } },
  });
  assert.strictEqual(res3.statusCode, 200);
  assert.strictEqual((res3.json() as ModelConfigPutResponse).daemon_config_sync, "ok");
});

// ----- tier knobs: daemon `claude -p` --effort level + output-token cap ----------------

// Independent oracle: tier domain → the daemon-config.json key hooks/daemon_config.py reads.
const TIER_FILE_KEY: Readonly<Record<string, string>> = {
  "tier.worker_effort": "worker_effort",
  "tier.pre_verify_effort": "pre_verify_effort",
  "tier.worker_max_output_tokens": "worker_max_output_tokens",
  "tier.pre_verify_max_output_tokens": "pre_verify_max_output_tokens",
  "tier.cycle_max_budget_usd": "cycle_max_budget_usd",
};

function tierOf(body: ModelConfigGetResponse, key: string): TierDomainStatus {
  const found = body.tiers.find((t) => t.domain === key);
  assert.ok(found, `tier ${key} present`);
  return found;
}

// Tier rows are not in BASELINE, so each tier test starts from (and leaves) none of them.
async function resetTierState(): Promise<void> {
  await getPrisma().modelConfig.deleteMany({ where: { configKey: { startsWith: "tier." } } });
  writeDaemonConfigFixture();
  await resetDbBaseline();
}

async function putTiers(tiers: Record<string, unknown>): Promise<ModelConfigPutResponse> {
  const res = await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: { tiers } });
  assert.strictEqual(res.statusCode, 200, res.body);
  return res.json() as ModelConfigPutResponse;
}

test("GET: every tier knob reads as unset on a fresh DB — no saved value, no file key, no drift", async () => {
  await resetTierState();
  const res = await app.inject({ method: "GET", url: "/api/model-config" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as ModelConfigGetResponse;

  assert.deepStrictEqual(body.tiers.map((t) => t.domain).sort(), Object.keys(TIER_FILE_KEY).sort());
  for (const tier of body.tiers) {
    assert.deepStrictEqual(
      { desired: tier.desired, actual: tier.actual, file_error: tier.file_error, drift: tier.drift, apply_mode: tier.apply_mode },
      { desired: null, actual: null, file_error: null, drift: false, apply_mode: "next-cycle" },
      tier.domain,
    );
  }
  assert.strictEqual(body.daemon_config_sync, "ok", "an absent row over an absent key is in sync");
});

test("PUT tiers: a saved level and cap render verbatim under the daemon's keys, other keys untouched", async () => {
  await resetTierState();
  const body = await putTiers({ "tier.worker_effort": "high", "tier.pre_verify_max_output_tokens": "32000" });

  assert.strictEqual(surfaceOf(body, "daemon-config.json").status, "ok");
  const rendered = JSON.parse(readFileSync(daemonConfigPath, "utf8")) as Record<string, unknown>;
  assert.strictEqual(rendered[TIER_FILE_KEY["tier.worker_effort"]], "high");
  assert.strictEqual(rendered[TIER_FILE_KEY["tier.pre_verify_max_output_tokens"]], "32000", "a cap stays a JSON string");
  assert.ok(!(TIER_FILE_KEY["tier.pre_verify_effort"] in rendered), "an unsaved knob writes no key");
  assert.strictEqual(rendered.worker_max_budget_usd, "10.00", "untouched daemon keys survive");
  assert.strictEqual(rendered._comment, DAEMON_CONFIG_FIXTURE._comment);
  assert.deepStrictEqual(
    { actual: tierOf(body, "tier.worker_effort").actual, drift: tierOf(body, "tier.worker_effort").drift },
    { actual: "high", drift: false },
  );
  assert.strictEqual(body.daemon_config_sync, "ok");
  assert.strictEqual(await getDbValue("tier.worker_effort"), "high");
  await resetTierState();
});

test("PUT tiers: 'inherit' deletes the knob's key, so the CLI default governs again", async () => {
  await resetTierState();
  await putTiers({ "tier.worker_effort": "high", "tier.worker_max_output_tokens": "16000" });

  const body = await putTiers({ "tier.worker_effort": "inherit" });

  const rendered = JSON.parse(readFileSync(daemonConfigPath, "utf8")) as Record<string, unknown>;
  assert.ok(!(TIER_FILE_KEY["tier.worker_effort"] in rendered), "inherit removes the key");
  assert.strictEqual(rendered[TIER_FILE_KEY["tier.worker_max_output_tokens"]], "16000", "a sibling knob is kept");
  assert.deepStrictEqual(
    { desired: tierOf(body, "tier.worker_effort").desired, actual: tierOf(body, "tier.worker_effort").actual, drift: tierOf(body, "tier.worker_effort").drift },
    { desired: "inherit", actual: null, drift: false },
  );
  assert.strictEqual(body.daemon_config_sync, "ok");
  await resetTierState();
});

test("PUT tiers: a value outside the accepted set → 400 naming the field, and nothing is written", async () => {
  await resetTierState();
  const fileBefore = readFileSync(daemonConfigPath, "utf8");
  const rows: ReadonlyArray<{ name: string; key: string; value: unknown }> = [
    { name: "an uppercase level", key: "tier.worker_effort", value: "HIGH" },
    { name: "a level the CLI does not list", key: "tier.pre_verify_effort", value: "ultra" },
    { name: "an empty level", key: "tier.worker_effort", value: "" },
    { name: "a padded level", key: "tier.worker_effort", value: " high" },
    { name: "a level on a cap key", key: "tier.worker_max_output_tokens", value: "high" },
    { name: "a zero cap", key: "tier.worker_max_output_tokens", value: "0" },
    { name: "a zero-led cap", key: "tier.worker_max_output_tokens", value: "0123" },
    { name: "a seven-digit cap", key: "tier.pre_verify_max_output_tokens", value: "1234567" },
    { name: "a fractional cap", key: "tier.worker_max_output_tokens", value: "1.5" },
    { name: "a negative cap", key: "tier.worker_max_output_tokens", value: "-1" },
    { name: "a JSON-number cap", key: "tier.worker_max_output_tokens", value: 16000 },
  ];
  for (const row of rows) {
    // A valid budget rides along — validate-all-first means the bad tier blocks it too.
    const res = await app.inject({
      method: "PUT",
      url: "/api/model-config", headers: PAGE_HEADERS,
      payload: { budgets: { "budget.worker_max_usd": "2.00" }, tiers: { [row.key]: row.value } },
    });
    assert.strictEqual(res.statusCode, 400, `${row.name} must 400: ${res.body}`);
    assert.strictEqual((res.json() as { field: string }).field, `tiers.${row.key}`, row.name);
  }
  const tierRows = await getPrisma().modelConfig.count({ where: { configKey: { startsWith: "tier." } } });
  assert.strictEqual(tierRows, 0, "no tier row written");
  assert.strictEqual(await getDbValue("budget.worker_max_usd"), "10.00", "the valid budget was not written either");
  assert.strictEqual(readFileSync(daemonConfigPath, "utf8"), fileBefore, "daemon-config.json untouched");
});

test("PUT tiers: the per-cycle ceiling renders as a 2-decimal string, and 'inherit' removes it (no ceiling)", async () => {
  await resetTierState();
  const saved = await putTiers({ "tier.cycle_max_budget_usd": "25.00" });
  const rendered = JSON.parse(readFileSync(daemonConfigPath, "utf8")) as Record<string, unknown>;
  assert.strictEqual(rendered.cycle_max_budget_usd, "25.00", "the ceiling stays a JSON string");
  assert.deepStrictEqual(
    { desired: tierOf(saved, "tier.cycle_max_budget_usd").desired, actual: tierOf(saved, "tier.cycle_max_budget_usd").actual },
    { desired: "25.00", actual: "25.00" },
  );

  const cleared = await putTiers({ "tier.cycle_max_budget_usd": "inherit" });
  const after = JSON.parse(readFileSync(daemonConfigPath, "utf8")) as Record<string, unknown>;
  assert.ok(!("cycle_max_budget_usd" in after), "inherit removes the key, so the loop runs with no ceiling");
  assert.strictEqual(tierOf(cleared, "tier.cycle_max_budget_usd").actual, null);
  assert.strictEqual(cleared.daemon_config_sync, "ok");
  await resetTierState();
});

test("PUT tiers: a per-cycle ceiling outside the accepted form → 400 naming the field", async () => {
  await resetTierState();
  const fileBefore = readFileSync(daemonConfigPath, "utf8");
  const rows: ReadonlyArray<{ name: string; value: unknown }> = [
    { name: "one decimal", value: "25.0" },
    { name: "no decimals", value: "25" },
    { name: "below the floor", value: "0.01" },
    { name: "a zero ceiling", value: "0.00" },
    { name: "five integer digits", value: "10000.00" },
    { name: "an empty string", value: "" },
    { name: "a JSON number", value: 25 },
  ];
  for (const row of rows) {
    const res = await app.inject({ method: "PUT", url: "/api/model-config", headers: PAGE_HEADERS, payload: { tiers: { "tier.cycle_max_budget_usd": row.value } } });
    assert.strictEqual(res.statusCode, 400, `${row.name} must 400: ${res.body}`);
    assert.strictEqual((res.json() as { field: string }).field, "tiers.tier.cycle_max_budget_usd", row.name);
  }
  assert.strictEqual(readFileSync(daemonConfigPath, "utf8"), fileBefore, "daemon-config.json untouched");
});

// the loader checks only the 2-decimal shape; a malformed value fails closed to 0.00 → no agent runs that cycle
test("tier read-back: the per-cycle ceiling follows the loader's own acceptance rule", async () => {
  await resetTierState();
  const write = (value: unknown): void =>
    writeFileSync(daemonConfigPath, `${JSON.stringify({ ...DAEMON_CONFIG_FIXTURE, cycle_max_budget_usd: value }, null, 2)}\n`, "utf8");
  const read = async (): Promise<ModelConfigGetResponse> =>
    (await app.inject({ method: "GET", url: "/api/model-config" })).json() as ModelConfigGetResponse;

  write("0.01");
  const small = await read();
  assert.deepStrictEqual(
    { actual: tierOf(small, "tier.cycle_max_budget_usd").actual, file_error: tierOf(small, "tier.cycle_max_budget_usd").file_error },
    { actual: "0.01", file_error: null },
    "a value below the write floor is still in effect for the daemon",
  );

  write("");
  assert.strictEqual(tierOf(await read(), "tier.cycle_max_budget_usd").actual, null, "an empty string is no ceiling");

  write("40");
  const bad = await read();
  const tier = tierOf(bad, "tier.cycle_max_budget_usd");
  assert.ok(tier.file_error?.includes('"40" is not a valid cycle budget'), tier.file_error ?? "no file_error");
  assert.strictEqual(tier.actual, null);
  assert.strictEqual(bad.daemon_config_sync, "file-invalid");
  await resetTierState();
});

test("tier drift: a file that disagrees with the saved knob drifts that row and the file state", async () => {
  await resetTierState();
  await putTiers({ "tier.worker_effort": "high", "tier.pre_verify_effort": "inherit" });
  const rows: ReadonlyArray<{ name: string; file: Record<string, unknown>; domain: string }> = [
    { name: "a hand-edited level", file: { ...DAEMON_CONFIG_FIXTURE, worker_effort: "low" }, domain: "tier.worker_effort" },
    { name: "a hand-removed key", file: { ...DAEMON_CONFIG_FIXTURE }, domain: "tier.worker_effort" },
    {
      name: "an 'inherit' knob whose key is back",
      file: { ...DAEMON_CONFIG_FIXTURE, worker_effort: "high", pre_verify_effort: "max" },
      domain: "tier.pre_verify_effort",
    },
  ];
  for (const row of rows) {
    writeFileSync(daemonConfigPath, `${JSON.stringify(row.file, null, 2)}\n`, "utf8");
    const res = await app.inject({ method: "GET", url: "/api/model-config" });
    const body = res.json() as ModelConfigGetResponse;
    assert.strictEqual(tierOf(body, row.domain).drift, true, row.name);
    assert.strictEqual(body.daemon_config_sync, "drift", row.name);
  }
  await resetTierState();
});

// hooks/daemon_config.py exits every cycle on these values, so the row must say so — with or without a saved row.
test("tier read-back: a file value the daemon loader rejects shows on its row and takes the file state off 'ok'", async () => {
  const rows: ReadonlyArray<{ name: string; saved: Record<string, string>; domain: string; value: unknown; isDrift: boolean }> = [
    { name: "a level the CLI does not list, no saved row", saved: {}, domain: "tier.worker_effort", value: "ultra", isDrift: false },
    { name: "a JSON-number cap, no saved row", saved: {}, domain: "tier.worker_max_output_tokens", value: 16000, isDrift: false },
    { name: "the PUT-only word 'inherit' in the file", saved: {}, domain: "tier.pre_verify_effort", value: "inherit", isDrift: false },
    {
      name: "a rejected level over a saved one",
      saved: { "tier.worker_effort": "high" },
      domain: "tier.worker_effort",
      value: "ultra",
      isDrift: true,
    },
  ];
  for (const row of rows) {
    await resetTierState();
    if (Object.keys(row.saved).length > 0) {
      await putTiers(row.saved);
    }
    const file = { ...DAEMON_CONFIG_FIXTURE, [TIER_FILE_KEY[row.domain]]: row.value };
    writeFileSync(daemonConfigPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
    const body = (await app.inject({ method: "GET", url: "/api/model-config" })).json() as ModelConfigGetResponse;
    const tier = tierOf(body, row.domain);

    assert.ok(tier.file_error?.includes(JSON.stringify(row.value)), `${row.name}: the row names the rejected value — ${tier.file_error}`);
    assert.strictEqual(tier.actual, null, `${row.name}: a rejected value is never reported in effect`);
    assert.strictEqual(tier.drift, row.isDrift, `${row.name}: drift`);
    assert.strictEqual(body.daemon_config_sync, "file-invalid", row.name);
  }
  await resetTierState();
});

test("tier read-back: a key the daemon loader reads as unset is in sync with a saved 'inherit'", async () => {
  for (const [name, value] of [["an empty string", ""], ["a JSON null", null]] as const) {
    await resetTierState();
    await putTiers({ "tier.worker_effort": "inherit" });
    writeFileSync(daemonConfigPath, `${JSON.stringify({ ...DAEMON_CONFIG_FIXTURE, worker_effort: value }, null, 2)}\n`, "utf8");
    const body = (await app.inject({ method: "GET", url: "/api/model-config" })).json() as ModelConfigGetResponse;
    const tier = tierOf(body, "tier.worker_effort");

    assert.deepStrictEqual({ actual: tier.actual, file_error: tier.file_error, drift: tier.drift }, { actual: null, file_error: null, drift: false }, name);
    assert.strictEqual(body.daemon_config_sync, "ok", name);
  }
  await resetTierState();
});

// ----- un-migrated DB (the post-update window) ---------------------------------------
//
// End-to-end version of model-config.legacy-read.unit.test.ts: `scripts/update.sh` ships server
// code keyed on the post-rename names without running `prisma migrate deploy`, so the GET queries
// rows that do not exist yet while the pre-rename rows sit right beside them.

/** Put the DB into the pre-rename shape: legacy rows present, post-rename rows absent. */
async function seedUnMigratedRows(legacyModel: string, legacyBudget: string): Promise<void> {
  const prisma = getPrisma();
  await prisma.modelConfig.deleteMany({
    where: { configKey: { in: ["model.daemon_cycle_worker", "budget.worker_max_usd"] } },
  });
  for (const [key, value] of [
    ["model.daemon_cycle_haiku", legacyModel],
    ["budget.haiku_max_usd", legacyBudget],
  ] as const) {
    await prisma.modelConfig.upsert({
      where: { configKey: key },
      update: { configValue: value, updatedBy: "test-unmigrated" },
      create: { configKey: key, configValue: value, updatedBy: "test-unmigrated" },
    });
  }
}

async function clearLegacyRows(): Promise<void> {
  await getPrisma().modelConfig.deleteMany({
    where: { configKey: { in: ["model.daemon_cycle_haiku", "budget.haiku_max_usd"] } },
  });
}

test("un-migrated DB: GET resolves both renamed domains and reports 'pending-migration'", async () => {
  await seedUnMigratedRows("claude-haiku-4-5", "0.75");
  // The file an un-migrated install actually carries — written by pre-rename server code.
  writeFileSync(
    daemonConfigPath,
    `${JSON.stringify(
      { _comment: "keep me", haiku_model: "claude-haiku-4-5", haiku_max_budget_usd: "0.75", pre_verify_max_budget_usd: "10.00" },
      null,
      2,
    )}\n`,
    "utf8",
  );

  try {
    const body = (await app.inject({ method: "GET", url: "/api/model-config" })).json() as ModelConfigGetResponse;

    // Before the read these were null — an empty 'custom…' model input and a '—' cap.
    const model = domainOf(body, "model.daemon_cycle_worker");
    assert.strictEqual(model.desired, "claude-sonnet-5", "a retired id is rewritten, not surfaced");
    const budget = budgetOf(body, "budget.worker_max_usd");
    assert.strictEqual(budget.desired, "0.75", "the operator's tuned cap moves verbatim");
    // The badge that used to go green over two missing rows.
    assert.strictEqual(body.daemon_config_sync, "pending-migration");
  } finally {
    await clearLegacyRows();
    await resetDbBaseline();
    writeDaemonConfigFixture();
  }
});

test("un-migrated DB: a models-only Save preserves the cap and ends that domain's legacy read", async () => {
  await seedUnMigratedRows("claude-haiku-4-5", "0.75");
  writeFileSync(
    daemonConfigPath,
    `${JSON.stringify({ haiku_model: "claude-haiku-4-5", haiku_max_budget_usd: "0.75" }, null, 2)}\n`,
    "utf8",
  );

  try {
    // The reported sequence: the operator changes only the model, so the PUT carries no budget.
    const res = await app.inject({
      method: "PUT",
      url: "/api/model-config", headers: PAGE_HEADERS,
      payload: { models: { "model.daemon_cycle_worker": "claude-opus-5" } },
    });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as ModelConfigPutResponse;

    // DB: the cap's only row is still the legacy one, and it is untouched.
    assert.strictEqual(await getDbValue("budget.haiku_max_usd"), "0.75", "the cap row survives");
    assert.strictEqual(await getDbValue("model.daemon_cycle_worker"), "claude-opus-5", "new row written");
    // File: the write-side carry landed the cap under its new name rather than dropping it.
    const rendered = JSON.parse(readFileSync(daemonConfigPath, "utf8")) as Record<string, unknown>;
    assert.strictEqual(rendered.worker_max_budget_usd, "0.75", "the tuned cap survives the Save");
    assert.strictEqual(rendered.worker_model, "claude-opus-5");
    // The un-Saved domain is still legacy-sourced, so the state stays honest after a partial Save.
    assert.strictEqual(body.daemon_config_sync, "pending-migration");
    assert.strictEqual(budgetOf(body, "budget.worker_max_usd").desired, "0.75");

    // The Saved domain no longer needs the legacy read at all: delete the legacy MODEL row and the
    // value must be unchanged — which it can only be if it came from the post-rename row.
    await getPrisma().modelConfig.deleteMany({ where: { configKey: "model.daemon_cycle_haiku" } });
    const after = (await app.inject({ method: "GET", url: "/api/model-config" })).json() as ModelConfigGetResponse;
    assert.strictEqual(domainOf(after, "model.daemon_cycle_worker").desired, "claude-opus-5");
  } finally {
    await clearLegacyRows();
    await resetDbBaseline();
    writeDaemonConfigFixture();
  }
});

// ----- PUT /api/model-config/agents: per-agent pins ------------------------------------

const AGENTS_URL = "/api/model-config/agents";
const PAGE_HEADERS = { "sec-fetch-site": "same-origin" } as const;

function putAgents(payload: unknown, target: FastifyInstance = app) {
  return target.inject({ method: "PUT", url: AGENTS_URL, headers: PAGE_HEADERS, payload: payload as object });
}

test("PUT agents: one model for several agents rewrites only each file's model line — every other byte and every other file stays", async () => {
  writeAgentFixtures();
  const before = readAgentFolder();
  const res = await putAgents({
    model: "claude-opus-4-8",
    agents: [
      { name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" },
      { name: "glass-atrium-zz-hand-added", expected_pin: null },
    ],
  });
  assert.strictEqual(res.statusCode, 200, res.body);
  const body = res.json() as AgentPinPutResponse;
  assert.deepStrictEqual(body.results, [
    { name: "glass-atrium-intel-researcher", status: "applied" },
    { name: "glass-atrium-zz-hand-added", status: "applied" },
  ]);
  assert.deepStrictEqual(readAgentFolder(), {
    ...before,
    "glass-atrium-intel-researcher.md": RESEARCHER_TEXT.replace("model: claude-sonnet-5\n", "model: claude-opus-4-8\n"),
    "glass-atrium-zz-hand-added.md": before["glass-atrium-zz-hand-added.md"].replace("tools: [Read]\n---", "tools: [Read]\nmodel: claude-opus-4-8\n---"),
  });
  assert.strictEqual(body.agents.find((agent) => agent.name === "glass-atrium-zz-hand-added")?.pin, "claude-opus-4-8", "the fresh list carries the new pin");
});

test("PUT agents: the no-pin value removes the model line and nothing else; a pin already in place answers unchanged with no write", async () => {
  writeAgentFixtures();
  const unchanged = await putAgents({ model: "claude-sonnet-5", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" }] });
  assert.deepStrictEqual((unchanged.json() as AgentPinPutResponse).results, [{ name: "glass-atrium-intel-researcher", status: "unchanged" }]);
  assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), RESEARCHER_TEXT);

  const res = await putAgents({ model: "inherit", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" }] });
  assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: "glass-atrium-intel-researcher", status: "applied" }]);
  assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), RESEARCHER_TEXT.replace("model: claude-sonnet-5\n", ""));
});

test("PUT agents: a rewritten file keeps its file mode", async () => {
  writeAgentFixtures();
  chmodSync(getAgentPath(RESEARCHER), 0o600);
  const res = await putAgents({ model: "claude-opus-4-8", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" }] });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.strictEqual(statSync(getAgentPath(RESEARCHER)).mode & 0o777, 0o600);
});

test("PUT agents: a name the server's own list does not hold as a readable agent in the folder is never written", async () => {
  const rows = [
    { name: "a link to a file outside the folder", agent: "glass-atrium-dev-alpha", expected: { status: "refused", reason: "File is outside the agents folder", code: "outside_folder" } },
    { name: "a file with no frontmatter", agent: "glass-atrium-dev-broken", expected: { status: "refused", reason: "No frontmatter block" } },
    { name: "a path in the name", agent: "../agents-real/glass-atrium-dev-alpha", expected: { status: "gone" } },
    { name: "a name with no file", agent: "glass-atrium-zz-removed", expected: { status: "gone" } },
  ] as const;
  for (const row of rows) {
    writeAgentFixtures();
    const before = readAgentFolder();
    const res = await putAgents({ model: "claude-opus-4-8", agents: [{ name: row.agent, expected_pin: null }] });
    assert.strictEqual(res.statusCode, 200, `${row.name}: ${res.body}`);
    assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: row.agent, ...row.expected }], row.name);
    assert.deepStrictEqual(readAgentFolder(), before, `${row.name}: no file written`);
  }
});

test("PUT agents: a body other than an agent-name list with a model, an effort or both and the page's value of each → 400, nothing written", async () => {
  const researcher = { name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" };
  const rows = [
    { name: "an unknown top-level key", payload: { model: "claude-opus-4-8", agents: [researcher], scope: "all" } },
    { name: "an unknown key in an entry", payload: { model: "claude-opus-4-8", agents: [{ ...researcher, path: "/tmp/x.md" }] } },
    { name: "a model per entry", payload: { agents: [{ ...researcher, model: "claude-opus-4-8" }] } },
    { name: "no agents", payload: { model: "claude-opus-4-8", agents: [] } },
    { name: "an entry with no page pin", payload: { model: "claude-opus-4-8", agents: [{ name: researcher.name }] } },
    { name: "a name twice", payload: { model: "claude-opus-4-8", agents: [researcher, researcher] } },
    { name: "more names than the folder holds", payload: { model: "claude-opus-4-8", agents: Array.from({ length: 8 }, (_, index) => ({ name: `glass-atrium-zz-${index}`, expected_pin: null })) } },
    { name: "a model outside the roster", payload: { model: "claude-unknown-9", agents: [researcher] } },
    { name: "a bare alias", payload: { model: "opus", agents: [researcher] } },
    { name: "neither a model nor an effort", payload: { agents: [{ name: researcher.name }] } },
    { name: "an unknown level", payload: { effort: "ultra", agents: [{ name: researcher.name, expected_effort: null }] } },
    { name: "the model's no-pin word as a level", payload: { effort: "inherit", agents: [{ name: researcher.name, expected_effort: null }] } },
    { name: "an effort with no page level", payload: { effort: "low", agents: [{ name: researcher.name }] } },
    { name: "a page pin beside an effort alone", payload: { effort: "low", agents: [{ ...researcher, expected_effort: null }] } },
    { name: "a page level beside a model alone", payload: { model: "claude-opus-4-8", agents: [{ ...researcher, expected_effort: null }] } },
  ] as const;
  writeAgentFixtures();
  const before = readAgentFolder();
  for (const row of rows) {
    const res = await putAgents(row.payload);
    assert.strictEqual(res.statusCode, 400, `${row.name}: ${res.body}`);
    assert.strictEqual((res.json() as { error: string }).error, "invalid_body", row.name);
  }
  assert.deepStrictEqual(readAgentFolder(), before);
});

test("PUT agents: a file holding two model lines is refused, never rewritten", async () => {
  writeAgentFixtures();
  const twoLines = getTextWithLine(RESEARCHER_TEXT, "model: claude-haiku-4-5");
  writeFileSync(getAgentPath(RESEARCHER), twoLines, "utf8");
  const res = await putAgents({ model: "claude-opus-4-8", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" }] });
  assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: RESEARCHER, status: "refused", reason: "Frontmatter could not be parsed" }]);
  assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), twoLines);
});

test("PUT agents: a write that would not read back, through the list's own reader, as only the chosen field changed is refused and never written", async () => {
  const foldedPin = ["---", `name: ${USER_OWN}`, "model: >-", "  claude-sonnet-5", "tools: [Read]", "---", "", "Body.", ""].join("\n");
  const rows = [
    {
      name: "a closing fence with trailing space and a rule later in the body",
      text: ["---", `name: ${USER_OWN}`, "tools: [Read]", "--- ", "", "Body.", "", "---", "", "More body.", ""].join("\n"),
      write: { model: "claude-opus-4-8" },
      shown: { expected_pin: null },
      reason: "The write would change the body",
    },
    { name: "a folded model value set", text: foldedPin, write: { model: "claude-opus-4-8" }, shown: { expected_pin: "claude-sonnet-5" }, reason: "The written model would not read back as the chosen model" },
    { name: "a folded model value removed", text: foldedPin, write: { model: "inherit" }, shown: { expected_pin: "claude-sonnet-5" }, reason: "The write would change another frontmatter key" },
    {
      name: "a model key the line pattern misses",
      text: ["---", `name: ${USER_OWN}`, "model : claude-sonnet-5", "tools: [Read]", "---", "", "Body.", ""].join("\n"),
      write: { model: "claude-opus-4-8" },
      shown: { expected_pin: "claude-sonnet-5" },
      reason: "The written file would not read back as an agent file",
    },
    { name: "a folded effort value set", text: agentMarkdown(USER_OWN, ["effort: >-", "  high"]), write: { effort: "low" }, shown: { expected_effort: "high" }, reason: "The written effort would not read back as the chosen effort" },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [USER_OWN]: row.text });
    const before = readAgentFolder();
    const res = await putAgents({ ...row.write, agents: [{ name: USER_OWN, ...row.shown }] });
    assert.strictEqual(res.statusCode, 200, `${row.name}: ${res.body}`);
    assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: USER_OWN, status: "refused", reason: row.reason, code: "read_back" }], row.name);
    assert.deepStrictEqual(readAgentFolder(), before, `${row.name}: no file written`);
  }
});

test("PUT agents: a pin that moved since the page loaded answers changed_since_load and is left as it stands", async () => {
  writeAgentFixtures();
  const res = await putAgents({ model: "claude-opus-4-8", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: null }] });
  assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: "glass-atrium-intel-researcher", status: "changed_since_load" }]);
  assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), RESEARCHER_TEXT);
});

test("PUT agents: refused with nothing written when the roster, the folder list or the daemon apply cannot vouch for the write", async () => {
  const researcher = { name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" };
  const rows = [
    { name: "an empty model roster", status: 503, error: "model_roster_unavailable", set: () => { process.env.PRICING_SOT_PATH = path.join(dir.fixture, "missing-pricing.json"); } },
    { name: "an agents folder that cannot be listed", status: 503, error: "agent_list_unavailable", set: () => { process.env.MODEL_CONFIG_AGENTS_DIR = daemonConfigPath; } },
    { name: "a daemon apply in progress", status: 409, error: "daemon_apply_in_progress", set: () => { mkdirSync(applyLockPath, { recursive: true }); } },
  ] as const;
  for (const row of rows) {
    writeAgentFixtures();
    row.set();
    try {
      const res = await putAgents({ model: "claude-opus-4-8", agents: [researcher] });
      assert.strictEqual(res.statusCode, row.status, `${row.name}: ${res.body}`);
      assert.strictEqual((res.json() as { error: string }).error, row.error, row.name);
    } finally {
      process.env.PRICING_SOT_PATH = pricingSotPath;
      process.env.MODEL_CONFIG_AGENTS_DIR = dir.agents;
      deleteDirectory(applyLockPath);
    }
    assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), RESEARCHER_TEXT, `${row.name}: no write`);
  }
});

describe("PUT agents: with the agents under another install root, the lock the apply scripts take for that environment still refuses the write", () => {
  const LOCK_LIBRARY = path.join(REPO_ROOT, "scripts", "lib", "apply-lock.sh");
  const PATH_VARIABLES = ["MODEL_CONFIG_AGENTS_DIR", "MODEL_CONFIG_APPLY_LOCK_PATH", "ATRIUM_ROOT", "GA_ROOT", "GA_DATA_ROOT", "AUTOAGENT_REPORTS_DIR", "HOME"] as const;
  for (const rootVariable of ["ATRIUM_ROOT", "GA_ROOT"] as const) {
    test(rootVariable, async (t) => {
      const root = path.join(dir.fixture, `locked-${rootVariable}`);
      const agentPath = path.join(root, "agents", `${RESEARCHER}.md`);
      mkdirSync(path.dirname(agentPath), { recursive: true });
      writeFileSync(agentPath, RESEARCHER_TEXT, "utf8");
      setEnvironment(t, PATH_VARIABLES, { [rootVariable]: root, HOME: path.join(dir.fixture, `home-${rootVariable}`) });
      const lockPath = execFileSync("/bin/bash", ["-c", 'source "$1" && apply_lock_get_dir', "apply-lock-dir", LOCK_LIBRARY], { encoding: "utf8" }).trimEnd();
      assert.ok(lockPath.startsWith(dir.fixture), "the lock stays inside the fixture");
      const write = { model: "claude-opus-4-8", agents: [{ name: RESEARCHER, expected_pin: "claude-sonnet-5" }] };

      mkdirSync(lockPath, { recursive: true });
      const refused = await putAgents(write);
      assert.strictEqual(refused.statusCode, 409, refused.body);
      assert.strictEqual((refused.json() as { error: string }).error, "daemon_apply_in_progress");
      assert.strictEqual(readFileSync(agentPath, "utf8"), RESEARCHER_TEXT, "no write under the lock");

      deleteDirectory(lockPath);
      const applied = await putAgents(write);
      assert.deepStrictEqual((applied.json() as AgentPinPutResponse).results, [{ name: RESEARCHER, status: "applied" }], "the lock alone held the write back");
    });
  }
});

test("PUT agents: a request with no monitor-page origin signal is refused before any read or write", async () => {
  const rows = [
    { name: "no browser header", headers: {} },
    { name: "a cross-site fetch", headers: { "sec-fetch-site": "cross-site" } },
    { name: "a foreign origin", headers: { origin: "http://evil.example" } },
  ] as const;
  writeAgentFixtures();
  for (const row of rows) {
    const res = await app.inject({
      method: "PUT",
      url: AGENTS_URL,
      headers: row.headers,
      payload: { model: "claude-opus-4-8", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" }] },
    });
    assert.strictEqual(res.statusCode, 403, row.name);
    assert.deepStrictEqual(res.json(), { error: "not_page_origin" }, row.name);
  }
  assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), RESEARCHER_TEXT);
});

// agent effort lines: GET /api/model-config + PUT /api/model-config/agents

/** The released researcher with its effort line replaced; null → the line removed. */
function getResearcherText(effortLine: string | null): string {
  return RELEASED_RESEARCHER_TEXT.replace(`${RELEASE_EFFORT_LINE}\n`, effortLine === null ? "" : `${effortLine}\n`);
}

/** A researcher text with one more line at the end of its frontmatter. */
function getTextWithLine(text: string, line: string): string {
  return text.replace("scope: INTEL\n", `scope: INTEL\n${line}\n`);
}

/** Every fixture at its starting bytes, then the named agent files at the given text. */
function writeAgentTexts(texts: Readonly<Record<string, string>>): void {
  writeAgentFixtures();
  for (const [name, text] of Object.entries(texts)) {
    writeFileSync(getAgentPath(name), text, "utf8");
  }
}

test("GET: each agent carries its own effort level, the release's, and whose line the file holds", async () => {
  const rows = [
    { name: "the shipped line", agent: RESEARCHER, text: RELEASED_RESEARCHER_TEXT, effort: { level: "high", release_level: "high", source: "release" } },
    { name: "another level", agent: RESEARCHER, text: getResearcherText("effort: low"), effort: { level: "low", release_level: "high", source: "own" } },
    { name: "the shipped level on a line an update keeps", agent: RESEARCHER, text: getResearcherText("effort: high"), effort: { level: "high", release_level: "high", source: "own" } },
    { name: "a value outside the levels", agent: RESEARCHER, text: getResearcherText('effort: "<b>high</b>"'), effort: { level: "unknown", release_level: "high", source: "own" } },
    { name: "the shipped line removed", agent: RESEARCHER, text: getResearcherText(null), effort: { level: null, release_level: "high", source: "unset" } },
    { name: "no line, none shipped", agent: SHIPS_NO_LEVEL, text: agentMarkdown(SHIPS_NO_LEVEL), effort: { level: null, release_level: null, source: "unset" } },
    { name: "a level where the release ships none", agent: SHIPS_NO_LEVEL, text: agentMarkdown(SHIPS_NO_LEVEL, ["effort: max"]), effort: { level: "max", release_level: null, source: "own" } },
    { name: "a user's own agent", agent: USER_OWN, text: agentMarkdown(USER_OWN, ["effort: medium"]), effort: { level: "medium", release_level: null, source: "own" } },
    { name: "a stored copy of another release", agent: STALE_COPY, text: agentMarkdown(STALE_COPY, ["effort: low"]), effort: { level: "low", release_level: null, source: "unverified" } },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [row.agent]: row.text });
    const res = await app.inject({ method: "GET", url: "/api/model-config" });
    const agent = (res.json() as ModelConfigGetResponse).agents.find((listed) => listed.name === row.agent);
    assert.deepStrictEqual(agent?.effort, row.effort, row.name);
    assert.ok(!res.body.includes("<b>"), `${row.name}: no file text in the response`);
  }
});

test("PUT agents: one effort for several agents rewrites only each file's effort line — every other byte and every other file stays", async () => {
  const pinned = getTextWithLine(RELEASED_RESEARCHER_TEXT, "model: claude-sonnet-5");
  writeAgentTexts({ [RESEARCHER]: pinned });
  const before = readAgentFolder();
  const res = await putAgents({
    effort: "xhigh",
    agents: [
      { name: RESEARCHER, expected_effort: "high" },
      { name: USER_OWN, expected_effort: null },
    ],
  });
  assert.strictEqual(res.statusCode, 200, res.body);
  const body = res.json() as AgentPinPutResponse;
  assert.deepStrictEqual(body.results, [
    { name: RESEARCHER, status: "applied" },
    { name: USER_OWN, status: "applied" },
  ]);
  assert.deepStrictEqual(readAgentFolder(), {
    ...before,
    [`${RESEARCHER}.md`]: pinned.replace(`${RELEASE_EFFORT_LINE}\n`, "effort: xhigh\n"),
    [`${USER_OWN}.md`]: before[`${USER_OWN}.md`].replace("tools: [Read]\n---", "tools: [Read]\neffort: xhigh\n---"),
  });
  assert.deepStrictEqual(
    body.agents.find((agent) => agent.name === RESEARCHER)?.effort,
    { level: "xhigh", release_level: "high", source: "own" },
    "the fresh list carries the new level",
  );
});

test("PUT agents: a cleared effort, or the shipped level chosen, leaves the file as the release ships it", async () => {
  const rows = [
    { name: "own level cleared", agent: RESEARCHER, text: getResearcherText("effort: low"), shown: "low", effort: "release", released: RELEASED_RESEARCHER_TEXT, status: "applied" },
    { name: "removed line cleared → back in the release's place", agent: RESEARCHER, text: getResearcherText(null), shown: null, effort: "release", released: RELEASED_RESEARCHER_TEXT, status: "applied" },
    { name: "the shipped level chosen", agent: RESEARCHER, text: getResearcherText("effort: low"), shown: "low", effort: "high", released: RELEASED_RESEARCHER_TEXT, status: "applied" },
    { name: "already at the release's line", agent: RESEARCHER, text: RELEASED_RESEARCHER_TEXT, shown: "high", effort: "release", released: RELEASED_RESEARCHER_TEXT, status: "unchanged" },
    { name: "the release ships no level", agent: SHIPS_NO_LEVEL, text: agentMarkdown(SHIPS_NO_LEVEL, ["effort: max"]), shown: "max", effort: "release", released: agentMarkdown(SHIPS_NO_LEVEL), status: "applied" },
    { name: "a user's own agent", agent: USER_OWN, text: agentMarkdown(USER_OWN, ["effort: max"]), shown: "max", effort: "release", released: agentMarkdown(USER_OWN), status: "applied" },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [row.agent]: row.text });
    const res = await putAgents({ effort: row.effort, agents: [{ name: row.agent, expected_effort: row.shown }] });
    assert.strictEqual(res.statusCode, 200, `${row.name}: ${res.body}`);
    assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: row.agent, status: row.status }], row.name);
    assert.strictEqual(readFileSync(getAgentPath(row.agent), "utf8"), row.released, row.name);
  }
});

test("PUT agents: with no release copy at the installed release's hash a clear is refused, never guessed, and a chosen level still applies", async () => {
  const rows = [
    { name: "a stored copy of another release", agent: STALE_COPY, arrange: () => undefined },
    { name: "no stored copy", agent: RESEARCHER, arrange: () => rmSync(path.join(dir.releaseCopy, `${RESEARCHER}.md`)) },
    { name: "an install whose updater names no folder", agent: RESEARCHER, arrange: () => { process.env.ATRIUM_ROOT = dir.fixture; } },
    { name: "no manifest", agent: USER_OWN, arrange: () => rmSync(manifestPath) },
    { name: "a manifest with no hash table", agent: USER_OWN, arrange: () => writeFileSync(manifestPath, JSON.stringify({ version: "9.9.9" }), "utf8") },
  ];
  for (const row of rows) {
    const text = agentMarkdown(row.agent, ["effort: low"]);
    writeAgentTexts({ [row.agent]: text });
    row.arrange();
    try {
      const cleared = await putAgents({ effort: "release", agents: [{ name: row.agent, expected_effort: "low" }] });
      const [result] = (cleared.json() as AgentPinPutResponse).results;
      assert.deepStrictEqual([result?.status, result?.code], ["refused", "release_unverified"], `${row.name}: ${cleared.body}`);
      assert.match(result?.reason ?? "", /glass-atrium update/, row.name);
      assert.strictEqual(readFileSync(getAgentPath(row.agent), "utf8"), text, `${row.name}: no write`);

      const chosen = await putAgents({ effort: "max", agents: [{ name: row.agent, expected_effort: "low" }] });
      assert.deepStrictEqual((chosen.json() as AgentPinPutResponse).results, [{ name: row.agent, status: "applied" }], row.name);
      assert.strictEqual(readFileSync(getAgentPath(row.agent), "utf8"), text.replace("effort: low\n", "effort: max\n"), row.name);
    } finally {
      process.env.ATRIUM_ROOT = REPO_ROOT;
      writeReleaseFixtures();
    }
  }
});

test("PUT agents: a model and an effort in one request land in one write, and a moved value of either leaves the file", async () => {
  const text = getResearcherText("effort: low");
  const rows = [
    { name: "both as the page showed them", shown: { expected_pin: null, expected_effort: "low" }, status: "applied", written: getTextWithLine(getResearcherText("effort: max"), "model: claude-opus-4-8") },
    { name: "the pin moved", shown: { expected_pin: "claude-sonnet-5", expected_effort: "low" }, status: "changed_since_load", written: text },
    { name: "the level moved", shown: { expected_pin: null, expected_effort: "high" }, status: "changed_since_load", written: text },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [RESEARCHER]: text });
    const res = await putAgents({ model: "claude-opus-4-8", effort: "max", agents: [{ name: RESEARCHER, ...row.shown }] });
    assert.strictEqual(res.statusCode, 200, `${row.name}: ${res.body}`);
    assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: RESEARCHER, status: row.status }], row.name);
    assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), row.written, row.name);
  }
});

test("PUT agents: a hand-written value outside the levels keeps its agent writable — a model leaves it, a level replaces it", async () => {
  const text = getResearcherText("effort: High");
  const rows = [
    { name: "a model", payload: { model: "claude-opus-4-8", agents: [{ name: RESEARCHER, expected_pin: null }] }, written: getTextWithLine(text, "model: claude-opus-4-8") },
    { name: "a level", payload: { effort: "low", agents: [{ name: RESEARCHER, expected_effort: "unknown" }] }, written: getResearcherText("effort: low") },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [RESEARCHER]: text });
    const res = await putAgents(row.payload);
    assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: RESEARCHER, status: "applied" }], `${row.name}: ${res.body}`);
    assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), row.written, row.name);
  }
});

test("PUT agents: more than one line of a field stops only a request that writes that field", async () => {
  const twoEffortLines = RELEASED_RESEARCHER_TEXT.replace("cited sources. Use", "cited sources.\neffort: is spent on reading. Use");
  const twoModelLines = RESEARCHER_TEXT.replace("cited sources. Use", "cited sources.\nmodel: is one word of this prose. Use");
  const rows = [
    { name: "a model beside two effort lines", text: twoEffortLines, write: { model: "claude-opus-4-8" }, shown: { expected_pin: null }, result: { status: "applied" }, written: getTextWithLine(twoEffortLines, "model: claude-opus-4-8") },
    { name: "an effort beside two model lines", text: twoModelLines, write: { effort: "low" }, shown: { expected_effort: null }, result: { status: "applied" }, written: getTextWithLine(twoModelLines, "effort: low") },
    { name: "an effort over two effort lines", text: twoEffortLines, write: { effort: "low" }, shown: { expected_effort: "high" }, result: { status: "refused", reason: "More than one effort line" }, written: twoEffortLines },
    { name: "a model over two model lines", text: twoModelLines, write: { model: "claude-opus-4-8" }, shown: { expected_pin: "claude-sonnet-5" }, result: { status: "refused", reason: "More than one model line" }, written: twoModelLines },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [RESEARCHER]: row.text });
    const res = await putAgents({ ...row.write, agents: [{ name: RESEARCHER, ...row.shown }] });
    assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: RESEARCHER, ...row.result }], `${row.name}: ${res.body}`);
    assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), row.written, row.name);
  }
});

test("PUT agents: a file another writer changes after the route read it answers changed_since_load and keeps that writer's bytes", async (t) => {
  writeAgentTexts({ [RESEARCHER]: getResearcherText("effort: low") });
  const before = readAgentFolder();
  const otherText = getResearcherText("effort: medium");
  const openFile = promises.open;
  // the route's one open is its temp file's → the other writer lands between the read and the rename
  t.mock.method(promises, "open", (...args: Parameters<typeof promises.open>) => {
    writeFileSync(getAgentPath(RESEARCHER), otherText, "utf8");
    return openFile(...args);
  });
  const res = await putAgents({ effort: "max", agents: [{ name: RESEARCHER, expected_effort: "low" }] });
  assert.deepStrictEqual((res.json() as AgentPinPutResponse).results, [{ name: RESEARCHER, status: "changed_since_load" }], res.body);
  assert.deepStrictEqual(readAgentFolder(), { ...before, [`${RESEARCHER}.md`]: otherText }, "no temp file left, no other file touched");
});

test("PUT agents: with the pricing roster unreadable an effort alone still applies, and a request that names a model is refused whole", async () => {
  const text = getResearcherText("effort: low");
  const rows = [
    { name: "effort alone", payload: { effort: "max", agents: [{ name: RESEARCHER, expected_effort: "low" }] }, status: 200, written: getResearcherText("effort: max") },
    { name: "model and effort", payload: { model: "claude-opus-4-8", effort: "max", agents: [{ name: RESEARCHER, expected_pin: null, expected_effort: "low" }] }, status: 503, written: text },
  ] as const;
  process.env.PRICING_SOT_PATH = path.join(dir.fixture, "missing-pricing.json");
  try {
    for (const row of rows) {
      writeAgentTexts({ [RESEARCHER]: text });
      const res = await putAgents(row.payload);
      assert.strictEqual(res.statusCode, row.status, `${row.name}: ${res.body}`);
      assert.strictEqual(readFileSync(getAgentPath(RESEARCHER), "utf8"), row.written, row.name);
    }
  } finally {
    process.env.PRICING_SOT_PATH = pricingSotPath;
  }
});

interface ApplyAuditRow {
  action_kind: string;
  result_code: string;
  payload: { change?: unknown };
}

/** The closed audit row of the apply that named `goneName`. */
async function getAuditRow(goneName: string): Promise<ApplyAuditRow> {
  let rows: ApplyAuditRow[] = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    rows = await getPrisma().$queryRaw<ApplyAuditRow[]>`
      SELECT action_kind, result_code::text AS result_code, payload FROM monitor.audit_log
      WHERE payload->>'route' = ${AGENTS_URL} AND payload->'change'->'agents' @> ${JSON.stringify([{ name: goneName }])}::jsonb
        AND event_ts >= NOW() - INTERVAL '2 minutes'
    `;
    if (rows[0]?.result_code === "success") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.strictEqual(rows.length, 1, `${goneName}: one row per apply`);
  return rows[0];
}

test("PUT agents: one audit row per apply names each agent with its result, the page signal and the old and new value of each field written — never the body", async () => {
  const rows = [
    {
      gone: "glass-atrium-zz-removed-pin",
      write: { model: "claude-opus-4-8" },
      shown: { expected_pin: "claude-sonnet-5" },
      audited: { applied: { old: "claude-sonnet-5", new: "claude-opus-4-8" }, gone: { old: null, new: "claude-opus-4-8" } },
    },
    {
      gone: "glass-atrium-zz-removed-level",
      write: { effort: "release" },
      shown: { expected_effort: "low" },
      audited: { applied: { effort: { old: "low", new: "high" } }, gone: { effort: { old: null, new: "release" } } },
    },
    {
      gone: "glass-atrium-zz-removed-both",
      write: { model: "claude-opus-4-8", effort: "max" },
      shown: { expected_pin: "claude-sonnet-5", expected_effort: "low" },
      audited: {
        applied: { old: "claude-sonnet-5", new: "claude-opus-4-8", effort: { old: "low", new: "max" } },
        gone: { old: null, new: "claude-opus-4-8", effort: { old: null, new: "max" } },
      },
    },
  ] as const;
  for (const row of rows) {
    writeAgentTexts({ [RESEARCHER]: getTextWithLine(getResearcherText("effort: low"), "model: claude-sonnet-5") });
    const res = await putAgents({ ...row.write, agents: [RESEARCHER, row.gone].map((name) => ({ name, ...row.shown })) });
    assert.strictEqual(res.statusCode, 200, res.body);
    const { action_kind, result_code, payload } = await getAuditRow(row.gone);
    assert.deepStrictEqual([action_kind, result_code], ["model-config.agents", "success"], row.gone);
    assert.deepStrictEqual(payload.change, {
      signal: "fetch_metadata",
      agents: [
        { name: RESEARCHER, ...row.audited.applied, status: "applied" },
        { name: row.gone, ...row.audited.gone, status: "gone" },
      ],
    }, row.gone);
  }
});

const SCREEN_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/src");

/** The Models screen's own reading of a per-file result → a refusal code the screen has no words for fails here, never silently on the page. */
async function loadScreenReason(): Promise<(result: AgentPinResult) => string> {
  const ui = (await loadScreenModule(path.join(SCREEN_SRC, "ui.jsx"))).UI;
  return (await loadScreenModule(path.join(SCREEN_SRC, "screens/model-config.jsx"), { window: { UI: ui } })).getAgentReasonMC as (result: AgentPinResult) => string;
}

test("PUT agents: each refusal the route gives reads as the screen's own words, never its lowercased server text", async () => {
  const getScreenReason = await loadScreenReason();
  const researcher = { name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" };
  type Row = { name: string; arrange: () => void; agent: { name: string; expected_pin: string | null }; code: AgentPinRefusalCode };
  const rows: Row[] = [
    { name: "a link to a file outside the folder", arrange: () => undefined, agent: { name: "glass-atrium-dev-alpha", expected_pin: null }, code: "outside_folder" },
    { name: "a folder that refuses the write", arrange: () => chmodSync(dir.agents, 0o500), agent: researcher, code: "write_failed" },
    {
      name: "a write that would change the body",
      arrange: () => writeFileSync(getAgentPath(USER_OWN), ["---", `name: ${USER_OWN}`, "tools: [Read]", "--- ", "", "Body.", "", "---", "", "More body.", ""].join("\n"), "utf8"),
      agent: { name: USER_OWN, expected_pin: null },
      code: "read_back",
    },
  ];
  const folderMode = statSync(dir.agents).mode & 0o777;
  for (const row of rows) {
    writeAgentFixtures();
    row.arrange();
    try {
      const res = await putAgents({ model: "claude-opus-4-8", agents: [row.agent] });
      const [result] = (res.json() as AgentPinPutResponse).results;
      assert.deepStrictEqual([result?.status, result?.code], ["refused", row.code], `${row.name}: ${res.body}`);
      assert.strictEqual(getScreenReason(result), getScreenReason({ name: row.agent.name, status: "refused", code: row.code }), row.name);
    } finally {
      chmodSync(dir.agents, folderMode);
    }
  }
});

/** A second server instance the route registers on, as the remote listener does beside the loopback one. */
async function buildOtherListener(): Promise<FastifyInstance> {
  const other = Fastify({ logger: false });
  askForNoOwnerSession(other);
  await registerModelConfigRoutes(other);
  await other.ready();
  return other;
}

// far above one inject's run time → reached only when a second apply is held on the roster
const ROSTER_HOLD_BOUND_MS = 10_000;

test("PUT agents: a second apply while one is in flight, on either listener, answers 409 and writes nothing", async () => {
  const other = await buildOtherListener();
  // roster read from a FIFO → the first apply stays in flight until the test writes the roster
  const heldRosterPath = path.join(dir.fixture, "held-pricing.json");
  execFileSync("/usr/bin/mkfifo", [heldRosterPath]);
  process.env.PRICING_SOT_PATH = heldRosterPath;
  try {
    const rows = [
      { name: "the same listener", second: app },
      { name: "the other listener", second: other },
    ];
    for (const row of rows) {
      writeAgentFixtures();
      const payload = { model: "claude-opus-4-8", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: "claude-sonnet-5" }] };
      const first = putAgents(payload);
      // the writer's open returns only once the first apply has opened the roster, past its in-flight mark
      const roster = await open(heldRosterPath, "w");
      let release: Promise<void> | undefined;
      const releaseRoster = () => (release ??= roster.writeFile(JSON.stringify(PRICING_SOT_FIXTURE)).then(() => roster.close()));
      // a second apply that passed the in-flight check would block on the roster too → released after the bound so the test fails, never hangs
      const bound = setTimeout(releaseRoster, ROSTER_HOLD_BOUND_MS);
      const secondRes = await putAgents(payload, row.second);
      clearTimeout(bound);
      await releaseRoster();
      const firstRes = await first;
      assert.deepStrictEqual([firstRes.statusCode, secondRes.statusCode], [200, 409], row.name);
      assert.strictEqual((secondRes.json() as { error: string }).error, "apply_in_progress", row.name);
      assert.deepStrictEqual((firstRes.json() as AgentPinPutResponse).results, [{ name: "glass-atrium-intel-researcher", status: "applied" }], row.name);
    }
  } finally {
    process.env.PRICING_SOT_PATH = pricingSotPath;
    rmSync(heldRosterPath);
    await other.close();
  }
});

test("PUT agents: past the per-route window every request on either listener answers 429 until the window ends", async () => {
  const [first, second] = [await buildOtherListener(), await buildOtherListener()];
  try {
    const statuses: number[] = [];
    for (let hit = 0; hit < AGENT_PIN_WRITE_LIMIT.limit; hit += 1) {
      statuses.push((await putAgents({}, first)).statusCode);
    }
    assert.deepStrictEqual(statuses, Array(AGENT_PIN_WRITE_LIMIT.limit).fill(400));
    assert.deepStrictEqual([(await putAgents({}, second)).statusCode, (await putAgents({}, first)).statusCode], [429, 429]);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});
