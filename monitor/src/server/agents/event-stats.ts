// Agents screen, events side: the per-agent_type rollups that do not read
// core.outcomes — lifecycle counts and durations, and latency percentiles, over
// core.agent_events (Start↔Stop pairing), and tool_use-budget crossings over
// core.budget_overages. Each is one query plus its row mapping. All queries via
// $queryRaw template-tag (Prisma parameter binding → no injection). No request
// parsing and no HTTP status here — routes/agents.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildWindowFilter, type DayWindow } from "../timezone.js";
import type {
  AgentBudgetOverageRow,
  AgentLatencyItem,
  AgentLifecycleStatsRow,
} from "../types/agents.js";
import { bigintToNumber, decimalToNumber } from "../db-values.js";
import { buildAgentMembershipFilter, loadCanonicalAgentKeys } from "./registry.js";

// DB row shapes

interface LifecycleStatsDbRow {
  agent_type: string;
  start_count: bigint;
  stop_count: bigint;
  completed_count: bigint;
  avg_duration_sec: Prisma.Decimal | null;
  p95_duration_sec: Prisma.Decimal | null;
  max_duration_sec: Prisma.Decimal | null;
}

// /budget-overages: per-agent_type tool_use-budget crossing rollup over the
// raw-SQL core.budget_overages table (outside schema.prisma). max_crossed_pct is
// already an integer column; COUNT casts to bigint.
interface BudgetOverageDbRow {
  agent_type: string;
  overage_count: bigint;
  max_crossed_pct: number;
  latest_ts: Date;
}

// /latency: per-agent_type P50/P95/P99 via Start↔Stop pairing.
interface LatencyDbRow {
  agent_type: string;
  p50_ms: Prisma.Decimal | null;
  p95_ms: Prisma.Decimal | null;
  p99_ms: Prisma.Decimal | null;
}

