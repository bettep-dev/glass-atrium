// Agents screen, outcomes side: the five per-agent aggregations over
// core.outcomes (success rate, revision distribution, review-flag series and
// per-agent ratio, failure patterns), each as one query plus its row mapping.
// All queries via $queryRaw template-tag (Prisma parameter binding → no
// injection). Result/task_type columns are cast ::text so IN-list literals skip
// server-side enum binding. No request parsing and no HTTP status here —
// routes/agents.ts owns both.

import type { FastifyBaseLogger } from "fastify";

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildReconstructedRowFilter } from "../attribution-sources.js";
import { TASK_TYPES } from "../task-types.js";
import { buildWindowFilter, DAY_BUCKET_TIMEZONE, type DayWindow } from "../timezone.js";
import type {
  AgentFailurePatternRow,
  AgentReviewFlagByAgentRow,
  AgentReviewFlagTimeseriesRow,
  AgentRevisionBucket,
  AgentRevisionDistributionRow,
  AgentSuccessRateRow,
  AgentTaskType,
} from "../types/agents.js";
import { bigintToNumber, decimalToNumber, formatDateOnly } from "../db-values.js";
import { buildAgentMembershipFilter, loadCanonicalAgentKeys } from "./registry.js";

// Defensive cap: 9 task_types × 90 days × ~12 agents = 9720 → 10000 absorbs a +1 agent burst.
// Saturating surfaces `truncated: true` so the FE discloses missing data, not a silent partial matrix.
// Test-visible export — the truncated-flag contract test compares a live group-count oracle to this cap.
export const SUCCESS_RATE_LIMIT = 10000;

// Hard cap for failure-patterns: top-N agents by total_breakages.
const FAILURE_PATTERNS_LIMIT = 50;

// Allowed task_type literals — gates the SQL value list at runtime against
// drift between PG enum and the FE union type. Derived from the shared 9-type
// TASK_TYPES SoT (task-types.ts): the 4 non-code types (review/diagnosis/doc/
// cleanup) MUST be members or mapSuccessRateRows silently drops those rows.
const ALLOWED_TASK_TYPES: ReadonlySet<AgentTaskType> = new Set<AgentTaskType>(TASK_TYPES);

// DB row shapes

interface SuccessRateDbRow {
  agent: string;
  task_type: string;
  event_date: Date;
  success_count: bigint;
  failure_count: bigint;
  total_count: bigint;
  // FILTER sub-count of total_count — reconstructed (harness-synthesized) rows only.
  reconstructed_count: bigint;
  success_rate: Prisma.Decimal | null;
}

// AD-11: window-level token cost + duration pulled from core.cost_events (outcomes
// carries no session join, so cost/time cannot key per-pattern — this is the coarse
// uniform reference the advisory composite folds into every row). Either field may
// be null when the window has zero cost_events / all-NULL aggregates.
interface SuccessEfficiencyContext {
  avgTokens: number | null;
  avgDurationMs: number | null;
}

interface CostEfficiencyDbRow {
  avg_tokens: Prisma.Decimal | null;
  avg_duration_ms: Prisma.Decimal | null;
}

// AD-11 composite utility (SICA precedent). Folds cost (tokens) + time (duration)
// into success_rate as a single advisory [0,1] score. ADVISORY-FIRST — additive,
// never replaces success_rate. Weights kept small so cost/time only DISCOUNT a
// high success_rate, never invert it. Identical formula + constants live in the
// track-outcome.sh advisory diag so the number reads the same on both surfaces.
const COMPOSITE_TOKEN_REF = 20000; // soft token reference — cost half-point
const COMPOSITE_DURATION_REF_MS = 120000; // soft duration reference — time half-point
const COMPOSITE_W_COST = 0.25;
const COMPOSITE_W_TIME = 0.25;

export function computeCompositeUtility(
  successRate: number | null,
  efficiency: SuccessEfficiencyContext | null,
): number | null {
  // No quality signal → no composite (mirrors metric_pass-absent → None in the hook).
  if (successRate === null) {
    return null;
  }
  // No efficiency data → degrade to pure quality (advisory-first graceful fallback).
  if (efficiency === null) {
    return successRate;
  }
  const tokens =
    efficiency.avgTokens !== null && efficiency.avgTokens > 0
      ? efficiency.avgTokens
      : 0;
  const durationMs =
    efficiency.avgDurationMs !== null && efficiency.avgDurationMs > 0
      ? efficiency.avgDurationMs
      : 0;
  const costPenalty = tokens > 0 ? tokens / (tokens + COMPOSITE_TOKEN_REF) : 0;
  const timePenalty =
    durationMs > 0 ? durationMs / (durationMs + COMPOSITE_DURATION_REF_MS) : 0;
  const composite =
    successRate *
    (1 - COMPOSITE_W_COST * costPenalty - COMPOSITE_W_TIME * timePenalty);
  return Math.max(0, Math.min(1, composite));
}

