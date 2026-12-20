// Agents screen, summary list: one row per agent from core.outcomes, joined
// with the p95 latency and the spawn count from core.agent_events, the registry
// metadata and the circuit-breaker snapshot, then narrowed to registry agents,
// sorted and limited. All queries via $queryRaw template-tag (Prisma parameter
// binding → no injection). No request parsing and no HTTP status here —
// routes/agents.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, decimalToNumber } from "../db-values.js";
import { DECIDED_RESULTS_SQL, SUCCESS_RESULTS_SQL } from "../outcomes/literals.js";
import { buildWindowFilter, type DayWindow } from "../timezone.js";
import type {
  AgentCircuitBreakerSummary,
  AgentSummaryItem,
  AgentSummarySortKey,
  AgentSummaryStatus,
} from "../types/agents.js";
import { loadAgentCircuitBreakerSnapshot } from "./circuit-breaker.js";
import { loadAgentRegistry } from "./registry.js";

// Status-bucket cutoffs in ms.
const STATUS_ACTIVE_MS = 24 * 3_600_000; // 24h
const STATUS_IDLE_MS = 7 * 24 * 3_600_000; // 7d

// DB row shapes

// /summary: per-agent runs / success / last_run_at / last_result.
// denom_count = done+dwc+blocked+fail (matrix semantics — needs_context excluded).
interface SummaryOutcomeDbRow {
  agent: string;
  runs: bigint;
  success_count: bigint;
  denom_count: bigint;
  needs_context_count: bigint;
  last_run_at: Date;
  last_result: string;
}

// /summary: per-agent_type p95_ms via Start↔Stop pairing on agent_events.
interface SummaryLatencyDbRow {
  agent_type: string;
  p95_ms: Prisma.Decimal | null;
}

// Per-agent_type SubagentStart count — spawn frequency, distinct from the
// outcomes-derived `runs` (spawn vs outcome emit).
interface SummaryInvocationsDbRow {
  agent_type: string;
  invocations: bigint;
}

// `agents` is already sorted and cut to `limit`; `totalAgents` counts the
// registry agents before the cut. `asOfMs` is the instant the status buckets
// were classified against, so the caller derives the period from the same clock.
export interface AgentSummaryResult {
  agents: AgentSummaryItem[];
  totalAgents: number;
  circuitBreaker: AgentCircuitBreakerSummary;
  asOfMs: number;
}

