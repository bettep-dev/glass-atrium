// Reads of monitor.documents keyed by id or by content hash: one row by id, a batch of rows,
// the existence probe, the two content-hash probes, the newest successor of a row, and the walk
// of a row's revision chain to its root.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import { CLAUDED_DOC_SELECT_COLUMNS, type ClaudedDocDbRow } from "./row.js";

/** One row by id, or undefined when no row has that id. */
export async function findDocRowById(prisma: PrismaClient, id: number): Promise<ClaudedDocDbRow | undefined> {
  const rows = await prisma.$queryRaw<ClaudedDocDbRow[]>`
    SELECT ${CLAUDED_DOC_SELECT_COLUMNS}
    FROM monitor.documents
    WHERE id = ${BigInt(id)}
    LIMIT 1
  `;
  return rows[0];
}

/** Every row whose id is in the list, in no particular order; an id with no row is simply absent. */
export async function findDocRowsByIds(prisma: PrismaClient, ids: bigint[]): Promise<ClaudedDocDbRow[]> {
  return prisma.$queryRaw<ClaudedDocDbRow[]>`
    SELECT ${CLAUDED_DOC_SELECT_COLUMNS}
    FROM monitor.documents
    WHERE id = ANY(${ids}::bigint[])
  `;
}

/** The id itself when a row with it exists, else undefined. */
export async function findDocId(prisma: PrismaClient, id: bigint): Promise<bigint | undefined> {
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id
    FROM monitor.documents
    WHERE id = ${id}
    LIMIT 1
  `;
  return rows[0]?.id;
}

/** The id of a row that already stores this content hash, or undefined when none does. */
export async function findDocIdByContentHash(prisma: PrismaClient, contentHash: string): Promise<bigint | undefined> {
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM monitor.documents WHERE content_hash = ${contentHash} LIMIT 1
  `;
  return rows[0]?.id;
}

/** The id of a row other than the given one that stores this content hash, or undefined when none does. */
export async function findOtherDocIdByContentHash(
  prisma: PrismaClient,
  id: number,
  contentHash: string,
): Promise<bigint | undefined> {
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM monitor.documents
    WHERE content_hash = ${contentHash} AND id <> ${BigInt(id)}
    LIMIT 1
  `;
  return rows[0]?.id;
}

/** The newest row that supersedes the given one, or undefined when none does. */
export async function findLatestSuccessorId(prisma: PrismaClient, id: number): Promise<bigint | undefined> {
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id
    FROM monitor.documents
    WHERE supersedes_id = ${BigInt(id)}
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;
  return rows[0]?.id;
}

interface ChainLinkDbRow {
  id: bigint;
  supersedes_id: bigint | null;
  root_id: bigint;
}

const CHAIN_DEPTH_MAX = 1000;

/** Walks each id's supersedes chain to its root in one recursive query (depth-capped against a corrupt cycle). */
export async function findChainLinks(
  prisma: PrismaClient,
  ids: bigint[],
): Promise<Map<number, { supersedesId: number | null; rootId: number }>> {
  const links = new Map<number, { supersedesId: number | null; rootId: number }>();
  if (ids.length === 0) return links;

  const rows = await prisma.$queryRaw<ChainLinkDbRow[]>`
    WITH RECURSIVE lineage AS (
      SELECT id AS hit_id, id, supersedes_id, supersedes_id AS hit_supersedes_id, 0 AS depth
      FROM monitor.documents WHERE id = ANY(${ids}::bigint[])
      UNION ALL
      SELECT l.hit_id, d.id, d.supersedes_id, l.hit_supersedes_id, l.depth + 1
      FROM lineage l JOIN monitor.documents d ON d.id = l.supersedes_id
      WHERE l.depth < ${CHAIN_DEPTH_MAX}
    )
    SELECT hit_id AS id, hit_supersedes_id AS supersedes_id, id AS root_id
    FROM lineage WHERE supersedes_id IS NULL
  `;
  for (const row of rows) {
    links.set(bigintToNumber(row.id), {
      supersedesId: row.supersedes_id === null ? null : bigintToNumber(row.supersedes_id),
      rootId: bigintToNumber(row.root_id),
    });
  }
  return links;
}
