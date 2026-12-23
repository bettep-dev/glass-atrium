// Response shapes for /api/health/* detail endpoints (daemon cards / hook chain
// tree / wiki daily reports). Named "health-detail" because /api/health is a
// separate liveness probe with a different shape — the module mirrors the route filename.

import type { BudgetReport } from "../architecture/content-budget.js";

// Mirrors dashboard.ts DaemonStatusValue — duplicated locally per "Module
// independence" (small util duplication > fragile cross-route imports).
export type DaemonStatusValue =
  | "ok"
  | "partial"
  | "error"
  | "missing"
  | "stale"
  | "quota_exceeded"
  // Apply stage aborted on an otherwise clean cycle — distinct from `partial`,
  // which means partial patch generation.
  | "apply_failed"
  // Apply stage could not run (script absent or non-executable) — unavailability,
  // not failure, so `deriveNeedsAuth` deliberately does not treat it as failing.
  | "apply_unavailable";

// Mirrors prisma CostGuardState enum — duplicated locally per "Module independence".
// infra_fault = 401/credential auth failure (NOT a spend/usage signal).
export type CostGuardStateValue = "ok" | "warn" | "block" | "infra_fault";

export interface DaemonStatusCard {
  daemon_name: string;
  last_run_at: string | null;
  last_status: DaemonStatusValue | null;
  // Cross-route daemon verdict — /api/architecture/live carries the same field name.
  // Switched off ⇒ 'disabled' · overdue ⇒ 'stale' · otherwise the last reported status · never reported ⇒ 'missing'.
  effective_status: string;
  // The user turned this daemon off (`glass-atrium daemons off`) → no next fire, never overdue.
  switched_off: boolean;
  expected_next_at: string | null;
  cost_guard_state: CostGuardStateValue | null;
  staleness_minutes: number | null;
  // DB-derived "firing but failing auth" proxy: daemon has recent activity (ran, not stale)
  // AND last run failed (non-ok status OR infra_fault) AND the shared GA-root claude-auth.env
  // is absent. Never-run/disabled stays false (no false remediation); never overloads last_status.
  needs_auth: boolean;
  // Recovery pointer surfaced only when needs_auth — env-var NAME + instruction text
  // only, never the token value (core-security.md). null when needs_auth is false.
  needs_auth_remediation: string | null;
}

export interface HealthDaemonsResponse {
  daemons: DaemonStatusCard[];
  computed_at: string;
  // All ISO time fields are UTC — client renders in its display timezone.
  timezone: "UTC";
}

export interface WikiReport {
  run_date: string;
  status: string;
  deadlinks_count: number | null;
  dedup_count: number | null;
  compiled_count: number | null;
  compiled_total: number | null;
  compile_ms: number | null;
  started_at: string | null;
  ended_at: string | null;
}

export interface HealthWikiReportsResponse {
  days: number;
  reports: WikiReport[];
  // started_at / ended_at are UTC ISO; run_date is a date-only UTC-midnight slice of PG DATE.
  timezone: "UTC";
}

export interface HookEntry {
  command: string;
  type: string | null;
  timeout: number | null;
}

export interface HookMatcherGroup {
  matcher: string;
  hooks: HookEntry[];
}

export interface HookChainEvent {
  event: string;
  groups: HookMatcherGroup[];
}

export interface HealthHookChainResponse {
  events: HookChainEvent[];
  source_path: string;
  source_mtime: string;
  // source_mtime is UTC ISO (settings.json mtimeMs → Date → toISOString).
  timezone: "UTC";
}

// One distinct failure reason within a single run. Counted rather than listed: a daemon
// outage repeats the same reason across every patch of the cycle.
export interface DaemonRunErrorSignature {
  message: string;
  count: number;
}

// Payload-derived run verdict — deliberately NOT DaemonStatusValue: that one is the
// daemon's current cadence-aware standing, this one judges a single stored cycle.
// 'unknown' means the payload is not a JSON object, so there is no structure to read.
export type DaemonRunVerdict = "ok" | "fail" | "unknown";

