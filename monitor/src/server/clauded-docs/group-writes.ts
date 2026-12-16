// Group (folder) statements of monitor.documents: a group is the set of rows whose folder_id
// names the same root row. One function per statement; the routes file owns the request
// checks, the replies, the log lines and the order the statements run in.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";

export interface GroupMemberRow {
  id: bigint;
  folder_id: bigint | null;
}

/** The named documents that exist, newest first (created_at DESC, id DESC). */
export async function findGroupMembers(prisma: PrismaClient, memberIds: bigint[]): Promise<GroupMemberRow[]> {
  return prisma.$queryRaw<GroupMemberRow[]>`
    SELECT id, folder_id FROM monitor.documents
    WHERE id = ANY(${memberIds}::bigint[])
    ORDER BY created_at DESC, id DESC
  `;
}

/** Distinct prior groups of the members, the new root's own group excluded. */
export function getSourceFolderIds(members: GroupMemberRow[], rootId: bigint): number[] {
  const folderIds = members.map((r) => r.folder_id).filter((fid): fid is bigint => fid !== null && fid !== rootId);
  return Array.from(new Set(folderIds.map((fid) => bigintToNumber(fid))));
}

/** A row's id with the group it belongs to (null = ungrouped). */
export interface FolderLinkRow {
  id: bigint;
  folder_id: bigint | null;
}

/** Points every named row at the root; returns the ids it updated. */
export async function setFolderForMembers(
  prisma: PrismaClient,
  rootId: bigint,
  memberIds: bigint[],
): Promise<Array<{ id: bigint }>> {
  return prisma.$queryRaw<Array<{ id: bigint }>>`
    UPDATE monitor.documents
    SET folder_id = ${rootId}
    WHERE id = ANY(${memberIds}::bigint[])
    RETURNING id
  `;
}

/** The named rows that exist, each with its current group, in no particular order. */
export async function loadFolderLinks(prisma: PrismaClient, ids: bigint[]): Promise<FolderLinkRow[]> {
  return prisma.$queryRaw<FolderLinkRow[]>`
    SELECT id, folder_id FROM monitor.documents
    WHERE id = ANY(${ids}::bigint[])
  `;
}

/** Takes every named row out of its group; returns the ids it updated. */
export async function clearFolderForMembers(prisma: PrismaClient, memberIds: bigint[]): Promise<Array<{ id: bigint }>> {
  return prisma.$queryRaw<Array<{ id: bigint }>>`
    UPDATE monitor.documents
    SET folder_id = NULL
    WHERE id = ANY(${memberIds}::bigint[])
    RETURNING id
  `;
}

/** The two rows of a move (the moved row and the target root) that exist, each with its current group. */
export async function loadFolderLinksOfPair(
  prisma: PrismaClient,
  id: number,
  targetRootId: number,
): Promise<FolderLinkRow[]> {
  return prisma.$queryRaw<FolderLinkRow[]>`
    SELECT id, folder_id FROM monitor.documents
    WHERE id IN (${BigInt(id)}, ${BigInt(targetRootId)})
  `;
}

/** Moves one row into the target root's group. */
export async function moveToFolder(prisma: PrismaClient, id: number, targetRootId: number): Promise<void> {
  await prisma.$executeRaw`
    UPDATE monitor.documents
    SET folder_id = ${BigInt(targetRootId)}
    WHERE id = ${BigInt(id)}
  `;
}

/** The ids of the rows in the root's group. */
export async function loadGroupMemberIds(prisma: PrismaClient, rootId: number): Promise<Array<{ id: bigint }>> {
  return prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM monitor.documents
    WHERE folder_id = ${BigInt(rootId)}
  `;
}

export interface UpdatedOrderRow {
  id: bigint;
  display_order: number;
}

// Single-statement CTE — unnest (id, ordinal), bulk-assign display_order.
// WITH ORDINALITY is 1-based → adjust to 0-based (ord - 1). The
// folder_id = rootId re-check guards against a post-validation race.
export async function assignDisplayOrder(
  prisma: PrismaClient,
  rootId: number,
  orderedIds: bigint[],
): Promise<UpdatedOrderRow[]> {
  return prisma.$queryRaw<UpdatedOrderRow[]>`
    WITH desired AS (
      SELECT t.id AS member_id, (t.ord - 1)::int AS new_order
      FROM unnest(${orderedIds}::bigint[]) WITH ORDINALITY AS t(id, ord)
    )
    UPDATE monitor.documents d
    SET display_order = desired.new_order
    FROM desired
    WHERE d.id = desired.member_id
      AND d.folder_id = ${BigInt(rootId)}
    RETURNING d.id, d.display_order
  `;
}

export interface SingleMemberRow {
  folder_id: bigint;
  sole_member_id: bigint;
}

// Identify 1-member groups (GROUP BY folder_id HAVING COUNT(*) = 1) and pull
// each group's sole member id.
export async function findSingleMemberGroups(prisma: PrismaClient, folderIds: bigint[]): Promise<SingleMemberRow[]> {
  return prisma.$queryRaw<SingleMemberRow[]>`
    SELECT folder_id, MIN(id) AS sole_member_id
    FROM monitor.documents
    WHERE folder_id = ANY(${folderIds}::bigint[])
    GROUP BY folder_id
    HAVING COUNT(*) = 1
  `;
}

/** Takes every named row out of its group. */
export async function clearFolder(prisma: PrismaClient, ids: bigint[]): Promise<void> {
  await prisma.$executeRaw`
    UPDATE monitor.documents
    SET folder_id = NULL
    WHERE id = ANY(${ids}::bigint[])
  `;
}
