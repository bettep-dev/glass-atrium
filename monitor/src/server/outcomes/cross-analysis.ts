// Cross-analysis for the Outcome explorer: the parallel aggregate queries over
// one filtered population, their row shapes, and the pivots into the response
// parts (12-cell grid, by-result, by-agent, grader / downgrade / task-type
// breakdowns, prior window). No request parsing and no HTTP status here —
// routes/outcomes.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFilter } from "../agents/registry.js";
import { buildReconstructedRowFilter } from "../attribution-sources.js";
import { bigintToNumber } from "../db-values.js";
import { TASK_TYPES } from "../task-types.js";
import type {
  OutcomeConfidenceLiteral,
  OutcomeCrossAnalysisByAgent,
  OutcomeCrossAnalysisByAgentResult,
  OutcomeCrossAnalysisByResult,
  OutcomeCrossAnalysisCell,
  OutcomeCrossAnalysisPriorWindow,
  OutcomeDowngradeBreakdown,
  OutcomeGraderBreakdown,
  OutcomeResultLiteral,
  OutcomeTaskType,
  OutcomeTaskTypeGraderRow,
} from "../types/outcomes.js";
import { buildWhereClause, getPriorPeriod, getRowCount, type ParsedFilters } from "./filters.js";
import {
  ALLOWED_RESULTS,
  CLOSABLE_RESULT,
  normalizeDowngradeOrigin,
  normalizeGraderVerdict,
} from "./literals.js";
import { ratioOrNull } from "./ratio.js";

const TOP_AGENTS_LIMIT = 10;

// Analytics-population count row — carries the synthesized sub-count so the quality
// denominator (total - reconstructed_total) needs no extra round trip.
interface AnalyticsCountRow {
  total: bigint;
  reconstructed_total: bigint;
}

interface CrossCellDbRow {
  confidence: string | null;
  metric_pass: boolean | null;
  count: bigint;
}

interface ByResultDbRow {
  result: string;
  count: bigint;
  // FILTER sub-count of `count` — reconstructed (harness-synthesized) rows only.
  reconstructed_count: bigint;
  // FILTER sub-count of `count` — already-closed rows (the only closure-aware aggregate).
  closed_count: bigint;
  // FILTER sub-count of `count` — writer-emitted AND unclosed (the quality numerator).
  writer_open_count: bigint;
}

interface ByAgentDbRow {
  agent: string;
  count: bigint;
  // FILTER sub-count of `count` — reconstructed (harness-synthesized) rows only.
  reconstructed_count: bigint;
  // FILTER sub-count of `count` — writer-emitted AND unclosed caveat rows only.
  writer_open_count: bigint;
}

// One (grader_verdict-or-NULL, count) group for the artifact-vs-quality
// breakdown. NULL grader_verdict (legacy un-graded rows) arrives as a distinct
// group and is folded into `not_measured` — never into a fail bucket.
interface GraderVerdictDbRow {
  grader_verdict: string | null;
  count: bigint;
}

// One (task_type, grader_verdict-or-NULL, count) group for the 9-type ×
// grader_verdict crosstab. Same NULL semantics as GraderVerdictDbRow.
interface TaskTypeGraderDbRow {
  task_type: string;
  grader_verdict: string | null;
  count: bigint;
}

// One (agent, result, count) group for the stacked-bar single-query SoT. Replaces
// the client's 4-list per-result stitching — one GROUP BY (agent, result) carries
// every canonical agent's ALL results so per-agent totals reconcile exactly.
interface ByAgentResultDbRow {
  agent: string;
  result: string;
  count: bigint;
  reconstructed_count: bigint;
}

// One (downgrade_origin-or-NULL, count) group. NULL (legacy rows predating the
// downgrade_origin column) folds into `not_recorded`, never a disagreement bucket.
interface DowngradeOriginDbRow {
  downgrade_origin: string | null;
  count: bigint;
}

// The registry scope of one /cross-analysis request and the WHERE fragments built from it.
export interface CrossAnalysisScope {
  scopeAgentKeys: string[] | undefined;
  whereClause: Prisma.Sql;
  analyticsWhere: Prisma.Sql;
  byAgentMembership: Prisma.Sql;
}

