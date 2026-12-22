// Reads for GET /api/improvement/learning-log: core.learning_log patterns, the
// parked and dormant rows behind the suppression buckets, and the per-cycle
// suppression events. The route parses the request and builds the reply
// (routes/improvement.ts).

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFilter, buildAgentMembershipFragment } from "../agents/registry.js";
import { bigintToNumber, formatDateOnly } from "../db-values.js";
import type {
  ImprovementApplyCapState,
  ImprovementLearningLogRow,
  ImprovementLearningLogStatusBucket,
  ImprovementLoopSuppressionState,
  ImprovementParkedPatternRow,
} from "../types/improvement.js";
import { toBareWhere } from "./membership-where.js";
import {
  APPLY_CAP_REARM_HINT,
  DORMANT_REASON_PREFIXES,
  SUPPRESSION_EVAL_RESULTS,
  SUPPRESSION_WINDOW_DAYS,
  buildApplyCapPredicate,
  buildCapOverwrittenPredicate,
  buildParkedReasonCase,
  buildReasonCase,
  getApplyCapRecord,
  suppressionBucket,
} from "./suppression-causes.js";

// Orphan-table read row shapes. None of them carries a decimal column.
interface LearningLogDbRow {
  id: bigint;
  pattern_signature: string;
  frequency: number;
  agent: string | null;
  status: string;
  approval_tier: string;
  discovered_date: Date;
  last_updated: Date;
  last_transition_at: Date | null;
  last_transition_reason: string | null;
  intake_skipped: boolean;
}

// A parked row plus the bucket key its transition reason classifies into. Computed
// in SQL by the same CASE the parked buckets group on, so a row and the bucket
// counting it can never disagree.
interface ParkedPatternDbRow extends LearningLogDbRow {
  cause: string;
}

interface LearningLogStatusDbRow {
  status: string;
  approval_tier: string;
  count: bigint;
}

interface ApplyCapDbRow {
  capped_patterns: bigint;
  capped_agents: bigint;
  overwritten_patterns: bigint;
}

interface BigintRow {
  total: bigint;
}

// Intake skip (no metric key) via jsonb → a column-less schema reads all rows keyless, as the daemon
const KEYLESS_PREDICATE = Prisma.sql`(to_jsonb(learning_log) ->> 'metric_key') IS NULL`;

interface SuppressionBucketDbRow {
  cause: string;
  count: bigint;
  agents: bigint;
}

// Per-cycle buckets add cycle coverage: the daemon stamps loop events per UTC day.
interface CycleSuppressionBucketDbRow extends SuppressionBucketDbRow {
  cycles: bigint;
  window_cycles: bigint;
}

interface PendingSplitDbRow {
  unpromptable: bigint;
  total: bigint;
}

export interface LearningLogResult {
  totalPatterns: number;
  applyCapState: ImprovementApplyCapState;
  loopSuppressionState: ImprovementLoopSuppressionState;
  statusDistribution: ImprovementLearningLogStatusBucket[];
  patterns: ImprovementLearningLogRow[];
}

