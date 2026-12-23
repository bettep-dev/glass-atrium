// Reads for GET /api/improvement/correction-signals: core.correction_signals,
// the detection-quality table. The route parses the request and builds the
// reply (routes/improvement.ts).

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type {
  CorrectionSignalAgreement,
  CorrectionSignalRow,
} from "../types/improvement.js";

interface CorrectionSignalAggDbRow {
  total: bigint;
  both_matched: bigint;
  stage1_only: bigint;
  stage2_only: bigint;
  neither_matched: bigint;
  revision_delta_sum: bigint;
  // MAX over an integer column → integer; COALESCE(...,0) removes the null.
  revision_delta_max: number;
  latest_event_ts: Date | null;
}

interface CorrectionSignalDbRow {
  id: bigint;
  event_ts: Date;
  task_type: string;
  stage1_matched: boolean;
  stage2_matched: boolean;
  final_detected: boolean;
  revision_count_delta: number;
}

export interface CorrectionSignalsResult {
  agreement: CorrectionSignalAgreement;
  revision: { delta: { sum: number; max: number } };
  latestEventTs: string | null;
  signals: CorrectionSignalRow[];
}

export async function loadCorrectionSignals(
  prisma: PrismaClient,
  limit: number,
): Promise<CorrectionSignalsResult> {
  const [aggRows, signalRows] = await Promise.all([
    prisma.$queryRaw<CorrectionSignalAggDbRow[]>`
      SELECT
        COUNT(*)::bigint                                                      AS total,
        COUNT(*) FILTER (WHERE stage1_matched AND stage2_matched)::bigint     AS both_matched,
        COUNT(*) FILTER (WHERE stage1_matched AND NOT stage2_matched)::bigint AS stage1_only,
        COUNT(*) FILTER (WHERE NOT stage1_matched AND stage2_matched)::bigint AS stage2_only,
        COUNT(*) FILTER (WHERE NOT stage1_matched AND NOT stage2_matched)::bigint AS neither_matched,
        COALESCE(SUM(revision_count_delta), 0)::bigint                        AS revision_delta_sum,
        COALESCE(MAX(revision_count_delta), 0)::int                           AS revision_delta_max,
        MAX(event_ts)                                                         AS latest_event_ts
      FROM core.correction_signals
    `,
    prisma.$queryRaw<CorrectionSignalDbRow[]>`
      SELECT id, event_ts, task_type, stage1_matched, stage2_matched, final_detected, revision_count_delta
      FROM core.correction_signals
      ORDER BY event_ts DESC, id DESC
      LIMIT ${limit}
    `,
  ]);

  const agg = aggRows[0];
  const both = agg === undefined ? 0 : bigintToNumber(agg.both_matched);
  const stage1Only = agg === undefined ? 0 : bigintToNumber(agg.stage1_only);
  const stage2Only = agg === undefined ? 0 : bigintToNumber(agg.stage2_only);
  const agreement: CorrectionSignalAgreement = {
    both_matched: both,
    stage1_only: stage1Only,
    stage2_only: stage2Only,
    neither_matched: agg === undefined ? 0 : bigintToNumber(agg.neither_matched),
    compared_count: both + stage1Only + stage2Only,
    total: agg === undefined ? 0 : bigintToNumber(agg.total),
  };

  const signals = signalRows.map(rowToCorrectionSignal);
  return {
    agreement,
    revision: {
      delta: {
        sum: agg === undefined ? 0 : bigintToNumber(agg.revision_delta_sum),
        max: agg === undefined ? 0 : agg.revision_delta_max,
      },
    },
    latestEventTs:
      agg === undefined || agg.latest_event_ts === null
        ? null
        : agg.latest_event_ts.toISOString(),
    signals,
  };
}

function rowToCorrectionSignal(row: CorrectionSignalDbRow): CorrectionSignalRow {
  return {
    id: bigintToNumber(row.id),
    event_ts: row.event_ts.toISOString(),
    task_type: row.task_type,
    stage1_matched: row.stage1_matched,
    stage2_matched: row.stage2_matched,
    final_detected: row.final_detected,
    revision_count_delta: row.revision_count_delta,
  };
}