// budget-overages: near-cap tool_use-budget crossings per agent_type.
export async function loadBudgetOverages(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentBudgetOverageRow[]> {
  // NULL agent_type rows (sidecar recovery miss) can't map to a summary row →
  // excluded. Grouped per agent_type so the FE keys the badge by agent_id
  // (agent_type == agent_id == agent_name in the current convention).
  const rows = await prisma.$queryRaw<BudgetOverageDbRow[]>`
    SELECT
      agent_type,
      COUNT(*)::bigint    AS overage_count,
      MAX(crossed_pct)    AS max_crossed_pct,
      MAX(ts)             AS latest_ts
    FROM core.budget_overages
    WHERE ${buildWindowFilter(Prisma.sql`ts`, dayWindow)}
      AND agent_type IS NOT NULL
    GROUP BY agent_type
    ORDER BY overage_count DESC
  `;
  return rows.map(mapBudgetOverageRow);
}

function mapBudgetOverageRow(row: BudgetOverageDbRow): AgentBudgetOverageRow {
  return {
    agent_type: row.agent_type,
    overage_count: bigintToNumber(row.overage_count),
    max_crossed_pct: Number(row.max_crossed_pct),
    latest_ts: row.latest_ts.toISOString(),
  };
}

// lifecycle-stats: Start/Stop counts and paired-duration stats per agent_type.
export async function loadLifecycleStats(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentLifecycleStatsRow[]> {
  // CTE strategy:
  //   per_agent_id: pair MIN(Start) ↔ MAX(Stop) per agent_id, keeping rows that
  //                 have both events (HAVING). Orphan starts (no matching Stop)
  //                 are excluded from duration math but counted in start_count.
  //   per_type: aggregate Start/Stop/completed counts per agent_type independently
  //             of the pairing CTE, so orphan starts still increment start_count.
  //   Final SELECT joins the two for per-agent_type roll-up.
  // PERCENTILE_CONT(0.95) returns double precision; cast to numeric for the
  // shared decimalToNumber helper.
  // Canonical-membership gate (registry SoT) — applied to BOTH source CTEs that
  // read raw core.agent_events (per_agent_id feeds the duration percentiles,
  // per_type_counts feeds start_count/stop_count) so start_count cannot diverge
  // from the duration stats. The derived per_type_durations inherits the gate
  // (reads FROM per_agent_id) and the final `LEFT JOIN per_type_durations d ON
  // d.agent_type = c.agent_type` stays ungated (a safe roll-up — a predicate in
  // that ON clause is not needed). columnRef = agent_type; fail-opens on an
  // empty registry.
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
    Prisma.sql`agent_type`,
  );
  const rows = await prisma.$queryRaw<LifecycleStatsDbRow[]>`
    WITH per_agent_id AS (
      SELECT
        agent_type,
        agent_id,
        EXTRACT(EPOCH FROM (
          MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop')
          - MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart')
        )) AS duration_sec
      FROM core.agent_events
      WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
        ${agentMembershipFilter}
      GROUP BY agent_type, agent_id
      HAVING
        MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart') IS NOT NULL
        AND MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop') IS NOT NULL
    ),
    per_type_counts AS (
      SELECT
        agent_type,
        COUNT(*) FILTER (WHERE event_name = 'SubagentStart')::bigint AS start_count,
        COUNT(*) FILTER (WHERE event_name = 'SubagentStop')::bigint  AS stop_count
      FROM core.agent_events
      WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
        ${agentMembershipFilter}
      GROUP BY agent_type
    ),
    per_type_durations AS (
      SELECT
        agent_type,
        COUNT(*)::bigint                                                       AS completed_count,
        AVG(duration_sec)::numeric(12,3)                                       AS avg_duration_sec,
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_sec)::numeric(12,3) AS p95_duration_sec,
        MAX(duration_sec)::numeric(12,3)                                       AS max_duration_sec
      FROM per_agent_id
      WHERE duration_sec IS NOT NULL AND duration_sec >= 0
      GROUP BY agent_type
    )
    SELECT
      c.agent_type,
      c.start_count,
      c.stop_count,
      COALESCE(d.completed_count, 0)::bigint AS completed_count,
      d.avg_duration_sec,
      d.p95_duration_sec,
      d.max_duration_sec
    FROM per_type_counts c
    LEFT JOIN per_type_durations d ON d.agent_type = c.agent_type
    ORDER BY c.start_count DESC, c.agent_type ASC
  `;

  const mapped: AgentLifecycleStatsRow[] = rows.map((row) => ({
    agent_type: row.agent_type,
    start_count: bigintToNumber(row.start_count),
    stop_count: bigintToNumber(row.stop_count),
    completed_count: bigintToNumber(row.completed_count),
    avg_duration_sec:
      row.avg_duration_sec === null ? null : decimalToNumber(row.avg_duration_sec),
    p95_duration_sec:
      row.p95_duration_sec === null ? null : decimalToNumber(row.p95_duration_sec),
    max_duration_sec:
      row.max_duration_sec === null ? null : decimalToNumber(row.max_duration_sec),
  }));
  return mapped;
}

// latency: P50/P95/P99 of the paired Start↔Stop duration per agent_type.
export async function loadLatency(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentLatencyItem[]> {
  // Canonical-membership gate (registry SoT) — filter raw core.agent_events by
  // agent_type BEFORE the Start↔Stop pairing so non-registry spawn noise
  // (general-purpose, Explore, plugin agents, sentinels) cannot skew the
  // percentile buckets. Single gate point — the outer SELECT ... FROM paired
  // needs no predicate. columnRef = agent_type; fail-opens on an empty registry.
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
    Prisma.sql`agent_type`,
  );
  // Pairing CTE same as lifecycle-stats — but now compute three percentiles
  // in one pass. duration_ms is float (epoch * 1000); cast to numeric so the
  // shared decimalToNumber helper applies without precision loss.
  const rows = await prisma.$queryRaw<LatencyDbRow[]>`
    WITH paired AS (
      SELECT
        agent_type,
        EXTRACT(EPOCH FROM (
          MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop')
          - MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart')
        )) * 1000.0 AS duration_ms
      FROM core.agent_events
      WHERE ${buildWindowFilter(Prisma.sql`event_ts`, dayWindow)}
        ${agentMembershipFilter}
      GROUP BY agent_type, agent_id
      HAVING
        MIN(event_ts) FILTER (WHERE event_name = 'SubagentStart') IS NOT NULL
        AND MAX(event_ts) FILTER (WHERE event_name = 'SubagentStop') IS NOT NULL
    )
    SELECT
      agent_type,
      PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p50_ms,
      PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p95_ms,
      PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY duration_ms)::numeric(14,3) AS p99_ms
    FROM paired
    WHERE duration_ms IS NOT NULL AND duration_ms >= 0
    GROUP BY agent_type
    ORDER BY agent_type ASC
  `;

  const items: AgentLatencyItem[] = rows.map((row) => ({
    // agent_id == agent_name (same convention as /summary).
    agent_id: row.agent_type,
    agent_name: row.agent_type,
    // when pairing absent, percentile_cont returns NULL; emit null rather than
    // substituting a default (default-value injection is banned).
    p50_ms: row.p50_ms === null ? null : Math.round(decimalToNumber(row.p50_ms)),
    p95_ms: row.p95_ms === null ? null : Math.round(decimalToNumber(row.p95_ms)),
    p99_ms: row.p99_ms === null ? null : Math.round(decimalToNumber(row.p99_ms)),
  }));
  return items;
}