interface RevisionDistributionDbRow {
  agent: string;
  revision_bucket: string;
  occurrence_count: bigint;
}

interface ReviewFlagTimeseriesDbRow {
  event_date: Date;
  total_count: bigint;
  review_flagged_count: bigint;
  empty_metric_count: bigint;
  polar_mismatch_count: bigint;
  review_flag_ratio: Prisma.Decimal | null;
  empty_metric_ratio: Prisma.Decimal | null;
}

interface ReviewFlagByAgentDbRow {
  agent: string;
  total_count: bigint;
  review_flagged_count: bigint;
  // FILTER sub-count of review_flagged_count — flagged rows that are reconstructed
  // (harness-synthesized). writer-emitted flagged = review_flagged_count - reconstructed_count.
  reconstructed_count: bigint;
  review_flag_ratio: Prisma.Decimal | null;
}

interface FailurePatternsDbRow {
  agent: string;
  fail_count: bigint;
  blocked_count: bigint;
  total_breakages: bigint;
  // FILTER sub-count of total_breakages — reconstructed (harness-synthesized) breakages.
  reconstructed_count: bigint;
  fail_rate: Prisma.Decimal | null;
  last_breakage_at: Date;
  top_concerns: string[];
}

// success-rate: per agent × task_type × bucket-tz day. `truncated` is true when
// the query hit SUCCESS_RATE_LIMIT, so the caller can disclose missing rows.
export interface SuccessRateResult {
  rows: AgentSuccessRateRow[];
  truncated: boolean;
}

export async function loadSuccessRate(
  prisma: PrismaClient,
  dayWindow: DayWindow,
  log: FastifyBaseLogger,
): Promise<SuccessRateResult> {
  // Canonical-membership gate — show only Atrium-system agents (registry SoT).
  // Applied SQL-SIDE (not a post-query JS filter) because the query carries a
  // LIMIT + truncation flag: non-canonical rows must not consume the LIMIT
  // budget or skew `truncated`. buildAgentMembershipFilter is the shared SoT
  // for this gate and fail-opens on an empty registry (skips the predicate).
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
  );

  // Date bucket = the bucket-tz calendar day, the day the window edges name.
  // FILTER (WHERE …) avoids correlated subqueries — single index scan.
  const rows = await prisma.$queryRaw<SuccessRateDbRow[]>`
    SELECT
      agent,
      task_type::text                                                AS task_type,
      (record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)::date     AS event_date,
      COUNT(*) FILTER (
        WHERE result::text IN ('done', 'done_with_concerns')
      )::bigint                                                      AS success_count,
      COUNT(*) FILTER (
        WHERE result::text IN ('blocked', 'fail')
      )::bigint                                                      AS failure_count,
      COUNT(*)::bigint                                               AS total_count,
      COUNT(*) FILTER (
        WHERE ${buildReconstructedRowFilter()}
      )::bigint                                                      AS reconstructed_count,
      CASE
        WHEN COUNT(*) FILTER (
          WHERE result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
        ) = 0 THEN NULL
        ELSE (
          COUNT(*) FILTER (WHERE result::text IN ('done', 'done_with_concerns'))::numeric
          / NULLIF(
              COUNT(*) FILTER (WHERE result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')),
              0
            )
        )::numeric(8,6)
      END                                                            AS success_rate
    FROM core.outcomes
    WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
      ${agentMembershipFilter}
    GROUP BY agent, task_type, event_date
    ORDER BY agent ASC, task_type ASC, event_date ASC
    LIMIT ${SUCCESS_RATE_LIMIT}
  `;

  // AD-11: window token/duration averages for the advisory composite. Separate
  // scan (kind='turn' only — subagent rows would double-count the main turn) over
  // the SAME window bound. Fail-open: any error/empty aggregate → null context →
  // composite degrades to success_rate (advisory-first, never blocks the response).
  const efficiency = await loadSuccessEfficiency(prisma, dayWindow, log);
  return {
    rows: mapSuccessRateRows(rows, efficiency),
    truncated: rows.length >= SUCCESS_RATE_LIMIT,
  };
}