// Collapsed-row roll-up: the verdict plus the reasons behind it, so a drilldown row can
// state why a run failed before the operator expands the raw payload.
export interface DaemonRunSummary {
  verdict: DaemonRunVerdict;
  error_signatures: DaemonRunErrorSignature[];
}

// Per-run JSONB payload drill-down (daemon-status exposes only the flat status).
export interface DaemonPayloadEntry {
  run_date: string;
  daemon_name: string;
  // payload JSONB — schema varies by daemon (autoagent: patches/cost_guard/...,
  // wiki: true_backlog/dedup_proposals/deadlink_*/...). Passed through verbatim for FE drill-down.
  payload: unknown;
  payload_size_bytes: number;
  summary: DaemonRunSummary;
}

export interface HealthDaemonPayloadResponse {
  daemon: string;
  entries: DaemonPayloadEntry[];
  // entries[].run_date is a UTC-midnight date-only slice of the PG DATE.
  timezone: "UTC";
}

// Raw core.hook_failures rows (architecture/live exposes only a 24h COUNT aggregate).

// Mirrors PG core.hook_failures.error_kind enum — duplicated locally per "Module
// independence" (avoids cross-route import of the generated enum).
export type HookErrorKindValue =
  | "connection_refused"
  | "timeout"
  | "constraint_violation"
  | "unknown"
  | "identifier_rejected";

export interface HookFailureEntry {
  id: number;
  failure_ts: string;
  hook_name: string;
  target_table: string;
  error_kind: HookErrorKindValue;
  payload_ref: string | null;
  retry_attempted: boolean;
}

// error_kind × hook_name × target_table aggregate over the same days window. Unlike
// `failures` (LIMIT-truncated row list), this is a COMPLETE GROUP BY count — the
// expandable breakdown reconciles the full composition the truncated list cannot.
export interface HookErrorKindBreakdownEntry {
  error_kind: HookErrorKindValue;
  hook_name: string;
  target_table: string;
  count: number;
}

export interface HealthHookFailuresResponse {
  days: number;
  failures: HookFailureEntry[];
  // Complete per-kind composition over the days window (days-param dependent, NOT
  // LIMIT-truncated) — feeds the collapsed-by-default errorKind breakdown table.
  error_kind_breakdown: HookErrorKindBreakdownEntry[];
  // Fixed-24h recency aggregates (days-param independent — `failures` is windowed + LIMIT-
  // truncated, so the FE cannot derive these). Tone: warn = count_24h > 0 · crit = unretried_count_24h > 0.
  count_24h: number;
  unretried_count_24h: number;
  // Whole-table MAX(failure_ts), computed outside the days predicate: an empty window and
  // an empty table are different facts, and only the second means the hook never failed.
  // null exactly when core.hook_failures has never held a row.
  last_failure_ts: string | null;
  // failures[].failure_ts is UTC ISO (PG Timestamptz → Date → toISOString).
  timezone: "UTC";
}

// core.cost_events model ids with no pricing SoT row — a pricing advisory, not a hook failure.

export interface UnpricedModelEntry {
  // Loader-normalized id (bracket variant + -YYYYMMDD snapshot suffix stripped).
  model: string;
  // Turn + subagent rows inside the days window.
  event_count: number;
  // UTC ISO instant of the newest such row.
  last_seen_at: string;
}

export interface HealthUnpricedModelsResponse {
  days: number;
  limit: number;
  // false → pricing SoT unreadable: no roster to subtract, so `models` stays empty rather than listing every id.
  roster_available: boolean;
  // Newest event first, LIMIT-truncated.
  models: UnpricedModelEntry[];
  // Unpriced ids in the window, NOT LIMIT-truncated.
  model_count: number;
  timezone: "UTC";
}

export type HealthDetailErrorBody =
  | { error: "internal" }
  | { error: "database_unavailable" }
  // DB-rejected client input (SQLSTATE class 22/23) — db-failure.ts taxonomy split.
  | { error: "invalid_input"; reason: string }
  | { error: "invalid_param"; param: string };

export interface HealthArchitectureBudgetResponse extends BudgetReport {
  slug: string;
  omitted_node_ids: readonly string[];
}
