// Single SoT for model-config validation + pricing_known + per-call budget-cap math (spec doc 36166).
// Consumed by routes/model-config.ts — duplicating any of these sets in a consumer is a defect.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ApplyMode, BudgetDomainKey, ModelDomainKey, TierDomainKey } from "./types/model-config.js";

// SoT-derived known-model roster (pricing.json, D3)

// env override = test seam; default = the hooks-side pricing SoT the cost stack reads.
function resolvePricingSotPath(): string {
  const override = process.env.PRICING_SOT_PATH;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return join(homedir(), ".glass-atrium", "hooks", "pricing.json");
}

/**
 * Known-model roster derived from the pricing SoT's `models` key set (D3). Read fresh per call, no cache:
 * the SoT self-mutates out-of-band (pricing_loader refresh + operator edits), and a ~1KB read on a
 * low-frequency config GET beats serving a stale roster until restart. Fail-open: an unreadable/malformed
 * SoT logs loudly and degrades THIS call to an empty roster (known_models: [] + pricing_known: false) —
 * a config screen must not hard-crash (500) on a missing file; the next call simply retries.
 */
export async function loadKnownModelIds(): Promise<ReadonlySet<string>> {
  const sotPath = resolvePricingSotPath();
  try {
    const parsed: unknown = JSON.parse(await readFile(sotPath, "utf8"));
    const models = (parsed as { models?: unknown }).models;
    if (models === null || typeof models !== "object" || Array.isArray(models)) {
      throw new Error("SoT carries no 'models' object");
    }
    return new Set(Object.keys(models));
  } catch (error) {
    process.stderr.write(
      `[model-config] pricing SoT unreadable (${sotPath}) — known-model roster degrades to []: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return new Set();
  }
}

// Explicit reject-list (D2): bare alias words still match FREE_TEXT_MODEL_PATTERN.
// Dropping the accept branch alone would silently 200 them as free-text ids; this guard returns a remediation 400 instead.
export const REJECTED_ALIAS_VALUES: ReadonlySet<string> = new Set(["sonnet", "haiku", "opus"]);

// 'inherit' = no explicit model on the surface (frontmatter/REPL key removed → settings.json model governs).
export const INHERIT_VALUE = "inherit";

// Free-text escape hatch — a lowercase alnum lead, then alnum + dot/hyphen/bracket, ≤128 (covers variant suffixes like 'claude-fable-5[1m]').
export const FREE_TEXT_MODEL_PATTERN = /^[a-z0-9][a-z0-9.\-[\]]{0,127}$/;

// Same pattern, end anchor dropped → matches the longest leading id-shaped run.
const MODEL_ID_PREFIX_PATTERN = new RegExp(FREE_TEXT_MODEL_PATTERN.source.replace(/\$$/, ""));

/**
 * A hand-edited model value cut to its leading run of id-pattern characters, so file text never reaches a response or audit row uncut.
 * @returns null when no id-pattern character leads the value
 */
export function getModelIdPrefix(value: string): string | null {
  return MODEL_ID_PREFIX_PATTERN.exec(value.trim())?.[0] ?? null;
}

// Per-call budget caps stay 2-decimal STRINGS end-to-end (daemon_config.py passes them verbatim to `claude -p --max-budget-usd`).
// A JSON number 0.5 would drift from the validated '0.50' literal and break the CLI cap.
export const BUDGET_VALUE_PATTERN = /^\d+\.\d{2}$/;

// Max integer digits before the decimal — a per-call cap above this band is a fat-finger,
// and an over-cap value (e.g. 1e20) makes parseFloat finite so bound checks silently break.
export const BUDGET_MAX_INTEGER_DIGITS = 2;

// Per-call cap bounds (USD). Floor: below ~0.05 the CLI exits 1 immediately (daemon_config.py
// note). Ceiling: a single background call should never be authorized past $50.
export const BUDGET_MIN_USD = 0.05;
export const BUDGET_MAX_USD = 50.0;

// The shipped per-call cap default, in the same 2-decimal string form the caps are stored in.
// Parity with the two places that already carry the literal: the DB seed rows (the init_squashed
// appendix and the rename migration's floor INSERT) and hooks/daemon_config.py _FALLBACK. An
// operator who never touched the field is running THIS value, so it is what an empty input must
// advertise — the placeholder it replaces named a cap 20x below the one actually in force.
export const BUDGET_SEED_DEFAULT_USD = "10.00";

export interface ModelDomainDef {
  key: ModelDomainKey;
  applyMode: ApplyMode;
  // false = no enforced write surface.
  editable: boolean;
  // daemon-config.json key this domain renders to (write-through target)
  daemonConfigKey: string;
  allowInherit: boolean;
}

// Model domains the daemon reads from daemon-config.json; an agent's model is its own file's model line, never a domain.
export const MODEL_DOMAINS: ReadonlyArray<ModelDomainDef> = [
  {
    key: "model.daemon_cycle_worker",
    applyMode: "next-cycle",
    editable: true,
    daemonConfigKey: "worker_model",
    allowInherit: false,
  },
];

export interface BudgetDomainDef {
  key: BudgetDomainKey;
  // daemon-config.json key this budget renders to (the value daemon_config.py reads and
  // passes verbatim to `claude -p --max-budget-usd`).
  daemonConfigKey: string;
  applyMode: ApplyMode;
}

// Per-call hard-cap budgets written through to daemon-config.json; both keys read fresh at daemon module-init each launchd cycle (edit applies next cycle, no restart).
// worker cap governs BOTH the autoagent generation AND wiki compile calls (shared key); pre-verify cap governs the autoagent pre-verify call only.
export const BUDGET_DOMAINS: ReadonlyArray<BudgetDomainDef> = [
  {
    key: "budget.worker_max_usd",
    daemonConfigKey: "worker_max_budget_usd",
    applyMode: "next-cycle",
  },
  {
    key: "budget.pre_verify_max_usd",
    daemonConfigKey: "pre_verify_max_budget_usd",
    applyMode: "next-cycle",
  },
];

// `claude --effort <level>` values, exact lowercase — the CLI's alias spellings stay out so monitor, loader and CLI cannot drift.
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

// Agent effort write: the release's own line restored — never INHERIT_VALUE, which removes a line on the same route.
export const RELEASE_EFFORT_VALUE = "release";

// Shown for an agent file's effort value outside EFFORT_LEVELS → the file's own text never reaches a response or audit row.
export const UNKNOWN_EFFORT_LEVEL = "unknown";

function isEffortLevel(value: unknown): value is (typeof EFFORT_LEVELS)[number] {
  return EFFORT_LEVELS.some((level) => level === value);
}

/**
 * An agent file's parsed effort value as the list, the page-value comparison and the audit row name it.
 * @returns null when the file holds no effort key
 */
export function getEffortLevel(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return isEffortLevel(value) ? value : UNKNOWN_EFFORT_LEVEL;
}

/**
 * CLAUDE_CODE_MAX_OUTPUT_TOKENS value.
 * 6-digit ceiling = fat-finger guard only — the CLI silently caps a value above the model's own limit.
 */
export const OUTPUT_CAP_PATTERN = /^[1-9][0-9]{0,5}$/;

// Per-cycle spend ceiling (autoagent self-improvement loop) — the same 2-decimal string form as the per-call caps.
// Unset ('inherit' → key removed) = no ceiling. Wider band than a single call: it covers every call of one cycle.
export const CYCLE_BUDGET_MAX_INTEGER_DIGITS = 4;
export const CYCLE_BUDGET_MIN_USD = 0.05;

export interface TierDomainDef {
  key: TierDomainKey;
  // daemon-config.json key hooks/daemon_config.py reads for this knob.
  daemonConfigKey: string;
  kind: "effort" | "output-cap" | "cycle-budget";
  applyMode: ApplyMode;
}

/**
 * Daemon `claude -p` tier knobs, read at daemon module-init each launchd cycle.
 * 'inherit' = key removed → no --effort flag / no output-cap env → the CLI default governs.
 */
export const TIER_DOMAINS: ReadonlyArray<TierDomainDef> = [
  {
    key: "tier.worker_effort",
    daemonConfigKey: "worker_effort",
    kind: "effort",
    applyMode: "next-cycle",
  },
  {
    key: "tier.pre_verify_effort",
    daemonConfigKey: "pre_verify_effort",
    kind: "effort",
    applyMode: "next-cycle",
  },
  {
    key: "tier.worker_max_output_tokens",
    daemonConfigKey: "worker_max_output_tokens",
    kind: "output-cap",
    applyMode: "next-cycle",
  },
  {
    key: "tier.pre_verify_max_output_tokens",
    daemonConfigKey: "pre_verify_max_output_tokens",
    kind: "output-cap",
    applyMode: "next-cycle",
  },
  // hooks/daemon_config.py CYCLE_MAX_BUDGET_USD — once the cycle's charged caps reach it, the rest of the agents wait for the next cycle
  {
    key: "tier.cycle_max_budget_usd",
    daemonConfigKey: "cycle_max_budget_usd",
    kind: "cycle-budget",
    applyMode: "next-cycle",
  },
];

// Retired daemon-config.json keys, split by WHY the monitor stopped writing them. The split is
// load-bearing, not cosmetic: these two categories cannot share a removal rule, and the former
// single roster (DEPRECATED_DAEMON_CONFIG_KEYS, since split into the two below and no longer
// defined anywhere) conflated them. Deleting a RENAMED key without writing its successor destroys
// the operator's value, because the successor is written only when the DB carries a row under the
// new name — and on an un-migrated DB it does not.
// Merge preserves unknown keys (_comment), so explicit rosters stay the only clean removal path.

// DROPPED — retired outright, no successor key exists anywhere, so nothing can be carried and the
// delete is unconditional (the aggregate-limit pair, replaced by the per-call BUDGET_DOMAINS caps).
export const DROPPED_DAEMON_CONFIG_KEYS: ReadonlyArray<string> = [
  "cost_daily_limit_usd",
  "cost_monthly_limit_usd",
];

/** One pre-rename key pair. `currentConfigKey` is DERIVED from the domain, never restated here. */
export interface RenamedDaemonConfigKey {
  // Pre-rename monitor.model_config row key. Present in the DB until the rename migration runs
  // (20260901000000_rename_haiku_model_config_keys_to_worker), which `scripts/update.sh` does not run.
  legacyDomainKey: string;
  // Pre-rename daemon-config.json key — write-side twin of hooks/daemon_config.py _LEGACY_KEY_ALIASES.
  legacyConfigKey: string;
  // Post-rename monitor.model_config row key; its MODEL_DOMAINS/BUDGET_DOMAINS entry supplies the
  // daemon-config.json key the carried value lands under.
  currentDomainKey: ModelDomainKey | BudgetDomainKey;
}

// RENAMED — the same operator decision under a new name. The renderer carries the value forward
// FIRST and only then drops the legacy key, so one Save is a lossless migration of the file even
// while the DB rename is still pending. The daemon read paths (daemon_config.py
// _LEGACY_KEY_ALIASES, atrium_resolve_worker_model) still READ the legacy names, and go quiet once
// that Save lands. Dropping an entry from this list would strand the old key in the file forever,
// warning on every daemon start.
export const RENAMED_DAEMON_CONFIG_KEYS: ReadonlyArray<RenamedDaemonConfigKey> = [
  {
    legacyDomainKey: "model.daemon_cycle_haiku",
    legacyConfigKey: "haiku_model",
    currentDomainKey: "model.daemon_cycle_worker",
  },
  {
    legacyDomainKey: "budget.haiku_max_usd",
    legacyConfigKey: "haiku_max_budget_usd",
    currentDomainKey: "budget.worker_max_usd",
  },
];

// Substring, deliberately: the API-style ids ('claude-3-5-haiku-20241022', 'claude-3-5-haiku-latest')
// carry the family name in the MIDDLE and FREE_TEXT_MODEL_PATTERN accepts them, so a prefix test would
// rename the key and leave the loop on the retired model. Twin of the migration's LIKE '%haiku%'.
const RETIRED_WORKER_MODEL_MARKER = "haiku";

// Replacement for a retired worker-model id, on both carry paths. Parity with the SQL migration's
// rewrite target and hooks/daemon_config.py _FALLBACK['worker_model'].
export const RETIRED_WORKER_MODEL_REPLACEMENT = "claude-sonnet-5";

/** True when the id names the retired worker-model family, under any vendor id shape. */
export function isRetiredWorkerModelId(value: string): boolean {
  return normalizeModelId(value).toLowerCase().includes(RETIRED_WORKER_MODEL_MARKER);
}

/** Desired state after any pre-rename row has been read under its current key name. */
export interface LegacyDesiredResolution {
  /** Row values keyed by CURRENT domain key — a legacy row folded in under its successor's name. */
  desired: ReadonlyMap<string, string>;
  /** Current domain keys whose value came from a pre-rename row. Empty on a migrated DB. */
  legacySourced: ReadonlySet<string>;
}

/**
 * Read-side twin of resolveRenamedKeyCarry, and the DB analogue of the daemon's own file-side
 * legacy read (hooks/daemon_config.py _LEGACY_KEY_ALIASES). `scripts/update.sh` ships server code
 * keyed on the post-rename names without running `prisma migrate deploy`, so an updated install
 * queries monitor.model_config for rows that do not exist there yet. Without this read the renamed
 * domains render as UNSET — an empty model input reading 'Enter a model id', and a cap showing
 * '—' — over a DB that holds both values under their old names, while the daemon meanwhile runs
 * correctly off its own legacy read. The key map is not restated here: RENAMED_DAEMON_CONFIG_KEYS
 * is the one monitor-side copy, and the SQL migration is its only twin.
 *
 * Precedence: a row under the CURRENT name always wins, so a migrated DB — and any domain already
 * re-Saved through the PUT path, which writes the new name — never consults the legacy name.
 *
 * VALUE POLICY is the migration's, applied identically on all three doors (the SQL migration, the
 * daemon-config.json carry, this read): a retired-family MODEL id is REWRITTEN, because surfacing
 * the old id invites a Save that pins the loop back onto the retired model; a BUDGET moves
 * VERBATIM, because a per-call cap is the operator's own spending decision.
 *
 * Folded in UNVALIDATED, deliberately: model_config rows are written only by the validated PUT path
 * or by a seed, so an unusable value means a hand-edited DB — and showing what the DB actually
 * holds beats hiding it behind an empty field, since the client validator flags it before a Save
 * can leave. The write path's stricter `keep` policy answers a different question: it guards against
 * LAUNDERING a bad value into a new key name, which a read never does.
 */
export function resolveDesiredWithLegacy(
  rows: ReadonlyMap<string, string>,
): LegacyDesiredResolution {
  const desired = new Map(rows);
  const legacySourced = new Set<string>();
  for (const def of RENAMED_DAEMON_CONFIG_KEYS) {
    if (desired.has(def.currentDomainKey)) {
      continue;
    }
    const legacy = rows.get(def.legacyDomainKey);
    if (legacy === undefined) {
      continue;
    }
    const isModelDomain = MODEL_DOMAINS.some((d) => d.key === def.currentDomainKey);
    desired.set(
      def.currentDomainKey,
      isModelDomain && isRetiredWorkerModelId(legacy) ? RETIRED_WORKER_MODEL_REPLACEMENT : legacy,
    );
    legacySourced.add(def.currentDomainKey);
  }
  return { desired, legacySourced };
}

/** What the renderer should do with one legacy key on this render. */
export type RenamedKeyCarry =
  | { action: "carry"; configKey: string; value: string }
  | { action: "drop" }
  | { action: "keep"; reason: string };

/** daemon-config.json key a domain renders to, or null when no domain owns it. */
function currentConfigKeyOf(domainKey: string): string | null {
  const model = MODEL_DOMAINS.find((d) => d.key === domainKey);
  if (model !== undefined) {
    return model.daemonConfigKey;
  }
  return BUDGET_DOMAINS.find((d) => d.key === domainKey)?.daemonConfigKey ?? null;
}

/**
 * Decide one legacy key's fate against the desired state and the partially-rendered file object.
 * Pure — returns an instruction, never mutates.
 *
 * `drop`  the successor's value is already settled (a DB row exists under the new name, or the file
 *         already carries it), so the legacy key is pure residue.
 * `carry` the successor is unset and a legacy value exists — write it under the new name, then drop
 *         the legacy key. Source precedence is DB row over file value: monitor.model_config is the
 *         UI SoT, so a legacy row outranks a file that may have drifted from it.
 * `keep`  a legacy value exists but fails the same validator the write path applies. Carrying it
 *         would launder an unusable value into the current key name and deleting it would destroy
 *         the evidence, so it stays put and the caller reports it (Precondition Loud-Fail).
 *
 * MODEL values follow the SQL migration's VALUE POLICY: a retired-family id is REWRITTEN (carrying
 * it forward would rename the key while leaving the loop on the retired model — the one outcome the
 * rename exists to prevent), anything else moves verbatim. BUDGET values always move verbatim: a
 * per-call cap is a spending decision that belongs to the operator, and a rename must not move it.
 */
export function resolveRenamedKeyCarry(
  def: RenamedDaemonConfigKey,
  desired: ReadonlyMap<string, string>,
  rendered: Readonly<Record<string, unknown>>,
): RenamedKeyCarry {
  const currentConfigKey = currentConfigKeyOf(def.currentDomainKey);
  if (currentConfigKey === null) {
    return { action: "keep", reason: `no daemon-config.json key renders '${def.currentDomainKey}'` };
  }
  // desired.has() and not a value read: a row set to 'inherit' means the operator asked for the key
  // to be ABSENT, and carrying the legacy value would resurrect what they just removed.
  if (desired.has(def.currentDomainKey) || rendered[currentConfigKey] !== undefined) {
    return { action: "drop" };
  }
  const fileValue = rendered[def.legacyConfigKey];
  const source =
    desired.get(def.legacyDomainKey) ?? (typeof fileValue === "string" ? fileValue : undefined);
  if (source === undefined) {
    return { action: "drop" };
  }

  const modelDef = MODEL_DOMAINS.find((d) => d.key === def.currentDomainKey);
  if (modelDef !== undefined) {
    const carried = isRetiredWorkerModelId(source) ? RETIRED_WORKER_MODEL_REPLACEMENT : source;
    const reason = validateModelValue(modelDef, carried);
    return reason === null
      ? { action: "carry", configKey: currentConfigKey, value: carried }
      : { action: "keep", reason: `legacy model value is not writable (${reason})` };
  }
  const reason = validateBudgetValue(source);
  return reason === null
    ? { action: "carry", configKey: currentConfigKey, value: source }
    : { action: "keep", reason: `legacy budget value is not writable (${reason})` };
}

/**
 * Strip the trailing variant suffix for drift comparison only —
 * 'claude-fable-5[1m]' == 'claude-fable-5' (cost-tracker normalize_model_key rule).
 * Stored/rendered values are never rewritten with the normalized form.
 */
export function normalizeModelId(value: string): string {
  return value.trim().replace(/\[[^\]]*\]$/, "");
}

/**
 * pricing_known: the pricing SoT carries a row for the value (after normalization), or the value inherits
 * the settings model. Anything else (bare aliases included) → false — metered at the conservative fallback
 * rate (advisory warning in UI). Caller supplies the SoT roster so this stays a sync pure predicate.
 */
export function isPricingKnown(value: string | null, knownModelIds: ReadonlySet<string>): boolean {
  if (value === null) {
    return false;
  }
  if (value === INHERIT_VALUE) {
    return true;
  }
  return knownModelIds.has(normalizeModelId(value));
}

/**
 * Validation reason for a model value on a domain, or null when valid. Deliberately
 * roster-independent: any concrete id passing FREE_TEXT_MODEL_PATTERN is accepted —
 * SoT membership drives pricing_known/known_models display, never write validation.
 */
export function validateModelValue(def: ModelDomainDef, value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return "must be a non-empty string";
  }
  if (value === INHERIT_VALUE) {
    return def.allowInherit ? null : `'${INHERIT_VALUE}' is not valid for this domain`;
  }
  return validateModelId(value);
}

/**
 * Validation reason for an agent pin, or null when valid: the no-pin value, or a pricing-roster id.
 * Roster-bound, unlike validateModelValue → a hand-typed id never reaches an agent file; the id pattern stays a second check.
 */
export function validateAgentPinValue(value: string, knownModelIds: ReadonlySet<string>): string | null {
  if (value === INHERIT_VALUE) {
    return null;
  }
  if (!knownModelIds.has(value)) {
    return "must be a model id the pricing roster lists, or 'inherit'";
  }
  return validateModelId(value);
}

function validateModelId(value: string): string | null {
  // D2: checked BEFORE the free-text pattern — the bare words would otherwise match it.
  if (REJECTED_ALIAS_VALUES.has(value)) {
    return "bare aliases removed — use a concrete id, e.g. claude-sonnet-5";
  }
  if (!FREE_TEXT_MODEL_PATTERN.test(value)) {
    return "must be a concrete model id — a lowercase letter or digit, then lowercase alnum/dot/hyphen/bracket (max 128)";
  }
  return null;
}

/**
 * Validation reason for a per-call budget-cap value, or null when valid. Each cap is validated
 * INDEPENDENTLY — no cross-field invariant (single-call caps have no daily≤monthly-style pairing).
 */
export function validateBudgetValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return "must be a string (decimal with exactly 2 fraction digits, e.g. '0.50')";
  }
  if (!BUDGET_VALUE_PATTERN.test(value)) {
    return "must have exactly 2 decimal places (e.g. '0.50')";
  }
  const integerDigits = value.split(".", 1)[0].replace(/^0+(?=\d)/, "");
  if (integerDigits.length > BUDGET_MAX_INTEGER_DIGITS) {
    return `must not exceed ${BUDGET_MAX_INTEGER_DIGITS} integer digits`;
  }
  const parsed = Number.parseFloat(value);
  if (parsed < BUDGET_MIN_USD) {
    return `must be at least '${BUDGET_MIN_USD.toFixed(2)}'`;
  }
  if (parsed > BUDGET_MAX_USD) {
    return `must not exceed '${BUDGET_MAX_USD.toFixed(2)}'`;
  }
  return null;
}

/** Validation reason for a tier-knob value, or null when valid. 'inherit' (unset) is valid on every knob. */
export function validateTierValue(def: TierDomainDef, value: unknown): string | null {
  if (typeof value !== "string") {
    return "must be a string";
  }
  if (value === INHERIT_VALUE) {
    return null;
  }
  if (def.kind === "effort") {
    return isEffortLevel(value)
      ? null
      : `must be '${INHERIT_VALUE}' or one of: ${EFFORT_LEVELS.join(", ")}`;
  }
  if (def.kind === "cycle-budget") {
    return validateCycleBudgetValue(value);
  }
  return OUTPUT_CAP_PATTERN.test(value)
    ? null
    : `must be '${INHERIT_VALUE}' or a whole number of tokens from 1 to 999999, no leading zero`;
}

/** Validation reason for a per-cycle ceiling, or null when valid; 'inherit' (no ceiling) is handled by the caller. */
function validateCycleBudgetValue(value: string): string | null {
  if (!BUDGET_VALUE_PATTERN.test(value)) {
    return `must be '${INHERIT_VALUE}' or have exactly 2 decimal places (e.g. '25.00')`;
  }
  const integerDigits = value.split(".", 1)[0].replace(/^0+(?=\d)/, "");
  if (integerDigits.length > CYCLE_BUDGET_MAX_INTEGER_DIGITS) {
    return `must not exceed ${CYCLE_BUDGET_MAX_INTEGER_DIGITS} integer digits`;
  }
  if (Number.parseFloat(value) < CYCLE_BUDGET_MIN_USD) {
    return `must be at least '${CYCLE_BUDGET_MIN_USD.toFixed(2)}'`;
  }
  return null;
}

/** One tier knob's daemon-config.json value as the daemon loader resolves it. */
export type TierFileValue =
  | { state: "unset" }
  | { state: "accepted"; value: string }
  | { state: "rejected"; reason: string };

// Reason wording of hooks/daemon_config.py → _get_knob_error — row and daemon FATAL line alike, except numbers (1.0 vs 1, NaN vs null) and integer-like object keys (JS lists them first).
const TIER_FILE_REJECT_TAIL: Readonly<Record<TierDomainDef["kind"], string>> = {
  effort: `tier (allowed: ${EFFORT_LEVELS.join(", ")})`,
  "output-cap": "output cap (allowed: an integer string, 1-999999)",
  "cycle-budget": 'cycle budget (allowed: a 2-decimal string such as "40.00", or "" for no ceiling)',
};

/**
 * The loader's own acceptance rule for a file value.
 * The cycle ceiling's loader checks only the 2-decimal shape (a malformed value fails closed to '0.00'), so the write-side floor is not applied on read-back.
 */
function isTierFileValueAccepted(def: TierDomainDef, raw: string): boolean {
  return def.kind === "cycle-budget" ? BUDGET_VALUE_PATTERN.test(raw) : validateTierValue(def, raw) === null;
}

/**
 * Read-back twin of hooks/daemon_config.py → _get_knob_error.
 * Absent, null or "" → unset.
 * A value the PUT accepts, 'inherit' aside → in effect.
 * Anything else → rejected.
 * 'inherit' → rejected too: the PUT removes the key for it → never a valid file value.
 * A rejected knob stops every daemon cycle (autoagent/daemon_cycle_parts/cycle_records.py → ExitCode.DAEMON_CONFIG_INVALID); a rejected cycle ceiling instead fails closed to 0.00, so every agent waits.
 */
export function getTierFileValue(def: TierDomainDef, raw: unknown): TierFileValue {
  if (raw === undefined || raw === null || raw === "") {
    return { state: "unset" };
  }
  if (typeof raw === "string" && raw !== INHERIT_VALUE && isTierFileValueAccepted(def, raw)) {
    return { state: "accepted", value: raw };
  }
  return { state: "rejected", reason: `${JSON.stringify(raw)} is not a valid ${TIER_FILE_REJECT_TAIL[def.kind]}` };
}
