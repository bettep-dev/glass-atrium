// style_ref telemetry of the improvement main view: the chargeable DEV
// population, the per-agent emission and verify counts, and the summary.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { STRUCTUREDOUTPUT_COMPLETION_SOURCE } from "../attribution-sources.js";
import { bigintToNumber } from "../db-values.js";
import type { ImprovementStyleRefAgentRow, ImprovementStyleRefSummary } from "../types/improvement.js";
import { buildOutcomeWhere } from "./filters.js";

// style_ref telemetry window fixed at 7 days, independent of the `window` query
// param (which controls the generic outcome/proposal aggregation) so the
// graduation-evaluation telemetry signal stays stable when users toggle the
// broader window filter.
export const STYLE_REF_WINDOW_DAYS = 7;

// Cross-layer SoT for the greenfield sentinel string, mirrored verbatim in:
//   - bash:    ~/.glass-atrium/hooks/lib/style-ref-consts.sh   STYLE_REF_GREENFIELD
//   - python:  ~/.glass-atrium/hooks/_style_ref_consts.py      STYLE_REF_GREENFIELD
//   - TypeScript: this file (module-private — types/ stays type-only)
// The JSX consumer (public/src/screens/improvement.jsx) cannot import this const
// (Babel-standalone in-browser, public/ outside tsconfig include) — it tracks the
// value via this cross-layer reference comment only.
const STYLE_REF_GREENFIELD = 'greenfield' as const;

// style_ref telemetry is a DEV-only graduation signal — non-DEV agents do not
// emit style_ref, so including them corrupts overall_emission_rate (inflates the
// denominator). DEV membership is derived at RUNTIME from the agent-registry
// (canonical SoT) via this 'glass-atrium-dev-' name prefix — the registry has no `scope`
// field, so the prefix is the DEV discriminator per core-compliance-matrix Scope
// Legend. No hardcoded DEV_AGENTS array.
const DEV_AGENT_PREFIX = 'glass-atrium-dev-';

// The task_types the probe-omission charging function holds a writer responsible on.
// Cross-layer mirror of the in-function case-glob in hooks/lib/style-ref-consts.sh
// (style_ref_compute_review_flag) — that glob is deliberately not an exported bash
// constant, so this list is a manual-sync mirror, not an import. TASK_TYPES cannot
// supply it: that SoT is the full 9-type set, and 6 of them carry no probe obligation.
const STYLE_REF_CHARGEABLE_TASK_TYPES: readonly string[] = [
  'feature',
  'bug-fix',
  'refactor',
];

// The attribution channels that carry a complete writer [COMPLETION] emission — the
// only rows a writer-side omission may be charged against. Mirror of
// WRITER_ATTRIBUTION_SOURCES in hooks/lib/review-flag-reasons.sh; the one member with
// an existing TS declaration is imported rather than re-spelled. A NULL
// attribution_source never matches, which is the intended exclusion: a row with no
// recorded channel has no writer emission to hold responsible.
const WRITER_ATTRIBUTION_SOURCES: readonly string[] = [
  'hook-input',
  'cron-derived',
  STRUCTUREDOUTPUT_COMPLETION_SOURCE,
];

// Per-agent style_ref aggregation row shape — feeds rowToStyleRefAgentSummary.
// All counts are bigint from PG COUNT()/FILTER. `agent` matches
// core.outcomes.agent (TEXT, free-form — no PG enum).
//
// The three verify buckets are each COUNTED under the same eligibility predicate
// rather than one being derived by subtracting another. Subtraction cannot express
// a third state: a row the cross-check never adjudicated (style_ref_verified NULL)
// would land in whichever bucket the subtraction produced, and read as a row the
// cross-check examined and failed to corroborate.
interface StyleRefAgentDbRow {
  agent: string;
  emission_count: bigint;
  emission_total: bigint;
  corroborated_count: bigint;
  uncorroborated_count: bigint;
  unverifiable_count: bigint;
}

// Narrows the style_ref telemetry population to the rows the probe-omission charging
// function (hooks/lib/style-ref-consts.sh style_ref_compute_review_flag) can hold a
// writer responsible on. Without it the published rates count rows that were never
// under a probe obligation, so a non-emitting `doc` row or a synthesized row depresses
// a graduation signal it is not accountable to.
//
// Two of the charging function's three conditions live here; its third — agent ∈
// STYLEREF_AGENTS — is already carried by the caller's registry-derived DEV_AGENT_PREFIX
// subset, verified name-for-name identical to the bash roster, so re-declaring it would
// be a second copy of a roster with a live SoT.
//
// AND-prefixed for append-after-a-complete-WHERE, matching buildAgentMembershipFilter.
// Values are bound (LLM05), and the ::text cast avoids a core."TaskType" enum literal.
export function buildStyleRefChargeableFilter(): Prisma.Sql {
  return Prisma.sql`AND task_type::text IN (${Prisma.join(STYLE_REF_CHARGEABLE_TASK_TYPES)}) AND attribution_source IN (${Prisma.join(WRITER_ATTRIBUTION_SOURCES)})`;
}

