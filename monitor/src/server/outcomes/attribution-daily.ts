// Outcomes screen, attribution-health side: the daily attribution_source series of
// GET /api/outcomes/attribution-daily. Holds the source → category map, the query
// (one categorized series, run for all agents and for the DEV subset), the
// budget-truncation by-agent rollup, and the pivots that turn rows into the window
// summary. All queries via $queryRaw template-tag (Prisma parameter binding → no
// injection). No request parsing and no HTTP status here — routes/outcomes.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import {
  BUDGET_TRUNCATION_SOURCE,
  COMPLETION_SYNTHESIZED_SOURCE,
  STRUCTUREDOUTPUT_COMPLETION_SOURCE,
  STRUCTUREDOUTPUT_DERIVED_SOURCE,
} from "../attribution-sources.js";
import { buildAgentMembershipFilter, loadCanonicalAgentKeys } from "../agents/registry.js";
import { bigintToNumber } from "../db-values.js";
import type {
  AttributionDailyDevScope,
  AttributionDailyPoint,
  AttributionDailyResponse,
  AttributionDailyWindowDays,
  BudgetTruncationAgentCount,
  LiteralOmissionBreakdown,
} from "../types/outcomes.js";
import { ratioOrNull } from "./ratio.js";

// ±window (minutes) for matching a `subagent-stop-missing` outcome to a backing
// core.agent_events 'SubagentStop'. The outcome's record_ts (record write time)
// and the agent_event's event_ts (hook fire time) are co-located within seconds
// on a genuine lifecycle; 5 min is a generous bound that tolerates clock skew /
// hook lag without admitting unrelated Stops. Generous-but-bounded by design:
// false negatives (genuine loss missed) cost more than a handful of false
// positives, and genuine loss is ~0 anyway (the honest expected value).
const ATTRIBUTION_LOSS_AGENT_EVENT_WINDOW_MINUTES = 5;

// Attribution-source → semantic-category map. Folds all 11 CHECK-canonical
// values into 4 sum-complete categories. Any value NOT listed here (incl. a
// future canonical addition) falls through to 'synthesized' via the
// categorize() else-branch, so it can never silently drop from `total`.
// Writer-emitted attribution values → the 'healthy' category. hook-input is the happy path;
// structuredoutput-completion is the schema-mode sibling where a VALID [COMPLETION] block was
// recovered from the terminal StructuredOutput input (writer fields intact) — NOT a synthesis
// artifact, so it lands healthy alongside hook-input (its synthesized twin structuredoutput-derived
// stays in SYNTHESIZED_SOURCES). Literal imported from attribution-sources.ts.
const HEALTHY_SOURCES: ReadonlySet<string> = new Set<string>([
  "hook-input",
  STRUCTUREDOUTPUT_COMPLETION_SOURCE,
]);
// Raw sentinel for SubagentStop-without-completion. NOT genuine attribution loss
// by itself — qualified at query time against a real core.agent_events backing
// (see loadAttributionDaily). Only the query-qualified subset reaches the
// 'attribution_loss' category; the unbacked majority is rewritten to
// ATTRIBUTION_LOSS_PHANTOM_SOURCE and folds to 'synthesized'.
const ATTRIBUTION_LOSS_SOURCE = "subagent-stop-missing";
// Query-only derived sentinel (never persisted): a `subagent-stop-missing` row
// with NO backing real SubagentStop agent_event = harness phantom / mislabeled
// main-session Stop noise, not real loss → mapped to 'synthesized'.
const ATTRIBUTION_LOSS_PHANTOM_SOURCE = "subagent-stop-phantom";
// Sentinel agent_type values that are NOT real subagents (synthetic fallback
// buckets). A SubagentStop agent_event carrying one of these does NOT evidence a
// genuine subagent lifecycle, so it must not qualify a `subagent-stop-missing`
// outcome as real loss. Mirrors improvement.ts TIER_BREAKDOWN_INFRA_AGENTS +
// agents.jsx SYNTHETIC_SENTINEL_AGENT_ID.
const SENTINEL_AGENT_TYPES: readonly string[] = [
  "subagent_stop_missing",
  "agent_id_missing",
  "unknown",
];
// budget-truncation buckets with truncated_completion here (NOT the 'synthesized'
// catch-all) to stay distinguishable + countable rather than folding into
// completion-synthesized noise. Literal imported from attribution-sources.ts.
const LITERAL_OMISSION_SOURCES: ReadonlySet<string> = new Set<string>([
  "truncated_completion",
  "completion-missing",
  BUDGET_TRUNCATION_SOURCE,
]);
// Raw literal_omission attribution_source → breakdown-field key. The set of keys
// here MUST equal LITERAL_OMISSION_SOURCES so the breakdown sub-counts sum to the
// literal_omission total. Raw literals use hyphens; DTO fields use underscores.
const LITERAL_OMISSION_BREAKDOWN_KEYS: ReadonlyMap<string, keyof LiteralOmissionBreakdown> =
  new Map<string, keyof LiteralOmissionBreakdown>([
    ["truncated_completion", "truncated_completion"],
    ["completion-missing", "completion_missing"],
    [BUDGET_TRUNCATION_SOURCE, "budget_truncation"],
  ]);
