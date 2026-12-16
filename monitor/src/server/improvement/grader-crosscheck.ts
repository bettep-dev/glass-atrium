// Grader write/edit cross-check state distribution of the improvement main view.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type {
  ImprovementGraderCrosscheckBucket,
  ImprovementGraderCrosscheckSummary,
} from "../types/improvement.js";

// Synthetic bucket key for outcome rows whose grader_crosscheck is NULL. Distinct
// from every recorder state token (na | verified | contradicted | withhold) so an
// unwritten row can never be read as a recorded not-applicable.
const GRADER_CROSSCHECK_UNRECORDED = "unrecorded";

// Recorder token for the withheld branch — the subset review_flag_reasons does not encode.
const GRADER_CROSSCHECK_WITHHOLD = "withhold";

// Recorder token for cross-check inapplicable.
const GRADER_CROSSCHECK_NA = "na";

// grader_crosscheck distribution row — feeds buildGraderCrosscheckSummary.
export interface GraderCrosscheckDbRow {
  state: string;
  row_count: bigint;
}

// grader_crosscheck distribution — the NAMED consumer of the grader cross-check
// state. Grouped over the same outcome window as outcome_summary; NULL folds to
// the 'unrecorded' key so a not-yet-written row is never counted as a state.
// The column is written only on rows that pass the recorder scan gate, so no
// task_type/result predicate is repeated here — the column's own NULL-ness is
// the gate. Cast to text keeps the query independent of whether the column
// lands as an enum or a plain text token.
// GROUP BY 1 (ordinal), not a repeated COALESCE: the fold token is a bind
// parameter, so a second textual copy arrives as a DISTINCT placeholder and PG
// no longer matches it to the select expression → 42803 at runtime.
export function fetchGraderCrosscheckRows(
  prisma: PrismaClient,
  outcomeWhere: Prisma.Sql,
): Promise<GraderCrosscheckDbRow[]> {
  return prisma.$queryRaw<GraderCrosscheckDbRow[]>`
    SELECT
      COALESCE(grader_crosscheck::text, ${GRADER_CROSSCHECK_UNRECORDED}) AS state,
      COUNT(*)::bigint AS row_count
    FROM core.outcomes
    ${outcomeWhere}
    GROUP BY 1
    ORDER BY 1
  `;
}

// The named consumer of the grader write/edit cross-check state: folds the grouped counts
// into the API summary and pulls out the two buckets the state exists to separate.
// Non-duplication against review_flag_reasons + what these counts cannot distinguish are
// documented once on the returned contract, ImprovementGraderCrosscheckSummary.
export function buildGraderCrosscheckSummary(
  rows: GraderCrosscheckDbRow[],
  windowDays: number,
): ImprovementGraderCrosscheckSummary {
  const buckets: ImprovementGraderCrosscheckBucket[] = rows.map((row) => ({
    state: row.state,
    row_count: bigintToNumber(row.row_count),
  }));

  let recordedTotal = 0;
  let withheldCount = 0;
  let notApplicableCount = 0;
  for (const bucket of buckets) {
    if (bucket.state === GRADER_CROSSCHECK_UNRECORDED) continue;
    recordedTotal += bucket.row_count;
    if (bucket.state === GRADER_CROSSCHECK_WITHHOLD) withheldCount = bucket.row_count;
    if (bucket.state === GRADER_CROSSCHECK_NA) notApplicableCount = bucket.row_count;
  }

  return {
    window_days: windowDays,
    buckets,
    recorded_total: recordedTotal,
    withheld_count: withheldCount,
    not_applicable_count: notApplicableCount,
  };
}
