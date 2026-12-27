// Model-config API (spec doc 36166): GET/PUT /api/model-config — the daemon model, per-call budget caps and tier knobs.
// DB (monitor.model_config) = UI SoT; daemon-config.json is the write-through-rendered consumer view.
// PUT /api/model-config/agents writes agent pins and effort levels: each agent file's own model and effort line is the one SoT, no DB row.

import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { AGENT_OUTSIDE_FOLDER_CODE, AGENT_OUTSIDE_FOLDER_REASON, type AgentFile, type AgentFileList, type AgentFileParts, getAgentFileParts, listAgentFiles, loadAgentRegistry } from "../agents/registry.js";
import { getPrisma } from "../db.js";
import { respondDbFailure } from "../db-failure.js";
import { getUpdateStateDir, resolveAtriumRoot } from "../install-root.js";
import { type AuditChangeCarrier, setAuditTarget } from "../middleware/audit-log.js";
import { getMonitorPort } from "../monitor-port.js";
import { type PageOriginCarrier, buildPageOriginHook, getPageOrigins } from "../queue/request-gate.js";
import { type WindowLimit, WindowLimiter, buildWindowLimitHook } from "../remote/limits.js";
import {
  BUDGET_DOMAINS,
  DROPPED_DAEMON_CONFIG_KEYS,
  EFFORT_LEVELS,
  INHERIT_VALUE,
  MODEL_DOMAINS,
  RELEASE_EFFORT_VALUE,
  RENAMED_DAEMON_CONFIG_KEYS,
  TIER_DOMAINS,
  UNKNOWN_EFFORT_LEVEL,
  getEffortLevel,
  getModelIdPrefix,
  getTierFileValue,
  isPricingKnown,
  loadKnownModelIds,
  normalizeModelId,
  resolveDesiredWithLegacy,
  resolveRenamedKeyCarry,
  validateAgentPinValue,
  validateBudgetValue,
  validateModelValue,
  validateTierValue,
  type BudgetDomainDef,
  type LegacyDesiredResolution,
  type ModelDomainDef,
  type TierDomainDef,
  type TierFileValue,
} from "../model-config-consts.js";
import { TurnLine } from "../turn-line.js";
import type {
  AgentEffort,
  AgentPinPutBody,
  AgentPinPutResponse,
  AgentPinRefusalCode,
  AgentPinResult,
  BudgetDomainStatus,
  DaemonConfigSyncState,
  DomainStatus,
  ModelConfigErrorBody,
  ModelConfigGetResponse,
  ModelConfigPutBody,
  ModelConfigPutResponse,
  SurfaceResult,
  TierDomainStatus,
} from "../types/model-config.js";

// updated_by audit convention — the monitor web server is the sole write origin (mirrors
// middleware/audit-log.ts AUDIT_ACTOR).
const UPDATED_BY = "monitor-web";

// Page-only pin writes, bounded per route (LLM10) → a scripted loop cannot churn the agents folder
export const AGENT_PIN_WRITE_LIMIT: WindowLimit = { limit: 60, windowMs: 60_000 };

const AGENT_PIN_ROUTE = "/api/model-config/agents";

// A new agent file takes the usual mode; an existing one keeps its own across the rename
const NEW_FILE_MODE = 0o644;

// Display label for an absent per-daemon REPL key — the bootstrap exec carries no model
// flag, so the tmux session inherits the settings.json model (D3).
const INHERIT_SETTINGS_LABEL = "inherit (settings.json)";

interface DomainDefByGroup {
  models: ModelDomainDef;
  budgets: BudgetDomainDef;
  tiers: TierDomainDef;
}
type PutGroup = keyof DomainDefByGroup;
interface PutGroupDef<D extends { key: string }> {
  defs: ReadonlyArray<D>;
  unknownKeyReason: string;
  validate: (def: D, value: unknown) => string | null;
}
const PUT_GROUPS: { [G in PutGroup]: PutGroupDef<DomainDefByGroup[G]> } = {
  models: { defs: MODEL_DOMAINS, unknownKeyReason: "unknown domain key", validate: validateModelValue },
  budgets: {
    defs: BUDGET_DOMAINS,
    unknownKeyReason: "unknown budget key",
    validate: (_def, value) => validateBudgetValue(value),
  },
  tiers: { defs: TIER_DOMAINS, unknownKeyReason: "unknown tier key", validate: validateTierValue },
};

// external-surface path resolution (env overrides = test seams)

// GA runtime-state root — the daemon stores live under `${GA_DATA_ROOT:-$HOME/.glass-atrium}/data`
// (twin of the shell/py seam in hooks/ga_paths.py), NOT under ~/.claude. Exported for the
// path-resolution unit test (pure string build — reads no filesystem).
export function getGaDataRoot(): string {
  return process.env.GA_DATA_ROOT ?? path.join(os.homedir(), ".glass-atrium");
}

export function getDaemonConfigPath(): string {
  return (
    process.env.MODEL_CONFIG_DAEMON_CONFIG_PATH ??
    path.join(getGaDataRoot(), "data", "daemon-config.json")
  );
}

function getAgentsDir(): string {
  return process.env.MODEL_CONFIG_AGENTS_DIR ?? path.join(resolveAtriumRoot(), "agents");
}

// Whoever takes this lock (scripts/lib/apply-lock.sh → apply_lock_get_reports_dir) reads no install root → neither does this path
export function getApplyLockPath(): string {
  return (
    process.env.MODEL_CONFIG_APPLY_LOCK_PATH ??
    path.join(getGaDataRoot(), "data", "daemon-reports", ".apply-lock")
  );
}