// completion-synthesized (recovery artifact) + conversation-only + cron-derived
// + agent-id-missing + structuredoutput-derived (schema-mode recovery artifact)
// + subagent-stop-phantom (query-derived noise sentinel) are explicit
// synthesized members; the else-branch catch-all covers any future value
// identically. The two synthesis literals are imported from attribution-sources.ts.
const SYNTHESIZED_SOURCES: ReadonlySet<string> = new Set<string>([
  COMPLETION_SYNTHESIZED_SOURCE,
  "conversation-only",
  "cron-derived",
  "agent-id-missing",
  STRUCTUREDOUTPUT_DERIVED_SOURCE,
  ATTRIBUTION_LOSS_PHANTOM_SOURCE,
]);

// DEV membership discriminator for the /attribution-daily dev_scope subset. The
// registry has no `scope` field — the 'glass-atrium-dev-' name prefix is the DEV
// marker (core-compliance-matrix Scope Legend), mirroring the DEV_AGENT_PREFIX in
// routes/improvement.ts. loadCanonicalAgentKeys() dual-matches every prefixed key
// with its de-prefixed legacy alias ('glass-atrium-dev-shell' → 'dev-shell'), so
// both forms are selected here to keep pre-rename outcome rows in the subset.
const DEV_AGENT_KEY_PREFIXES: readonly string[] = ["glass-atrium-dev-", "dev-"];
function filterDevAgentKeys(canonicalKeys: readonly string[]): string[] {
  return canonicalKeys.filter((name) =>
    DEV_AGENT_KEY_PREFIXES.some((prefix) => name.startsWith(prefix)),
  );
}

// DB row shapes

// /attribution-daily row shape: one (day, attribution_source) group. `day` is
// emitted as 'YYYY-MM-DD' text via to_char(date_trunc(...)) so no client-side
// date math is needed. value-set-agnostic — the pivot happens in pivotAttributionDaily.
interface AttributionDailyDbRow {
  day: string;
  attribution_source: string;
  cnt: bigint;
}

// budget-truncation by-agent rollup row: one (agent, count) group.
interface BudgetTruncationAgentDbRow {
  agent: string;
  count: bigint;
}

// What the route needs from one window: the per-day series, the sum-complete
// denominator (logged by the route), and the window_summary block of the response.
export interface AttributionDailyResult {
  series: AttributionDailyPoint[];
  totalAttributed: number;
  windowSummary: AttributionDailyResponse["window_summary"];
}

