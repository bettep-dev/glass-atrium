// Reject lifecycle split of the improvement main view: lifecycle, infra and
// quality buckets over the rejected and unadjudicated proposals.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type { ImprovementRejectBucketSummary } from "../types/improvement.js";
import { buildDaemonProvenanceFilter, buildProposalWhere } from "./filters.js";

// One reject-lifecycle bucket and the rows in it. Bucket is the SQL CASE label, so the
// three tokens below are its only possible values.
interface RejectBucketDbRow {
  bucket: string;
  row_count: bigint;
}

// The three reject-lifecycle bucket labels, shared by the SQL CASE that assigns them and
// the fold that reads them — one definition, both sides derived from it.
const REJECT_BUCKET_LIFECYCLE = "lifecycle";
const REJECT_BUCKET_INFRA = "infra";
const REJECT_BUCKET_QUALITY = "quality";

// Head of daemon_cycle_parts/failure_classes.py's _SUPERSEDE_REASON, stamped on a prior-cycle pending row that
// supersede_prior_pending_for_agent terminates. The tail carries the anchoring detail, so
// the marker is a prefix match. The rationale, never the status, separates a supersede row
// from other non-verdict rows, whether it carries 'rejected' or 'unadjudicated'.
const SUPERSEDE_RATIONALE_LIKE = "superseded by fresher per-agent proposal%";

// Head of daemon_cycle_parts/failure_classes.py's _PARKED_PATTERN_REASON — apply guard's unjudged reject, lifecycle like a supersede
const PARKED_PATTERN_RATIONALE_LIKE = "covering pattern parked before apply%";

// The daemon's own apply gate (is_apply_eligible_haiku_status / the daemon-apply
// `haiku_status LIKE 'ok%'` SELECT) reads an ok-prefixed status as "the model produced a
// usable diff". The quality bucket reuses that reading rather than enumerating skip
// tokens: a skip reason added upstream then books as infra, which is what it is, instead
// of silently inflating the quality count.
const HAIKU_OK_LIKE = "ok%";

// Reject lifecycle split. Tier is omitted for the same reason as the prose-only-add
// count above — the split is tier-independent.
//   - CASE order is the contract: a superseded or parked-pattern row carries
//     haiku_status 'ok', so the lifecycle arms must precede the quality arm or the
//     mechanical rows book as quality rejects (the defect).
//   - COALESCE on both columns keeps the CASE total: a NULL rationale or NULL status
//     compares NULL against LIKE and would otherwise fall through untyped.
//   - An unadjudicated row reached no verdict: past the lifecycle arms it is infra,
//     whatever its model status, so it precedes the quality arm too.
//   - status::text, never an enum literal: an install not yet migrated lacks the
//     unadjudicated label, and a literal cast to it fails the whole statement.
//   - The provenance filter drops updater-written release rows, which are not
//     rejections at all — the same guard the prose-only-add count carries.
//   - GROUP BY 1 (ordinal): the bucket labels are bind parameters, so a repeated
//     textual copy of the CASE would arrive as distinct placeholders (42803).
export function fetchRejectBucketRows(
  prisma: PrismaClient,
  windowDays: number,
  agent: string | null,
  canonicalKeys: ReadonlyArray<string>,
): Promise<RejectBucketDbRow[]> {
  return prisma.$queryRaw<RejectBucketDbRow[]>`
    SELECT
      CASE
        WHEN COALESCE(rationale, '') LIKE ${SUPERSEDE_RATIONALE_LIKE}
          THEN ${REJECT_BUCKET_LIFECYCLE}
        WHEN COALESCE(rationale, '') LIKE ${PARKED_PATTERN_RATIONALE_LIKE}
          THEN ${REJECT_BUCKET_LIFECYCLE}
        WHEN status::text = 'unadjudicated'
          THEN ${REJECT_BUCKET_INFRA}
        WHEN COALESCE(haiku_status, '') LIKE ${HAIKU_OK_LIKE}
          THEN ${REJECT_BUCKET_QUALITY}
        ELSE ${REJECT_BUCKET_INFRA}
      END AS bucket,
      COUNT(*)::bigint AS row_count
    FROM core.autoagent_proposals
    ${buildProposalWhere(windowDays, null, agent, canonicalKeys)}
    ${buildDaemonProvenanceFilter()}
      AND status::text IN ('rejected', 'unadjudicated')
    GROUP BY 1
    ORDER BY 1
  `;
}

// Folds the grouped bucket rows into the payload shape (exported for node:test).
// `total` sums the buckets rather than carrying its own count, so the partition holds by
// construction: a label outside the CASE's three cannot land in a bucket and inflate the
// total behind it.
export function buildRejectBucketSummary(
  rows: RejectBucketDbRow[],
  windowDays: number,
): ImprovementRejectBucketSummary {
  let infra = 0;
  let quality = 0;
  let lifecycle = 0;
  for (const row of rows) {
    const count = bigintToNumber(row.row_count);
    if (row.bucket === REJECT_BUCKET_LIFECYCLE) {
      lifecycle += count;
    } else if (row.bucket === REJECT_BUCKET_QUALITY) {
      quality += count;
    } else if (row.bucket === REJECT_BUCKET_INFRA) {
      infra += count;
    }
  }
  return {
    window_days: windowDays,
    infra_count: infra,
    quality_count: quality,
    lifecycle_count: lifecycle,
    total: infra + quality + lifecycle,
  };
}
