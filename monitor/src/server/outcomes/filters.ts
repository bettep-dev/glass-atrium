// The filter set /search and /cross-analysis share: its parsed shape, the WHERE
// builder, the matching-row count and the prior-window bounds. Every user value
// crosses the parameter-binding boundary (Prisma.sql — no string concatenation).
// Query-string parsing stays in routes/outcomes.ts.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFragment } from "../agents/registry.js";
import { bigintToNumber } from "../db-values.js";
import { buildDayWindow, buildWindowFilter, computeBucketTzToday, shiftIsoDay } from "../timezone.js";
import type { OutcomeConfidenceLiteral, OutcomeResultLiteral, OutcomesWindowDays, OutcomeTaskType } from "../types/outcomes.js";
import { ATTENTION_RESULTS, CLOSABLE_RESULT } from "./literals.js";

// Parsed filter set shared by /search and /cross-analysis. metric_pass is a
// 3-state value: undefined = no filter, null = IS NULL filter, boolean = equality.
export interface ParsedFilters {
  days: OutcomesWindowDays;
  agent: string | null;
  task_type: OutcomeTaskType | null;
  result: OutcomeResultLiteral | null;
  // Tri-state, mirroring metric_pass: a literal = equality filter, `null` =
  // explicit IS-NULL filter (confidence=null in the wire format), `undefined` =
  // no filter. buildWhereClause reads it idempotently — no side-channel state.
  confidence: OutcomeConfidenceLiteral | null | undefined;
  metric_pass: boolean | null | undefined;
  review_flag: boolean | null;
  q: string | null;
  // Exact-match filter on attribution_source; null = no filter. /search-only —
  // /cross-analysis never supplies the key, so it stays null there (behavior
  // unchanged for that endpoint).
  attribution_source: string | null;
  // Exact-match filter on cid; null = no filter. /search-only — /cross-analysis
  // never supplies the key, so it stays null there (behavior unchanged).
  cid: string | null;
  // Attention filter; false = no filter. /search-only — /cross-analysis never
  // supplies the key, so it stays false there (behavior unchanged).
  needs_attention: boolean;
}