export function buildCrossAnalysisScope(
  filters: ParsedFilters,
  includeAll: boolean,
  canonicalKeys: string[],
): CrossAnalysisScope {
  // Registry-scoped by default (closes the by_result/cross-tab/grader gap — the
  // original 65/605 `done_with_concerns` cross-analysis miscount included
  // non-fleet agents like general-purpose/Explore); `include_all=1` lifts the
  // gate for a forensic all-population view, mirroring /search's `include_all`
  // (T7) convention. Applied to BOTH whereClause and analyticsWhere so their
  // delta (excluded_poisoned_count) isolates ONLY the poisoned-window exclusion,
  // never a mix of poisoned + registry exclusion.
  const scopeAgentKeys = includeAll ? undefined : canonicalKeys;
  const whereClause = buildWhereClause(filters, { scopeAgentKeys });
  // Aggregates run on the poisoned-excluded population; the base-count query
  // (whereClause) only sizes the exclusion for the on-screen disclosure chip.
  const analyticsWhere = buildWhereClause(filters, { excludePoisoned: true, scopeAgentKeys });

  // T6 — by-agent-ONLY registry gate, UNCONDITIONAL (independent of the
  // include_all toggle above — by_agent_top_10 stays registry-scoped even under
  // a forensic all-population request). Scopes the by_agent_top_10 dimension
  // (AgentStackedBar + KPI sparkline) to the canonical registry so orchestrator /
  // cron / sentinel / one-off-cid noise cannot occupy a ranking slot. Applied in
  // loadCrossAnalysis (appended to its byAgentRows query) — redundant-but-
  // harmless when analyticsWhere already carries scopeAgentKeys, and the ONLY
  // gate on by_agent_top_10 when include_all lifts analyticsWhere's scope.
  // analyticsWhere always emits a complete WHERE (excludePoisoned pushes
  // poisoned_window = FALSE), so the AND-prefixed helper is the correct
  // connector; Prisma.empty on an empty registry → the tail renders as no-op
  // (fail-open).
  const byAgentMembership = buildAgentMembershipFilter(canonicalKeys);
  return { scopeAgentKeys, whereClause, analyticsWhere, byAgentMembership };
}

export interface CrossAnalysisResult {
  total: number;
  reconstructedTotal: number;
  excludedPoisonedCount: number;
  cells: OutcomeCrossAnalysisCell[];
  byResult: OutcomeCrossAnalysisByResult[];
  byAgentTop10: OutcomeCrossAnalysisByAgent[];
  byAgentResult: OutcomeCrossAnalysisByAgentResult[];
  graderBreakdown: OutcomeGraderBreakdown;
  downgradeBreakdown: OutcomeDowngradeBreakdown;
  taskTypeGraderBreakdown: OutcomeTaskTypeGraderRow[];
  priorWindow: OutcomeCrossAnalysisPriorWindow | undefined;
}