// Verify-eligibility predicate, shared by all three style_ref verify buckets so they
// partition ONE population. Held in one fragment rather than repeated per bucket: a
// greenfield row also carries style_ref_verified NULL, so a bucket that dropped this
// guard would absorb every greenfield row into `unverifiable` and the three counts
// would stop summing to the eligible total.
// The greenfield value is bound (LLM05) and keeps the partial index
// outcomes_style_ref_agent_ts_idx usable.
export function buildStyleRefEligibleFilter(): Prisma.Sql {
  return Prisma.sql`style_ref IS NOT NULL AND style_ref <> ${STYLE_REF_GREENFIELD}`;
}

// WHERE of the style_ref telemetry queries. The window is STYLE_REF_WINDOW_DAYS, not the
// caller's window; the agent filter still applies (a drill-down matches the canonical
// prefixed key). The DEV-subset gate is built here, over this function's own
// buildOutcomeWhere call and no WHERE of the caller: the DEV keys are the registry keys
// that carry DEV_AGENT_PREFIX, read at call time. Fail-soft: with no DEV key the IN-list is
// left out (Prisma.join([]) is invalid SQL) and buildOutcomeWhere's registry gate scopes
// the rows.
export function buildStyleRefWhere(
  agent: string | null,
  canonicalKeys: ReadonlyArray<string>,
): Prisma.Sql {
  const devAgents = canonicalKeys.filter((name) =>
    name.startsWith(DEV_AGENT_PREFIX),
  );
  // H6 rename-transition dual-match — pre-rename core.outcomes rows carry the
  // bare 'dev-*' agent form; the graduation signal keeps that history by
  // matching each registry DEV key alongside its bare sibling. The in-builder
  // canonicalKeys gate stays omitted on the DEV branch: the dual-form IN-list
  // below is derived from registry DEV keys alone, so the T8
  // registry-as-display-SoT intent holds without it (since the registry.ts H6
  // dual-match, canonicalKeys itself carries the bare aliases too — the gate
  // would now be redundant rather than alias-dropping, but omission stays the
  // simpler contract). GROUP BY agent keeps the two forms as separate rows;
  // buildStyleRefSummary sums both into the overall rates.
  // Transition-window cleanup (reciprocal): remove this block TOGETHER with
  // the loadCanonicalAgentKeys H6 dual-match in ../agents/registry.ts — that
  // block points back here.
  const devTelemetryAgents = devAgents.flatMap((name) => [
    name,
    `dev-${name.slice(DEV_AGENT_PREFIX.length)}`,
  ]);
  // Chargeable-population gate appended to BOTH branches — the fail-soft empty-DEV
  // branch publishes the same rates, so exempting it would leave one path measuring a
  // different population from the other.
  const styleRefChargeable = buildStyleRefChargeableFilter();
  const styleRefWhere =
    devAgents.length === 0
      ? Prisma.sql`${buildOutcomeWhere(STYLE_REF_WINDOW_DAYS, agent, canonicalKeys)} ${styleRefChargeable}`
      : Prisma.sql`${buildOutcomeWhere(STYLE_REF_WINDOW_DAYS, agent)} AND agent IN (${Prisma.join(devTelemetryAgents)}) ${styleRefChargeable}`;
  return styleRefWhere;
}

// style_ref telemetry — per-agent 7-day rolling aggregation over the CHARGEABLE
// population only (styleRefWhere carries buildStyleRefChargeableFilter), so every
// figure below shares one population: the rows the probe-omission charging
// function could hold a writer responsible on.
//   emission_rate = emission_count / emission_total (style_ref IS NOT NULL — path OR 'greenfield')
// The remaining three are a COUNTED partition of the verify-eligible rows
// (style_ref IS NOT NULL AND <> 'greenfield'), each keyed on style_ref_verified so
// the column's three states survive into the published payload:
//   corroborated_count   — TRUE  (the path appeared in the session Read history)
//   uncorroborated_count — FALSE (a Read history existed and did not carry it)
//   unverifiable_count   — NULL  (nothing to adjudicate against; see the
//                           withhold-on-empty-history branch in
//                           hooks/track-outcome.sh _compute_style_ref_verified)
// A greenfield row carries NULL too, so every bucket shares the eligibility
// fragment — it is what keeps a greenfield row out of the unverifiable bucket.
export function fetchStyleRefAgentRows(
  prisma: PrismaClient,
  styleRefWhere: Prisma.Sql,
  styleRefEligible: Prisma.Sql,
): Promise<StyleRefAgentDbRow[]> {
  return prisma.$queryRaw<StyleRefAgentDbRow[]>`
    SELECT
      agent,
      COUNT(*) FILTER (WHERE style_ref IS NOT NULL)::bigint AS emission_count,
      COUNT(*)::bigint AS emission_total,
      COUNT(*) FILTER (
        WHERE ${styleRefEligible} AND style_ref_verified = TRUE
      )::bigint AS corroborated_count,
      COUNT(*) FILTER (
        WHERE ${styleRefEligible} AND style_ref_verified = FALSE
      )::bigint AS uncorroborated_count,
      COUNT(*) FILTER (
        WHERE ${styleRefEligible} AND style_ref_verified IS NULL
      )::bigint AS unverifiable_count
    FROM core.outcomes
    ${styleRefWhere}
    GROUP BY agent
    ORDER BY agent
  `;
}

