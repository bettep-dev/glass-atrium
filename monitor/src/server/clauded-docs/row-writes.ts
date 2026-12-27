// Row writes of monitor.documents: the insert of a new row (which also closes the row it
// supersedes), the compare-and-set update of one row, the status write that reaches one
// row or its whole group, and the delete of one row. Each function is one statement; the routes file owns the body-file
// writes, the rollback, the replies and the order the statements run in.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type {
  AudienceLiteral,
  CreateClaudedDocBody,
  DocStatusLiteral,
  LastStatusModel,
  UpdateClaudedDocBody,
} from "../types/clauded-docs.js";
import { CLAUDED_DOC_SELECT_COLUMNS, type ClaudedDocDbRow } from "./row.js";
import { getLastStatusModel } from "./stages.js";

// What a body yields for its row: the hash that identifies the content and the text the
// search index reads.
export interface ConversionResult {
  contentHash: string;
  indexableText: string;
}

export interface InsertClaudedDocArgs {
  parsed: CreateClaudedDocBody;
  createdAt: Date;
  conversion: ConversionResult;
  // Absolute body-file path (extension = body kind). DB column `html_path` is
  // reused as the SoT for any kind (html / md / yaml / json / txt) — avoids a
  // separate column.
  bodyPath: string;
  // Exposure bit decided by parseCreateBody; null = unspecified (read-side
  // computeResponseAudience normalizes to the format default).
  audience: AudienceLiteral | null;
  // null = chain root · bigint = predecessor id (existence already verified).
  // When set, the same INSERT statement (CTE) auto-transitions the predecessor
  // doc_status → 'done'.
  supersedesId: bigint | null;
  // Work stage (POST default = the first stage); always passed explicitly to
  // avoid relying on the silent DB default.
  docStatus: DocStatusLiteral;
  // Model id behind this row's opening status · null = unknown.
  lastStatusModel: LastStatusModel;
  // Group folder linkage. null = ungrouped (new row is its own root) · bigint =
  // FK-validated root id.
  folderId: bigint | null;
}

/**
 * Single-statement INSERT … RETURNING. Throws on DB error so the caller can trigger the FS
 * rollback path (thin wrapper — rollback orchestration lives next to the handler).
 * md_copy_path / last_synced_at are always NULL for new rows (no MD companion).
 *
 * CTE branch: supersedesId === null → plain INSERT; !== null → single-statement CTE that also
 * UPDATEs the predecessor doc_status → 'done' (no transaction — one PG statement is one
 * snapshot; idempotent if already done; a missing predecessor is FK-blocked at INSERT).
 */
export async function insertClaudedDocRow(
  prisma: PrismaClient,
  args: InsertClaudedDocArgs,
): Promise<ClaudedDocDbRow> {
  const { parsed, createdAt, conversion, bodyPath, audience, supersedesId, docStatus, lastStatusModel, folderId } = args;
  // supersedesId null → plain INSERT. Otherwise a single-statement CTE: `WITH ins AS (...
  // RETURNING *)` feeds the follow-up `_upd AS (UPDATE ... RETURNING 1)` (side-effect only);
  // the final SELECT returns ins columns. RETURNING set matches the SELECT/UPDATE/DELETE sites
  // (drift guard).
  const rows = supersedesId === null
    ? await prisma.$queryRaw<ClaudedDocDbRow[]>`
        INSERT INTO monitor.documents
          (title, author, created_at, content_hash, html_path,
           md_copy_path, indexable_text, last_synced_at, audience, supersedes_id,
           doc_status, last_status_model, folder_id)
        VALUES (
          ${parsed.title},
          ${parsed.author},
          ${createdAt},
          ${conversion.contentHash},
          ${bodyPath},
          ${null},
          ${conversion.indexableText},
          ${null},
          ${audience},
          ${null},
          ${docStatus}::monitor."DocStatus",
          ${lastStatusModel},
          ${folderId}
        )
        RETURNING ${CLAUDED_DOC_SELECT_COLUMNS}
      `
    : await prisma.$queryRaw<ClaudedDocDbRow[]>`
        WITH ins AS (
          INSERT INTO monitor.documents
            (title, author, created_at, content_hash, html_path,
             md_copy_path, indexable_text, last_synced_at, audience, supersedes_id,
             doc_status, last_status_model, folder_id)
          VALUES (
            ${parsed.title},
            ${parsed.author},
            ${createdAt},
            ${conversion.contentHash},
            ${bodyPath},
            ${null},
            ${conversion.indexableText},
            ${null},
            ${audience},
            ${supersedesId},
            ${docStatus}::monitor."DocStatus",
            ${lastStatusModel},
            ${folderId}
          )
          RETURNING ${CLAUDED_DOC_SELECT_COLUMNS}
        ),
        _upd AS (
          UPDATE monitor.documents
          SET doc_status = 'done'::monitor."DocStatus",
              -- the close is the superseding caller's status action; an already-done row is not moved
              last_status_model = CASE WHEN doc_status::text = 'done'
                                       THEN last_status_model ELSE ${lastStatusModel} END
          WHERE id = ${supersedesId}
          RETURNING 1
        )
        SELECT * FROM ins
      `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("INSERT did not return a row");
  }
  return row;
}