export async function loadCrossAnalysis(
  prisma: PrismaClient,
  filters: ParsedFilters,
  hasPriorWindow: boolean,
  { scopeAgentKeys, whereClause, analyticsWhere, byAgentMembership }: CrossAnalysisScope,
): Promise<CrossAnalysisResult> {
  // Parallel queries over the same filtered set: cross-tab cells + per-result
  // counts + per-agent top-N + grader_verdict distribution + total count. The
  // PostgreSQL planner reuses buffer cache across them since the predicate set
  // is identical.
  const [
    cellRows,
    byResultRows,
    byAgentRows,
    byAgentResultRows,
    graderRows,
    downgradeRows,
    taskTypeGraderRows,
    countRows,
    baseTotal,
    priorWindow,
  ] =
    await Promise.all([
      prisma.$queryRaw<CrossCellDbRow[]>`
        SELECT
          confidence::text AS confidence,
          metric_pass,
          COUNT(*)::bigint AS count
        FROM core.outcomes
        ${analyticsWhere}
        GROUP BY confidence, metric_pass
      `,
      findByResultRows(prisma, analyticsWhere),
      prisma.$queryRaw<ByAgentDbRow[]>`
        SELECT
          agent,
          COUNT(*)::bigint AS count,
          (COUNT(*) FILTER (
            WHERE ${buildReconstructedRowFilter()}
          ))::bigint       AS reconstructed_count,
          -- Per-agent open-caveat count — same writer-emitted AND unclosed
          -- predicate as by_result, narrowed to the one closable result (this
          -- grouping is per agent, so the result term is explicit here).
          (COUNT(*) FILTER (
            WHERE NOT COALESCE(${buildReconstructedRowFilter()}, FALSE)
              AND closed_at IS NULL
              AND result::text = ${CLOSABLE_RESULT}
          ))::bigint       AS writer_open_count
        FROM core.outcomes
        ${analyticsWhere}
        ${byAgentMembership}
        GROUP BY agent
        ORDER BY count DESC, agent ASC
        LIMIT ${TOP_AGENTS_LIMIT}
      `,
      // Per-(agent, result) exact counts — the stacked-bar single-query SoT.
      // Registry-scoped identically to by_agent_top_10 (byAgentMembership); the
      // canonical registry is a small bounded set, so every agent's ALL results
      // fit without a LIMIT and client-side per-agent totals reconcile exactly
      // (no #11+ cutoff loss from the former per-result 4-list stitch).
      // ORDER BY: a bare GROUP BY returns its rows in the order of whichever plan ran.
      prisma.$queryRaw<ByAgentResultDbRow[]>`
        SELECT
          agent,
          result::text     AS result,
          COUNT(*)::bigint AS count,
          (COUNT(*) FILTER (
            WHERE ${buildReconstructedRowFilter()}
          ))::bigint       AS reconstructed_count
        FROM core.outcomes
        ${analyticsWhere}
        ${byAgentMembership}
        GROUP BY agent, result
        ORDER BY agent ASC, result ASC
      `,
      // Artifact-vs-quality: count per grader_verdict bucket. NULL (legacy
      // un-graded) arrives as its own group and is folded into `not_measured`
      // by the pivot below — NEVER into a fail bucket, and NEVER in the ratio
      // denominator.
      prisma.$queryRaw<GraderVerdictDbRow[]>`
        SELECT
          grader_verdict::text AS grader_verdict,
          COUNT(*)::bigint     AS count
        FROM core.outcomes
        ${analyticsWhere}
        GROUP BY grader_verdict
      `,
      // downgrade_origin distribution — writer/grader disagreement provenance.
      // NULL (legacy) folds into `not_recorded` by the pivot, never a bucket.
      prisma.$queryRaw<DowngradeOriginDbRow[]>`
        SELECT
          downgrade_origin::text AS downgrade_origin,
          COUNT(*)::bigint       AS count
        FROM core.outcomes
        ${analyticsWhere}
        GROUP BY downgrade_origin
      `,
      // 9-type × grader_verdict crosstab (9-type render support for the Measurement distribution card).
      prisma.$queryRaw<TaskTypeGraderDbRow[]>`
        SELECT
          task_type::text      AS task_type,
          grader_verdict::text AS grader_verdict,
          COUNT(*)::bigint     AS count
        FROM core.outcomes
        ${analyticsWhere}
        GROUP BY task_type, grader_verdict
      `,
      prisma.$queryRaw<AnalyticsCountRow[]>`
        SELECT
          COUNT(*)::bigint AS total,
          (COUNT(*) FILTER (
            WHERE ${buildReconstructedRowFilter()}
          ))::bigint       AS reconstructed_total
        FROM core.outcomes
        ${analyticsWhere}
      `,
      getRowCount(prisma, whereClause),
      hasPriorWindow && filters.days !== "all"
        ? getPriorWindow(prisma, { ...filters, days: filters.days }, scopeAgentKeys)
        : Promise.resolve(undefined),
    ]);

  const totalRow = countRows[0];
  if (totalRow === undefined) {
    throw new Error("count query returned no row");
  }
  const total = bigintToNumber(totalRow.total);
  const reconstructedTotal = bigintToNumber(totalRow.reconstructed_total);
  const excludedPoisonedCount = baseTotal - total;

  const graderBreakdown = buildGraderBreakdown(graderRows);
  const downgradeBreakdown = buildDowngradeBreakdown(downgradeRows);
  const taskTypeGraderBreakdown = buildTaskTypeGraderBreakdown(taskTypeGraderRows);

  // Build the 12-cell grid: 4 confidence values (high/medium/low/null) ×
  // 3 metric_pass values (true/false/null). Lookup observed counts; missing
  // combinations get count=0 per the API contract.
  const observed = new Map<string, number>();
  for (const row of cellRows) {
    observed.set(cellKey(row.confidence, row.metric_pass), bigintToNumber(row.count));
  }
  const cells: OutcomeCrossAnalysisCell[] = [];
  const confidenceValues: ReadonlyArray<OutcomeConfidenceLiteral | null> = [
    "high",
    "medium",
    "low",
    null,
  ];
  const metricPassValues: ReadonlyArray<boolean | null> = [true, false, null];
  for (const conf of confidenceValues) {
    for (const mp of metricPassValues) {
      cells.push({
        confidence: conf,
        metric_pass: mp,
        count: observed.get(cellKey(conf, mp)) ?? 0,
        // Polar mismatch per outcome-record.md:
        //   high + metric_pass=false  → overconfidence
        //   low  + metric_pass=true   → underconfidence
        is_polar_mismatch: (conf === "high" && mp === false) || (conf === "low" && mp === true),
      });
    }
  }

  const byResult = toByResult(byResultRows);
  const byAgentTop10: OutcomeCrossAnalysisByAgent[] = byAgentRows.map((row) => ({
    agent: row.agent,
    count: bigintToNumber(row.count),
    reconstructed_count: bigintToNumber(row.reconstructed_count),
    writer_open_count: bigintToNumber(row.writer_open_count),
  }));
  // Defensive enum filter — drop rows with a drifted result value (mirrors by_result).
  const byAgentResult: OutcomeCrossAnalysisByAgentResult[] = byAgentResultRows.flatMap((row) => {
    if (!ALLOWED_RESULTS.has(row.result as OutcomeResultLiteral)) return [];
    return [
      {
        agent: row.agent,
        result: row.result as OutcomeResultLiteral,
        count: bigintToNumber(row.count),
        reconstructed_count: bigintToNumber(row.reconstructed_count),
      },
    ];
  });

  return {
    total,
    reconstructedTotal,
    excludedPoisonedCount,
    cells,
    byResult,
    byAgentTop10,
    byAgentResult,
    graderBreakdown,
    downgradeBreakdown,
    taskTypeGraderBreakdown,
    priorWindow,
  };
}