// style_ref summary builder — folds the bigint DB counts into the published payload.
// Test-visible export for unit testing via node:test.
//
// Null-rate semantics (FE renders "—" instead of a fabricated 0):
//   - emission_rate null            → no chargeable rows for this agent in the 7d window
//   - overall_uncorroborated_rate null → nothing was adjudicated (every emission is
//                                     greenfield, or every eligible row is unverifiable)
export function buildStyleRefSummary(
  rows: StyleRefAgentDbRow[],
): ImprovementStyleRefSummary {
  const agents: ImprovementStyleRefAgentRow[] = rows.map(rowToStyleRefAgentSummary);

  // Cross-agent rollup — sum the per-agent counts then divide. Sum order does
  // not matter (all bigint → number conversions are individually MAX_SAFE_INTEGER
  // bounded; row count cap = number of distinct agents in 7d window, ~12 max).
  let emissionCountTotal = 0;
  let emissionTotalTotal = 0;
  let corroboratedTotal = 0;
  let uncorroboratedTotal = 0;
  let unverifiableTotal = 0;
  for (const row of agents) {
    emissionCountTotal += row.emission_count;
    emissionTotalTotal += row.emission_total;
    corroboratedTotal += row.corroborated_count;
    uncorroboratedTotal += row.uncorroborated_count;
    unverifiableTotal += row.unverifiable_count;
  }

  // eligible sums the three buckets rather than carrying its own count, so the
  // partition holds by construction (same shape as buildRejectBucketSummary): a
  // verify state outside the SQL's three cannot land in a bucket and inflate the
  // total behind it. greenfield is then the emitted remainder outside the partition.
  const eligibleTotal = corroboratedTotal + uncorroboratedTotal + unverifiableTotal;
  const greenfieldTotal = emissionCountTotal - eligibleTotal;

  return {
    window_days: STYLE_REF_WINDOW_DAYS,
    agents,
    overall_emission_rate: safeRatio(emissionCountTotal, emissionTotalTotal),
    overall_corroborated_count: corroboratedTotal,
    overall_uncorroborated_count: uncorroboratedTotal,
    overall_unverifiable_count: unverifiableTotal,
    overall_eligible_count: eligibleTotal,
    overall_greenfield_count: greenfieldTotal,
    // Denominator is the ADJUDICATED subset (corroborated + uncorroborated), never
    // the full eligible set. Dividing by eligible would fold the unverifiable rows
    // into the denominator, so the rate would fall as the cross-check's blind spot
    // widened — the movement no reader could attribute. Null when nothing was
    // adjudicated, so an all-blind window reads "—" rather than a clean 0.
    overall_uncorroborated_rate: safeRatio(
      uncorroboratedTotal,
      corroboratedTotal + uncorroboratedTotal,
    ),
  };
}

export function rowToStyleRefAgentSummary(
  row: StyleRefAgentDbRow,
): ImprovementStyleRefAgentRow {
  const emissionCount = bigintToNumber(row.emission_count);
  const emissionTotal = bigintToNumber(row.emission_total);
  const corroborated = bigintToNumber(row.corroborated_count);
  const uncorroborated = bigintToNumber(row.uncorroborated_count);
  const unverifiable = bigintToNumber(row.unverifiable_count);
  return {
    agent: row.agent,
    emission_count: emissionCount,
    emission_total: emissionTotal,
    emission_rate: safeRatio(emissionCount, emissionTotal),
    corroborated_count: corroborated,
    uncorroborated_count: uncorroborated,
    unverifiable_count: unverifiable,
    eligible_count: corroborated + uncorroborated + unverifiable,
  };
}

// Null-safe ratio — null when denominator = 0 (FE skips render of "0/0" → "—").
function safeRatio(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  // 4-decimal precision matches haiku_skipped_rate convention (loadImprovementStats).
  return Number((numerator / denominator).toFixed(4));
}