export async function registerModelConfigRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/model-config", handleGet);
  // Owner-only, the same page-origin hook as the agents pin write below.
  app.put<{ Body: ModelConfigPutBody }>("/api/model-config", { onRequest: buildPageOriginHook(getPageOrigins(getMonitorPort())) }, handlePut);
  app.put(
    AGENT_PIN_ROUTE,
    { onRequest: [(request, reply) => agentPinWrite.limitHook(request, reply), buildPageOriginHook(getPageOrigins(getMonitorPort()))] },
    (request, reply) => handlePutAgents(request, reply, agentPinWrite.apply),
  );
}

/** Test seam → a fresh rate window and no apply in flight. */
export function resetAgentPinWriteState(): void {
  agentPinWrite = buildAgentPinWriteState();
}

// GET

async function handleGet(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<ModelConfigGetResponse | unknown> {
  const start = Date.now();
  try {
    const body = await buildGetResponse();
    request.log.info(
      { route: "/api/model-config", durationMs: Date.now() - start },
      "model-config query complete",
    );
    return body;
  } catch (error) {
    return failWithDb(request, reply, "/api/model-config", error);
  }
}

async function buildGetResponse(): Promise<ModelConfigGetResponse> {
  // Pre-rename rows are folded in under their successors' names FIRST, so every reader below --
  // the domain rows, the budget rows and the sync state -- sees one desired state and cannot
  // disagree about it. On a migrated DB the resolution is the row map unchanged.
  const resolution = resolveDesiredWithLegacy(await readConfigRows());
  const desired = resolution.desired;

  const [daemonConfig, knownModelIds, agentList] = await Promise.all([readDaemonConfig(), loadKnownModelIds(), readAgentModels()]);

  const domains: DomainStatus[] = MODEL_DOMAINS.map((def) =>
    buildDomainStatus(def, desired.get(def.key) ?? null, daemonConfig, knownModelIds),
  );

  const budgets: BudgetDomainStatus[] = BUDGET_DOMAINS.map((def) =>
    buildBudgetStatus(def, desired.get(def.key) ?? null, daemonConfig),
  );

  const tiers: TierDomainStatus[] = TIER_DOMAINS.map((def) =>
    buildTierStatus(def, desired.get(def.key) ?? null, daemonConfig),
  );

  return {
    fetched_at: new Date().toISOString(),
    known_models: [...knownModelIds],
    domains,
    budgets,
    tiers,
    daemon_config_sync: computeDaemonConfigSync(resolution, daemonConfig),
    agents: agentList.agents,
    unreadable: agentList.unreadable,
  };
}

async function readConfigRows(): Promise<Map<string, string>> {
  const rows = await getPrisma().modelConfig.findMany();
  return new Map(rows.map((row) => [row.configKey, row.configValue]));
}

/**
 * The agents folder as the Models screen lists it; the registry only sets the `registered` mark.
 * A model value with no id-shaped lead moves its file to `unreadable`.
 */
async function readAgentModels(): Promise<Pick<ModelConfigGetResponse, "agents" | "unreadable">> {
  const [list, registry, store] = await Promise.all([listAgentFiles(getAgentsDir()), loadAgentRegistry(), readReleaseStore()]);
  const read: Pick<ModelConfigGetResponse, "agents" | "unreadable"> = { agents: [], unreadable: [...list.unreadable] };
  const rows = await Promise.all(list.agents.map(async (agent) => ({ agent, effort: await readAgentEffort(agent, store) })));
  for (const { agent, effort } of rows) {
    const pin = getAgentPin(agent.frontmatter);
    if (pin === undefined) {
      read.unreadable.push({ file: agent.file, reason: "Model line is not a model id" });
    } else {
      read.agents.push({ name: agent.name, file: agent.file, role: agent.role, pin, effort, registered: registry.has(agent.name) });
    }
  }
  read.unreadable.sort((a, b) => (a.file < b.file ? -1 : 1));
  return read;
}

// null → no model line (no pin) · undefined → a model value with no id-shaped lead
function getAgentPin(frontmatter: Record<string, unknown>): string | null | undefined {
  if (!Object.hasOwn(frontmatter, "model")) {
    return null;
  }
  const model = frontmatter.model;
  return typeof model === "string" ? (getModelIdPrefix(model) ?? undefined) : undefined;
}

async function readAgentEffort(agent: AgentFile, store: ReleaseStore | null): Promise<AgentEffort> {
  const release = await readReleaseEffort(agent.file, store);
  const level = getEffortLevel(agent.frontmatter.effort);
  if (release === null) {
    return { level, release_level: null, source: "unverified" };
  }
  const releaseLevel = getEffortLevel(release.value);
  if (level === null) {
    return { level, release_level: releaseLevel, source: "unset" };
  }
  return { level, release_level: releaseLevel, source: (await isReleaseLine(agent.file, release.line)) ? "release" : "own" };
}

// Whole lines compared, as the updater's merge does (autoagent/lib/editable_merge.py → _keep_local_frontmatter) → a line it keeps never reads as the release's
async function isReleaseLine(file: string, line: string | null): Promise<boolean> {
  if (line === null) {
    return false;
  }
  const text = await fs.readFile(path.join(getAgentsDir(), file), "utf8").catch(() => null);
  return text !== null && getEffortLine(text).line === line;
}

/**
 * File side read as the daemon loader reads it → a rejected value surfaces with or without a saved row.
 * No row / unreadable file → no drift claim.
 */
function buildTierStatus(
  def: TierDomainDef,
  desired: string | null,
  daemonConfig: Record<string, unknown> | null,
): TierDomainStatus {
  const fileValue = daemonConfig === null ? null : getTierFileValue(def, daemonConfig[def.daemonConfigKey]);
  return {
    domain: def.key,
    desired,
    actual: fileValue?.state === "accepted" ? fileValue.value : null,
    file_error: fileValue?.state === "rejected" ? fileValue.reason : null,
    drift: desired !== null && fileValue !== null && !isTierFileMatch(desired, fileValue),
    apply_mode: def.applyMode,
  };
}

// 'inherit' wants the knob unset, a value wants it in effect verbatim.
function isTierFileMatch(desired: string, fileValue: TierFileValue): boolean {
  if (desired === INHERIT_VALUE) {
    return fileValue.state === "unset";
  }
  return fileValue.state === "accepted" && fileValue.value === desired;
}

// A budget cap drifts when the DB desired value differs from the rendered daemon-config.json
// value. Unknown side (DB unset / file unparseable) → no drift claim (never alarm blindly).
function buildBudgetStatus(
  def: BudgetDomainDef,
  desired: string | null,
  daemonConfig: Record<string, unknown> | null,
): BudgetDomainStatus {
  const raw = daemonConfig?.[def.daemonConfigKey];
  const actual = typeof raw === "string" ? raw : null;
  return {
    domain: def.key,
    desired,
    actual,
    drift: desired !== null && actual !== null && desired !== actual,
    apply_mode: def.applyMode,
  };
}

function buildDomainStatus(
  def: ModelDomainDef,
  desired: string | null,
  daemonConfig: Record<string, unknown> | null,
  knownModelIds: ReadonlySet<string>,
): DomainStatus {
  const raw = daemonConfig?.[def.daemonConfigKey];
  const actual = typeof raw === "string" ? raw : INHERIT_SETTINGS_LABEL;
  return {
    domain: def.key,
    desired,
    actual,
    drift: computeDrift(desired, actual),
    apply_mode: def.applyMode,
    editable: def.editable,
    pricing_known: isPricingKnown(desired, knownModelIds),
  };
}

function computeDrift(desired: string | null, actual: string | null): boolean {
  // Unknown side → no drift claim (never alarm on unreadable surface).
  if (desired === null || actual === null) {
    return false;
  }
  const actualEffective = actual === INHERIT_SETTINGS_LABEL ? INHERIT_VALUE : actual;
  return normalizeModelId(desired) !== normalizeModelId(actualEffective);
}

/**
 * DB desired-state vs rendered daemon-config.json view (D2). A budget key set in the DB
 * but absent from (or differing in) the rendered file is drift — pressing Save re-renders it.
 *
 * Exported for the DB-free unit suite: the state is decidable from a desired-state resolution and
 * a parsed file object, and the integration suite that would otherwise own it needs a live Postgres.
 */
export function computeDaemonConfigSync(
  resolution: LegacyDesiredResolution,
  daemonConfig: Record<string, unknown> | null,
): DaemonConfigSyncState {
  if (daemonConfig === null) {
    return "file-missing";
  }
  // Ranks above pending-migration: a rejected knob stops every daemon cycle, and db-setup does not fix it.
  if (TIER_DOMAINS.some((def) => getTierFileValue(def, daemonConfig[def.daemonConfigKey]).state === "rejected")) {
    return "file-invalid";
  }
  // Reported ahead of any drift comparison, deliberately. On an un-migrated DB the file still
  // carries the pre-rename keys, so every renamed domain reads as drift and the operator is sent
  // to Save when the un-run rename is the root cause. Per-domain drift is not hidden by this —
  // each table row keeps its own chip. Without the branch, the `want === undefined → continue`
  // below returns a vacuous 'ok' over a domain that has no row under the name it just queried.
  if (resolution.legacySourced.size > 0) {
    return "pending-migration";
  }
  const desired = resolution.desired;
  for (const def of MODEL_DOMAINS) {
    const want = desired.get(def.key);
    if (want === undefined) {
      continue;
    }
    const have = daemonConfig[def.daemonConfigKey];
    if (want === INHERIT_VALUE) {
      if (have !== undefined) {
        return "drift";
      }
    } else if (have !== want) {
      return "drift";
    }
  }
  for (const def of TIER_DOMAINS) {
    const want = desired.get(def.key);
    if (want !== undefined && !isTierFileMatch(want, getTierFileValue(def, daemonConfig[def.daemonConfigKey]))) {
      return "drift";
    }
  }
  for (const def of BUDGET_DOMAINS) {
    const want = desired.get(def.key);
    if (want === undefined) {
      continue;
    }
    if (daemonConfig[def.daemonConfigKey] !== want) {
      return "drift";
    }
  }
  return "ok";
}

// PUT

// Module scope, not per registration → the loopback and remote listeners save in one line
const saveLine = new TurnLine(1);

/** Validates the whole body, then saves in its turn: rows, file and answer belong to one save, and a save sent meanwhile waits. */
async function handlePut(
  request: FastifyRequest<{ Body: ModelConfigPutBody }>,
  reply: FastifyReply,
): Promise<ModelConfigPutResponse | ModelConfigErrorBody | unknown> {
  const start = Date.now();

  // validate-all-first: any failure → 400 with zero DB/file writes
  const body = request.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return reply.code(400).send(invalidBody("body", "must be a JSON object"));
  }
  const unknownKey = Object.keys(body).find((key) => !Object.hasOwn(PUT_GROUPS, key));
  if (unknownKey !== undefined) {
    return reply.code(400).send(invalidBody(unknownKey, "unknown settings group"));
  }
  if (body.models === undefined && body.budgets === undefined && body.tiers === undefined) {
    return reply
      .code(400)
      .send(invalidBody("body", "must contain 'models', 'budgets' and/or 'tiers'"));
  }

  const modelChanges = getGroupChanges("models", body.models);
  if (!(modelChanges instanceof Map)) {
    return reply.code(400).send(modelChanges);
  }
  // Per-call caps validate INDEPENDENTLY — no cross-field invariant (each guards a single
  // runaway `claude -p --max-budget-usd` call, not a budget pair).
  const budgetChanges = getGroupChanges("budgets", body.budgets);
  if (!(budgetChanges instanceof Map)) {
    return reply.code(400).send(budgetChanges);
  }
  const tierChanges = getGroupChanges("tiers", body.tiers);
  if (!(tierChanges instanceof Map)) {
    return reply.code(400).send(tierChanges);
  }

  const upserts = new Map<string, string>([...modelChanges, ...budgetChanges, ...tierChanges]);
  const endTurn = await saveLine.take();
  try {
    const changes = await putConfigRows(upserts);

    // Single-writer audit (AC-9): the audit-log middleware emits the one row; the
    // handler only attaches the old→new diff for payload enrichment.
    (request as FastifyRequest & AuditChangeCarrier).auditChange = { changes };

    // render side effects — full desired state as stored, so a re-save heals prior drift
    // every PUT key renders into daemon-config.json; no agent file is written here
    const surfaces: SurfaceResult[] = upserts.size > 0 ? [await renderDaemonConfig(await readConfigRows())] : [];

    const getShape = await buildGetResponse();
    const responseBody: ModelConfigPutResponse = { ...getShape, surfaces };
    request.log.info(
      {
        route: "/api/model-config",
        durationMs: Date.now() - start,
        changedKeys: Object.keys(changes),
      },
      "model-config update complete",
    );
    return responseBody;
  } catch (error) {
    return failWithDb(request, reply, "/api/model-config", error);
  } finally {
    endTurn();
  }
}