export async function loadAttributionDaily(
  prisma: PrismaClient,
  days: AttributionDailyWindowDays,
): Promise<AttributionDailyResult> {
  // Host-default-timezone unification — KEEP-AS-IS, surfaced not changed:
  // this daily-trend series buckets days with `date_trunc('day', o.record_ts)`,
  // a 2-arg date_trunc that operates in the PG SESSION timezone — pinned to UTC
  // in db.ts (POOL_STARTUP_OPTIONS + assertSessionTimezoneIsUtc) — so the trend
  // buckets in UTC. The SAME screen's heatmap (handleHeatmap in routes/outcomes.ts) buckets via
  // EXTRACT(DOW/HOUR FROM record_ts AT TIME ZONE ${DAY_BUCKET_TIMEZONE}), which
  // follows the RESOLVED day-bucket tz. On a non-Seoul deploy these two diverge
  // (UTC trend vs resolved-tz heatmap) — an INTENTIONAL, documented
  // inconsistency, out of scope for the timezone-unification change. Unifying the
  // trend onto AT TIME ZONE is a separate future decision, not a bug to fix here.
  //
  // Value-set-agnostic aggregate: COUNT(*) per (day, effective_source).
  // WHERE attribution_source IS NOT NULL excludes legacy NULL rows from every
  // total/ratio. record_ts predicate uses outcomes_ts_idx; the
  // attribution_source seq-scan is sub-1ms at current scale (partial index
  // deferred to a >50K-row future migration). `days` is parameter-bound (clean int).
  //
  // Registry-membership scope on the OUTER query only — appended to
  // `o.attribution_source`'s WHERE below. Deliberately NOT applied inside the
  // internal EXISTS sub-select (the ae.agent_type sentinel check a few lines
  // down): that check is a genuine-vs-phantom-loss VALIDATION query, not an
  // agent-dimensioned display field, so it is out of scope for this gate.
  const canonicalKeys = await loadCanonicalAgentKeys();
  const agentMembership = buildAgentMembershipFilter(canonicalKeys, Prisma.sql`o.agent`);
  // The raw `subagent-stop-missing` sentinel is NOT genuine loss — its
  // population is mostly harness phantom + mislabeled main-session Stops, with
  // near-zero real subagent failures. A GENUINE attribution loss requires a
  // real subagent to have actually terminated — i.e. a core.agent_events
  // 'SubagentStop' row with a real, non-sentinel agent_type — for which no real
  // outcome was recorded. So a `subagent-stop-missing` row is kept as genuine
  // loss ONLY when a backing SubagentStop agent_event exists within
  // ±${ATTRIBUTION_LOSS_AGENT_EVENT_WINDOW_MINUTES} min of record_ts; otherwise
  // it is rewritten to the `subagent-stop-phantom` sentinel and folds into
  // 'synthesized' (the noise catch-all). The EXISTS sub-select uses
  // agent_events_type_ts_idx (agent_type, event_ts). All other sources pass
  // through unchanged. Honest series is expected to flat-line near 0 — correct.
  // Reuse the EXACT categorized-series SQL for both the all-agent view and the
  // DEV-scoped subset (dev_scope below) — the membership fragment is the only
  // difference, so the two window aggregations can never drift apart.
  const queryAttributionRows = (membership: Prisma.Sql) =>
    prisma.$queryRaw<AttributionDailyDbRow[]>`
    SELECT
      to_char(date_trunc('day', o.record_ts), 'YYYY-MM-DD') AS day,
      CASE
        WHEN o.attribution_source = ${ATTRIBUTION_LOSS_SOURCE}
             AND NOT EXISTS (
               SELECT 1
               FROM core.agent_events ae
               WHERE ae.event_name = 'SubagentStop'
                 AND ae.agent_type IS NOT NULL
                 AND ae.agent_type NOT IN (${Prisma.join(SENTINEL_AGENT_TYPES)})
                 AND ae.event_ts BETWEEN
                       o.record_ts - (${ATTRIBUTION_LOSS_AGENT_EVENT_WINDOW_MINUTES}::int * INTERVAL '1 minute')
                   AND o.record_ts + (${ATTRIBUTION_LOSS_AGENT_EVENT_WINDOW_MINUTES}::int * INTERVAL '1 minute')
             )
        THEN ${ATTRIBUTION_LOSS_PHANTOM_SOURCE}
        ELSE o.attribution_source
      END                                                   AS attribution_source,
      COUNT(*)::bigint                                      AS cnt
    FROM core.outcomes o
    WHERE o.attribution_source IS NOT NULL
      AND o.record_ts > NOW() - (${days}::int * INTERVAL '1 day')
      ${membership}
    GROUP BY date_trunc('day', o.record_ts), 2
    ORDER BY date_trunc('day', o.record_ts) ASC
  `;

  const rows = await queryAttributionRows(agentMembership);
  const { series, totals, breakdown } = pivotAttributionDaily(rows);

  // budget-truncation rows grouped by agent over the SAME window + membership
  // scope as the main series, so the by-agent counts reconcile with the
  // breakdown.budget_truncation sub-count. count DESC, agent ASC tiebreak.
  const byAgentRows = await prisma.$queryRaw<BudgetTruncationAgentDbRow[]>`
    SELECT o.agent AS agent, COUNT(*)::bigint AS count
    FROM core.outcomes o
    WHERE o.attribution_source = ${BUDGET_TRUNCATION_SOURCE}
      AND o.record_ts > NOW() - (${days}::int * INTERVAL '1 day')
      ${agentMembership}
    GROUP BY o.agent
    ORDER BY COUNT(*) DESC, o.agent ASC
  `;
  const budgetTruncationByAgent: BudgetTruncationAgentCount[] = byAgentRows.map((r) => ({
    agent: r.agent,
    count: bigintToNumber(r.count),
  }));

  // DEV-scoped subset — same window + categorization, filtered to registry DEV
  // agents. Empty DEV set → zeros (an empty subset is empty; do NOT fail open to
  // all agents the way the all-agent gate does on an empty registry). Reuses the
  // shared query closure + pivot, so the DEV rates track the parent aggregation.
  const devAgentKeys = filterDevAgentKeys(canonicalKeys);
  const devRows =
    devAgentKeys.length === 0
      ? []
      : await queryAttributionRows(
          buildAgentMembershipFilter(devAgentKeys, Prisma.sql`o.agent`),
        );
  const devPivot = pivotAttributionDaily(devRows);
  const devScope = buildDevScopeSummary(devPivot.totals, devPivot.breakdown);

  const totalAttributed =
    totals.healthy + totals.attribution_loss + totals.literal_omission + totals.synthesized;

  return {
    series,
    totalAttributed,
    windowSummary: {
      healthy_rate: ratioOrNull(totals.healthy, totalAttributed),
      attribution_loss_rate: ratioOrNull(totals.attribution_loss, totalAttributed),
      literal_omission_rate: ratioOrNull(totals.literal_omission, totalAttributed),
      synthesized_rate: ratioOrNull(totals.synthesized, totalAttributed),
      total_attributed: totalAttributed,
      literal_omission_breakdown: breakdown,
      budget_truncation_by_agent: budgetTruncationByAgent,
      dev_scope: devScope,
    },
  };
}