// Test-visible — drops rows whose task_type drifted off the registered enum
// surface (defensive — should not happen given PG enum constraint, but a future
// migration could add a value the FE doesn't know about; safer to skip than emit
// garbage). The allowlist is the shared 9-type TASK_TYPES SoT — narrowing it
// silently excludes whole task_type populations from the matrix.
export function mapSuccessRateRows(
  rows: ReadonlyArray<SuccessRateDbRow>,
  efficiency: SuccessEfficiencyContext | null = null,
): AgentSuccessRateRow[] {
  return rows.flatMap((row) => {
    if (!ALLOWED_TASK_TYPES.has(row.task_type as AgentTaskType)) {
      return [];
    }
    const successRate =
      row.success_rate === null ? null : decimalToNumber(row.success_rate);
    return [
      {
        agent: row.agent,
        task_type: row.task_type as AgentTaskType,
        event_date: formatDateOnly(row.event_date),
        success_count: bigintToNumber(row.success_count),
        failure_count: bigintToNumber(row.failure_count),
        total_count: bigintToNumber(row.total_count),
        reconstructed_count: bigintToNumber(row.reconstructed_count),
        success_rate: successRate,
        composite_utility: computeCompositeUtility(successRate, efficiency),
      },
    ];
  });
}

// AD-11: window token/duration averages feeding the advisory composite. kind='turn'
// filter keeps subagent per-file rows from double-counting the main turn's tokens.
// Fail-open — any DB error returns a null context so the composite degrades to
// success_rate rather than failing the whole success-rate route.
async function loadSuccessEfficiency(
  prisma: PrismaClient,
  dayWindow: DayWindow,
  log: FastifyBaseLogger,
): Promise<SuccessEfficiencyContext | null> {
  try {
    const rows = await prisma.$queryRaw<CostEfficiencyDbRow[]>`
      SELECT
        AVG((input_tokens + output_tokens)::numeric)::numeric(20,4) AS avg_tokens,
        AVG(duration_ms::numeric)::numeric(20,4)                    AS avg_duration_ms
      FROM core.cost_events
      WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
        AND kind = 'turn'
        AND duration_ms >= 0
    `;
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      avgTokens: row.avg_tokens === null ? null : decimalToNumber(row.avg_tokens),
      avgDurationMs:
        row.avg_duration_ms === null ? null : decimalToNumber(row.avg_duration_ms),
    };
  } catch (error) {
    // Advisory-first: the composite is optional, so a cost_events read failure must
    // NOT sink the primary success-rate response — degrade to pure-quality composite.
    // Loud-fail: surface the cause in the log rather than silently absorbing it.
    log.warn(
      { route: "/api/agents/success-rate", err: error },
      "AD-11 composite efficiency read failed — composite degraded to success_rate",
    );
    return null;
  }
}

// revision-distribution: per agent, revision_count folded into 0/1/2/3/4+ buckets.
export async function loadRevisionDistribution(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentRevisionDistributionRow[]> {
  // Canonical-membership gate (registry SoT) — this is the MASTER set driving
  // the Top-N "improve first" ranking, so it must not fold in non-registry
  // noise (orchestrator/main-session token, cron:* parents, sentinels like
  // subagent_stop_missing, one-off correlation-id strings). Shares the same
  // gate builder as the sibling per-agent endpoints; fail-opens on an empty
  // registry.
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
  );
  // CASE folds revision_count >= 4 into a single '4+' bucket per spec, leaving
  // 0/1/2/3 as exact buckets. The inner query also computes a `sort_key` numeric
  // column ('4+' → 4) so the outer ORDER BY can render buckets in numeric order
  // without referencing the raw revision_count (which isn't in the GROUP BY).
  const rows = await prisma.$queryRaw<RevisionDistributionDbRow[]>`
    SELECT agent, revision_bucket, occurrence_count
    FROM (
      SELECT
        agent,
        CASE
          WHEN revision_count >= 4 THEN '4+'
          ELSE revision_count::text
        END                                                          AS revision_bucket,
        CASE
          WHEN revision_count >= 4 THEN 4
          ELSE revision_count
        END                                                          AS sort_key,
        COUNT(*)::bigint                                             AS occurrence_count
      FROM core.outcomes
      WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
        ${agentMembershipFilter}
      GROUP BY agent, revision_bucket, sort_key
    ) buckets
    ORDER BY agent ASC, sort_key ASC
  `;

  // Defensive: only emit buckets the FE union type recognizes ('0'..'3' | '4+').
  // PG could in principle yield unexpected strings if revision_count is negative
  // (constraint absent in schema); skip those rows rather than corrupt the FE shape.
  const allowedBuckets: ReadonlySet<AgentRevisionBucket> = new Set<AgentRevisionBucket>([
    "0",
    "1",
    "2",
    "3",
    "4+",
  ]);
  const mapped: AgentRevisionDistributionRow[] = rows.flatMap((row) => {
    if (!allowedBuckets.has(row.revision_bucket as AgentRevisionBucket)) {
      return [];
    }
    return [
      {
        agent: row.agent,
        revision_bucket: row.revision_bucket as AgentRevisionBucket,
        occurrence_count: bigintToNumber(row.occurrence_count),
      },
    ];
  });
  return mapped;
}

