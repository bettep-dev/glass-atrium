// Reads for GET /api/improvement/loop-events: core.autoagent_loop_events, the
// per-cycle stage event stream. The route parses the request and builds the
// reply (routes/improvement.ts).

import type { PrismaClient } from "../../generated/prisma/client.js";
import { buildAgentMembershipFragment } from "../agents/registry.js";
import { bigintToNumber } from "../db-values.js";
import type {
  ImprovementLoopEventResultBucket,
  ImprovementLoopEventRow,
} from "../types/improvement.js";
import { toBareWhere } from "./membership-where.js";

interface LoopEventDbRow {
  id: bigint;
  event_ts: Date;
  agent: string;
  rice: number | null; // ::float8 cast (NULL preserved)
  eval_result: string;
  changes_added: number;
  changes_removed: number;
}

interface LoopEventResultDbRow {
  eval_result: string;
  count: bigint;
}

interface LoopEventAggDbRow {
  total: bigint;
  latest_event_ts: Date | null;
}

export interface LoopEventsResult {
  totalEvents: number;
  resultDistribution: ImprovementLoopEventResultBucket[];
  latestEventTs: string | null;
  events: ImprovementLoopEventRow[];
}

export async function loadLoopEvents(
  prisma: PrismaClient,
  limit: number,
  canonicalKeys: ReadonlyArray<string>,
): Promise<LoopEventsResult> {
  // T10 — registry-membership gate (columnRef default `agent`). All three
  // loop-events queries are no-WHERE, so the bare fragment is prefixed with its
  // own WHERE (omitted on an empty registry — fail-open). Gated consistently
  // (agg + result-distribution + event-list) so the KPI totals agree with the
  // registry-scoped event list. AutoagentLoopEvent.agent is NOT NULL.
  const agentFragment = buildAgentMembershipFragment(canonicalKeys);
  const agentWhere = toBareWhere(agentFragment);

  const [aggRows, resultRows, eventRows] = await Promise.all([
    prisma.$queryRaw<LoopEventAggDbRow[]>`
      SELECT COUNT(*)::bigint AS total, MAX(event_ts) AS latest_event_ts
      FROM core.autoagent_loop_events
      ${agentWhere}
    `,
    prisma.$queryRaw<LoopEventResultDbRow[]>`
      SELECT eval_result, COUNT(*)::bigint AS count
      FROM core.autoagent_loop_events
      ${agentWhere}
      GROUP BY eval_result
      ORDER BY count DESC
    `,
    // rice (Decimal) cast ::float8 → plain number | null on the raw map.
    // id DESC tie-breaks a shared event_ts — eval_result is part of the census key,
    // so one agent stamps a row per result at a single cycle instant and event_ts
    // alone leaves their order to the scan. id, not inserted_at: the migration's `DEFAULT now()`
    // stamps every pre-existing row with the one migration instant, so
    // inserted_at carries no ordering for them and id is their only history.
    prisma.$queryRaw<LoopEventDbRow[]>`
      SELECT id, event_ts, agent, rice::float8 AS rice, eval_result, changes_added, changes_removed
      FROM core.autoagent_loop_events
      ${agentWhere}
      ORDER BY event_ts DESC, id DESC
      LIMIT ${limit}
    `,
  ]);

  const aggRow = aggRows[0];
  const events = eventRows.map(rowToLoopEventSummary);
  return {
    totalEvents: aggRow === undefined ? 0 : bigintToNumber(aggRow.total),
    resultDistribution: resultRows.map(rowToLoopEventResultBucket),
    latestEventTs: aggRow === undefined || aggRow.latest_event_ts === null
      ? null
      : aggRow.latest_event_ts.toISOString(),
    events,
  };
}

function rowToLoopEventSummary(row: LoopEventDbRow): ImprovementLoopEventRow {
  return {
    id: bigintToNumber(row.id),
    event_ts: row.event_ts.toISOString(),
    agent: row.agent,
    rice: row.rice,
    eval_result: row.eval_result,
    changes_added: row.changes_added,
    changes_removed: row.changes_removed,
  };
}

function rowToLoopEventResultBucket(
  row: LoopEventResultDbRow,
): ImprovementLoopEventResultBucket {
  return {
    eval_result: row.eval_result,
    count: bigintToNumber(row.count),
  };
}
