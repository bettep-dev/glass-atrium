// The usage store: the Claude config folders this machine's sessions named, each with its last figures, and the display's main switch.
// A folder's path is a path of the user → it reaches no log line, no error text and no page; an error of these calls can name it, so a caller never logs that error.

import type { Prisma, UsageFolder, UsageSettings } from "../../generated/prisma/client.js";

/** LISTED bounds the folders kept at all; both numbers are assumed, neither is a limit of the provider. */
export const USAGE_FOLDER_LIMIT = { LISTED: 20, ENABLED: 10 } as const;

export type UsageFolderSwitch = "set" | "unknown_folder" | "limit_reached";

/**
 * Lists a folder a session named, switched off; a listed one stays as it is. No look at the disk → a folder that is gone is listed too.
 * @param tx - an open transaction: the lock that keeps the limit holds until its end
 * @param configDir - as the session spelled it, never resolved; null = it named none
 * @returns false when the list is full
 */
export async function putUsageFolder(tx: Prisma.TransactionClient, configDir: string | null): Promise<boolean> {
  // before the lock → a session of a listed folder, the everyday case, waits for nothing
  if ((await tx.usageFolder.count({ where: { configDir } })) > 0) return true;
  await lockList(tx);
  if ((await tx.usageFolder.count()) >= USAGE_FOLDER_LIMIT.LISTED) return false;
  // two sessions can name one new folder at once → the second finds it listed
  await tx.usageFolder.createMany({ data: { configDir }, skipDuplicates: true });
  return true;
}

/** Folders a person placed first, in their order, then the others, oldest first. */
export function findUsageFolders(db: Prisma.TransactionClient): Promise<UsageFolder[]> {
  return db.usageFolder.findMany({
    orderBy: [{ position: { sort: "asc", nulls: "last" } }, { id: "asc" }],
    take: USAGE_FOLDER_LIMIT.LISTED,
  });
}

/** @param tx - an open transaction: the lock that keeps the limit holds until its end */
export async function setUsageFolderEnabled(tx: Prisma.TransactionClient, id: bigint, isEnabled: boolean): Promise<UsageFolderSwitch> {
  await lockList(tx);
  const others = { isEnabled: true, id: { not: id } };
  if (isEnabled && (await tx.usageFolder.count({ where: others })) >= USAGE_FOLDER_LIMIT.ENABLED) return "limit_reached";
  const { count } = await tx.usageFolder.updateMany({ where: { id }, data: { isEnabled } });
  return count > 0 ? "set" : "unknown_folder";
}

/**
 * Forgets the folder with its figures; a session that names it again lists it anew, switched off.
 * @returns false when it was not listed
 */
export async function deleteUsageFolder(db: Prisma.TransactionClient, id: bigint): Promise<boolean> {
  const { count } = await db.usageFolder.deleteMany({ where: { id } });
  return count > 0;
}

/** A missing row reads as off. */
export async function getUsageSettings(db: Prisma.TransactionClient): Promise<Omit<UsageSettings, "id">> {
  const settings = await db.usageSettings.findUnique({ where: { id: 1 }, omit: { id: true } });
  return settings ?? { isEnabled: false, noticeAcceptedAt: null };
}

/** One change that a limit governs at a time; the settings row is locked before any folder row. */
async function lockList(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "monitor"."usage_settings" FOR UPDATE`;
}