/**
 * Stores the rows whose value differs, in one transaction; the caller holds the save turn.
 * @returns old→new of each stored row
 */
async function putConfigRows(upserts: ReadonlyMap<string, string>): Promise<Record<string, { old: string | null; new: string }>> {
  const prisma = getPrisma();
  const current = await readConfigRows();
  const changed = [...upserts].filter(([key, value]) => current.get(key) !== value);
  if (changed.length > 0) {
    await prisma.$transaction(
      changed.map(([key, value]) =>
        prisma.modelConfig.upsert({
          where: { configKey: key },
          update: { configValue: value, updatedBy: UPDATED_BY },
          create: { configKey: key, configValue: value, updatedBy: UPDATED_BY },
        }),
      ),
    );
  }
  return Object.fromEntries(changed.map(([key, value]) => [key, { old: current.get(key) ?? null, new: value }]));
}

// PUT agents — per-agent pins and effort levels

interface ApplyState {
  isInFlight: boolean;
}

interface AgentPinWriteState {
  apply: ApplyState;
  limitHook: ReturnType<typeof buildWindowLimitHook>;
}

// Module scope, not per registration → the loopback and remote listeners share one apply in flight and one rate window (LLM10)
let agentPinWrite = buildAgentPinWriteState();

function buildAgentPinWriteState(): AgentPinWriteState {
  return { apply: { isInFlight: false }, limitHook: buildWindowLimitHook(new WindowLimiter(AGENT_PIN_WRITE_LIMIT)) };
}

