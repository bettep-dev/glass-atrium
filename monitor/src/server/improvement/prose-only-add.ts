// Per-agent prose-only-add count of the improvement main view.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type {
  ImprovementProseOnlyAddAgentRow,
  ImprovementProseOnlyAddSummary,
} from "../types/improvement.js";
import { buildDaemonProvenanceFilter, buildProposalWhere } from "./filters.js";

// Per-target-agent prose-only-add count row.
interface ProseOnlyAddAgentDbRow {
  target_agent: string | null;
  count: bigint;
}

// pre_verify_axes passenger key, daemon_cycle_parts/pre_verify_text.py PROSE_ONLY_ADD_AXIS_KEY.
const PROSE_ONLY_ADD_AXIS_KEY = "prose_only_add";

// Stated on the payload rather than left to the reader: the verdict is derived from
// the stored diff, which the daemon caps, so a longer patch whose removals fall past
// the cut classifies prose-only-add. Every count built on it is a floor.
const PROSE_ONLY_ADD_TRUNCATION_CAVEAT =
  "Floor, not a total — the verdict is derived from the stored diff, which is " +
  "truncated before classification, so a longer patch whose removals fall past the " +
  "cut is still classified prose-only-add.";

// prose-only-add rolling count, per target agent, over the same user window.
// Three predicates, each doing distinct work:
//   1. proposalWhere        — window + registry + agent drill-down (tier omitted:
//                             the verdict is tier-independent).
//   2. provenance filter    — drops updater-written release rows.
//   3. `->> = 'true'`       — counts a TRUE verdict only. An absent key reads NULL
//                             and a false verdict reads 'false'; neither counts,
//                             which is what keeps absence distinct from false.
export function fetchProseOnlyAddRows(
  prisma: PrismaClient,
  windowDays: number,
  agent: string | null,
  canonicalKeys: ReadonlyArray<string>,
): Promise<ProseOnlyAddAgentDbRow[]> {
  return prisma.$queryRaw<ProseOnlyAddAgentDbRow[]>`
    SELECT target_agent, COUNT(*)::bigint AS count
    FROM core.autoagent_proposals
    ${buildProposalWhere(windowDays, null, agent, canonicalKeys)}
    ${buildDaemonProvenanceFilter()}
      AND pre_verify_axes->>${PROSE_ONLY_ADD_AXIS_KEY} = 'true'
    GROUP BY target_agent
    ORDER BY target_agent
  `;
}

// Test-visible export (mirrors rowToProposalSummary pattern) for unit testing via
// node:test.
//
// NULL target_agent rows are dropped rather than folded into an "unknown" bucket: the
// count is defined per agent, and an unattributable row answers no per-agent question.
// Reachable only on the fail-open empty-registry path, where the membership gate is
// skipped.
export function buildProseOnlyAddSummary(
  rows: ProseOnlyAddAgentDbRow[],
  windowDays: number,
): ImprovementProseOnlyAddSummary {
  const agents: ImprovementProseOnlyAddAgentRow[] = [];
  let total = 0;
  for (const row of rows) {
    if (row.target_agent === null) {
      continue;
    }
    const count = bigintToNumber(row.count);
    agents.push({ agent: row.target_agent, count });
    total += count;
  }
  return {
    window_days: windowDays,
    agents,
    total,
    truncation_caveat: PROSE_ONLY_ADD_TRUNCATION_CAVEAT,
  };
}