// Per-category running totals over the window.
interface AttributionCategoryTotals {
  healthy: number;
  attribution_loss: number;
  literal_omission: number;
  synthesized: number;
}

// Pivot (day, attribution_source) DB rows into the per-day category series +
// window totals. Sum-complete by construction: every source maps to exactly one
// of the 4 categories (unknown → synthesized), so the per-day `total` always
// equals healthy+attribution_loss+literal_omission+synthesized.
//
// Exported for the literal_omission_breakdown unit test — the budget-truncation
// split cannot be route-seeded (outcomes_attribution_source_check rejects the
// value on INSERT), so its breakdown increment is verified at the pure-fn level.
export function pivotAttributionDaily(rows: AttributionDailyDbRow[]): {
  series: AttributionDailyPoint[];
  totals: AttributionCategoryTotals;
  breakdown: LiteralOmissionBreakdown;
} {
  // Map keyed by day → accumulating point. Insertion order preserves the ASC
  // day ordering from the SQL ORDER BY (Map iterates in insertion order).
  const byDay = new Map<string, AttributionDailyPoint>();
  const totals: AttributionCategoryTotals = {
    healthy: 0,
    attribution_loss: 0,
    literal_omission: 0,
    synthesized: 0,
  };
  // Sub-counts of the literal_omission total, keyed off the RAW literal (not
  // categorizeAttributionSource) so they sum exactly to totals.literal_omission.
  const breakdown: LiteralOmissionBreakdown = {
    truncated_completion: 0,
    completion_missing: 0,
    budget_truncation: 0,
  };

  for (const row of rows) {
    const count = bigintToNumber(row.cnt);
    const category = categorizeAttributionSource(row.attribution_source);

    let point = byDay.get(row.day);
    if (point === undefined) {
      point = {
        day: row.day,
        healthy: 0,
        attribution_loss: 0,
        literal_omission: 0,
        synthesized: 0,
        total: 0,
      };
      byDay.set(row.day, point);
    }
    point[category] += count;
    point.total += count;
    totals[category] += count;

    // Raw-literal split of literal_omission. The breakdown key map shares its
    // key set with LITERAL_OMISSION_SOURCES, so every row that lands in the
    // literal_omission category increments exactly one breakdown field.
    const breakdownKey = LITERAL_OMISSION_BREAKDOWN_KEYS.get(row.attribution_source);
    if (breakdownKey !== undefined) {
      breakdown[breakdownKey] += count;
    }
  }

  return { series: Array.from(byDay.values()), totals, breakdown };
}

