// /search for the Outcome explorer: the paginated row query with its total and
// optional prior-window count, the row shape and the mapping to the response
// rows. No request parsing and no HTTP status here — routes/outcomes.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type {
  OutcomeConfidenceLiteral,
  OutcomeResultLiteral,
  OutcomeSearchPriorWindow,
  OutcomeSearchRow,
  OutcomeSortToken,
  OutcomeTaskType,
} from "../types/outcomes.js";
import { buildWhereClause, getPriorPeriod, getRowCount, type ParsedFilters } from "./filters.js";
import {
  ALLOWED_CONFIDENCES,
  ALLOWED_RESULTS,
  ALLOWED_TASK_TYPES,
  normalizeDowngradeOrigin,
  normalizeGraderVerdict,
} from "./literals.js";

const LESSON_TRUNCATE_LENGTH = 200;
const CONCERNS_PREVIEW_LIMIT = 5;
const FILES_PREVIEW_LIMIT = 5;

interface OutcomeSearchDbRow {
  id: bigint;
  record_ts: Date;
  agent: string;
  task_type: string;
  result: string;
  confidence: string | null;
  metric_pass: boolean | null;
  // ::text-cast enum columns — null for legacy un-graded rows.
  grader_verdict: string | null;
  downgrade_origin: string | null;
  revision_count: number;
  review_flag: boolean;
  // TEXT[] NOT NULL DEFAULT '{}' — legacy rows read as the empty array, never null.
  review_flag_reasons: string[];
  summary: string;
  lesson: string | null;
  concerns: string[];
  files_modified: string[];
  cid: string | null;
  has_body_md: boolean;
  poisoned_window: boolean;
  // Raw attribution_source, selected verbatim (no ::text cast — column is text).
  attribution_source: string | null;
  // Raw qa_score text (shape cov=N,ins=N,instr=N,clar=N); NULL for non-QA rows.
  qa_score: string | null;
  // NULL = open row (legacy included).
  closed_at: Date | null;
}

export function getSortFragment(sort: OutcomeSortToken): Prisma.Sql {
  // Each branch hard-codes the validated literal — no user input reaches the
  // raw fragment. The id tiebreaker ensures pagination stability when the
  // primary sort key has duplicates.
  switch (sort) {
    case "record_ts:desc":
      return Prisma.raw("ORDER BY record_ts DESC, id DESC");
    case "record_ts:asc":
      return Prisma.raw("ORDER BY record_ts ASC, id ASC");
    case "revision_count:desc":
      return Prisma.raw("ORDER BY revision_count DESC, record_ts DESC, id DESC");
  }
}

export interface SearchQuery {
  filters: ParsedFilters;
  whereClause: Prisma.Sql;
  sortFragment: Prisma.Sql;
  limit: number;
  offset: number;
  hasPriorWindow: boolean;
  scopeAgentKeys: string[] | undefined;
}

export interface SearchResult {
  rows: OutcomeSearchRow[];
  total: number;
  priorWindow: OutcomeSearchPriorWindow | undefined;
}

export async function loadSearch(
  prisma: PrismaClient,
  { filters, whereClause, sortFragment, limit, offset, hasPriorWindow, scopeAgentKeys }: SearchQuery,
): Promise<SearchResult> {
  // Parallel queries: paginated rows + total count for pagination disclosure (+ opt-in prior-window count).
  const [rows, total, priorWindow] = await Promise.all([
    prisma.$queryRaw<OutcomeSearchDbRow[]>`
      SELECT
        id,
        record_ts,
        agent,
        task_type::text                AS task_type,
        result::text                   AS result,
        confidence::text               AS confidence,
        metric_pass,
        grader_verdict::text           AS grader_verdict,
        downgrade_origin::text         AS downgrade_origin,
        revision_count,
        review_flag,
        review_flag_reasons,
        summary,
        lesson,
        concerns,
        files_modified,
        cid,
        (body_md IS NOT NULL)          AS has_body_md,
        poisoned_window,
        attribution_source,
        qa_score,
        closed_at
      FROM core.outcomes
      ${whereClause}
      ${sortFragment}
      LIMIT ${limit}
      OFFSET ${offset}
    `,
    getRowCount(prisma, whereClause),
    hasPriorWindow && filters.days !== "all"
      ? getSearchPriorWindow(prisma, { ...filters, days: filters.days }, scopeAgentKeys)
      : Promise.resolve(undefined),
  ]);

  // Defensive: skip rows whose enum text drifted off the registered surface.
  // Should never happen given PG enum constraint, but a future migration could
  // add a value the FE doesn't know about.
  const mapped: OutcomeSearchRow[] = rows.flatMap((row) => {
    if (!ALLOWED_TASK_TYPES.has(row.task_type as OutcomeTaskType)) return [];
    if (!ALLOWED_RESULTS.has(row.result as OutcomeResultLiteral)) return [];
    const confidence = row.confidence;
    if (confidence !== null && !ALLOWED_CONFIDENCES.has(confidence as OutcomeConfidenceLiteral)) {
      return [];
    }
    return [
      {
        id: bigintToNumber(row.id),
        record_ts: row.record_ts.toISOString(),
        agent: row.agent,
        task_type: row.task_type as OutcomeTaskType,
        result: row.result as OutcomeResultLiteral,
        confidence: confidence === null ? null : (confidence as OutcomeConfidenceLiteral),
        metric_pass: row.metric_pass,
        grader_verdict: normalizeGraderVerdict(row.grader_verdict),
        downgrade_origin: normalizeDowngradeOrigin(row.downgrade_origin),
        revision_count: row.revision_count,
        review_flag: row.review_flag,
        review_flag_reasons: row.review_flag_reasons,
        summary: row.summary,
        lesson: truncateLesson(row.lesson),
        concerns: row.concerns.slice(0, CONCERNS_PREVIEW_LIMIT),
        files_modified: row.files_modified.slice(0, FILES_PREVIEW_LIMIT),
        cid: row.cid,
        has_body_md: row.has_body_md,
        poisoned_window: row.poisoned_window,
        attribution_source: row.attribution_source,
        qa_score: row.qa_score,
        closed_at: row.closed_at === null ? null : row.closed_at.toISOString(),
      },
    ];
  });

  return { rows: mapped, total, priorWindow };
}

/** Matching-row count for the `days` window just before the current one, under /search's own filters and scope. */
async function getSearchPriorWindow(
  prisma: PrismaClient,
  filters: ParsedFilters & { days: number },
  scopeAgentKeys: string[] | undefined,
): Promise<OutcomeSearchPriorWindow> {
  const priorWhere = buildWhereClause(filters, { scopeAgentKeys, isPriorWindow: true });
  const total = await getRowCount(prisma, priorWhere);
  return { ...getPriorPeriod(filters.days), total };
}

function truncateLesson(lesson: string | null): string | null {
  if (lesson === null) return null;
  if (lesson.length <= LESSON_TRUNCATE_LENGTH) return lesson;
  // Append ellipsis sentinel so the FE can render "show full" affordance.
  return `${lesson.slice(0, LESSON_TRUNCATE_LENGTH)}…`;
}