// Exactly a name list with the values the page showed, and one model, one effort or both → no key can steer a write elsewhere (C3)
const agentPinBodySchema = z
  .object({
    model: z.string().min(1).max(128).optional(),
    effort: z.enum([...EFFORT_LEVELS, RELEASE_EFFORT_VALUE]).optional(),
    agents: z
      .array(
        z
          .object({
            name: z.string().min(1).max(128),
            expected_pin: z.string().max(128).nullable().optional(),
            expected_effort: z.enum([...EFFORT_LEVELS, UNKNOWN_EFFORT_LEVEL]).nullable().optional(),
          })
          .strict(),
      )
      .min(1)
      .refine((agents) => new Set(agents.map((agent) => agent.name)).size === agents.length, "must not name an agent twice"),
  })
  .strict()
  .refine((body) => body.model !== undefined || body.effort !== undefined, "must name a model, an effort or both")
  .refine(hasShownValues, { path: ["agents"], message: "must carry the value the page showed for each field the request writes, and for no other" });

function hasShownValues({ model, effort, agents }: AgentPinPutBody): boolean {
  return agents.every(
    (agent) => (agent.expected_pin !== undefined) === (model !== undefined) && (agent.expected_effort !== undefined) === (effort !== undefined),
  );
}

async function handlePutAgents(request: FastifyRequest, reply: FastifyReply, apply: ApplyState): Promise<unknown> {
  const parsed = agentPinBodySchema.safeParse(request.body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return reply.code(400).send(invalidBody(issue?.path.join(".") || "body", issue?.message ?? "invalid body"));
  }
  if (apply.isInFlight) {
    return reply.code(409).send(refusal("apply_in_progress", "another agent model apply is running — retry when it ends"));
  }
  apply.isInFlight = true;
  try {
    return await applyAgentPins(request, reply, parsed.data);
  } finally {
    apply.isInFlight = false;
  }
}

/** Each check refuses the whole request before any file is opened; then one result per named agent. */
async function applyAgentPins(request: FastifyRequest, reply: FastifyReply, body: AgentPinPutBody): Promise<unknown> {
  // The roster vouches for models only → an effort-only write goes ahead without it
  const modelRefusal = body.model === undefined ? null : await getModelRefusal(body.model);
  if (modelRefusal !== null) {
    return reply.code(modelRefusal.error === "invalid_body" ? 400 : 503).send(modelRefusal);
  }
  const list = await getAgentFileListOrNull(request);
  if (list === null) {
    return reply.code(503).send(refusal("agent_list_unavailable", "the agents folder could not be listed — nothing was written"));
  }
  if (body.agents.length > list.agents.length + list.unreadable.length) {
    return reply.code(400).send(invalidBody("agents", "must not name more agents than the agents folder holds"));
  }
  if (await pathExists(getApplyLockPath())) {
    return reply.code(409).send(refusal("daemon_apply_in_progress", "daemon-apply lock present (.apply-lock) — retry after the apply cycle finishes"));
  }
  return putAgentPins(request, body, list);
}