export interface UpdateClaudedDocArgs {
  id: number;
  parsed: UpdateClaudedDocBody;
  existing: ClaudedDocDbRow;
  conversion: ConversionResult;
  // New absolute path when an audience change requires a body-extension swap.
  // null = keep path (in-place update, same audience).
  newBodyPath: string | null;
  // New value on audience reclassification · null = keep (not mutated in UPDATE).
  newAudience: AudienceLiteral | null;
}

// Typed outcome of the atomic compare-and-set UPDATE. `cas_conflict`
// = the guarded WHERE matched no row (deleted or hash moved after the fast-path
// check) → the caller re-SELECTs + rolls the body file back, never a generic 5xx.
export type UpdateRowResult =
  | { kind: "updated"; row: ClaudedDocDbRow }
  | { kind: "cas_conflict" };

/**
 * Single-statement UPDATE … RETURNING with an atomic compare-and-set guard on the
 * CLIENT-supplied expected_hash (it closes the TOCTOU window between the fast-path
 * check and this write for a writer outside this process; the routes file runs its own
 * writes of one document one at a time). Throws on DB error so the caller triggers
 * the restoreHtmlBody rollback; a guarded-WHERE miss returns a typed cas_conflict
 * (not a throw) so the caller can re-SELECT to resolve delete vs. race.
 *
 * last_synced_at is fixed NULL (it tracked MD companion sync, now meaningless);
 * md_copy_path is left untouched for legacy-row compatibility.
 *
 * newBodyPath / newAudience branches:
 *   - newBodyPath !== null → also update html_path (audience change → `.html`↔`.md` swap)
 *   - newAudience !== null → update audience column (reclassify)
 *   - both null → plain PUT (title / content_hash / indexable_text / doc_status)
 *
 * RETURNING must include audience — omitting it forces audience=null in the
 * response; column set matches SELECT/INSERT.
 */
export async function updateClaudedDocRow(
  prisma: PrismaClient,
  args: UpdateClaudedDocArgs,
): Promise<UpdateRowResult> {
  const { id, parsed, existing, conversion, newBodyPath, newAudience } = args;
  const titleNew = parsed.title ?? existing.title;
  // Resolve values here (no SQL-side branching) to keep Prisma
  // binding safe — every branch SETs the same column set.
  const htmlPathNew = newBodyPath ?? existing.html_path;
  const audienceNew = newAudience ?? existing.audience;
  // doc_status unspecified → keep existing. This function handles body+meta only;
  // group cascade fires separately via cascadeUpdateDocStatus.
  const docStatusNew = parsed.doc_status ?? (existing.doc_status as DocStatusLiteral);
  const lastStatusModelNew = getLastStatusModel(parsed, existing);
  const rows = await prisma.$queryRaw<ClaudedDocDbRow[]>`
    UPDATE monitor.documents
    SET
      title = ${titleNew},
      doc_status = ${docStatusNew}::monitor."DocStatus",
      last_status_model = ${lastStatusModelNew},
      content_hash = ${conversion.contentHash},
      indexable_text = ${conversion.indexableText},
      html_path = ${htmlPathNew},
      audience = ${audienceNew},
      last_synced_at = ${null}
    WHERE id = ${BigInt(id)} AND content_hash = ${parsed.expected_hash}
    RETURNING ${CLAUDED_DOC_SELECT_COLUMNS}
  `;
  const row = rows[0];
  // Guarded-WHERE miss ⟺ the row was deleted OR its content_hash moved after the
  // fast-path check (a lost optimistic-lock race). Signal a typed conflict — the
  // caller re-SELECTs to roll the already-overwritten body back and reply.
  if (row === undefined) {
    return { kind: "cas_conflict" };
  }
  return { kind: "updated", row };
}

