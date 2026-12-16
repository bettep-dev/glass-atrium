// Outcome aggregate of the improvement main view: one GROUPING SETS scan folded
// into the total, per-task-type, per-result, review-flag, CTM and EPM counts.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import { TASK_TYPES } from "../task-types.js";

// Always-present zero-init keys so the FE renders stable skeletons. task_type
// keys come from the shared 9-type TASK_TYPES SoT (task-types.ts) — a local
// subset would zero-init only part of the by_metric surface.
const RESULT_KEYS = ["done", "done_with_concerns", "blocked", "needs_context", "fail"] as const;

interface MetricCountDbRow {
  metric_type: string;
  count: bigint;
}

interface ResultCountDbRow {
  result: string;
  count: bigint;
}

// One row of the collapsed outcome aggregate (GROUPING SETS over the identical
// outcomeWhere window). A single scan yields three granularities in one row set:
//   - grand-total set ()        → grp_metric=1 AND grp_result=1; carries the four
//                                 scalar buckets (total/review_flag/ctm/epm) which
//                                 are valid ONLY on this row.
//   - per-task_type set (task)  → grp_metric=0; metric_type is the group key.
//   - per-result set (result)   → grp_result=0; result is the group key.
// grp_metric/grp_result are GROUPING(col) flags (1 = column folded out of this
// grouping set, 0 = column is the active group key). The conditional FILTER
// columns are computed on every set row but read only from the grand-total row.
interface OutcomeAggDbRow {
  grp_metric: number;
  grp_result: number;
  metric_type: string | null;
  result: string | null;
  total: bigint;
  review_flag_count: bigint;
  ctm_count: bigint;
  epm_count: bigint;
}

// outcome_summary buckets — collapsed into ONE scan over the identical
// outcomeWhere window. GROUP BY GROUPING SETS yields three granularities in
// a single row set: grand total (the () set, carrying the scalar
// total/review_flag/ctm/epm FILTER counts), per-task_type (by_metric), and
// per-result (by_result). The four conditional FILTER columns are evaluated
// on every set row but read only from the grand-total row (foldOutcomeAgg),
// so each bucket is reassembled byte-identically to the former 6 separate
// COUNT/GROUP BY queries. Index: outcomes_ts_idx covers the window predicate.
export function fetchOutcomeAggRows(
  prisma: PrismaClient,
  outcomeWhere: Prisma.Sql,
): Promise<OutcomeAggDbRow[]> {
  return prisma.$queryRaw<OutcomeAggDbRow[]>`
    SELECT
      GROUPING(task_type)::int AS grp_metric,
      GROUPING(result)::int AS grp_result,
      task_type::text AS metric_type,
      result::text AS result,
      COUNT(*)::bigint AS total,
      COUNT(*) FILTER (WHERE review_flag = TRUE)::bigint AS review_flag_count,
      COUNT(*) FILTER (
        WHERE confidence = 'high'::core."Confidence"
          AND metric_pass = TRUE
          AND result = 'done'::core."OutcomeResult"
      )::bigint AS ctm_count,
      COUNT(*) FILTER (
        WHERE revision_count >= 2 OR result = 'fail'::core."OutcomeResult"
      )::bigint AS epm_count
    FROM core.outcomes
    ${outcomeWhere}
    GROUP BY GROUPING SETS ((), (task_type), (result))
  `;
}

function foldMetricCounts(rows: MetricCountDbRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of TASK_TYPES) {
    out[key] = 0;
  }
  for (const row of rows) {
    out[row.metric_type] = bigintToNumber(row.count);
  }
  return out;
}

function foldResultCounts(rows: ResultCountDbRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of RESULT_KEYS) {
    out[key] = 0;
  }
  for (const row of rows) {
    out[row.result] = bigintToNumber(row.count);
  }
  return out;
}

interface FoldedOutcomeAgg {
  totalRecords: number;
  byMetric: Record<string, number>;
  byResult: Record<string, number>;
  reviewFlagCount: number;
  ctmCount: number;
  epmCount: number;
}

// Demultiplexes the single GROUPING SETS scan back into the six former buckets.
// Each row carries a GROUPING() flag pair identifying its grouping set:
//   grp_metric=1 & grp_result=1 → grand-total () row: the only row whose scalar
//     FILTER columns (total/review_flag/ctm/epm) are meaningful.
//   grp_metric=0                → per-task_type row → feeds foldMetricCounts.
//   grp_result=0                → per-result row    → feeds foldResultCounts.
// foldMetricCounts/foldResultCounts are reused verbatim so the zero-init skeleton
// + overwrite semantics stay byte-identical to the pre-collapse response. An empty
// PG result (the GROUPING SETS () set always returns ≥1 row, but the defensive
// `undefined` path mirrors the former rows[0] guards) folds to all-zero buckets.
export function foldOutcomeAgg(rows: OutcomeAggDbRow[]): FoldedOutcomeAgg {
  const metricRows: MetricCountDbRow[] = [];
  const resultRows: ResultCountDbRow[] = [];
  let grandTotal: OutcomeAggDbRow | undefined;

  for (const row of rows) {
    if (row.grp_metric === 1 && row.grp_result === 1) {
      grandTotal = row;
    } else if (row.grp_metric === 0 && row.metric_type !== null) {
      metricRows.push({ metric_type: row.metric_type, count: row.total });
    } else if (row.grp_result === 0 && row.result !== null) {
      resultRows.push({ result: row.result, count: row.total });
    }
  }

  return {
    totalRecords: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.total),
    byMetric: foldMetricCounts(metricRows),
    byResult: foldResultCounts(resultRows),
    reviewFlagCount: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.review_flag_count),
    ctmCount: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.ctm_count),
    epmCount: grandTotal === undefined ? 0 : bigintToNumber(grandTotal.epm_count),
  };
}
