// The reads behind the document search of monitor.documents: the probe for the pg_bigm
// extension, the page of hits with the count of all matches, and the mapping of each hit row
// to its response row.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type { SearchClaudedDocHit } from "../types/clauded-docs.js";
import { computeResponseAudience } from "./audience.js";
import { formatFromPath } from "./format.js";
import { BIGM_PROBE_SQL, buildSearchSql, type SearchBuildContext } from "./search-sql.js";
import { INITIAL_DOC_STAGE, normalizeStoredStage } from "./stages.js";

interface CountRow {
  total: bigint;
}

// Search hit + its revision lineage → the FE collapses revisions of one document into one row.
// ponytail: kept in this module until SearchClaudedDocHit in types/clauded-docs.ts carries both fields.
export interface SearchClaudedDocChainHit extends SearchClaudedDocHit {
  supersedes_id: number | null;
  chain_root_id: number;
}

export interface SearchHitDbRow {
  id: bigint;
  title: string;
  author: string;
  created_at: Date;
  // list-row parity fields — same derivation as the handleList SELECT (drift guard):
  //   - doc_status : ::text cast then DocStatusLiteral narrow
  //   - audience   : raw nullable → computeResponseAudience(audience, formatFromPath(html_path))
  //   - html_path  : extension → formatFromPath → DocFormatToken
  doc_status: string;
  audience: string | null;
  html_path: string;
  // ts_rank_cd weighted (title=A, author=B, body=D), normalization mode 32 (length-divided).
  lexical_rank: number;
  // pg_bigm bigm_similarity(indexable_text, q) — 0::float8 fallback when extension absent.
  bigm_rank: number;
  snippet: string;
}

/** Whether the pg_bigm extension is installed in the database. */
export async function isBigmInstalled(prisma: PrismaClient): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ present: number }>>(BIGM_PROBE_SQL);
  return rows.length > 0;
}

/** One page of hits for the query, and the count of all rows that match. */
export async function loadSearchPage(
  prisma: PrismaClient, context: SearchBuildContext,
): Promise<{ hits: SearchHitDbRow[]; total: bigint }> {
  // Assemble the SQL bundle — buildSearchSql encapsulates the weight expression + pg_bigm branch.
  const { rowsSql, countSql } = buildSearchSql(context);

  const [hits, countRows] = await Promise.all([
    prisma.$queryRaw<SearchHitDbRow[]>(rowsSql),
    prisma.$queryRaw<CountRow[]>(countSql),
  ]);

  const totalRow = countRows[0];
  if (totalRow === undefined) {
    throw new Error("count query returned no row");
  }
  return { hits, total: totalRow.total };
}

export function toSearchHits(
  hits: SearchHitDbRow[],
  chainLinks: Map<number, { supersedesId: number | null; rootId: number }>,
): SearchClaudedDocChainHit[] {
  return hits.flatMap((hit) => {
    const id = bigintToNumber(hit.id);
    const link = chainLinks.get(id);
    // Response `rank` = lexical + bigm sum — FE uses it as the sort key. Both
    // components being 0 (no match) is unreachable (already filtered by WHERE).
    const combinedRank = hit.lexical_rank + hit.bigm_rank;
    return [
      {
        id,
        title: hit.title,
        author: hit.author,
        created_at: hit.created_at.toISOString(),
        rank: combinedRank,
        // a hit whose lineage walk found no root (deleted mid-read) stands alone
        supersedes_id: link?.supersedesId ?? null,
        chain_root_id: link?.rootId ?? id,
        snippet: hit.snippet,
        // list-row parity fields — same derivation as the handleList SELECT, so
        // status toggle · agent badge · audience filter all work in search mode too.
        doc_status: normalizeStoredStage(hit.doc_status) ?? INITIAL_DOC_STAGE,
        audience: computeResponseAudience(hit.audience, formatFromPath(hit.html_path)),
        format: formatFromPath(hit.html_path),
      },
    ];
  });
}