// C4: an empty roster vouches for nothing → refused, never fail-open
async function getModelRefusal(model: string): Promise<ModelConfigErrorBody | null> {
  const knownModelIds = await loadKnownModelIds();
  if (knownModelIds.size === 0) {
    return refusal("model_roster_unavailable", "the pricing roster is unreadable — no model can be checked");
  }
  const reason = validateAgentPinValue(model, knownModelIds);
  return reason === null ? null : invalidBody("model", reason);
}

async function putAgentPins(request: FastifyRequest, body: AgentPinPutBody, list: AgentFileList): Promise<AgentPinPutResponse> {
  const realDir = await fs.realpath(getAgentsDir());
  const store = body.effort === undefined ? null : await readReleaseStore();
  const results: AgentPinResult[] = [];
  const audited: AgentPinAudit[] = [];
  for (const shown of body.agents) {
    // The request name selects a listed entry; only the listed base name reaches a path
    const file = list.agents.find((listed) => listed.name === shown.name)?.file;
    const edits = getLineEdits(body, file === undefined ? null : await readReleaseEffort(file, store));
    const write = file === undefined ? getUnlistedWrite(list, shown.name) : await writeFrontmatterLines(path.join(getAgentsDir(), file), { realDir, shown, edits });
    results.push(write.result);
    audited.push(getAuditEntry(body, edits, write));
  }
  setAuditTarget(request, { signal: (request as FastifyRequest & PageOriginCarrier).pageOriginSignal ?? null, agents: audited });
  request.log.info({ route: AGENT_PIN_ROUTE, statuses: results.map((result) => result.status) }, "agent model apply complete");
  return { results, ...(await readAgentModels()) };
}

/** One agent of an apply's audit row; the pin's and the effort's values stand only when the request wrote that field. */
interface AgentPinAudit {
  name: string;
  status: AgentPinResult["status"];
  old?: string | null;
  new?: string | null;
  effort?: { old: string | null; new: string | null };
}

function getAuditEntry({ model, effort }: AgentPinPutBody, edits: AgentLineEdits, { result, old }: AgentPinWrite): AgentPinAudit {
  const entry: AgentPinAudit = { name: result.name, status: result.status };
  if (model !== undefined) {
    entry.old = old.pin;
    entry.new = model === INHERIT_VALUE ? null : model;
  }
  if (effort !== undefined) {
    // a clear with no trusted release copy has no level to name → the request's own word
    entry.effort = { old: old.effort, new: edits.effort ? getEffortLevel(edits.effort.value) : effort };
  }
  return entry;
}

async function getAgentFileListOrNull(request: FastifyRequest): Promise<AgentFileList | null> {
  try {
    return await listAgentFiles(getAgentsDir());
  } catch (error) {
    request.log.warn({ err: error, route: AGENT_PIN_ROUTE }, "agent model apply refused: agents folder not listed");
    return null;
  }
}

function refusal(error: "apply_in_progress" | "model_roster_unavailable" | "agent_list_unavailable" | "daemon_apply_in_progress", reason: string): ModelConfigErrorBody {
  return { error, reason };
}

// agent model and effort line writer

/** One frontmatter line a request sets or removes. */
interface AgentLineEdit {
  key: "model" | "effort";
  // null → the line is removed
  line: string | null;
  // parsed value the key must read back as; undefined = no such key
  value: unknown;
  // frontmatter lines ahead of the release's line → its place in a file that starts the same
  lead: readonly string[] | null;
}

/** A request's edits to one file; an undefined field is neither compared nor touched. */
interface AgentLineEdits {
  model: AgentLineEdit | undefined;
  // null → a clear with no trusted release copy to restore from
  effort: AgentLineEdit | null | undefined;
}

/** One write target: a listed agent, the values the page showed for it, and its edits. */
interface AgentPinTarget {
  realDir: string;
  shown: AgentPinPutBody["agents"][number];
  edits: AgentLineEdits;
}

interface AgentPinValues {
  pin: string | null;
  effort: string | null;
}

/** A result plus the values read from the file before the write; both null when no file was read. */
interface AgentPinWrite {
  result: AgentPinResult;
  old: AgentPinValues;
}

const NOTHING_READ: AgentPinValues = { pin: null, effort: null };

function getLineEdits({ model, effort }: AgentPinPutBody, release: ReleaseEffort | null): AgentLineEdits {
  return {
    model: model === undefined ? undefined : getModelEdit(model),
    effort: effort === undefined ? undefined : getEffortEdit(effort, release),
  };
}

function getModelEdit(desired: string): AgentLineEdit {
  return desired === INHERIT_VALUE
    ? { key: "model", line: null, value: undefined, lead: null }
    : { key: "model", line: `model: ${desired}`, value: desired, lead: null };
}

/** The shipped level takes the shipped line itself → an update moves it with the release, as after a clear. */
function getEffortEdit(desired: string, release: ReleaseEffort | null): AgentLineEdit | null {
  if (release !== null && (desired === RELEASE_EFFORT_VALUE || desired === release.value)) {
    return { key: "effort", ...release };
  }
  return desired === RELEASE_EFFORT_VALUE ? null : { key: "effort", line: `effort: ${desired}`, value: desired, lead: release?.lead ?? null };
}

function getUnlistedWrite(list: AgentFileList, name: string): AgentPinWrite {
  const unreadable = list.unreadable.find((listed) => listed.file === `${name}.md`);
  return unreadable === undefined
    ? { result: { name, status: "gone" }, old: NOTHING_READ }
    : { result: getRefusedResult(name, unreadable.reason, unreadable.code), old: NOTHING_READ };
}

