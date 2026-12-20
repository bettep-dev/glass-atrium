// The activations list read (GET /api/telemetry/activations): the page of rows, the
// all-agent summary counts and the false-positive distribution, over
// core.skill_activations.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFilter, loadCanonicalAgentKeys } from "../agents/registry.js";
import type {
  ActivationFalsePositiveRow,
  ActivationRow,
  ActivationSource,
} from "../types/telemetry.js";
import { bigintToNumber, decimalToNumber } from "./values.js";

// False-positive distribution — top N rows (agent dimension only).
const FP_DIMENSION_LIMIT = 50;

interface ActivationDbRow {
  id: bigint;
  occurred_at: Date;
  source: string;
  agent_name: string | null;
  trigger_phrase: string | null;
  selected: boolean;
  // PG Decimal → Prisma runtime.Decimal | null (extracted as string, then to number).
  match_score: Prisma.Decimal | null;
  cid: string | null;
  metadata: unknown;
}

interface SummaryRow {
  total: bigint;
  selected_count: bigint;
  unselected_count: bigint;
}

interface FalsePositiveDbRow {
  dimension: string;
  name: string;
  total: bigint;
  selected: bigint;
  unselected: bigint;
}

/** JSONB(unknown) → Record<string, unknown> | null · anything other than null/undefined/object defensively becomes null. */
function normalizeMetadata(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function toActivationRow(row: ActivationDbRow): ActivationRow {
  return {
    id: bigintToNumber(row.id),
    occurred_at: row.occurred_at.toISOString(),
    // Schema is free-form, but the route INSERT only admits allowlisted values, so the cast is safe.
    source: row.source as ActivationSource,
    agent_name: row.agent_name,
    trigger_phrase: row.trigger_phrase,
    selected: row.selected,
    match_score: decimalToNumber(row.match_score),
    cid: row.cid,
    metadata: normalizeMetadata(row.metadata),
  };
}

export interface ActivationListFilter {
  days: number;
  agent: string | null;
  selected: boolean | null;
}

// The two SQL fragments the three list queries share.
export interface ActivationListScope {
  whereClause: Prisma.Sql;
  agentNameMembershipFilter: Prisma.Sql;
}

export async function buildActivationListScope(
  filter: ActivationListFilter,
): Promise<ActivationListScope> {
  // Build condition SQL — Prisma.sql + Prisma.join block injection.
  const conditions: Prisma.Sql[] = [
    Prisma.sql`occurred_at >= NOW() - ${`${filter.days} days`}::interval`,
  ];
  if (filter.agent !== null) {
    conditions.push(Prisma.sql`agent_name = ${filter.agent}`);
  }
  if (filter.selected !== null) {
    conditions.push(Prisma.sql`selected = ${filter.selected}`);
  }
  const whereClause = Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`;

  // Canonical-membership gate (registry SoT — only Atrium-system agents) for the
  // two RENDERED agent-dimensioned surfaces: the raw activations LIST (rows) and
  // the FP-distribution sub-query (its own WHERE + top-N FP_DIMENSION_LIMIT).
  // Deliberately NOT applied to the shared summary whereClause — the list/summary
  // TOTALS + overall_false_positive_rate MUST stay all-agent (documented
  // invariant). Fail-soft: an empty registry skips the predicate (fail-open) —
  // Prisma.join([]) would be invalid SQL.
  const canonicalAgents = await loadCanonicalAgentKeys();
  const agentNameMembershipFilter = buildAgentMembershipFilter(
    canonicalAgents,
    Prisma.sql`agent_name`,
  );

  return { whereClause, agentNameMembershipFilter };
}

export interface ActivationList {
  rows: ActivationRow[];
  summary: { total: number; selected: number; unselected: number };
  overallFalsePositiveRate: number;
  falsePositiveRows: ActivationFalsePositiveRow[];
}

export async function loadActivationList(
  prisma: PrismaClient,
  scope: ActivationListScope,
  limit: number,
  offset: number,
): Promise<ActivationList> {
  const { whereClause, agentNameMembershipFilter } = scope;
  // 3-way parallel: rows / summary (with COUNT) / false-positive distribution.
  // summaryRows.total is reused as the list total (saves one PG scan).
  const [rowsRaw, summaryRows, fpRows] = await Promise.all([
    prisma.$queryRaw<ActivationDbRow[]>`
      SELECT
        id,
        occurred_at,
        source,
        agent_name,
        trigger_phrase,
        selected,
        match_score,
        cid,
        metadata
      FROM core.skill_activations
      ${whereClause}
      ${agentNameMembershipFilter}
      ORDER BY occurred_at DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `,
    prisma.$queryRaw<SummaryRow[]>`
      SELECT
        COUNT(*)::bigint                                              AS total,
        SUM(CASE WHEN selected THEN 1 ELSE 0 END)::bigint             AS selected_count,
        SUM(CASE WHEN NOT selected THEN 1 ELSE 0 END)::bigint         AS unselected_count
      FROM core.skill_activations
      ${whereClause}
    `,
    // False-positive distribution: single agent dimension.
    // agent_name NULL rows excluded (meaningless aggregation).
    prisma.$queryRaw<FalsePositiveDbRow[]>`
      SELECT dimension, name, total, selected, unselected FROM (
        SELECT
          'agent'::text                                                AS dimension,
          agent_name                                                   AS name,
          COUNT(*)::bigint                                             AS total,
          SUM(CASE WHEN selected THEN 1 ELSE 0 END)::bigint            AS selected,
          SUM(CASE WHEN NOT selected THEN 1 ELSE 0 END)::bigint        AS unselected
        FROM core.skill_activations
        ${whereClause}
        AND agent_name IS NOT NULL
        ${agentNameMembershipFilter}
        GROUP BY agent_name
      ) AS combined
      WHERE total > 0
      ORDER BY unselected::float / total::float DESC, total DESC
      LIMIT ${FP_DIMENSION_LIMIT}
    `,
  ]);

  const summaryRow = summaryRows[0];
  const summaryTotal = summaryRow === undefined ? 0 : bigintToNumber(summaryRow.total);
  const summarySelected = summaryRow === undefined ? 0 : bigintToNumber(summaryRow.selected_count);
  const summaryUnselected = summaryRow === undefined ? 0 : bigintToNumber(summaryRow.unselected_count);
  const overallFalsePositiveRate = summaryTotal === 0 ? 0 : summaryUnselected / summaryTotal;

  const falsePositiveRows: ActivationFalsePositiveRow[] = fpRows.map((r) => {
    const rowTotal = bigintToNumber(r.total);
    const rowUnselected = bigintToNumber(r.unselected);
    return {
      dimension: r.dimension,
      name: r.name,
      total: rowTotal,
      selected: bigintToNumber(r.selected),
      unselected: rowUnselected,
      false_positive_rate: rowTotal === 0 ? 0 : rowUnselected / rowTotal,
    };
  });

  return {
    rows: rowsRaw.map(toActivationRow),
    summary: { total: summaryTotal, selected: summarySelected, unselected: summaryUnselected },
    overallFalsePositiveRate,
    falsePositiveRows,
  };
}