/** One row the status write changed, as its RETURNING gives it. */
export interface CascadeRow {
  id: bigint;
  doc_status: string;
  folder_id: bigint | null;
}

export interface DocStatusWriteOptions {
  /** Model id behind this status action · null = unknown. */
  lastStatusModel: LastStatusModel;
  /** true → the target's folder_id peers move too · false → the target row alone. */
  cascadeToGroup: boolean;
  /**
   * Optional CAS guard on the TARGET row (cascade-only PUT path). When set, an empty
   * RETURNING signals the target's content_hash moved / row deleted since fetch → caller
   * resolves 409/404. The body-changed path omits it (updateClaudedDocRow already advanced
   * the hash, so its own WHERE carried the guard).
   */
  expectedHash?: string;
}

/**
 * Status-write UPDATE CTE, in one of two radii per `cascadeToGroup` (isCascadeTransition):
 * the target row alone, or the target plus every same-folder_id row.
 *
 * Single-statement CTE:
 *   - target: id → folder_id (subquery-cached, race-safe)
 *   - cascade_targets: the target id, plus its folder_id peers when the radius is the group
 *   - UPDATE … WHERE id IN (cascade_targets) RETURNING id, doc_status, folder_id
 *
 * Caller derives cascade_count from the RETURNING row count. This writes the status columns
 * only — other mutations go through updateClaudedDocRow (SRP).
 */
export async function cascadeUpdateDocStatus(
  prisma: PrismaClient,
  id: number,
  newStatus: DocStatusLiteral,
  options: DocStatusWriteOptions,
): Promise<CascadeRow[]> {
  const { lastStatusModel, cascadeToGroup, expectedHash } = options;
  const targetGuard =
    expectedHash === undefined
      ? Prisma.empty
      : Prisma.sql`AND content_hash = ${expectedHash}`;
  const peers = cascadeToGroup
    ? Prisma.sql`OR folder_id = (SELECT folder_id FROM target WHERE folder_id IS NOT NULL)`
    : Prisma.empty;
  return prisma.$queryRaw<CascadeRow[]>`
    WITH target AS (
      SELECT id, folder_id FROM monitor.documents WHERE id = ${BigInt(id)} ${targetGuard}
    ),
    cascade_targets AS (
      SELECT id FROM monitor.documents
      WHERE id = (SELECT id FROM target) ${peers}
    )
    UPDATE monitor.documents
    SET doc_status = ${newStatus}::monitor."DocStatus",
        last_status_model = ${lastStatusModel}
    WHERE id IN (SELECT id FROM cascade_targets)
    RETURNING id, doc_status::text AS doc_status, folder_id
  `;
}

/** Deletes the row with this id and returns it as it was, or undefined when no row had that id. */
export async function deleteDocRow(prisma: PrismaClient, id: number): Promise<ClaudedDocDbRow | undefined> {
  const rows = await prisma.$queryRaw<ClaudedDocDbRow[]>`
    DELETE FROM monitor.documents
    WHERE id = ${BigInt(id)}
    RETURNING ${CLAUDED_DOC_SELECT_COLUMNS}
  `;
  return rows[0];
}