/**
 * Set or remove ONLY the `model:` and `effort:` lines the edits name, in one write of one agent file.
 * - The realpath must sit directly in the agents folder; the file must hold at most one line per edited key and the values the page showed.
 * - The new text must read back through the list's own reader with only the named keys changed, and the file is re-read just before the rename.
 * - A file already holding the values is never rewritten.
 */
async function writeFrontmatterLines(linkPath: string, target: AgentPinTarget): Promise<AgentPinWrite> {
  const source = await readAgentPinSource(linkPath, target);
  if ("result" in source) {
    return source;
  }
  const result: AgentPinResult = isAsShown(source.values, target)
    ? await putAgentLines(source, target)
    : { name: target.shown.name, status: "changed_since_load" };
  return { result, old: source.values };
}

async function putAgentLines(source: AgentPinSource, { shown: { name }, edits }: AgentPinTarget): Promise<AgentPinResult> {
  if (edits.effort === null) {
    return getRefusedResult(name, "No stored copy matches the installed release — run 'glass-atrium update', then clear again", "release_unverified");
  }
  const lineEdits = [edits.model, edits.effort].filter((edit) => edit !== undefined);
  const newText = lineEdits.reduce((text, edit) => getTextWithEdit(text, edit), source.text);
  if (newText === source.text) {
    return { name, status: "unchanged" };
  }
  const readBackRefusal = getReadBackRefusal(source.read, newText, lineEdits);
  if (readBackRefusal !== null) {
    return getRefusedResult(name, readBackRefusal, "read_back");
  }
  const status = await putAgentText(source, newText);
  return status === "refused" ? getRefusedResult(name, "The file could not be written", "write_failed") : { name, status };
}

function isAsShown(values: AgentPinValues, { shown, edits }: AgentPinTarget): boolean {
  const isPinShown = edits.model === undefined || values.pin === shown.expected_pin;
  const isEffortShown = edits.effort === undefined || values.effort === shown.expected_effort;
  return isPinShown && isEffortShown;
}

async function putAgentText(source: AgentPinSource, newText: string): Promise<"applied" | "changed_since_load" | "refused"> {
  try {
    await atomicWrite(source.resolved, newText, source.text);
    return "applied";
  } catch (error) {
    return error instanceof FileChangedError ? "changed_since_load" : "refused";
  }
}

function getRefusedResult(name: string, reason: string, code: AgentPinRefusalCode | undefined): AgentPinResult {
  return code === undefined ? { name, status: "refused", reason } : { name, status: "refused", reason, code };
}

interface AgentPinSource {
  resolved: string;
  text: string;
  read: AgentFileParts;
  values: AgentPinValues;
}

/** The writer and the list disagree on an odd frontmatter → the new text is judged as the list will read it (A08). */
function getReadBackRefusal(old: AgentFileParts, newText: string, edits: readonly AgentLineEdit[]): string | null {
  const read = getAgentFileParts(newText);
  if (read === null) {
    return "The written file would not read back as an agent file";
  }
  if (read.body !== old.body) {
    return "The write would change the body";
  }
  const missed = edits.find(({ key, value }) => read.fields[key] !== value);
  if (missed !== undefined) {
    return `The written ${missed.key} would not read back as the chosen ${missed.key}`;
  }
  const getOtherFields = (fields: Record<string, unknown>) => Object.entries(fields).filter(([key]) => !edits.some((edit) => edit.key === key));
  return isDeepStrictEqual(new Map(getOtherFields(read.fields)), new Map(getOtherFields(old.fields))) ? null : "The write would change another frontmatter key";
}

async function readAgentPinSource(linkPath: string, { realDir, shown, edits }: AgentPinTarget): Promise<AgentPinSource | AgentPinWrite> {
  const read = await readContainedFile(linkPath, realDir);
  if (read === "gone") {
    return { result: { name: shown.name, status: "gone" }, old: NOTHING_READ };
  }
  if (read === "outside") {
    return { result: getRefusedResult(shown.name, AGENT_OUTSIDE_FOLDER_REASON, AGENT_OUTSIDE_FOLDER_CODE), old: NOTHING_READ };
  }
  const source = getAgentPinSource(read.resolved, read.text, edits);
  return "reason" in source ? { result: getRefusedResult(shown.name, source.reason, undefined), old: NOTHING_READ } : source;
}

function getAgentPinSource(resolved: string, text: string, edits: AgentLineEdits): AgentPinSource | { reason: string } {
  const lines = getFrontmatterLines(text);
  if (lines === null) {
    return { reason: "No frontmatter block" };
  }
  const doubled = (["model", "effort"] as const).find((key) => edits[key] !== undefined && getLineIndexes(lines, key).length > 1);
  if (doubled !== undefined) {
    return { reason: `More than one ${doubled} line` };
  }
  const read = getAgentFileParts(text);
  if (read === null) {
    return { reason: "Frontmatter could not be parsed" };
  }
  const pin = getAgentPin(read.fields);
  return pin === undefined ? { reason: "Model line is not a model id" } : { resolved, text, read, values: { pin, effort: getEffortLevel(read.fields.effort) } };
}

// C1 at write time: the realpath is re-checked, so a link swapped in after the listing never leads out of the folder
async function readContainedFile(linkPath: string, realDir: string): Promise<{ resolved: string; text: string } | "gone" | "outside"> {
  try {
    const resolved = await fs.realpath(linkPath);
    if (path.dirname(resolved) !== realDir) {
      return "outside";
    }
    return { resolved, text: await fs.readFile(resolved, "utf8") };
  } catch {
    return "gone";
  }
}

