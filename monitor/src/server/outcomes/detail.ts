// GET /api/outcomes/:id — the single-row query, its row shape and the mapping to
// the response. No request parsing and no HTTP status here — routes/outcomes.ts
// owns both.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type {
  OutcomeConfidenceLiteral,
  OutcomeDetailResponse,
  OutcomeResultLiteral,
  OutcomeTaskType,
} from "../types/outcomes.js";
import {
  ALLOWED_CONFIDENCES,
  ALLOWED_RESULTS,
  ALLOWED_TASK_TYPES,
  normalizeDowngradeOrigin,
  normalizeGraderVerdict,
} from "./literals.js";

interface OutcomeDetailDbRow {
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
  metric_type: string | null;
  revision_count: number;
  evaluative_signal: number | null;
  directive_hint: string | null;
  lesson: string | null;
  concerns: string[];
  files_modified: string[];
  correlation_id: string | null;
  cid: string | null;
  summary: string;
  review_flag: boolean;
  // TEXT[] NOT NULL DEFAULT '{}' — legacy rows read as the empty array, never null.
  review_flag_reasons: string[];
  // Raw qa_score text (shape cov=N,ins=N,instr=N,clar=N); NULL for non-QA rows.
  qa_score: string | null;
  body_md: string | null;
  // NULL = open row (legacy included).
  closed_at: Date | null;
  inserted_at: Date;
}

// The full row for one outcome, mapped to the response shape. `undefined` when no
// row has the id.
export async function loadDetail(prisma: PrismaClient, idNumeric: number): Promise<OutcomeDetailResponse | undefined> {
  // BigInt because core.outcomes.id is bigint (the Prisma model column type);
  // ids above Number.MAX_SAFE_INTEGER are already rejected by parseIdParam.
  const idBigint = BigInt(idNumeric);

  const rows = await prisma.$queryRaw<OutcomeDetailDbRow[]>`
    SELECT
      id,
      record_ts,
      agent,
      task_type::text       AS task_type,
      result::text          AS result,
      confidence::text      AS confidence,
      metric_pass,
      grader_verdict::text  AS grader_verdict,
      downgrade_origin::text AS downgrade_origin,
      metric_type,
      revision_count,
      evaluative_signal,
      directive_hint,
      lesson,
      concerns,
      files_modified,
      correlation_id,
      cid,
      summary,
      review_flag,
      review_flag_reasons,
      qa_score,
      body_md,
      closed_at,
      inserted_at
    FROM core.outcomes
    WHERE id = ${idBigint}
    LIMIT 1
  `;

  const row = rows[0];
  if (row === undefined) {
    return undefined;
  }

  // Throw on unrecognized enum text (defensive; search.ts → loadSearch drops such a row instead).
  if (
    !ALLOWED_TASK_TYPES.has(row.task_type as OutcomeTaskType) ||
    !ALLOWED_RESULTS.has(row.result as OutcomeResultLiteral) ||
    (row.confidence !== null &&
      !ALLOWED_CONFIDENCES.has(row.confidence as OutcomeConfidenceLiteral))
  ) {
    throw new Error(`outcome ${idNumeric} has unrecognized enum value`);
  }

  const confidence = row.confidence;
  return {
    id: bigintToNumber(row.id),
    record_ts: row.record_ts.toISOString(),
    agent: row.agent,
    task_type: row.task_type as OutcomeTaskType,
    result: row.result as OutcomeResultLiteral,
    confidence: confidence === null ? null : (confidence as OutcomeConfidenceLiteral),
    metric_pass: row.metric_pass,
    grader_verdict: normalizeGraderVerdict(row.grader_verdict),
    downgrade_origin: normalizeDowngradeOrigin(row.downgrade_origin),
    metric_type: row.metric_type,
    revision_count: row.revision_count,
    evaluative_signal: row.evaluative_signal,
    directive_hint: row.directive_hint,
    lesson: row.lesson,
    summary: row.summary,
    concerns: row.concerns,
    files_modified: row.files_modified,
    correlation_id: row.correlation_id,
    cid: row.cid,
    review_flag: row.review_flag,
    review_flag_reasons: row.review_flag_reasons,
    qa_score: row.qa_score,
    body_md: row.body_md,
    closed_at: row.closed_at === null ? null : row.closed_at.toISOString(),
    inserted_at: row.inserted_at.toISOString(),
  };
}
