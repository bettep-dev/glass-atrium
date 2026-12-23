// Agents screen, failure reasons: the breakage rows of one agent from
// core.outcomes, classified by a keyword table into cause categories with
// percentages that sum to 100. The query runs via $queryRaw template-tag
// (Prisma parameter binding → no injection). No request parsing and no HTTP
// status here — routes/agents.ts owns both.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { buildWindowFilter, type DayWindow } from "../timezone.js";
import type {
  AgentFailureReasonCategory,
  AgentFailureReasonResultType,
  AgentFailureReasonRow,
} from "../types/agents.js";
import { buildAgentMembershipFilter, loadCanonicalAgentKeys } from "./registry.js";

// Keyword-classification table — first-match-wins by array order, so most-specific
// failure modes come first (a hint with both "context" and "timeout" → context_overflow).
// Unmatched → implicit 'other'. Hard-coded because the keyword catalog IS the policy.
const FAILURE_KEYWORDS: ReadonlyArray<{
  category: Exclude<AgentFailureReasonCategory, "other">;
  keywords: ReadonlyArray<string>;
}> = [
  { category: "context_overflow", keywords: ["context", "token limit", "초과", "context window"] },
  { category: "rate_limit", keywords: ["rate limit", "429", "quota"] },
  { category: "api_timeout", keywords: ["timeout", "타임아웃", "504", "deadline exceeded"] },
  { category: "parse_error", keywords: ["parse", "json", "구문", "syntax"] },
  { category: "tool_failure", keywords: ["tool", "mcp", "exec", "execfile"] },
];

// /failure-reasons: per-breakage classification signals. concerns[] + summary
// carry the populated cause text (directive_hint is near-always NULL on breakage
// rows — classifying on it alone left the breakdown 100% 'other'). Pulled raw
// (one row per breakage) because the keyword table is JS-side.
interface FailureReasonDbRow {
  directive_hint: string | null;
  concerns: string[] | null;
  summary: string;
}

// `totalBreakages` is the row count for the requested result type — the
// denominator of every `pct` in `reasons`.
export interface FailureReasonsResult {
  reasons: AgentFailureReasonRow[];
  totalBreakages: number;
}

export async function loadFailureReasons(
  prisma: PrismaClient,
  dayWindow: DayWindow,
  agent: string,
  resultType: AgentFailureReasonResultType,
): Promise<FailureReasonsResult> {
  // Canonical-membership gate (registry SoT) — a non-registry `agent` query
  // param yields an empty breakdown, so the cause analysis is registry-only.
  // columnRef = default `agent`; fail-opens on an empty registry.
  const agentMembershipFilter = buildAgentMembershipFilter(
    await loadCanonicalAgentKeys(),
  );
  // Pull the classification-signal columns — classification is JS-side because
  // the keyword catalog lives there. result filter is parameterized to the
  // allowlist-validated resultType (fail | blocked) — Prisma binds it as a
  // value, so no result literal is interpolated into the SQL text.
  const rows = await prisma.$queryRaw<FailureReasonDbRow[]>`
    SELECT directive_hint, concerns, summary
    FROM core.outcomes
    WHERE ${buildWindowFilter(Prisma.sql`record_ts`, dayWindow)}
      AND result::text = ${resultType}
      AND agent = ${agent}
      ${agentMembershipFilter}
  `;

  // Breakage count for the requested result-type — denominator for pct.
  const totalBreakages = rows.length;
  // Bucket counts initialized to 0; classified rows increment one bucket.
  // Rows with no signal in any source column go to 'other'.
  const counts = new Map<AgentFailureReasonCategory, number>();
  for (const row of rows) {
    const category = classifyFailureReason(buildFailureReasonHaystack(row));
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }

  // emit only categories with count > 0; pct sums to 100.
  // Stable ordering: deterministic by keyword-table order, then 'other'.
  const allCategories: ReadonlyArray<AgentFailureReasonCategory> = [
    ...FAILURE_KEYWORDS.map((k) => k.category),
    "other",
  ];
  const reasons: AgentFailureReasonRow[] = [];
  for (const category of allCategories) {
    const count = counts.get(category) ?? 0;
    if (count === 0) continue;
    // Round to 1 dp; final row absorbs rounding drift so sum = 100 exactly.
    const pctRaw = totalBreakages === 0 ? 0 : (count / totalBreakages) * 100;
    reasons.push({ category, count, pct: Math.round(pctRaw * 10) / 10 });
  }
  rebalancePctSum(reasons);
  return { reasons, totalBreakages };
}

// Concatenated cause text per breakage row — concerns[] first (most specific),
// then summary, then directive_hint (legacy, near-always NULL).
function buildFailureReasonHaystack(row: FailureReasonDbRow): string {
  return [...(row.concerns ?? []), row.summary, row.directive_hint ?? ""]
    .join(" ")
    .trim();
}

function classifyFailureReason(signalText: string | null): AgentFailureReasonCategory {
  // No signal to classify against → bucket as 'other'.
  if (signalText === null || signalText.length === 0) {
    return "other";
  }
  const haystack = signalText.toLowerCase();
  for (const entry of FAILURE_KEYWORDS) {
    for (const keyword of entry.keywords) {
      if (haystack.includes(keyword)) {
        return entry.category;
      }
    }
  }
  return "other";
}

function rebalancePctSum(reasons: AgentFailureReasonRow[]): void {
  // After per-row Math.round to 1 dp, the sum can drift by ±0.1 across rows.
  // Absorb the drift in the LAST row so the `pct sum = 100` invariant holds
  // exactly. Mutates in place.
  if (reasons.length === 0) return;
  const total = reasons.reduce((acc, r) => acc + r.pct, 0);
  const drift = Math.round((100 - total) * 10) / 10;
  if (drift === 0) return;
  const last = reasons[reasons.length - 1];
  if (last !== undefined) {
    last.pct = Math.round((last.pct + drift) * 10) / 10;
  }
}