// Caller has checked the frontmatter block and at most one line of the key
function getTextWithEdit(text: string, { key, line, lead }: AgentLineEdit): string {
  const fm = locateFrontmatter(text) as { start: number; end: number };
  const lines = text.slice(fm.start, fm.end).split("\n");
  const current = getLineIndexes(lines, key)[0] ?? null;
  if (current !== null) {
    lines.splice(current, 1);
  }
  if (line !== null) {
    lines.splice(getLinePlace(lines, current, lead), 0, line);
  }
  return text.slice(0, fm.start) + lines.join("\n") + text.slice(fm.end);
}

/** The release's place → the file compares equal to the release; else the line's own place, or the end for a new line. */
function getLinePlace(otherLines: readonly string[], current: number | null, lead: readonly string[] | null): number {
  if (lead !== null && isDeepStrictEqual(otherLines.slice(0, lead.length), lead)) {
    return lead.length;
  }
  return current ?? otherLines.length;
}

// Top-level key only — an indented one belongs to a nested map
function getLineIndexes(lines: readonly string[], key: AgentLineEdit["key"]): number[] {
  return lines.flatMap((line, index) => (line.startsWith(`${key}:`) ? [index] : []));
}

/**
 * Frontmatter block boundaries: requires a leading '---\n' and a '\n---\n' closer.
 * Returns [start, end) indices of the inner block (delimiters excluded), or null.
 */
function locateFrontmatter(text: string): { start: number; end: number } | null {
  if (!text.startsWith("---\n")) {
    return null;
  }
  const close = text.indexOf("\n---\n", 3);
  if (close === -1) {
    return null;
  }
  return { start: 4, end: close };
}

function getFrontmatterLines(text: string): string[] | null {
  const fm = locateFrontmatter(text);
  return fm === null ? null : text.slice(fm.start, fm.end).split("\n");
}

// release effort lines

/** The effort line a release ships for one agent; unset throughout when it ships none or the agent is the user's own. */
interface ReleaseEffort {
  line: string | null;
  value: unknown;
  lead: readonly string[] | null;
}

const NO_RELEASE_EFFORT: ReleaseEffort = { line: null, value: undefined, lead: null };

const releaseManifestSchema = z.object({ hashes: z.record(z.string(), z.string()) });
type ReleaseHashes = z.infer<typeof releaseManifestSchema>["hashes"];

/** What vouches for a release copy, and the folder the copies sit in; a null folder → no copy can be read. */
interface ReleaseStore {
  hashes: ReleaseHashes;
  copyDir: string | null;
}

/** null → no release copy can be vouched for. */
async function readReleaseStore(): Promise<ReleaseStore | null> {
  const [hashes, stateDir] = await Promise.all([readReleaseHashes(), getUpdateStateDir()]);
  return hashes === null ? null : { hashes, copyDir: stateDir === null ? null : path.join(stateDir, "base-agents") };
}