function findByResultRows(prisma: PrismaClient, where: Prisma.Sql): Promise<ByResultDbRow[]> {
  return prisma.$queryRaw<ByResultDbRow[]>`
    SELECT
      result::text     AS result,
      COUNT(*)::bigint AS count,
      (COUNT(*) FILTER (
        WHERE ${buildReconstructedRowFilter()}
      ))::bigint       AS reconstructed_count,
      (COUNT(*) FILTER (
        WHERE closed_at IS NOT NULL
      ))::bigint       AS closed_count,
      -- COALESCE: the discriminator is NULL (not FALSE) when both provenance
      -- columns are NULL, and NOT NULL would silently drop a legacy writer row.
      (COUNT(*) FILTER (
        WHERE NOT COALESCE(${buildReconstructedRowFilter()}, FALSE)
          AND closed_at IS NULL
      ))::bigint       AS writer_open_count
    FROM core.outcomes
    ${where}
    GROUP BY result
    ORDER BY count DESC, result ASC
  `;
}

// Defensive enum filter — drop rows with unrecognized result values.
function toByResult(rows: readonly ByResultDbRow[]): OutcomeCrossAnalysisByResult[] {
  return rows.flatMap((row) => {
    if (!ALLOWED_RESULTS.has(row.result as OutcomeResultLiteral)) return [];
    return [
      {
        result: row.result as OutcomeResultLiteral,
        count: bigintToNumber(row.count),
        reconstructed_count: bigintToNumber(row.reconstructed_count),
        closed_count: bigintToNumber(row.closed_count),
        writer_open_count: bigintToNumber(row.writer_open_count),
      },
    ];
  });
}

/**
 * Per-result counts for the `days` window just before the current one, under the
 * current window's filters, poisoned exclusion and agent scope.
 * Totals derive from by_result — result is a DB enum, so the enum filter drops nothing.
 */
async function getPriorWindow(
  prisma: PrismaClient,
  filters: ParsedFilters & { days: number },
  scopeAgentKeys: string[] | undefined,
): Promise<OutcomeCrossAnalysisPriorWindow> {
  const priorWhere = buildWhereClause(filters, { excludePoisoned: true, scopeAgentKeys, isPriorWindow: true });
  const baseWhere = buildWhereClause(filters, { scopeAgentKeys, isPriorWindow: true });
  const [byResultRows, baseTotal] = await Promise.all([
    findByResultRows(prisma, priorWhere),
    getRowCount(prisma, baseWhere),
  ]);
  const byResult = toByResult(byResultRows);
  const total = byResult.reduce((sum, row) => sum + row.count, 0);
  return {
    ...getPriorPeriod(filters.days),
    total,
    reconstructed_total: byResult.reduce((sum, row) => sum + row.reconstructed_count, 0),
    excluded_poisoned_count: baseTotal - total,
    by_result: byResult,
  };
}

