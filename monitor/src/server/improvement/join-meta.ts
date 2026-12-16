// join_meta of the improvement main view: the outcome agents that a windowed
// proposal targets, and the count of proposals without such an agent.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type { ImprovementJoinMeta, ImprovementProposalRow } from "../types/improvement.js";
import { buildProposalWhere } from "./filters.js";

interface AgentJoinRow {
  agent: string;
}

// join_meta.linked_agent_count — DISTINCT outcome agents whose `agent`
// appears in proposals.target_agent for the same window. Coarse linkage (no
// proposal id → outcome id FK exists in the schema); used as a sanity counter.
export function fetchLinkedAgentRows(
  prisma: PrismaClient,
  outcomeWhere: Prisma.Sql,
  windowDays: number,
  canonicalKeys: ReadonlyArray<string>,
): Promise<AgentJoinRow[]> {
  return prisma.$queryRaw<AgentJoinRow[]>`
    SELECT DISTINCT o.agent
    FROM core.outcomes o
    ${outcomeWhere}
      AND EXISTS (
        SELECT 1
        FROM core.autoagent_proposals p
        ${buildProposalWhere(windowDays, null, null, canonicalKeys)}
          AND p.target_agent = o.agent
      )
  `;
}

export function buildJoinMeta(
  linkedAgentRows: AgentJoinRow[],
  proposals: ImprovementProposalRow[],
): ImprovementJoinMeta {
  // orphan_proposals = proposals whose target_agent has zero outcome records
  // in the window (proposal exists but no observable behavioural trace).
  const linkedAgents = new Set(linkedAgentRows.map((r) => r.agent));
  const orphanProposals = proposals.filter(
    (p) => p.target_agent === null || !linkedAgents.has(p.target_agent),
  ).length;
  const joinMeta: ImprovementJoinMeta = {
    linked_agent_count: linkedAgents.size,
    orphan_proposals: orphanProposals,
  };
  return joinMeta;
}