// review-flag-timeseries: one row per bucket-tz day of the window, gap days included.
export async function loadReviewFlagTimeseries(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentReviewFlagTimeseriesRow[]> {
  // generate_series gap-fills empty days with zero counts so the FE chart shows
  // continuous coverage (mirrors the cost.ts cache-hit pattern). The empty_metric
  // FILTERs carry an `o.id IS NOT NULL` guard: a gap day's LEFT JOIN emits a phantom
  // all-NULL `o` row for which `metric_pass IS NULL` is TRUE — without the guard it
  // would inflate empty_metric_count/ratio to 1 on a zero-activity day.
  // Canonical-membership gate (registry SoT) — excludes non-registry noise
  // from the daily review-flag series. Uses the `o.agent` column ref so the
  // predicate lands INSIDE the LEFT JOIN ... ON clause below (a top-level
  // WHERE on o.agent would collapse the LEFT JOIN into an inner join and drop
  // the generate_series gap-fill days, breaking continuous chart coverage).
  // Fail-opens on an empty registry.
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
    Prisma.sql`o.agent`,
  );
  const rows = await prisma.$queryRaw<ReviewFlagTimeseriesDbRow[]>`
    SELECT
      d::date                                                        AS event_date,
      COUNT(o.id)::bigint                                            AS total_count,
      COUNT(*) FILTER (WHERE o.review_flag = true)::bigint           AS review_flagged_count,
      COUNT(*) FILTER (WHERE o.metric_pass IS NULL AND o.id IS NOT NULL)::bigint AS empty_metric_count,
      COUNT(*) FILTER (
        WHERE (o.confidence::text = 'high' AND o.metric_pass = false)
           OR (o.confidence::text = 'low'  AND o.metric_pass = true)
      )::bigint                                                      AS polar_mismatch_count,
      CASE
        WHEN COUNT(o.id) = 0 THEN NULL
        ELSE (
          COUNT(*) FILTER (WHERE o.review_flag = true)::numeric
          / NULLIF(COUNT(o.id), 0)
        )::numeric(8,6)
      END                                                            AS review_flag_ratio,
      CASE
        WHEN COUNT(o.id) = 0 THEN NULL
        ELSE (
          COUNT(*) FILTER (WHERE o.metric_pass IS NULL AND o.id IS NOT NULL)::numeric
          / NULLIF(COUNT(o.id), 0)
        )::numeric(8,6)
      END                                                            AS empty_metric_ratio
    FROM generate_series(
      ${dayWindow.firstDay},
      ${dayWindow.lastDay},
      '1 day'
    ) d
    LEFT JOIN core.outcomes o
      ON ${buildWindowFilter(Prisma.sql`o.record_ts`, { firstDay: Prisma.sql`d::date`, lastDay: Prisma.sql`d::date` })}
      ${agentMembershipFilter}
    GROUP BY d
    ORDER BY d ASC
  `;

  // Spec: ratios are `number` (not nullable) — coerce NULL (zero-row days) to 0
  // so the FE can chart without nullish handling.
  const mapped: AgentReviewFlagTimeseriesRow[] = rows.map((row) => ({
    event_date: formatDateOnly(row.event_date),
    total_count: bigintToNumber(row.total_count),
    review_flagged_count: bigintToNumber(row.review_flagged_count),
    empty_metric_count: bigintToNumber(row.empty_metric_count),
    polar_mismatch_count: bigintToNumber(row.polar_mismatch_count),
    review_flag_ratio:
      row.review_flag_ratio === null ? 0 : decimalToNumber(row.review_flag_ratio),
    empty_metric_ratio:
      row.empty_metric_ratio === null ? 0 : decimalToNumber(row.empty_metric_ratio),
  }));
  return mapped;
}

