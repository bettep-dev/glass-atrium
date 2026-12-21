// Closed literal sets of core.outcomes columns that more than one outcomes
// surface reads, and the normalizers that coerce a ::text-cast column value to
// them.

import { Prisma } from "../../generated/prisma/client.js";
import { TASK_TYPES } from "../task-types.js";
import type {
  OutcomeConfidenceLiteral,
  OutcomeDowngradeOrigin,
  OutcomeGraderVerdict,
  OutcomeResultLiteral,
  OutcomeTaskType,
} from "../types/outcomes.js";

export const ALLOWED_RESULTS: ReadonlySet<OutcomeResultLiteral> = new Set<OutcomeResultLiteral>([
  "done",
  "done_with_concerns",
  "blocked",
  "needs_context",
  "fail",
]);

// 9-type canonical set — shared TASK_TYPES SoT (task-types.ts · mirrors rules/core-outcome-record.md). The 4 non-code types (review/diagnosis/doc/cleanup) MUST be members: a row whose type is not one is dropped by loadSearch (search.ts), makes loadDetail (detail.ts) throw, and is left out of the per-type breakdown by buildTaskTypeGraderBreakdown (cross-analysis.ts).
export const ALLOWED_TASK_TYPES: ReadonlySet<OutcomeTaskType> = new Set<OutcomeTaskType>(TASK_TYPES);

export const ALLOWED_CONFIDENCES: ReadonlySet<OutcomeConfidenceLiteral> =
  new Set<OutcomeConfidenceLiteral>(["high", "medium", "low"]);

// the only result with a close marker defined — because it is the bucket that means open items.
export const CLOSABLE_RESULT: OutcomeResultLiteral = "done_with_concerns";

// The two result cohorts every success / failure count reads. needs_context is in
// neither: a context shortage is the caller's, not a result the agent reached or broke.
export const SUCCESS_RESULTS: readonly OutcomeResultLiteral[] = ["done", "done_with_concerns"];
export const FAILURE_RESULTS: readonly OutcomeResultLiteral[] = ["blocked", "fail"];
// Both cohorts together — the denominator of a success rate.
export const DECIDED_RESULTS: readonly OutcomeResultLiteral[] = [...SUCCESS_RESULTS, ...FAILURE_RESULTS];

// The quoted SQL list of a result set, for `result IN (…)`. Written into the statement text
// rather than bound: the members are this module's own constants (each checked to be a bare
// enum word), and a literal list reads to the planner exactly as a hand-written one does.
function buildResultSqlList(results: readonly OutcomeResultLiteral[]): Prisma.Sql {
  for (const result of results) {
    if (!/^[a-z_]+$/.test(result)) throw new Error(`not a bare result literal: ${result}`);
  }
  return Prisma.raw(results.map((result) => `'${result}'`).join(", "));
}

export const SUCCESS_RESULTS_SQL: Prisma.Sql = buildResultSqlList(SUCCESS_RESULTS);
export const FAILURE_RESULTS_SQL: Prisma.Sql = buildResultSqlList(FAILURE_RESULTS);
export const DECIDED_RESULTS_SQL: Prisma.Sql = buildResultSqlList(DECIDED_RESULTS);

// Results that ask for an operator action on sight — the breakage half of the
// attention population, which is the failure cohort. The caveat half is CLOSABLE_RESULT
// while it stays unclosed, and the flag half is review_flag; buildWhereClause ORs the three.
export const ATTENTION_RESULTS: readonly OutcomeResultLiteral[] = FAILURE_RESULTS;

// grader_verdict / downgrade_origin normalization

const ALLOWED_GRADER_VERDICTS: ReadonlySet<OutcomeGraderVerdict> =
  new Set<OutcomeGraderVerdict>(["verified_pass", "unverified", "verified_fail"]);

const ALLOWED_DOWNGRADE_ORIGINS: ReadonlySet<OutcomeDowngradeOrigin> =
  new Set<OutcomeDowngradeOrigin>(["writer_true_downgraded", "writer_false", "synthesized"]);

// Coerce a ::text-cast enum value to the narrow literal, mapping NULL and any
// unrecognized value to null (advisory field — a drifted value degrades to "not
// graded" rather than dropping the whole row, unlike the task_type guard).
export function normalizeGraderVerdict(value: string | null): OutcomeGraderVerdict | null {
  if (value === null) return null;
  return ALLOWED_GRADER_VERDICTS.has(value as OutcomeGraderVerdict)
    ? (value as OutcomeGraderVerdict)
    : null;
}

export function normalizeDowngradeOrigin(value: string | null): OutcomeDowngradeOrigin | null {
  if (value === null) return null;
  return ALLOWED_DOWNGRADE_ORIGINS.has(value as OutcomeDowngradeOrigin)
    ? (value as OutcomeDowngradeOrigin)
    : null;
}
