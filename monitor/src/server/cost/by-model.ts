// Per-model token and cost totals of the cost screen, over core.cost_events.

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, decimalToNumber } from "../db-values.js";
import type { DayWindow } from "../timezone.js";
import type { CostByModelRow } from "../types/cost.js";

// cost-tracker.sh writes a session-tracking zero-row (model=NULL, tokens=0,
// parse_error=false) on every Stop-hook turn that fired with no LLM call
// (tool-only / multi-fire turns) — by-design, NOT a parse defect. The model
// attribution metric MUST exclude these so the rate reflects real LLM-call
// cost only; folded into 'unknown' they would count as unattributed LLM calls.
// IS DISTINCT FROM (not <>) keeps NULL-stop_reason legacy parse_error rows in
// the denominator — those are real unattributed events, unlike the zero-rows.
const SESSION_TRACKING_STOP_REASON = "no_assistant_in_turn";

// Subagent-scan sentinel rows carry model='<synthetic>' with zero tokens — not a
// real model bucket; excluded from by-model so the split reflects billable models.
const SYNTHETIC_MODEL = "<synthetic>";

interface ByModelRow {
  model: string;
  input_tokens: bigint;
  output_tokens: bigint;
  cache_read_tokens: bigint;
  cache_creation_tokens: bigint;
  cost_usd: Prisma.Decimal;
  session_count: bigint;
}

// COALESCE(model, 'unknown') folds residual NULL-model rows (legacy parse
// failures + real model-extract misses) into a single 'unknown' bucket. The
// by-design session-tracking zero-rows are excluded upfront (see
// SESSION_TRACKING_STOP_REASON) so 'unknown' reflects genuine attribution
// gaps, not no-LLM-call turns.
// subagent rows (kind='subagent') are INCLUDED — they carry their own model
// and real token usage (~69% of total tokens), so per-model totals must
// count them. The zero-row exclusion is scoped to kind='turn' because only
// turn rows carry the 'no_assistant_in_turn' marker; subagent rows have
// stop_reason NULL and would survive `IS DISTINCT FROM` regardless, but the
// explicit kind scope keeps the filter intent unambiguous.
export async function loadCostByModel(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<CostByModelRow[]> {
  const rows = await prisma.$queryRaw<ByModelRow[]>`
    SELECT
      COALESCE(model, 'unknown')          AS model,
      SUM(input_tokens)::bigint           AS input_tokens,
      SUM(output_tokens)::bigint          AS output_tokens,
      SUM(cache_read_tokens)::bigint      AS cache_read_tokens,
      SUM(cache_creation_tokens)::bigint  AS cache_creation_tokens,
      COALESCE(SUM(cost_usd), 0)::numeric(12,6) AS cost_usd,
      COUNT(DISTINCT session_id)::bigint  AS session_count
    FROM core.cost_events
    WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
      AND NOT (kind = 'turn'
               AND stop_reason IS NOT DISTINCT FROM ${SESSION_TRACKING_STOP_REASON})
      AND NOT (model IS NOT DISTINCT FROM ${SYNTHETIC_MODEL}
               AND input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens = 0)
    GROUP BY 1
    ORDER BY cost_usd DESC
  `;

  return rows.map((row) => ({
    model: row.model,
    input_tokens: bigintToNumber(row.input_tokens),
    output_tokens: bigintToNumber(row.output_tokens),
    cache_read_tokens: bigintToNumber(row.cache_read_tokens),
    cache_creation_tokens: bigintToNumber(row.cache_creation_tokens),
    cost_usd: decimalToNumber(row.cost_usd),
    session_count: bigintToNumber(row.session_count),
  }));
}
