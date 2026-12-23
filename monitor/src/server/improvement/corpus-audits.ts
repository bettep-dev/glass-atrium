// Reads for GET /api/improvement/corpus-audits: core.autoagent_corpus_audits,
// the per-cycle corpus-growth series. The route parses the request and builds
// the reply (routes/improvement.ts).

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type { ImprovementCorpusAuditRow } from "../types/improvement.js";

// cycle_date / latest_cycle_date arrive pre-rendered as text: a DATE carries no
// timezone, so letting the driver hand back a local-midnight Date would shift the
// day across the UTC boundary on any non-UTC host.
interface CorpusAuditDbRow {
  id: bigint;
  cycle_date: string;
  word_count: number;
  token_estimate: number;
  file_count: number;
  seeded_threshold: number;
  gate_pass_count: number;
  gate_trip_count: number;
  gate_total_count: number;
  trend_delta: number | null;
  trend_alert: boolean;
  absolute_alert: boolean;
  compliance_rate: number | null;
  override_rate: number | null;
  indexed_at: Date;
}

interface CorpusAuditAggDbRow {
  total: bigint;
  latest_cycle_date: string | null;
}

export interface CorpusAuditsResult {
  totalAudits: number;
  latestCycleDate: string | null;
  audits: ImprovementCorpusAuditRow[];
}

export async function loadCorpusAudits(
  prisma: PrismaClient,
  limit: number,
): Promise<CorpusAuditsResult> {
  const [aggRows, auditRows] = await Promise.all([
    prisma.$queryRaw<CorpusAuditAggDbRow[]>`
      SELECT COUNT(*)::bigint AS total,
             to_char(MAX(cycle_date), 'YYYY-MM-DD') AS latest_cycle_date
      FROM core.autoagent_corpus_audits
    `,
    // compliance_rate / override_rate are REAL and stay nullable end to end —
    // a null is insufficient data, never a measured zero.
    prisma.$queryRaw<CorpusAuditDbRow[]>`
      SELECT id,
             to_char(cycle_date, 'YYYY-MM-DD') AS cycle_date,
             word_count, token_estimate, file_count, seeded_threshold,
             gate_pass_count, gate_trip_count, gate_total_count,
             trend_delta, trend_alert, absolute_alert,
             compliance_rate::float8 AS compliance_rate,
             override_rate::float8 AS override_rate,
             indexed_at
      FROM core.autoagent_corpus_audits
      ORDER BY cycle_date DESC
      LIMIT ${limit}
    `,
  ]);

  const aggRow = aggRows[0];
  const audits = auditRows.map(rowToCorpusAudit);
  return {
    totalAudits: aggRow === undefined ? 0 : bigintToNumber(aggRow.total),
    latestCycleDate: aggRow === undefined ? null : aggRow.latest_cycle_date,
    audits,
  };
}

function rowToCorpusAudit(row: CorpusAuditDbRow): ImprovementCorpusAuditRow {
  return {
    id: bigintToNumber(row.id),
    cycle_date: row.cycle_date,
    word_count: row.word_count,
    token_estimate: row.token_estimate,
    file_count: row.file_count,
    seeded_threshold: row.seeded_threshold,
    gate_pass_count: row.gate_pass_count,
    gate_trip_count: row.gate_trip_count,
    gate_total_count: row.gate_total_count,
    trend_delta: row.trend_delta,
    trend_alert: row.trend_alert,
    absolute_alert: row.absolute_alert,
    compliance_rate: row.compliance_rate,
    override_rate: row.override_rate,
    indexed_at: row.indexed_at.toISOString(),
  };
}
