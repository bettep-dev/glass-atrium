// stop_reason distribution and num_turns aggregates of the cost screen, over
// core.cost_events.

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber, decimalToNumber } from "../db-values.js";
import type { DayWindow } from "../timezone.js";
import type { StopReasonBucket, TurnStatsRow } from "../types/cost.js";

interface SessionTurnsDbRow {
  avg_turns_per_session: Prisma.Decimal | null;
  turn_session_count: bigint;
}

interface StopReasonDbRow {
  // COALESCE(stop_reason, 'unknown') — never NULL in the mapped row.
  stop_reason: string;
  event_count: bigint;
  session_count: bigint;
}

interface TurnStatsDbRow {
  // SUM/MAX over num_turns > 0 events; all NULL when no qualifying row exists.
  total_turns: bigint | null;
  avg_turns: Prisma.Decimal | null;
  max_turns: number | null;
  turn_event_count: bigint;
  stop_reason_session_count: bigint;
}

export interface TurnStats {
  stopReasons: StopReasonBucket[];
  stopReasonSessionCount: number;
  turns: TurnStatsRow;
}

// Surfaces two collected-but-previously-unqueried columns:
//   - stop_reason distribution → tool-only-turn counts ('no_assistant_in_turn'
//     zero-rows) vs real LLM turns ('end_turn'), folding NULL → 'unknown'.
//   - num_turns aggregate, restricted to num_turns > 0 so the by-design
//     tool-only zero-rows do NOT deflate the average.
// duration_ms deliberately omitted — 100% zero in production (collected but
// never populated), so an aggregate would be a misleading flat zero.
// kind='turn' filter REQUIRED on both queries — subagent rows (kind='subagent',
// stop_reason NULL, num_turns 0) are not turns; without the filter they would
// appear as an 'unknown' stop_reason bucket and dilute the turn metrics.
export async function loadTurnStats(
  prisma: PrismaClient,
  dayWindow: DayWindow,
): Promise<TurnStats> {
  const [stopReasonRows, turnRows, sessionTurnRows] = await Promise.all([
    prisma.$queryRaw<StopReasonDbRow[]>`
      SELECT
        COALESCE(stop_reason, 'unknown')   AS stop_reason,
        COUNT(*)::bigint                   AS event_count,
        COUNT(DISTINCT session_id)::bigint AS session_count
      FROM core.cost_events
      WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
        AND kind = 'turn'
      GROUP BY 1
      ORDER BY event_count DESC
    `,
    prisma.$queryRaw<TurnStatsDbRow[]>`
      SELECT
        SUM(num_turns) FILTER (WHERE num_turns > 0)::bigint        AS total_turns,
        AVG(num_turns) FILTER (WHERE num_turns > 0)::numeric(10,4) AS avg_turns,
        MAX(num_turns) FILTER (WHERE num_turns > 0)               AS max_turns,
        COUNT(*) FILTER (WHERE num_turns > 0)::bigint             AS turn_event_count,
        COUNT(DISTINCT session_id)::bigint                        AS stop_reason_session_count
      FROM core.cost_events
      WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
        AND kind = 'turn'
    `,
    // True per-session aggregate (SUM per session, then AVG) — the per-event
    // mean understates session-level turn budgets when sessions multi-fire.
    prisma.$queryRaw<SessionTurnsDbRow[]>`
      SELECT
        AVG(session_turns)::numeric(10,4) AS avg_turns_per_session,
        COUNT(*)::bigint                  AS turn_session_count
      FROM (
        SELECT SUM(num_turns) AS session_turns
        FROM core.cost_events
        WHERE event_date BETWEEN ${dayWindow.firstDay} AND ${dayWindow.lastDay}
          AND kind = 'turn'
          AND num_turns > 0
        GROUP BY session_id
      ) s
    `,
  ]);

  const turnRow = turnRows[0];
  const sessionTurnRow = sessionTurnRows[0];
  if (turnRow === undefined || sessionTurnRow === undefined) {
    throw new Error("turn-stats aggregate query returned no row");
  }

  const stopReasons: StopReasonBucket[] = stopReasonRows.map((row) => ({
    stop_reason: row.stop_reason,
    event_count: bigintToNumber(row.event_count),
    session_count: bigintToNumber(row.session_count),
  }));

  // All-NULL aggregate (no num_turns > 0 row in window) → zero-valued shape so
  // the FE charts without nullish handling, mirroring parse-errors error_ratio.
  const turns: TurnStatsRow = {
    total_turns: turnRow.total_turns === null ? 0 : bigintToNumber(turnRow.total_turns),
    avg_turns: turnRow.avg_turns === null ? 0 : decimalToNumber(turnRow.avg_turns),
    max_turns: turnRow.max_turns ?? 0,
    turn_event_count: bigintToNumber(turnRow.turn_event_count),
    avg_turns_per_session:
      sessionTurnRow.avg_turns_per_session === null
        ? 0
        : decimalToNumber(sessionTurnRow.avg_turns_per_session),
    turn_session_count: bigintToNumber(sessionTurnRow.turn_session_count),
  };

  return {
    stopReasons,
    stopReasonSessionCount: bigintToNumber(turnRow.stop_reason_session_count),
    turns,
  };
}