export async function loadSummary(
  prisma: PrismaClient,
  dayWindow: DayWindow,
  order: AgentSummarySortKey,
  limit: number,
): Promise<AgentSummaryResult> {
  // 4-way parallel (independent fetches) — outcomes-side aggregates +
  // agent_events latency + agent_events invocation count + registry.
  // The outcome side drives the agent set (agent NAME column); latency +
  // invocations join by agent_type back to that name (existing lifecycle-stats
  // convention). DISTINCT ON yields the latest outcome per agent for
  // last_result/last_run_at. Registry maps agent name → compatibility metadata;
  // a missing/corrupt registry yields an empty Map → all agents get
  // compatibility = null (backwards-compat).
  const [outcomeRows, latencyRows, invocationsRows, registryEntries] = await Promise.all([
    prisma.$queryRaw<SummaryOutcomeDbRow[]>`
      WITH last_per_agent AS (
        SELECT DISTINCT ON (agent)
          agent,
          record_ts AS last_run_at,
          result::text AS last_result
        FROM core.outcomes
        WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
        ORDER BY agent, record_ts DESC
      ),
      rollup AS (
        SELECT
          agent,
          COUNT(*)::bigint                                              AS runs,
          COUNT(*) FILTER (
            WHERE result::text IN (${SUCCESS_RESULTS_SQL})
          )::bigint                                                     AS success_count,
          COUNT(*) FILTER (
            WHERE result::text IN (${DECIDED_RESULTS_SQL})
          )::bigint                                                     AS denom_count,
          COUNT(*) FILTER (
            WHERE result::text = 'needs_context'
          )::bigint                                                     AS needs_context_count
        FROM core.outcomes
        WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
        GROUP BY agent
      )
      SELECT
        r.agent,
        r.runs,
        r.success_count,
        r.denom_count,
        r.needs_context_count,
        l.last_run_at,
        l.last_result
      FROM rollup r
      JOIN last_per_agent l ON l.agent = r.agent
    `,
    prisma.$queryRaw<SummaryLatencyDbRow[]>`
      WITH paired AS (
        SELECT
          agent_type,
          EXTRACT(EPOCH FROM (
            MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop')
            - MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart')
          )) * 1000.0 AS duration_ms
        FROM core.agent_events
        WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
        GROUP BY agent_type, agent_id
        HAVING
          MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart') IS NOT NULL
          AND MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop') IS NOT NULL
      )
      SELECT
        agent_type,
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p95_ms
      FROM paired
      WHERE duration_ms IS NOT NULL AND duration_ms >= 0
      GROUP BY agent_type
    `,
    // SubagentStart count = spawn frequency — a signal distinct from the
    // outcomes-derived `runs` (outcome emit frequency). Feeds low-utilization
    // agent triage. Index: agent_events_type_ts_idx (agent_type, event_ts).
    // Orphan Stops excluded (Start only) — matches the invocation-count definition.
    prisma.$queryRaw<SummaryInvocationsDbRow[]>`
      SELECT
        agent_type,
        COUNT(*)::bigint AS invocations
      FROM core.agent_events
      WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
        AND event_name = 'SubagentStart'
      GROUP BY agent_type
    `,
    loadAgentRegistry(),
  ]);

  // Looked up FORWARD from registry names — the on-disk key is a lossy
  // transform of the agent name, so a listing cannot be reversed into names.
  const circuitBreaker = await loadAgentCircuitBreakerSnapshot(
    Array.from(registryEntries.keys()),
  );

  // Index latency by agent_type (matches outcomes.agent semantically — both
  // hold the agent NAME string).
  const p95ByAgent = new Map<string, number | null>();
  for (const row of latencyRows) {
    p95ByAgent.set(
      row.agent_type,
      row.p95_ms === null ? null : Math.round(decimalToNumber(row.p95_ms)),
    );
  }

  // agent_type → SubagentStart count lookup.
  // Map miss = outcomes-only agent (e.g., orchestrator emits outcomes but
  // is not a SubagentStart target) → null per type contract (informational).
  const invocationsByAgent = buildInvocationsMap(invocationsRows);

  const now = Date.now();
  const items: AgentSummaryItem[] = outcomeRows.map((row) => ({
    ...rowToSummaryItem(row, {
      now,
      p95ByAgent,
      invocationsByAgent,
      compatibility: registryEntries.get(row.agent)?.compatibility ?? null,
      description: registryEntries.get(row.agent)?.description ?? null,
      dualPhase: registryEntries.get(row.agent)?.dual_phase ?? false,
      origin: registryEntries.get(row.agent)?.origin ?? null,
    }),
    circuit_breaker: circuitBreaker.states.get(row.agent) ?? null,
  }));

  // Canonical-membership filter — show only Atrium-system agents (registry SoT).
  // Applied BEFORE sort+slice so LIMIT operates on canonical rows. Fail-soft:
  // an empty registry (read/parse failure) skips the predicate (fail-open).
  const canonicalItems =
    registryEntries.size === 0
      ? items
      : items.filter((item) => registryEntries.has(item.agent_name));

  // Sort + limit per `order` allowlist. Tiebreaker on agent_name keeps output
  // deterministic across pagination (FE depends on stable order for diff highlighting).
  const sorted = sortSummaryItems(canonicalItems, order);
  const limited = sorted.slice(0, limit);
  return {
    agents: limited,
    totalAgents: canonicalItems.length,
    circuitBreaker: circuitBreaker.summary,
    asOfMs: now,
  };
}