// review-flag-by-agent: per-agent review_flag ratio over the window.
export async function loadReviewFlagByAgent(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentReviewFlagByAgentRow[]> {
  // Canonical-membership gate (registry SoT) — the FE Health Index joins these
  // per-agent rows by `agent`, so non-registry noise would surface phantom
  // agents in the ranking. Shares the same gate builder; fail-opens on an
  // empty registry.
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
  );
  // GROUP BY agent over the window — same day window as
  // success-rate/failure-patterns. Denominator excludes only
  // needs_context (matches the success-rate result-set convention: keeps
  // blocked+fail, drops the not-an-evaluation needs_context rows). Both the
  // total_count denominator and the review_flagged numerator filter on the
  // same result set so the ratio is internally consistent. review_flag_ratio
  // is NULL when the filtered denominator is 0 (an agent with only
  // needs_context rows) — coerced to 0 defensively at map time.
  const rows = await prisma.$queryRaw<ReviewFlagByAgentDbRow[]>`
    SELECT
      agent,
      COUNT(*) FILTER (
        WHERE result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
      )::bigint                                                    AS total_count,
      COUNT(*) FILTER (
        WHERE review_flag = true
          AND result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
      )::bigint                                                    AS review_flagged_count,
      COUNT(*) FILTER (
        WHERE review_flag = true
          AND result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
          AND ${buildReconstructedRowFilter()}
      )::bigint                                                    AS reconstructed_count,
      CASE
        WHEN COUNT(*) FILTER (
          WHERE result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
        ) = 0 THEN NULL
        ELSE (
          COUNT(*) FILTER (
            WHERE review_flag = true
              AND result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
          )::numeric
          / NULLIF(
              COUNT(*) FILTER (
                WHERE result::text IN ('done', 'done_with_concerns', 'blocked', 'fail')
              ),
              0
            )
        )::numeric(8,6)
      END                                                          AS review_flag_ratio
    FROM core.outcomes
    WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
      ${agentMembershipFilter}
    GROUP BY agent
    ORDER BY total_count DESC, agent ASC
  `;
  return mapReviewFlagByAgentRows(rows);
}

// Test-visible — bigint→number coercion + reconstructed sub-count pass-through.
// reconstructed_count isolates the harness-synthesized portion of
// review_flagged_count, so the FE defaults the flagged headline to writer-emitted
// (review_flagged_count - reconstructed_count). Clamp keeps the derivation safe
// (0 <= reconstructed_count <= review_flagged_count) even on a malformed row.
export function mapReviewFlagByAgentRows(
  rows: ReadonlyArray<ReviewFlagByAgentDbRow>,
): AgentReviewFlagByAgentRow[] {
  return rows.map((row) => {
    const reviewFlaggedCount = bigintToNumber(row.review_flagged_count);
    const reconstructedCount = Math.min(
      bigintToNumber(row.reconstructed_count),
      reviewFlaggedCount,
    );
    return {
      agent: row.agent,
      total_count: bigintToNumber(row.total_count),
      review_flagged_count: reviewFlaggedCount,
      reconstructed_count: reconstructedCount,
      review_flag_ratio:
        row.review_flag_ratio === null ? 0 : decimalToNumber(row.review_flag_ratio),
    };
  });
}

