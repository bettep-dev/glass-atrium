// Automatic resume claim: one READ COMMITTED transaction per exited session that moves every eligible
// resume-pending item into one spawn and sets the session marker, plus the pre-spawn re-read, its guarded aborts and the marker's lapse.
// Lock order: the per-worktree advisory lock, then the registry row, then item rows (registry.ts lock order).

import { randomUUID } from "node:crypto";

import { Prisma, type QueueDeliveryAbortReason, type QueueItemStatus } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { logger } from "../logger.js";
import { queueChanges } from "./changes.js";
import type { EnvelopeItem, ResumableKind } from "./envelope.js";
import { findWorktreeRoot, lockSession } from "./registry.js";

const RESUME = {
  // A resume boots a whole session before its first tool call → a wider window than the pull route (delivery.ts → PULL)
  ACK_WINDOW_MS: 30 * 60_000,
  BATCH_LIMIT: 200,
  // A waiting claim queues on the worktree lock inside its transaction → above the 5 s interactive default
  TX_TIMEOUT_MS: 15_000,
  LOCK_KEY_PREFIX: "atrium-queue-worktree:",
} as const;

/** One spawn's worth of claimed items; `markedAt` guards every later marker clear to this claim's own marker. */
export interface ResumeClaim {
  sessionId: string;
  cwd: string;
  configDir: string | null;
  markedAt: Date;
  items: EnvelopeItem[];
}

/** Test seam: runs inside the claim transaction after its writes, before the commit. */
export interface ClaimHooks {
  afterClaimRead?: () => Promise<void>;
}

export type RereadOutcome = "spawn" | QueueDeliveryAbortReason;

interface ResumeCandidate {
  id: bigint;
  kind: ResumableKind;
  nextAttempt: number;
  sentOnFromId: bigint | null;
}

type RawReader = Pick<Prisma.TransactionClient, "$queryRaw">;

/** Resume in flight: an item of the session in delivering whose newest Delivery row took the resume route. */
export const buildResumeInFlightSql = (sessionIdColumn: Prisma.Sql): Prisma.Sql => Prisma.sql`EXISTS (
  SELECT 1 FROM "monitor"."queue_items" i
  WHERE i."session_id" = ${sessionIdColumn} AND i."status" = 'delivering'
    AND (SELECT d."route"::text FROM "monitor"."queue_deliveries" d WHERE d."item_id" = i."id" ORDER BY d."id" DESC LIMIT 1) = 'resume')`;

// A resume-pending item (alias i) the claim can take: never a relay, no resume row for its current attempt
const CLAIMABLE_ITEM_SQL = Prisma.sql`i."status" = 'resume_pending' AND i."kind"::text <> 'relay' AND NOT EXISTS (
  SELECT 1 FROM "monitor"."queue_deliveries" d WHERE d."item_id" = i."id" AND d."route" = 'resume' AND d."attempt" = i."next_attempt")`;

// A session (alias s) a resume may start; replaced → its process went on under another session id, so the old id stays ended
const RESUMABLE_SESSION_SQL = Prisma.sql`s."state" = 'exited' AND s."exit_reason" <> 'replaced'`;

/**
 * Resumable sessions holding a claimable item, earliest queue position first → items that wait on the owner for good (a used
 * attempt, a replaced session) never crowd eligible sessions out of the batch.
 */
export async function findClaimableSessionIds(scope: { sessionIds: string[] } | undefined): Promise<string[]> {
  const scopeSql = scope === undefined ? Prisma.empty : Prisma.sql`AND i."session_id" = ANY(${scope.sessionIds}::uuid[])`;
  const rows = await getPrisma().$queryRaw<Array<{ sessionId: string }>>`
    SELECT i."session_id"::text AS "sessionId" FROM "monitor"."queue_items" i
    JOIN "monitor"."queue_sessions" s ON s."session_id" = i."session_id"
    WHERE ${RESUMABLE_SESSION_SQL} AND ${CLAIMABLE_ITEM_SQL} ${scopeSql}
    GROUP BY i."session_id" ORDER BY min(i."queue_position") LIMIT ${RESUME.BATCH_LIMIT}`;
  return rows.map((row) => row.sessionId);
}