/** File hashes of the manifest installed beside the agents folder; null when it is missing or holds no hash table. */
async function readReleaseHashes(): Promise<ReleaseHashes | null> {
  const manifestPath = path.join(path.dirname(getAgentsDir()), "manifest.json");
  try {
    const manifest = releaseManifestSchema.safeParse(JSON.parse(await fs.readFile(manifestPath, "utf8")));
    if (!manifest.success) {
      throw new Error("no table of file hashes");
    }
    return manifest.data.hashes;
  } catch (error) {
    process.stderr.write(`[model-config] manifest unreadable (${manifestPath}) — release effort levels unverified: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

/** null → no trusted release copy, so the shipped line is unknown and never guessed. */
async function readReleaseEffort(file: string, store: ReleaseStore | null): Promise<ReleaseEffort | null> {
  if (store === null) {
    return null;
  }
  const hash: string | undefined = store.hashes[`agents/${file}`];
  if (hash === undefined) {
    return NO_RELEASE_EFFORT;
  }
  const text = store.copyDir === null ? null : await readReleaseCopy(path.join(store.copyDir, file), hash);
  const parts = text === null ? null : getAgentFileParts(text);
  return text === null || parts === null ? null : { ...getEffortLine(text), value: parts.fields.effort };
}

// The updater's stored copy counts only at the installed manifest's hash, as lib/ga-doctor.sh → _get_vendor_part_py trusts it
async function readReleaseCopy(copyPath: string, hash: string): Promise<string | null> {
  const bytes = await fs.readFile(copyPath).catch(() => null);
  return bytes !== null && createHash("sha256").update(bytes).digest("hex") === hash ? bytes.toString("utf8") : null;
}

function getEffortLine(text: string): Pick<ReleaseEffort, "line" | "lead"> {
  const lines = getFrontmatterLines(text) ?? [];
  const index = getLineIndexes(lines, "effort")[0];
  return index === undefined ? { line: null, lead: null } : { line: lines[index], lead: lines.slice(0, index) };
}

// surface readers

/** null = missing or unparseable (GET degrades to 'file-missing' / drift-safe nulls). */
async function readDaemonConfig(): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(getDaemonConfigPath(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

// daemon-config.json render engine

/**
 * Write-through render of the full daemon-consumed desired state. Unknown keys
 * (incl. _comment) preserved; per-call budget caps stay STRINGS (trailing zeros survive);
 * 'inherit' removes the per-daemon REPL key. Missing file → created; unparseable
 * file → failed (never clobbered).
 *
 * Exported for model-config.render.unit.test.ts, which drives the un-migrated-DB state the
 * DB-backed route suite cannot reach (its fixture seeds the post-rename keys directly).
 */
export async function renderDaemonConfig(desired: Map<string, string>): Promise<SurfaceResult> {
  const cfgPath = getDaemonConfigPath();
  let target = cfgPath;
  let obj: Record<string, unknown>;
  try {
    target = await fs.realpath(cfgPath);
    const parsed: unknown = JSON.parse(await fs.readFile(target, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { surface: "daemon-config.json", status: "failed", reason: "existing file is not a JSON object — not overwritten" };
    }
    obj = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      target = cfgPath;
      obj = {};
    } else {
      return { surface: "daemon-config.json", status: "failed", reason: "unreadable/unparseable — not overwritten" };
    }
  }

  // Tier knobs share the model-domain render — 'inherit' deletes the key → no --effort / no output-cap env.
  for (const def of [...MODEL_DOMAINS, ...TIER_DOMAINS]) {
    const want = desired.get(def.key);
    if (want === undefined) {
      continue;
    }
    if (want === INHERIT_VALUE) {
      delete obj[def.daemonConfigKey];
    } else {
      obj[def.daemonConfigKey] = want;
    }
  }
  for (const def of BUDGET_DOMAINS) {
    const want = desired.get(def.key);
    if (want !== undefined) {
      // Stays a STRING — daemon_config.py passes it verbatim to --max-budget-usd, so a
      // trailing-zero-dropping number ('0.50' → 0.5) would break the CLI cap.
      obj[def.daemonConfigKey] = want;
    }
  }
  // Renamed keys are carried forward BEFORE anything is deleted, so a rename is never a delete
  // without a replacement. This is what keeps an operator's tuned value alive across the window
  // `scripts/update.sh` opens: it ships new server code without running `prisma migrate deploy`,
  // so every existing install runs this renderer against a DB that still holds the pre-rename
  // rows. Without the carry, the loops above write no successor (no row under the new name) while
  // the delete below removes the legacy key, and the daemon silently falls back to its literal.
  for (const def of RENAMED_DAEMON_CONFIG_KEYS) {
    const carry = resolveRenamedKeyCarry(def, desired, obj);
    if (carry.action === "keep") {
      // Loud, per shared-self-improve-hygiene.md Precondition Loud-Fail: the value is neither
      // carried nor destroyed, and the operator is told which key needs a hand.
      process.stderr.write(
        `[model-config] daemon-config.json: legacy key '${def.legacyConfigKey}' KEPT — ${carry.reason}; fix or remove it by hand\n`,
      );
      continue;
    }
    if (carry.action === "carry") {
      obj[carry.configKey] = carry.value;
      process.stderr.write(
        `[model-config] daemon-config.json: carried '${def.legacyConfigKey}' → '${carry.configKey}' (${carry.value}) — the model_config rename migration has not run on this DB; 'npm run db:deploy' completes it\n`,
      );
    }
    delete obj[def.legacyConfigKey];
  }
  // Dropped keys have no successor, so the delete is unconditional. Scoped to the explicit roster —
  // unknown external keys (_comment, conditional REPL keys) stay preserved by the merge; only keys
  // the monitor once owned are removed.
  for (const key of DROPPED_DAEMON_CONFIG_KEYS) {
    delete obj[key];
  }

  try {
    await atomicWrite(target, `${JSON.stringify(obj, null, 2)}\n`);
  } catch {
    return { surface: "daemon-config.json", status: "failed", reason: "write failed" };
  }
  return { surface: "daemon-config.json", status: "ok" };
}

// shared fs/format helpers

/** Raised when the target's bytes moved between the read a write was computed from and the rename. */
class FileChangedError extends Error {
  constructor(resolvedPath: string) {
    super(`file changed since it was read: ${path.basename(resolvedPath)}`);
    this.name = "FileChangedError";
  }
}

/**
 * Temp file + rename inside the target's own directory (atomic on the same volume).
 * - The temp file is created exclusively → a planted file or link at its name fails the write, never redirects it.
 * - Its name is unique per call → writers of one file never meet at it.
 * - The target's mode carries over; a new file takes NEW_FILE_MODE.
 * @param expected - the text the write was computed from → the target is re-read just before the rename
 * @throws FileChangedError when the re-read differs from `expected`
 */
async function atomicWrite(resolvedPath: string, content: string, expected?: string): Promise<void> {
  const tmp = path.join(path.dirname(resolvedPath), `.${path.basename(resolvedPath)}.tmp-${randomUUID()}`);
  const mode = await getFileMode(resolvedPath);
  const handle = await fs.open(tmp, "wx", mode);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    if (expected !== undefined && (await fs.readFile(resolvedPath, "utf8")) !== expected) {
      throw new FileChangedError(resolvedPath);
    }
    await fs.rename(tmp, resolvedPath);
  } catch (error) {
    await fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
}

async function getFileMode(resolvedPath: string): Promise<number> {
  try {
    return (await fs.stat(resolvedPath)).mode & 0o777;
  } catch {
    return NEW_FILE_MODE;
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

function invalidBody(field: string, reason: string): ModelConfigErrorBody {
  return { error: "invalid_body", field, reason };
}

/** One PUT group's validated changes, or the 400 body naming its first invalid field. Absent group → no changes. */
function getGroupChanges<G extends PutGroup>(
  group: G,
  raw: unknown,
): Map<DomainDefByGroup[G]["key"], string> | ModelConfigErrorBody {
  const { defs, unknownKeyReason, validate } = PUT_GROUPS[group];
  const changes = new Map<DomainDefByGroup[G]["key"], string>();
  if (raw === undefined) {
    return changes;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return invalidBody(group, "must be an object");
  }
  for (const [key, value] of Object.entries(raw)) {
    const def = defs.find((d) => d.key === key);
    if (def === undefined) {
      return invalidBody(`${group}.${key}`, unknownKeyReason);
    }
    const reason = validate(def, value);
    if (reason !== null) {
      return invalidBody(`${group}.${key}`, reason);
    }
    // validate() returned null → value is a string (every validator rejects non-strings first).
    changes.set(def.key, value as string);
  }
  return changes;
}

function failWithDb(
  request: FastifyRequest,
  reply: FastifyReply,
  route: string,
  error: unknown,
): unknown {
  return respondDbFailure(request, reply, route, error, "model-config query failed");
}
