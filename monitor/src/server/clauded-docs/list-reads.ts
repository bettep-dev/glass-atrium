// The two list reads of monitor.documents: the flat page of rows (optionally the members of
// one group) and the page of groups with its counts, plus the mapping of each row shape to
// its response row.

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type { ClaudedDocGroup, ClaudedDocSummary, DocStatusFilterLiteral } from "../types/clauded-docs.js";
import { HIDDEN_AUDIENCE_SQL, computeResponseAudience } from "./audience.js";
import { formatFromPath } from "./format.js";
import { CLAUDED_DOC_SELECT_COLUMNS, type ClaudedDocDbRow } from "./row.js";
import {
  getDocStatusFilterSql,
  getGroupStage,
  getGroupStageFilterSql,
  normalizeStoredStage,
  STAGE_RANK_SQL,
} from "./stages.js";

export interface DocListQuery {
  docStatuses: DocStatusFilterLiteral[] | null;
  author: string | null;
  folderId: number | null;
  limit: number;
  offset: number;
}

/** One page of rows matching the filters, and the count of all rows that match. */
export async function loadDocListPage(
  prisma: PrismaClient, query: DocListQuery,
): Promise<{ rows: ClaudedDocDbRow[]; total: bigint }> {
  const fragments: Prisma.Sql[] = [];
  if (query.docStatuses !== null) {
    fragments.push(Prisma.join(query.docStatuses.map(getDocStatusFilterSql), " OR ", "(", ")"));
  }
  if (query.author !== null) {
    fragments.push(Prisma.sql`author = ${query.author}`);
  }
  if (query.folderId !== null) {
    fragments.push(Prisma.sql`folder_id = ${BigInt(query.folderId)}`);
  }
  const where = fragments.length === 0 ? Prisma.empty : Prisma.join(fragments, " AND ", "WHERE ");

  // ?folder_id=X (group member detail) → order by explicit display_order, NULL falls back to created_at.
  // plain list (no folder_id) → created_at DESC, id DESC.
  const orderBy = query.folderId !== null
    ? Prisma.sql`ORDER BY display_order ASC NULLS LAST, created_at ASC, id ASC`
    : Prisma.sql`ORDER BY created_at DESC, id DESC`;

  const [rows, countRows] = await Promise.all([
    prisma.$queryRaw<ClaudedDocDbRow[]>`
      SELECT ${CLAUDED_DOC_SELECT_COLUMNS}
      FROM monitor.documents
      ${where}
      ${orderBy}
      LIMIT ${query.limit}
      OFFSET ${query.offset}
    `,
    prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT COUNT(*)::bigint AS total FROM monitor.documents ${where}
    `,
  ]);

  const totalRow = countRows[0];
  if (totalRow === undefined) {
    throw new Error("count query returned no row");
  }
  return { rows, total: totalRow.total };
}

export function toDocSummaries(rows: ClaudedDocDbRow[]): ClaudedDocSummary[] {
  return rows.flatMap((row) => {
    const stage = normalizeStoredStage(row.doc_status);
    // drift defensive — a token no stage covers cannot be rendered.
    if (stage === null) return [];
    return [
      {
        id: bigintToNumber(row.id),
        title: row.title,
        author: row.author,
        created_at: row.created_at.toISOString(),
        content_hash: row.content_hash,
        html_path: row.html_path,
        md_copy_path: row.md_copy_path,
        last_synced_at: row.last_synced_at === null ? null : row.last_synced_at.toISOString(),
        audience: computeResponseAudience(row.audience, formatFromPath(row.html_path)),
        format: formatFromPath(row.html_path),
        supersedes_id: row.supersedes_id === null ? null : bigintToNumber(row.supersedes_id),
        doc_status: stage,
        last_status_model: row.last_status_model,
        folder_id: row.folder_id === null ? null : bigintToNumber(row.folder_id),
        display_order: row.display_order,
      },
    ];
  });
}

// Row shape for the split-path UNION ALL query of loadDocGroupsPage.
// group_key BIGINT (positive=folder_id · negative=-id synthetic).
export interface GroupedRepRow {
  rep_id: bigint;
  title: string;
  author: string;
  doc_status: string;
  last_status_model: string | null;
  audience: string | null;
  html_path: string;
  created_at: Date;
  supersedes_id: bigint | null;
  group_latest_at: Date;
  group_key: bigint;
  member_count: bigint;
  min_stage_rank: number;
  max_stage_rank: number;
}

export interface GroupsCountRow {
  total: bigint;
  doc_total: bigint;
  hidden_doc_total: bigint;
  corpus_group_total: bigint;
  open_group_total: bigint;
  hidden_group_total: bigint;
}

export interface DocGroupsQuery {
  docStatus: DocStatusFilterLiteral | null;
  author: string | null;
  limit: number;
  offset: number;
}

/** One page of groups (a folder's rows, or a lone row as a group of one), and the counts row. */
export async function loadDocGroupsPage(
  prisma: PrismaClient, query: DocGroupsQuery,
): Promise<{ rows: GroupedRepRow[]; counts: GroupsCountRow }> {
  // Doc-level scope = the author, the operator's standing scope. The stage filter is group-level
  // (on the whole group's least-advanced rank), so a filtered group keeps its representative and
  // its stage, and the listed groups match the chip counts.
  const corpusClause = query.author === null ? Prisma.empty : Prisma.sql`WHERE author = ${query.author}`;
  const stageClause = query.docStatus === null
    ? Prisma.empty
    : Prisma.sql`WHERE ${getGroupStageFilterSql(query.docStatus)}`;

  // split-path UNION ALL. grouped_reps surfaces 1 row per group via DISTINCT ON;
  // member_count is a correlated subquery (uses the folder_id partial index).
  // ungrouped synthesizes folder_id-NULL rows as group_key=-id (sort key only).
  const [rows, countRows] = await Promise.all([
    prisma.$queryRaw<GroupedRepRow[]>`
      WITH grouped_reps AS (
        SELECT DISTINCT ON (folder_id)
               id AS rep_id, title, author,
               doc_status::text AS doc_status, last_status_model,
               audience, html_path, created_at, supersedes_id,
               -- group_latest_at = the newest member's created_at across the whole
               -- group (DF-26), NOT the rep row's own created_at — the rep is picked
               -- by display_order, so its created_at is not necessarily the latest.
               -- Window MAX is computed over the partition before DISTINCT ON collapses.
               MAX(created_at) OVER (PARTITION BY folder_id) AS group_latest_at,
               folder_id AS group_key,
               (SELECT COUNT(*) FROM monitor.documents d2
                WHERE d2.folder_id = d.folder_id)::bigint AS member_count,
               -- least- and most-advanced member ranks over the WHOLE group, like member_count:
               -- the group row renders the first and says members differ when they disagree.
               (SELECT MIN(${STAGE_RANK_SQL}) FROM monitor.documents d2
                WHERE d2.folder_id = d.folder_id) AS min_stage_rank,
               (SELECT MAX(${STAGE_RANK_SQL}) FROM monitor.documents d2
                WHERE d2.folder_id = d.folder_id) AS max_stage_rank
        FROM monitor.documents d
        ${corpusClause === Prisma.empty
          ? Prisma.sql`WHERE folder_id IS NOT NULL`
          : Prisma.sql`${corpusClause} AND folder_id IS NOT NULL`}
        -- rep pick: the drag-order-first member (lowest display_order) represents the group.
        --   all-NULL display_order group → NULLS LAST ties → created_at DESC fallback (latest = rep).
        ORDER BY folder_id, display_order ASC NULLS LAST, created_at DESC, id DESC
      ),
      ungrouped AS (
        SELECT id AS rep_id, title, author,
               doc_status::text AS doc_status, last_status_model,
               audience, html_path, created_at, supersedes_id,
               created_at AS group_latest_at, -id AS group_key,
               1::bigint AS member_count,
               ${STAGE_RANK_SQL} AS min_stage_rank, ${STAGE_RANK_SQL} AS max_stage_rank
        FROM monitor.documents
        ${corpusClause === Prisma.empty
          ? Prisma.sql`WHERE folder_id IS NULL`
          : Prisma.sql`${corpusClause} AND folder_id IS NULL`}
      ),
      listed AS (
        SELECT * FROM grouped_reps
        UNION ALL
        SELECT * FROM ungrouped
      )
      SELECT * FROM listed ${stageClause}
      ORDER BY group_latest_at DESC, rep_id DESC
      LIMIT ${query.limit} OFFSET ${query.offset}
    `,
    prisma.$queryRaw<GroupsCountRow[]>`
      WITH ranked AS (
        SELECT COALESCE(folder_id, -id) AS group_key, author,
               ${HIDDEN_AUDIENCE_SQL} AS is_hidden,
               MIN(${STAGE_RANK_SQL}) OVER (PARTITION BY COALESCE(folder_id, -id)) AS min_stage_rank
        FROM monitor.documents
      ),
      corpus AS (SELECT * FROM ranked ${corpusClause}),
      scoped AS (SELECT * FROM corpus ${stageClause}),
      -- corpus rows collapsed to one row per group: open by the same predicate the chip
      -- filter lists with · hidden only when EVERY member is.
      per_group AS (
        SELECT group_key,
               bool_or(${getGroupStageFilterSql("open")}) AS has_open,
               bool_and(is_hidden) AS all_hidden
        FROM corpus
        GROUP BY group_key
      )
      SELECT
        (SELECT COUNT(DISTINCT group_key)::bigint FROM scoped) AS total,
        (SELECT COUNT(*)::bigint FROM scoped) AS doc_total,
        (SELECT COUNT(*) FILTER (WHERE is_hidden)::bigint FROM scoped) AS hidden_doc_total,
        (SELECT COUNT(*)::bigint FROM per_group) AS corpus_group_total,
        (SELECT COUNT(*) FILTER (WHERE has_open)::bigint FROM per_group) AS open_group_total,
        (SELECT COUNT(*) FILTER (WHERE all_hidden)::bigint FROM per_group) AS hidden_group_total
    `,
  ]);

  const counts = countRows[0];
  if (counts === undefined) {
    throw new Error("groups count query returned no row");
  }
  return { rows, counts };
}

export function toDocGroups(rows: GroupedRepRow[]): ClaudedDocGroup[] {
  return rows.flatMap((row) => {
    const stage = normalizeStoredStage(row.doc_status);
    // drift defensive — a token no stage covers cannot be rendered.
    if (stage === null) return [];
    const groupStage = getGroupStage(
      Number(row.min_stage_rank), Number(row.max_stage_rank), stage,
    );
    return [{
      // group_key is an internal sort key — not surfaced in the response.
      folder_id: row.group_key > 0n ? bigintToNumber(row.group_key) : null,
      representative_id: bigintToNumber(row.rep_id),
      representative_title: row.title,
      representative_author: row.author,
      representative_doc_status: stage,
      group_doc_status: groupStage.stage,
      group_stage_uniform: groupStage.uniform,
      representative_last_status_model: row.last_status_model,
      representative_audience: computeResponseAudience(row.audience, formatFromPath(row.html_path)),
      representative_format: formatFromPath(row.html_path),
      representative_created_at: row.created_at.toISOString(),
      representative_supersedes_id:
        row.supersedes_id === null ? null : bigintToNumber(row.supersedes_id),
      member_count: bigintToNumber(row.member_count),
      group_latest_at: row.group_latest_at.toISOString(),
    }];
  });
}