/**
 * Root refresh at the start of a pass for every row the occupancy test can count (live, stale, marked, resume in
 * flight). Each is its own single-row update with no worktree lock → no new lock-order edge.
 */
export async function putWorktreeRoots(scopeWhere: { sessionId?: { in: string[] } }): Promise<void> {
  const rows = await getPrisma().queueSession.findMany({
    where: {
      ...scopeWhere,
      OR: [
        { state: { in: ["live", "stale"] } },
        { resumeAwaitingRegisterAt: { not: null } },
        { items: { some: { status: "delivering", deliveries: { some: { route: "resume" } } } } },
      ],
    },
    select: { sessionId: true, cwd: true, worktreeRoot: true },
    take: RESUME.BATCH_LIMIT,
  });
  const results = await Promise.allSettled(rows.map((row) => putWorktreeRoot(row)));
  for (const result of results) if (result.status === "rejected") logger.warn({ err: result.reason }, "queue worktree root refresh failed — root kept until the next pass");
}

/**
 * Clears each session marker whose resumed session gave no sign for RESUME.ACK_WINDOW_MS → it blocks neither its worktree nor its own session.
 * A sign is the claim that set the marker, a claim still in flight or an ack; a register clears the marker itself.
 * The row's last-seen time is none: nothing refreshes it between the session's end and its next register.
 */
export async function clearLapsedMarkers(scopeWhere: { sessionId?: { in: string[] } }, now: Date): Promise<void> {
  const rows = await getPrisma().queueSession.findMany({ where: { AND: [scopeWhere, buildLapsedMarkerWhere(now)] }, select: { sessionId: true }, take: RESUME.BATCH_LIMIT });
  const clearedIds: string[] = [];
  for (const { sessionId } of rows) {
    const isCleared = await clearLapsedMarker(sessionId, now).catch((error: unknown) => {
      logger.warn({ err: error, sessionId }, "queue session marker check failed — marker kept until the next pass");
      return false;
    });
    if (isCleared) clearedIds.push(sessionId);
  }
  if (clearedIds.length === 0) return;
  queueChanges.publish();
  logger.warn({ sessionIds: clearedIds }, "queue session markers cleared — the resumed sessions never registered and gave no further sign");
}

/**
 * Claims every eligible resume-pending item of one exited session for one spawn; null when nothing is eligible.
 * Isolation pinned to READ COMMITTED, the worktree lock its own statement before the occupancy read → a claim that
 * waited on the lock reads the marker the previous claim committed.
 */
export async function claimResume(sessionId: string, now: Date, hooks: ClaimHooks = {}): Promise<ResumeClaim | null> {
  const target = await getPrisma().queueSession.findUnique({ where: { sessionId }, select: { cwd: true, configDir: true, isConfigDirSet: true } });
  if (target === null) return null;
  const root = await findWorktreeRoot(target.cwd);
  const configDir = target.isConfigDirSet ? target.configDir : null;
  const claim = await getPrisma().$transaction(
    async (tx) => {
      if (root !== null) await lockWorktree(tx, root);
      await lockSession(tx, sessionId);
      if ((await findResumableSession(tx, sessionId)) === null) return null;
      await tx.queueSession.update({ where: { sessionId }, data: { worktreeRoot: root } });
      const items = await putClaimedItems(tx, sessionId, await findEligibleItems(tx, sessionId, root), now);
      await hooks.afterClaimRead?.();
      return items.length === 0 ? null : { sessionId, cwd: target.cwd, configDir, markedAt: now, items };
    },
    { isolationLevel: "ReadCommitted", timeout: RESUME.TX_TIMEOUT_MS },
  );
  if (claim !== null) queueChanges.publish();
  return claim;
}

/** Text hashed into the per-worktree advisory lock id. */
export function buildWorktreeLockKey(root: string): string {
  return RESUME.LOCK_KEY_PREFIX + root;
}