export function buildWhereClause(
  filters: ParsedFilters,
  options?: { excludePoisoned?: boolean; scopeAgentKeys?: string[]; isPriorWindow?: boolean },
): Prisma.Sql {
  const fragments: Prisma.Sql[] = [];

  // Analytics aggregates exclude poisoned-window rows (matches the
  // improvement-side buildOutcomeWhere contract); /search keeps them visible
  // (row badge + filter chip live on the FE).
  if (options?.excludePoisoned === true) {
    fragments.push(Prisma.sql`poisoned_window = FALSE`);
  }

  // Day window — the bucket-tz today and the days-1 before it, as Cost and Agents count it; none when 'all'.
  // The prior window is the same span ending the day before the current one starts → no gap, no overlap.
  if (filters.days !== "all") {
    const today = computeBucketTzToday(new Date());
    const windowToday = options?.isPriorWindow === true ? shiftIsoDay(today, -filters.days) : today;
    fragments.push(buildWindowFilter(Prisma.sql`record_ts`, buildDayWindow(windowToday, filters.days)));
  }

  if (filters.agent !== null) {
    fragments.push(Prisma.sql`agent = ${filters.agent}`);
  }

  if (filters.task_type !== null) {
    // Allowlist-validated; safe to cast in SQL via column::text comparison.
    fragments.push(Prisma.sql`task_type::text = ${filters.task_type}`);
  }

  if (filters.result !== null) {
    fragments.push(Prisma.sql`result::text = ${filters.result}`);
  }

  // confidence: undefined = no filter; null = IS-NULL filter; literal = equality.
  // Read-only — safe to call N times on the same ParsedFilters (count + data
  // queries share one object on /cross-analysis).
  if (filters.confidence === null) {
    fragments.push(Prisma.sql`confidence IS NULL`);
  } else if (filters.confidence !== undefined) {
    fragments.push(Prisma.sql`confidence::text = ${filters.confidence}`);
  }

  // metric_pass: undefined = no filter; null = IS-NULL filter; bool = equality.
  if (filters.metric_pass === null) {
    fragments.push(Prisma.sql`metric_pass IS NULL`);
  } else if (filters.metric_pass !== undefined) {
    fragments.push(Prisma.sql`metric_pass = ${filters.metric_pass}`);
  }

  if (filters.review_flag !== null) {
    fragments.push(Prisma.sql`review_flag = ${filters.review_flag}`);
  }

  // Keyword search: case-insensitive ILIKE across summary, lesson, and
  // concerns array (via unnest). Parameter binding via ${pattern} — no string
  // concatenation reaches SQL.
  if (filters.q !== null) {
    const pattern = `%${escapeLikePattern(filters.q)}%`;
    fragments.push(
      Prisma.sql`(summary ILIKE ${pattern} OR lesson ILIKE ${pattern} OR EXISTS (SELECT 1 FROM unnest(concerns) c WHERE c ILIKE ${pattern}))`,
    );
  }

  // Exact-match attribution_source equality — parameter-bound (no cast: column
  // is text). null = no filter (the /cross-analysis path always lands here).
  if (filters.attribution_source !== null) {
    fragments.push(Prisma.sql`attribution_source = ${filters.attribution_source}`);
  }

  // Exact-match cid equality — parameter-bound (no cast: column is text).
  // null = no filter (the /cross-analysis path always lands here).
  if (filters.cid !== null) {
    fragments.push(Prisma.sql`cid = ${filters.cid}`);
  }

  // Attention population — flagged for review, broken, or an unclosed caveat. A
  // closed caveat row is out: it no longer asks for an action. false = no filter
  // (the /cross-analysis path always lands here).
  if (filters.needs_attention) {
    const attentionResults = Prisma.join(
      ATTENTION_RESULTS.map((literal) => Prisma.sql`${literal}`),
      ", ",
    );
    fragments.push(
      Prisma.sql`(review_flag = TRUE OR result::text IN (${attentionResults}) OR (result::text = ${CLOSABLE_RESULT} AND closed_at IS NULL))`,
    );
  }

  // T7 (O2) — caller-opt-in registry gate. Fires ONLY when a caller supplies a
  // non-empty scopeAgentKeys (handleSearch does, UNLESS include_all); the two
  // cross-analysis callers omit it → this builder stays behavior-unchanged for
  // cross-analysis. BARE fragment (no leading AND) because it joins into the
  // fragments array via the Prisma.join separator below. Empty keys → skip
  // (fail-open; never push an empty fragment / never emit IN ()).
  if (options?.scopeAgentKeys !== undefined && options.scopeAgentKeys.length > 0) {
    fragments.push(buildAgentMembershipFragment(options.scopeAgentKeys));
  }

  if (fragments.length === 0) {
    return Prisma.empty;
  }
  // Prisma.join wraps each fragment with the separator; prefix WHERE so the
  // outer template doesn't need a sentinel `WHERE 1=1`.
  return Prisma.join(fragments, " AND ", "WHERE ");
}

// Escape ILIKE wildcards in user input so a literal `%` in the query does NOT
// match arbitrary content. PG default escape char is backslash; we double the
// percent/underscore/backslash chars themselves.
function escapeLikePattern(input: string): string {
  return input.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

interface CountRow {
  total: bigint;
}

export async function getRowCount(prisma: PrismaClient, where: Prisma.Sql): Promise<number> {
  const [row] = await prisma.$queryRaw<CountRow[]>`
    SELECT COUNT(*)::bigint AS total
    FROM core.outcomes
    ${where}
  `;
  if (row === undefined) {
    throw new Error("count query returned no row");
  }
  return bigintToNumber(row.total);
}

export interface PeriodBounds {
  period_start: string;
  period_end: string;
}

// YYYY-MM-DD bounds of the prior window in bucket-tz days: start inclusive, end exclusive (= the current window's first day).
export function getPriorPeriod(days: number): PeriodBounds {
  const today = computeBucketTzToday(new Date());
  return { period_start: shiftIsoDay(today, -(days * 2 - 1)), period_end: shiftIsoDay(today, -(days - 1)) };
}