// Map an attribution_source value to its semantic category. The else-branch
// folds any unlisted value (incl. future canonical additions) into 'synthesized'
// so no value can silently drop from the sum-complete total.
//
// `source` here is the QUERY-EFFECTIVE source, not the raw persisted column: the
// loadAttributionDaily SQL has already rewritten unbacked `subagent-stop-missing`
// rows to ATTRIBUTION_LOSS_PHANTOM_SOURCE. So a value reaching this fn equal to
// ATTRIBUTION_LOSS_SOURCE is the genuine-loss subset (real agent_events backing);
// the phantom/mislabeled majority arrives as ATTRIBUTION_LOSS_PHANTOM_SOURCE and
// is classified 'synthesized' via SYNTHESIZED_SOURCES.
export function categorizeAttributionSource(
  source: string,
): keyof AttributionCategoryTotals {
  if (HEALTHY_SOURCES.has(source)) return "healthy";
  if (source === ATTRIBUTION_LOSS_SOURCE) return "attribution_loss";
  if (LITERAL_OMISSION_SOURCES.has(source)) return "literal_omission";
  // SYNTHESIZED_SOURCES explicit members OR else→catch-all (any future canonical
  // value) — both fold to 'synthesized'. The membership check is a no-op for
  // correctness but pins the documented intent so an audit can tell an explicit
  // synthesized source from an unrecognized fall-through.
  if (SYNTHESIZED_SOURCES.has(source)) return "synthesized";
  return "synthesized";
}

// Assemble the DEV-scoped summary from the DEV-filtered window pivot. total is the
// same sum-complete denominator as the parent (healthy + attribution_loss +
// literal_omission + synthesized); budget_truncation_count is the DEV-agent
// no-[COMPLETION]/budget-kill failure count (breakdown sub-count), and its rate is
// the rolling baseline the dashboard tracks. All rates null on an empty DEV window.
//
// Exported for the pure-fn test: budget-truncation cannot be route-seeded
// (outcomes_attribution_source_check rejects it on INSERT), so its rate path is
// verified at this level, mirroring the pivotAttributionDaily breakdown test.
export function buildDevScopeSummary(
  totals: AttributionCategoryTotals,
  breakdown: LiteralOmissionBreakdown,
): AttributionDailyDevScope {
  const total =
    totals.healthy + totals.attribution_loss + totals.literal_omission + totals.synthesized;
  return {
    total_attributed: total,
    synthesized_rate: ratioOrNull(totals.synthesized, total),
    literal_omission_rate: ratioOrNull(totals.literal_omission, total),
    budget_truncation_count: breakdown.budget_truncation,
    budget_truncation_rate: ratioOrNull(breakdown.budget_truncation, total),
  };
}