/** After the claim commits, right before the spawn: a returned session, replaced since or not, or a new worktree occupant stops it. */
export async function getRereadOutcome(claim: ResumeClaim): Promise<RereadOutcome> {
  const session = await findResumableSession(getPrisma(), claim.sessionId);
  if (session === null) return "session_returned";
  if (session.worktreeRoot !== null && (await isWorktreeOccupied(getPrisma(), claim.sessionId, session.worktreeRoot))) return "shared_worktree";
  return "spawn";
}

/**
 * - session returned → items back to answered, for that session's own `wait` or `pending` to claim
 * - shared worktree → items back to resume-pending; the aborted row uses the attempt (no re-claim loop)
 */
export async function putSpawnAborted(claim: ResumeClaim, reason: QueueDeliveryAbortReason): Promise<void> {
  await putUnspawned(claim, reason === "session_returned" ? "answered" : "resume_pending", { result: "aborted", abortReason: reason });
}

/**
 * No process started → rows failed, items back to resume-pending at once: the attempt stays used, Resend opens and
 * the worktree holds no resume in flight (waiting out the ack deadline would block every neighbour for 30 min).
 */
export async function putSpawnFailed(claim: ResumeClaim): Promise<void> {
  await putUnspawned(claim, "resume_pending", { result: "failed" });
}

/** The captured bg id onto every resume row of the spawn. */
export async function putBgId(claim: ResumeClaim, bgId: string): Promise<void> {
  const named = await getPrisma().queueDelivery.updateMany({ where: { msgId: { in: getMsgIds(claim) }, route: "resume", bgId: null }, data: { bgId } });
  if (named.count > 0) queueChanges.publish();
}

// Guarded on the read cwd → a register that moved the row meanwhile keeps its own root
async function putWorktreeRoot(row: { sessionId: string; cwd: string; worktreeRoot: string | null }): Promise<void> {
  const root = await findWorktreeRoot(row.cwd);
  if (root === row.worktreeRoot) return;
  const moved = await getPrisma().queueSession.updateMany({ where: { sessionId: row.sessionId, cwd: row.cwd }, data: { worktreeRoot: root } });
  if (moved.count > 0) queueChanges.publish();
}

// Asked again under the row lock, isolation pinned to READ COMMITTED → an ack or a register that committed after the listing read, or while the lock was waited for, decides
async function clearLapsedMarker(sessionId: string, now: Date): Promise<boolean> {
  return getPrisma().$transaction(
    async (tx) => {
      await lockSession(tx, sessionId);
      const cleared = await tx.queueSession.updateMany({ where: { AND: [{ sessionId }, buildLapsedMarkerWhere(now)] }, data: { resumeAwaitingRegisterAt: null } });
      return cleared.count === 1;
    },
    { isolationLevel: "ReadCommitted" },
  );
}

// ponytail: silence past the window stands for the process's end → read the host's listing (host-state.ts) first if an unregistered session ever works longer
function buildLapsedMarkerWhere(now: Date) {
  const cutoff = new Date(now.getTime() - RESUME.ACK_WINDOW_MS);
  return {
    resumeAwaitingRegisterAt: { lte: cutoff },
    items: { none: { OR: [{ status: "delivering" }, { deliveredAt: { gt: cutoff } }] } },
  } satisfies Prisma.QueueSessionWhereInput;
}