// Pivot the (grader_verdict, count) groups into the artifact-vs-quality
// breakdown. Invariant: legacy un-graded rows (NULL grader_verdict, and any
// unrecognized drifted value) accumulate into `not_measured` ONLY — they are
// excluded from `graded_total` and therefore from every ratio denominator, so
// the ~2424 legacy rows cannot contaminate the pass/fail ratios. Rates are null
// when graded_total is 0 (a rate over zero graded rows is undefined, not 0).
function buildGraderBreakdown(rows: GraderVerdictDbRow[]): OutcomeGraderBreakdown {
  let verifiedPass = 0;
  let unverified = 0;
  let verifiedFail = 0;
  let notMeasured = 0;

  for (const row of rows) {
    const count = bigintToNumber(row.count);
    const verdict = normalizeGraderVerdict(row.grader_verdict);
    switch (verdict) {
      case "verified_pass":
        verifiedPass += count;
        break;
      case "unverified":
        unverified += count;
        break;
      case "verified_fail":
        verifiedFail += count;
        break;
      case null:
        // NULL or drifted → not measured; never folded into a fail bucket.
        notMeasured += count;
        break;
    }
  }

  const gradedTotal = verifiedPass + unverified + verifiedFail;
  return {
    verified_pass: verifiedPass,
    unverified,
    verified_fail: verifiedFail,
    not_measured: notMeasured,
    graded_total: gradedTotal,
    verified_pass_rate: ratioOrNull(verifiedPass, gradedTotal),
    unverified_rate: ratioOrNull(unverified, gradedTotal),
    verified_fail_rate: ratioOrNull(verifiedFail, gradedTotal),
  };
}

// Pivot the (downgrade_origin, count) groups into the fixed 4-slot breakdown.
// NULL and any unrecognized drifted value accumulate into `not_recorded` (legacy
// rows predate the column) — never a disagreement bucket, mirroring the NULL
// discipline of buildGraderBreakdown.
function buildDowngradeBreakdown(rows: DowngradeOriginDbRow[]): OutcomeDowngradeBreakdown {
  let writerTrueDowngraded = 0;
  let writerFalse = 0;
  let synthesized = 0;
  let notRecorded = 0;

  for (const row of rows) {
    const count = bigintToNumber(row.count);
    switch (normalizeDowngradeOrigin(row.downgrade_origin)) {
      case "writer_true_downgraded":
        writerTrueDowngraded += count;
        break;
      case "writer_false":
        writerFalse += count;
        break;
      case "synthesized":
        synthesized += count;
        break;
      case null:
        notRecorded += count;
        break;
    }
  }

  return {
    writer_true_downgraded: writerTrueDowngraded,
    writer_false: writerFalse,
    synthesized,
    not_recorded: notRecorded,
  };
}

// The 4 non-code task_types whose grader explicitly skips to `unverified` (no
// test artifact expected — SoT: rules/core-outcome-record.md grader_verdict).
// Server-emitted flag so the FE never hardcodes the set.
const BY_DESIGN_UNVERIFIED_TASK_TYPES: ReadonlySet<OutcomeTaskType> = new Set<OutcomeTaskType>([
  "review",
  "diagnosis",
  "doc",
  "cleanup",
]);

// Pivot the (task_type, grader_verdict, count) groups into the fixed 9-row
// crosstab (TASK_TYPES order; absent types stay zero-filled). NULL/drifted
// verdicts accumulate into `not_measured` (buildGraderBreakdown contract);
// rows with a drifted task_type are dropped (mirrors the search guard).
function buildTaskTypeGraderBreakdown(rows: TaskTypeGraderDbRow[]): OutcomeTaskTypeGraderRow[] {
  const out: OutcomeTaskTypeGraderRow[] = TASK_TYPES.map((taskType) => ({
    task_type: taskType,
    verified_pass: 0,
    unverified: 0,
    verified_fail: 0,
    not_measured: 0,
    total: 0,
    by_design_unverified: BY_DESIGN_UNVERIFIED_TASK_TYPES.has(taskType),
  }));
  const byType = new Map<string, OutcomeTaskTypeGraderRow>(out.map((row) => [row.task_type, row]));

  for (const row of rows) {
    const entry = byType.get(row.task_type);
    if (entry === undefined) continue;
    const count = bigintToNumber(row.count);
    switch (normalizeGraderVerdict(row.grader_verdict)) {
      case "verified_pass":
        entry.verified_pass += count;
        break;
      case "unverified":
        entry.unverified += count;
        break;
      case "verified_fail":
        entry.verified_fail += count;
        break;
      case null:
        entry.not_measured += count;
        break;
    }
    entry.total += count;
  }
  return out;
}

function cellKey(confidence: string | null, metric_pass: boolean | null): string {
  // Stable composite key for the cross-tab Map lookup. Use distinct tokens for
  // null vs. boolean values so they cannot collide ('true' vs the string 'true').
  const conf = confidence === null ? "_null_" : confidence;
  const mp = metric_pass === null ? "_null_" : metric_pass ? "true" : "false";
  return `${conf}|${mp}`;
}
