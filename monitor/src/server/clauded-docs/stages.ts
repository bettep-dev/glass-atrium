// The work-stage vocabulary of monitor.documents: the stage list, what a write and a read filter
// accept, how a stored token reads, the SQL fragments that rank and filter by stage, and when a
// status write is a move and when it cascades to the row's group.

import { Prisma } from "../../generated/prisma/client.js";
import type { DocStageLiteral, DocStatusFilterLiteral, DocStatusLiteral } from "../types/clauded-docs.js";

// Work stages in screen order. The last one is terminal — the only transition that cascades.
export const DOC_STAGES: readonly DocStageLiteral[] = [
  "doc_review", "implementing", "impl_review", "impl_done", "done",
];

export const INITIAL_DOC_STAGE: DocStageLiteral = "doc_review";
const TERMINAL_DOC_STAGE: DocStageLiteral = "done";
// Retired in-flight token — still accepted and read, always normalised to INITIAL_DOC_STAGE.
const RETIRED_STAGE_ALIAS: DocStatusLiteral = "progress";

// A row's 1-based rank in DOC_STAGES, the retired alias folded onto the first stage so an
// un-backfilled row ranks as itself rather than as NULL. Window-aggregated per group, it is
// what lets a group row state its least-advanced member stage instead of the representative's.
export const STAGE_RANK_SQL: Prisma.Sql = Prisma.sql`array_position(
  ARRAY[${Prisma.join(DOC_STAGES.map((stage) => Prisma.sql`${stage}::text`))}],
  CASE WHEN doc_status::text = 'progress' THEN ${INITIAL_DOC_STAGE}::text ELSE doc_status::text END
)`;

// Accepted on a WRITE. The retired in-flight alias stays accepted so a not-yet-updated writer
// keeps working, but it normalises to the first stage — only stages are ever stored.
export const WRITE_DOC_STATUSES: ReadonlySet<DocStatusLiteral> = new Set<DocStatusLiteral>([
  ...DOC_STAGES, RETIRED_STAGE_ALIAS,
]);

// Accepted on a READ filter = the write set plus the 'open' pseudo-value. The read set is
// deliberately the wider of the two: a read narrower than what rows hold drops them, and this
// is what lets the widened read deploy ahead of the enum migration rather than after it.
export const DOC_STATUS_READ_FILTERS: ReadonlySet<DocStatusFilterLiteral> =
  new Set<DocStatusFilterLiteral>([...WRITE_DOC_STATUSES, "open"]);

/**
 * Stored token → the stage it reads as; null = a token no stage covers (drift-defensive drop).
 * The retired alias resolves to the first stage rather than being dropped.
 */
export function normalizeStoredStage(stored: string): DocStageLiteral | null {
  if (stored === RETIRED_STAGE_ALIAS) return INITIAL_DOC_STAGE;
  return (DOC_STAGES as readonly string[]).includes(stored) ? (stored as DocStageLiteral) : null;
}

/**
 * A group's member ranks → the stage its row renders and whether every member sits there.
 * The least-advanced member decides, since the representative is picked by display_order and
 * so says nothing about how far the group has moved; an out-of-range rank (a token no stage
 * covers) keeps the representative's own stage rather than emptying the cell.
 */
export function getGroupStage(
  minRank: number,
  maxRank: number,
  fallback: DocStageLiteral,
): { stage: DocStageLiteral; uniform: boolean } {
  return { stage: DOC_STAGES[minRank - 1] ?? fallback, uniform: minRank === maxRank };
}

/**
 * doc_status filter value → its WHERE fragment. 'open' is every stage but the terminal one;
 * the first stage also matches the stored alias, else those rows vanish from that chip.
 */
export function getDocStatusFilterSql(filter: DocStatusFilterLiteral): Prisma.Sql {
  if (filter === "open") return Prisma.sql`doc_status::text <> ${TERMINAL_DOC_STAGE}`;
  if (filter === INITIAL_DOC_STAGE || filter === RETIRED_STAGE_ALIAS) {
    return Prisma.sql`doc_status::text IN (${INITIAL_DOC_STAGE}, 'progress')`;
  }
  return Prisma.sql`doc_status::text = ${filter}`;
}

/**
 * doc_status filter value → its predicate on a group's `min_stage_rank`, the group-level twin of
 * getDocStatusFilterSql: a group sits at its least-advanced member, so it is open while any
 * member is and done only when every member is — the same meaning the chip counts use.
 */
export function getGroupStageFilterSql(filter: DocStatusFilterLiteral): Prisma.Sql {
  const terminalRank = DOC_STAGES.indexOf(TERMINAL_DOC_STAGE) + 1;
  if (filter === "open") return Prisma.sql`min_stage_rank IS DISTINCT FROM ${terminalRank}`;
  const stage = normalizeStoredStage(filter);
  // rank 0 is never assigned → a filter no stage covers matches no group
  return Prisma.sql`min_stage_rank = ${stage === null ? 0 : DOC_STAGES.indexOf(stage) + 1}`;
}

/**
 * Whether a status write cascades to the row's group. Only the terminal transition does:
 * closing a chain closes it whole, and every other move touches the one document.
 */
export function isCascadeTransition<T extends { folder_id: bigint | null; doc_status: string }>(
  newStatus: DocStatusLiteral | undefined,
  existing: T,
): existing is T & { folder_id: bigint } {
  if (newStatus === undefined || existing.folder_id === null) return false;
  if (newStatus !== TERMINAL_DOC_STAGE) return false;
  return normalizeStoredStage(existing.doc_status) !== TERMINAL_DOC_STAGE;
}

/**
 * Whether this write MOVES the row's stage — the one predicate the cascade radius and the actor
 * attribution both key on. A PUT echoing the stored stage is a body re-emit, not a status action.
 */
export function isStatusAction(
  newStatus: DocStatusLiteral | undefined,
  existing: { doc_status: string },
): boolean {
  return newStatus !== undefined && newStatus !== normalizeStoredStage(existing.doc_status);
}

/**
 * The actor stored for a write. The model is a property OF the status action — a move carrying
 * none has an unknown actor (null), never the previous action's model; every non-moving write,
 * a status-less body PUT and a status ECHO alike, keeps the stored one.
 */
export function getLastStatusModel(
  parsed: { doc_status?: DocStatusLiteral; last_status_model?: string | null },
  existing: { doc_status: string; last_status_model: string | null },
): string | null {
  if (!isStatusAction(parsed.doc_status, existing)) return existing.last_status_model;
  return parsed.last_status_model ?? null;
}