async function lockWorktree(tx: Prisma.TransactionClient, root: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${buildWorktreeLockKey(root)}, 0))`;
}

async function findResumableSession(reader: RawReader, sessionId: string): Promise<{ worktreeRoot: string | null } | null> {
  const rows = await reader.$queryRaw<Array<{ worktreeRoot: string | null }>>`
    SELECT s."worktree_root" AS "worktreeRoot" FROM "monitor"."queue_sessions" s WHERE s."session_id" = ${sessionId}::uuid AND ${RESUMABLE_SESSION_SQL}`;
  return rows[0] ?? null;
}

// Session-wide gates first (marker, resume in flight, occupied worktree), then the per-item ones
async function findEligibleItems(tx: Prisma.TransactionClient, sessionId: string, root: string | null): Promise<ResumeCandidate[]> {
  const session = await tx.queueSession.findUniqueOrThrow({ where: { sessionId }, select: { resumeAwaitingRegisterAt: true } });
  if (session.resumeAwaitingRegisterAt !== null || (await hasResumeInFlight(tx, sessionId))) return [];
  if (root !== null && (await isWorktreeOccupied(tx, sessionId, root))) return [];
  return tx.$queryRaw<ResumeCandidate[]>`
    SELECT i."id", i."kind"::text AS "kind", i."next_attempt" AS "nextAttempt", i."sent_on_from_id" AS "sentOnFromId" FROM "monitor"."queue_items" i
    WHERE i."session_id" = ${sessionId}::uuid AND ${CLAIMABLE_ITEM_SQL}
    ORDER BY i."queue_position" LIMIT ${RESUME.BATCH_LIMIT}`;
}

async function hasResumeInFlight(tx: Prisma.TransactionClient, sessionId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ isInFlight: boolean }>>`SELECT ${buildResumeInFlightSql(Prisma.sql`${sessionId}::uuid`)} AS "isInFlight"`;
  return rows[0]?.isInFlight === true;
}

// Another row on the same root that is live, stale, marked, or has a resume in flight
async function isWorktreeOccupied(reader: RawReader, sessionId: string, root: string): Promise<boolean> {
  const rows = await reader.$queryRaw<Array<{ isOccupied: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM "monitor"."queue_sessions" s
      WHERE s."session_id" <> ${sessionId}::uuid AND s."worktree_root" = ${root}
        AND (s."state" IN ('live', 'stale') OR s."resume_awaiting_register_at" IS NOT NULL OR ${buildResumeInFlightSql(Prisma.sql`s."session_id"`)})
    ) AS "isOccupied"`;
  return rows[0]?.isOccupied === true;
}

// Guarded on status + attempt; one resume row per item and attempt (the partial unique index backs it)
async function putClaimedItems(tx: Prisma.TransactionClient, sessionId: string, items: ResumeCandidate[], now: Date): Promise<EnvelopeItem[]> {
  const claimed: EnvelopeItem[] = [];
  const ackDeadlineAt = new Date(now.getTime() + RESUME.ACK_WINDOW_MS);
  for (const item of items) {
    const moved = await tx.queueItem.updateMany({ where: { id: item.id, status: "resume_pending", nextAttempt: item.nextAttempt }, data: { status: "delivering" } });
    if (moved.count !== 1) continue;
    const msgId = randomUUID();
    await tx.queueDelivery.create({ data: { msgId, itemId: item.id, route: "resume", attempt: item.nextAttempt, result: "sent", sentAt: now, ackDeadlineAt } });
    claimed.push({ id: Number(item.id), kind: item.kind, msgId, isSentOn: item.sentOnFromId !== null });
  }
  if (claimed.length > 0) await tx.queueSession.update({ where: { sessionId }, data: { resumeAwaitingRegisterAt: now } });
  return claimed;
}

// One registry-locked transaction: claimed items still delivering, their sent rows, then this claim's own marker
async function putUnspawned(claim: ResumeClaim, itemStatus: QueueItemStatus, delivery: Prisma.QueueDeliveryUpdateManyMutationInput): Promise<void> {
  await getPrisma().$transaction(async (tx) => {
    await lockSession(tx, claim.sessionId);
    await tx.queueItem.updateMany({ where: { id: { in: claim.items.map((item) => BigInt(item.id)) }, status: "delivering" }, data: { status: itemStatus } });
    await tx.queueDelivery.updateMany({ where: { msgId: { in: getMsgIds(claim) }, result: "sent" }, data: delivery });
    await clearOwnMarker(tx, claim);
  });
  queueChanges.publish();
}

async function clearOwnMarker(tx: Prisma.TransactionClient, claim: ResumeClaim): Promise<void> {
  await tx.queueSession.updateMany({ where: { sessionId: claim.sessionId, resumeAwaitingRegisterAt: claim.markedAt }, data: { resumeAwaitingRegisterAt: null } });
}

function getMsgIds(claim: ResumeClaim): string[] {
  return claim.items.map((item) => item.msgId);
}