export async function loadLearningLog(
  prisma: PrismaClient,
  limit: number,
  canonicalKeys: ReadonlyArray<string>,
): Promise<LearningLogResult> {
  // Registry-membership gate (columnRef default `agent`) applied
  // CONSISTENTLY across total + status-distribution + list, so the KPI totals
  // agree with the registry-scoped list (a list-only gate would leave
  // total_patterns counting noise while the list shows registry-only). NULL-agent
  // learning_log rows are correctly excluded (a NULL-agent pattern is not a
  // registry agent). Fail-open: an empty registry skips the predicate (never
  // emit a bare WHERE / invalid IN ()).
  const agentFragment = buildAgentMembershipFragment(canonicalKeys);
  // No-WHERE queries (total + status-dist) → bare fragment prefixed with their
  // own WHERE, omitted entirely on an empty registry.
  const agentWhere = toBareWhere(agentFragment);
  // The list query already carries a WHERE (discovered_date window) → append the
  // AND-prefixed form to it.
  const agentAndFilter = buildAgentMembershipFilter(canonicalKeys);

  const suppressionCase = buildParkedReasonCase();
  const dormantCase = buildReasonCase(DORMANT_REASON_PREFIXES);
  // 'dormant' compared as text: a schema without the label matches no row instead
  // of failing the cast.
  const dormantPredicate = Prisma.sql`status::text = 'dormant'`;
  // One column list for the pattern list, the parked and the dormant rows — all map through rowToLearningLogSummary.
  const learningLogColumns = Prisma.sql`id, pattern_signature, frequency, agent,
             status::text AS status, approval_tier::text AS approval_tier,
             discovered_date, last_updated, last_transition_at, last_transition_reason,
             ${KEYLESS_PREDICATE} AS intake_skipped`;

  const [
    totalRows,
    statusRows,
    patternRows,
    applyCapRows,
    parkedBucketRows,
    parkedPatternRows,
    parkedUngatedRows,
    dormantBucketRows,
    dormantPatternRows,
    cycleBucketRows,
    pendingSplitRows,
  ] = await Promise.all([
    prisma.$queryRaw<BigintRow[]>`
      SELECT COUNT(*)::bigint AS total FROM core.learning_log ${agentWhere}
    `,
    prisma.$queryRaw<LearningLogStatusDbRow[]>`
      SELECT status::text AS status, approval_tier::text AS approval_tier, COUNT(*)::bigint AS count
      FROM core.learning_log
      ${agentWhere}
      GROUP BY status, approval_tier
      ORDER BY count DESC
    `,
    prisma.$queryRaw<LearningLogDbRow[]>`
      SELECT ${learningLogColumns}
      FROM core.learning_log
      WHERE discovered_date >= CURRENT_DATE - 7
        ${agentAndFilter}
      ORDER BY discovered_date DESC NULLS LAST, last_updated DESC, id DESC
      LIMIT ${limit}
    `,
    // Parked-loop state. Deliberately NOT windowed like the pattern list: a cap
    // stamped weeks ago is still parking the loop today, so a recency window would
    // report the loop as running the moment the terminalizations aged out.
    // Registry-gated like its siblings so the count agrees with the rest of the card.
    prisma.$queryRaw<ApplyCapDbRow[]>`
      SELECT COUNT(*)::bigint AS capped_patterns,
             COUNT(DISTINCT agent)::bigint AS capped_agents,
             COUNT(*) FILTER (WHERE ${buildCapOverwrittenPredicate()})::bigint AS overwritten_patterns
      FROM core.learning_log
      WHERE status = 'rejected'::core."LearningStatus"
        AND ${buildApplyCapPredicate()}
        ${agentAndFilter}
    `,
    // Parked buckets — terminal rows by cause. Registry-gated like every other
    // count on this payload so the numbers agree with each other.
    prisma.$queryRaw<SuppressionBucketDbRow[]>`
      SELECT ${suppressionCase} AS cause,
             COUNT(*)::bigint AS count,
             COUNT(DISTINCT agent)::bigint AS agents
      FROM core.learning_log
      WHERE status = 'rejected'::core."LearningStatus"
        AND last_transition_reason IS NOT NULL
        ${agentAndFilter}
      GROUP BY 1
      ORDER BY 2 DESC
    `,
    // The rows behind the buckets above. Window-FREE, unlike the pattern list: a
    // cap stamped weeks ago still parks the loop, so a discovery window would
    // return an empty held section beside non-zero counts. Same gate and same
    // CASE as the buckets, so every row lands in the bucket that counted it.
    // Ordered by when the row was last touched — a park with no transition
    // timestamp (pre-audit-column rows) falls back to last_updated rather than
    // sinking to the bottom of a NULLS-LAST ordering and off the LIMIT.
    prisma.$queryRaw<ParkedPatternDbRow[]>`
      SELECT ${learningLogColumns},
             ${suppressionCase} AS cause
      FROM core.learning_log
      WHERE status = 'rejected'::core."LearningStatus"
        AND last_transition_reason IS NOT NULL
        ${agentAndFilter}
      ORDER BY COALESCE(last_transition_at, last_updated) DESC, id DESC
      LIMIT ${limit}
    `,
    // The same population WITHOUT the registry gate. The delta is the set
    // the gate hides: a parked pattern whose agent left the registry still parks
    // that agent's loop, and reporting zero for it is the same class of lie the
    // rest of this field fixes. A scalar, so the hidden rows are counted without
    // being surfaced past the gate that (deliberately) scopes the lists.
    prisma.$queryRaw<BigintRow[]>`
      SELECT COUNT(*)::bigint AS total
      FROM core.learning_log
      WHERE status = 'rejected'::core."LearningStatus"
        AND last_transition_reason IS NOT NULL
    `,
    // Dormant buckets and the rows behind them, window-free like the parked pair.
    // Deliberately NOT registry-gated: a roster-mismatch row is dormant because its
    // agent is not a roster stem, so the gate would drop the rows it reports.
    prisma.$queryRaw<SuppressionBucketDbRow[]>`
      SELECT ${dormantCase} AS cause,
             COUNT(*)::bigint AS count,
             COUNT(DISTINCT agent)::bigint AS agents
      FROM core.learning_log
      WHERE ${dormantPredicate}
      GROUP BY 1
      ORDER BY 2 DESC
    `,
    prisma.$queryRaw<ParkedPatternDbRow[]>`
      SELECT ${learningLogColumns},
             ${dormantCase} AS cause
      FROM core.learning_log
      WHERE ${dormantPredicate}
      ORDER BY COALESCE(last_transition_at, last_updated) DESC, id DESC
      LIMIT ${limit}
    `,
    // Per-cycle buckets. Deliberately NOT registry-gated: roster-mismatch events
    // are emitted precisely BECAUSE the agent is not a real roster stem, so the
    // gate would zero out the one bucket that reports them and the count would
    // silently exclude its own subject.
    prisma.$queryRaw<CycleSuppressionBucketDbRow[]>`
      SELECT eval_result AS cause,
             COUNT(*)::bigint AS count,
             COUNT(DISTINCT agent)::bigint AS agents,
             COUNT(DISTINCT date_trunc('day', event_ts AT TIME ZONE 'UTC'))::bigint AS cycles,
             (SELECT COUNT(DISTINCT date_trunc('day', e.event_ts AT TIME ZONE 'UTC'))
              FROM core.autoagent_loop_events e
              WHERE e.event_ts >= now() - make_interval(days => ${SUPPRESSION_WINDOW_DAYS})
             )::bigint AS window_cycles
      FROM core.autoagent_loop_events
      WHERE event_ts >= now() - make_interval(days => ${SUPPRESSION_WINDOW_DAYS})
        AND eval_result IN (${Prisma.join([...SUPPRESSION_EVAL_RESULTS])})
      GROUP BY 1
      ORDER BY 2 DESC
    `,
    // The "healthy pending backlog" split. status_distribution reports these rows
    // as 'identified' with nothing to distinguish them, so a majority that can
    // never produce a proposal reads as capacity.
    //
    // Deliberately NOT registry-gated, for the same reason the per-cycle buckets
    // are not: the daemon's intake skip keys on the metric key and never
    // consults agent-registry.json, so gating this count would report a narrower
    // population than the mechanism it measures. Gated, the figure that motivated
    // this field read far below the ungated one — a gated count that
    // silently means something narrower than it appears, which is the failure
    // this whole payload exists to fix. The registry gate stays on the parked
    // buckets and the lists, where it scopes a DISPLAY population rather than
    // a claim about what the loop skips.
    prisma.$queryRaw<PendingSplitDbRow[]>`
      SELECT COUNT(*) FILTER (WHERE ${KEYLESS_PREDICATE})::bigint AS unpromptable,
             COUNT(*)::bigint AS total
      FROM core.learning_log
      WHERE status = 'identified'::core."LearningStatus"
    `,
  ]);

  const parked = parkedBucketRows.map((row) =>
    suppressionBucket(row.cause, bigintToNumber(row.count), bigintToNumber(row.agents)),
  );
  const parkedGatedTotal = parked.reduce((sum, bucket) => sum + bucket.count, 0);
  const parkedUngatedRow = parkedUngatedRows[0];
  const parkedUngatedTotal =
    parkedUngatedRow === undefined ? 0 : bigintToNumber(parkedUngatedRow.total);
  const pendingSplitRow = pendingSplitRows[0];
  const loopSuppressionState: ImprovementLoopSuppressionState = {
    parked,
    parked_patterns: parkedPatternRows.map(rowToParkedPattern),
    dormant: {
      buckets: dormantBucketRows.map((row) =>
        suppressionBucket(row.cause, bigintToNumber(row.count), bigintToNumber(row.agents)),
      ),
      patterns: dormantPatternRows.map(rowToParkedPattern),
    },
    per_cycle: cycleBucketRows.map((row) => ({
      ...suppressionBucket(row.cause, bigintToNumber(row.count), bigintToNumber(row.agents)),
      cycles: bigintToNumber(row.cycles),
    })),
    per_cycle_window_days: SUPPRESSION_WINDOW_DAYS,
    per_cycle_window_cycles:
      cycleBucketRows[0] === undefined ? 0 : bigintToNumber(cycleBucketRows[0].window_cycles),
    pending_unpromptable:
      pendingSplitRow === undefined ? 0 : bigintToNumber(pendingSplitRow.unpromptable),
    pending_total:
      pendingSplitRow === undefined ? 0 : bigintToNumber(pendingSplitRow.total),
    // Clamped at 0: the registry gate can only ever REMOVE rows, so a negative
    // delta would mean the two queries disagreed about the population and a
    // negative count on the card would be the least useful way to say so.
    off_registry_parked: Math.max(0, parkedUngatedTotal - parkedGatedTotal),
  };

  const applyCapRow = applyCapRows[0];
  const cappedPatterns =
    applyCapRow === undefined ? 0 : bigintToNumber(applyCapRow.capped_patterns);
  const applyCapState: ImprovementApplyCapState = {
    capped_patterns: cappedPatterns,
    capped_agents:
      applyCapRow === undefined ? 0 : bigintToNumber(applyCapRow.capped_agents),
    overwritten_patterns:
      applyCapRow === undefined ? 0 : bigintToNumber(applyCapRow.overwritten_patterns),
    rearm_hint: cappedPatterns > 0 ? APPLY_CAP_REARM_HINT : null,
  };

  const totalRow = totalRows[0];
  const patterns = patternRows.map(rowToLearningLogSummary);
  return {
    totalPatterns: totalRow === undefined ? 0 : bigintToNumber(totalRow.total),
    applyCapState,
    loopSuppressionState,
    statusDistribution: statusRows.map(rowToLearningLogStatusBucket),
    patterns,
  };
}

function rowToLearningLogSummary(row: LearningLogDbRow): ImprovementLearningLogRow {
  return {
    id: bigintToNumber(row.id),
    pattern_signature: row.pattern_signature,
    frequency: row.frequency,
    agent: row.agent,
    status: row.status,
    approval_tier: row.approval_tier,
    discovered_date: formatDateOnly(row.discovered_date),
    last_updated: row.last_updated.toISOString(),
    last_transition_at: row.last_transition_at === null ? null : row.last_transition_at.toISOString(),
    last_transition_reason: row.last_transition_reason,
    intake_skipped: row.intake_skipped,
  };
}

function rowToParkedPattern(row: ParkedPatternDbRow): ImprovementParkedPatternRow {
  return {
    ...rowToLearningLogSummary(row),
    cause: row.cause,
    cap_record: getApplyCapRecord(row.last_transition_reason),
  };
}

function rowToLearningLogStatusBucket(
  row: LearningLogStatusDbRow,
): ImprovementLearningLogStatusBucket {
  return {
    status: row.status,
    approval_tier: row.approval_tier,
    count: bigintToNumber(row.count),
  };
}