// failure-patterns: top agents by fail+blocked count, with their top concerns.
export async function loadFailurePatterns(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<AgentFailurePatternRow[]> {
  // CTE strategy:
  //   breakages: per-agent fail/blocked aggregates — drives ORDER BY + LIMIT.
  //   agent_totals: per-agent total outcome count — denominator for fail_rate.
  //   ranked_concerns: unnest concerns from breakage rows, rank top 5 per agent.
  // array_agg ORDER BY concern_rank yields the top_concerns array in rank order.
  // The outer LEFT JOIN keeps agents whose breakage rows had empty `concerns`.
  // Canonical-membership gate (registry SoT) — applied to the breakage-ranking
  // source CTEs so non-registry noise (Claude Code built-ins, plugin/cron
  // parents, sentinels, one-off cids) can't occupy a top-N ranking slot or skew
  // the fail_rate denominator. `breakages` drives ORDER BY + LIMIT, so gating it
  // is essential; `agent_totals` (fail_rate denominator) and `ranked_concerns`
  // (top_concerns) are gated too for a consistent registry-only picture. The
  // aliased ranked_concerns read takes the o.agent column ref. Fail-opens on an
  // empty registry.
  const canonicalAgentKeys = await loadCanonicalAgentKeys();
  const agentMembershipFilter = buildAgentMembershipFilter(canonicalAgentKeys);
  const agentMembershipFilterO = buildAgentMembershipFilter(
    canonicalAgentKeys,
    Prisma.sql`o.agent`,
  );
  const rows = await prisma.$queryRaw<FailurePatternsDbRow[]>`
    WITH breakages AS (
      SELECT
        agent,
        COUNT(*) FILTER (WHERE result::text = 'fail')::bigint    AS fail_count,
        COUNT(*) FILTER (WHERE result::text = 'blocked')::bigint AS blocked_count,
        COUNT(*)::bigint                                          AS total_breakages,
        COUNT(*) FILTER (
          WHERE ${buildReconstructedRowFilter()}
        )::bigint                                                 AS reconstructed_count,
        MAX(record_ts)                                            AS last_breakage_at
      FROM core.outcomes
      WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
        AND result::text IN ('fail', 'blocked')
        ${agentMembershipFilter}
      GROUP BY agent
    ),
    agent_totals AS (
      SELECT
        agent,
        COUNT(*)::bigint AS total_outcomes
      FROM core.outcomes
      WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
        ${agentMembershipFilter}
      GROUP BY agent
    ),
    ranked_concerns AS (
      SELECT
        agent,
        concern,
        ROW_NUMBER() OVER (
          PARTITION BY agent
          ORDER BY occurrences DESC, concern ASC
        ) AS concern_rank
      FROM (
        SELECT
          o.agent,
          unnest(o.concerns) AS concern,
          COUNT(*)           AS occurrences
        FROM core.outcomes o
        WHERE ${buildWindowFilter(Prisma.sql`o.record_ts`, dayWindow)}
          AND o.result::text IN ('fail', 'blocked')
          AND o.concerns IS NOT NULL
          AND array_length(o.concerns, 1) > 0
          ${agentMembershipFilterO}
        GROUP BY o.agent, concern
      ) per_concern
    ),
    top_concerns_agg AS (
      SELECT
        agent,
        array_agg(concern ORDER BY concern_rank ASC) AS top_concerns
      FROM ranked_concerns
      WHERE concern_rank <= 5
      GROUP BY agent
    )
    SELECT
      b.agent,
      b.fail_count,
      b.blocked_count,
      b.total_breakages,
      b.reconstructed_count,
      (b.total_breakages::numeric / NULLIF(t.total_outcomes, 0))::numeric(8,6) AS fail_rate,
      b.last_breakage_at,
      COALESCE(c.top_concerns, ARRAY[]::text[]) AS top_concerns
    FROM breakages b
    JOIN agent_totals t ON t.agent = b.agent
    LEFT JOIN top_concerns_agg c ON c.agent = b.agent
    ORDER BY b.total_breakages DESC, b.agent ASC
    LIMIT ${FAILURE_PATTERNS_LIMIT}
  `;
  return mapFailurePatternRows(rows);
}

// Test-visible — bigint→number coercion + reconstructed sub-count pass-through.
// reconstructed_count isolates the harness-synthesized portion of total_breakages
// so the FE defaults the breakages headline to writer-emitted (total_breakages -
// reconstructed_count). Clamp keeps 0 <= reconstructed_count <= total_breakages.
export function mapFailurePatternRows(
  rows: ReadonlyArray<FailurePatternsDbRow>,
): AgentFailurePatternRow[] {
  return rows.map((row) => {
    const totalBreakages = bigintToNumber(row.total_breakages);
    // breakage_rate NULL only if total_outcomes was 0 — impossible here because
    // the breakages CTE proves at least one outcome exists for the agent. Coerce
    // to 0 defensively rather than leak a null through the `number` field.
    // fail_rate = deprecated alias (numerator includes blocked — name was wrong).
    const breakageRate = row.fail_rate === null ? 0 : decimalToNumber(row.fail_rate);
    return {
      agent: row.agent,
      fail_count: bigintToNumber(row.fail_count),
      blocked_count: bigintToNumber(row.blocked_count),
      total_breakages: totalBreakages,
      reconstructed_count: Math.min(bigintToNumber(row.reconstructed_count), totalBreakages),
      fail_rate: breakageRate,
      breakage_rate: breakageRate,
      last_breakage_at: row.last_breakage_at.toISOString(),
      top_concerns: row.top_concerns,
    };
  });
}