function classifySummaryStatus(
  lastRunAtMs: number,
  lastResult: string,
  nowMs: number,
): AgentSummaryStatus {
  const ageMs = nowMs - lastRunAtMs;
  // status semantics: 24h → active, 24h-7d → idle, > 7d → inactive,
  // most-recent fail → error overrides above.
  if (lastResult === "fail") {
    return "error";
  }
  if (ageMs <= STATUS_ACTIVE_MS) {
    return "active";
  }
  if (ageMs <= STATUS_IDLE_MS) {
    return "idle";
  }
  return "inactive";
}

// Test-visible — invocation count lookup builder.
// Map miss = outcomes-only agent (orchestrator etc.) → caller emits null.
export function buildInvocationsMap(
  rows: ReadonlyArray<SummaryInvocationsDbRow>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(row.agent_type, bigintToNumber(row.invocations));
  }
  return map;
}

// Per-row projection — context bag avoids 6-param signature. Test-visible export.
interface SummaryItemContext {
  now: number;
  p95ByAgent: ReadonlyMap<string, number | null>;
  invocationsByAgent: ReadonlyMap<string, number>;
  compatibility: string | null;
  description: string | null;
  dualPhase: boolean;
  origin: string | null;
}

export function rowToSummaryItem(
  row: SummaryOutcomeDbRow,
  ctx: SummaryItemContext,
): Omit<AgentSummaryItem, "circuit_breaker"> {
  const runs = bigintToNumber(row.runs);
  const successCount = bigintToNumber(row.success_count);
  const denomCount = bigintToNumber(row.denom_count);
  // Matrix semantics — success/(done+dwc+blocked+fail); needs_context excluded
  // from the denominator and surfaced as its own count.
  const successPct = denomCount === 0 ? 0 : (successCount / denomCount) * 100;
  // p95 lookup — null when agent has no Start/Stop pair in window.
  const p95 = ctx.p95ByAgent.has(row.agent) ? (ctx.p95ByAgent.get(row.agent) ?? null) : null;
  // invocations — Map miss = null (outcomes-only agent · informational).
  const invocations = ctx.invocationsByAgent.has(row.agent)
    ? (ctx.invocationsByAgent.get(row.agent) ?? null)
    : null;
  return {
    // agent_id == agent_name in current cycle (outcomes uses NAME column).
    // Schema migration with stable id will widen this contract.
    agent_id: row.agent,
    agent_name: row.agent,
    runs,
    // Round to 2 dp for stable JSON output.
    success_pct: Math.round(successPct * 100) / 100,
    needs_context_count: bigintToNumber(row.needs_context_count),
    // cost attribution unavailable — always null (see handleSummary note).
    cost: null,
    p95_ms: p95,
    status: classifySummaryStatus(row.last_run_at.getTime(), row.last_result, ctx.now),
    last_run_at: row.last_run_at.toISOString(),
    compatibility: ctx.compatibility,
    description: ctx.description,
    dual_phase: ctx.dualPhase,
    origin: ctx.origin,
    invocations,
    invocations_30d: invocations,
  };
}

function sortSummaryItems(
  items: ReadonlyArray<AgentSummaryItem>,
  order: AgentSummarySortKey,
): AgentSummaryItem[] {
  // Sort key allowlist: order is one of {name, runs, success, p95}. Ascending
  // localeCompare for name; descending for runs/success (higher = more
  // interesting); ascending for p95 (lower = faster). Null p95 sinks regardless.
  const copy = [...items];
  switch (order) {
    case "name":
      copy.sort((a, b) => a.agent_name.localeCompare(b.agent_name));
      break;
    case "runs":
      copy.sort((a, b) => b.runs - a.runs || a.agent_name.localeCompare(b.agent_name));
      break;
    case "success":
      copy.sort(
        (a, b) => b.success_pct - a.success_pct || a.agent_name.localeCompare(b.agent_name),
      );
      break;
    case "p95":
      copy.sort((a, b) => {
        const aP = a.p95_ms;
        const bP = b.p95_ms;
        if (aP === null && bP === null) return a.agent_name.localeCompare(b.agent_name);
        if (aP === null) return 1; // nulls sink
        if (bP === null) return -1;
        return aP - bP || a.agent_name.localeCompare(b.agent_name);
      });
      break;
  }
  return copy;
}
