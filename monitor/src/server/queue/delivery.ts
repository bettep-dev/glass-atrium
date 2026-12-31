// Session-side delivery transitions: pull claim (`pending` and the CLI's `wait` polls) of answers and of withdrawal
// notices (the monitor's or the owner's), ack (first valid ack wins),
// withdraw (never an owner message, a relay, an answer the owner sent on or a permission prompt), the listener's non-claiming count read, and the in-memory waiting fact both polls refresh.
// Each transaction locks the caller's registry row before touching item rows (registry.ts lock order).

import { randomUUID } from "node:crypto";

import type { Prisma, QueueItem, QueueItemStatus } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { logger } from "../logger.js";
import { queueChanges } from "./changes.js";
import { QueueRequestError } from "./errors.js";
import { isAskHeld } from "./pending-hold.js";
import { type LockedSession, UNACKED_NOTICE_WHERE, type WaitingCount, getClaimableWhere, getWaitingCount, isNoticeDelivery, lockSession } from "./registry.js";
import { secretRequests } from "./scan-approvals.js";

export const PULL = {
  // The session fetches then acks right after a pull → a missed window means the reply was lost or the process died mid-turn
  ACK_WINDOW_MS: 10 * 60_000,
  // Bounded claim per call; the CLI pulls again while items remain
  BATCH_LIMIT: 20,
  // The queue CLI's pull rounds per call (scripts/atrium-queue.sh → PULL_ROUNDS_MAX); a test binds the two
  ROUNDS_MAX: 10,
} as const;
// ponytail: what the CLI's pull drains at most per call; a set beyond it that changes with its count and first ids
// unchanged stays unannounced until the nudge interval passes
export const ANSWERED_IDS_LIMIT = PULL.ROUNDS_MAX * PULL.BATCH_LIMIT;
// Two of the queue CLI's wait poll intervals (scripts/atrium-queue.sh → WAIT_POLL_S); a test binds the two
export const WAIT_FRESH_MS = 10_000;

/** An answer or message in flight: answered and not yet acked (the owner session list counts these too). */
export const ACKABLE: QueueItemStatus[] = ["answered", "delivering", "unacked", "held", "expired", "resume_pending"];
// Every non-terminal state except delivering → the session retries once it has acked or the item moved on
const WITHDRAWABLE: QueueItemStatus[] = ["open", "answered", "unacked", "held", "expired", "resume_pending"];

/** One claimed item: its id and the msg id of the pull Delivery row the session acks with. */
export interface PullClaim {
  id: { item: number; msg: string };
}

export type AckResult = "first" | "already_handled";

/** A wait poll names the Claude process it waits for → its claim needs the row live for that process. */
export interface WaitPoll {
  pid: number;
  /** aborted once the caller has left → its claim would be read by nobody */
  caller?: AbortSignal;
}

// session id → last accepted wait poll; in memory only → a running wait repopulates it within one poll after a restart
const lastWaitPollAt = new Map<string, number>();

/**
 * Claims the caller's own answered items and withdrawal notices (route pull), one Delivery row per claimed item.
 * @param wait - present for a wait poll: refused with 409 unless the row is live for its pid; accepted → the session is waiting; a waking read (registry.ts → ClaimableRead)
 */
export async function claimPendingItems(sessionId: string, wait?: WaitPoll): Promise<PullClaim[]> {
  const claims = await getPrisma().$transaction(async (tx) => {
    const session = await lockOwnSession(tx, sessionId);
    if (wait !== undefined) assertLiveFor(session, wait.pid);
    // looked at with the lock in hand → the wait for the lock counts too; the items stay for the next ask
    if (wait?.caller?.aborted === true) return [];
    const sentAt = new Date();
    const items = await tx.queueItem.findMany({
      where: await getClaimableWhere(tx, sessionId, sentAt, wait === undefined ? "plain" : "wake"),
      orderBy: { queuePosition: "asc" },
      take: PULL.BATCH_LIMIT,
      select: { id: true, nextAttempt: true, status: true },
    });
    const claims: PullClaim[] = [];
    for (const item of items) {
      const claim = await claimOne(tx, item, sentAt);
      if (claim !== null) claims.push(claim);
    }
    return claims;
  });
  if (wait !== undefined) putWaitPoll(sessionId, Date.now());
  if (claims.length > 0) queueChanges.publish();
  return claims;
}

/** The items the caller's wait poll would claim, as the listener sees them. */
export interface PendingCount extends WaitingCount {
  /** ascending, the first ANSWERED_IDS_LIMIT → the listener keys its announce bound on the set, not the count */
  answeredItemIds: number[];
}

/**
 * Counts the caller's own claimable items (answers, owner messages, relays and withdrawal notices) without claiming any — the harness listener's poll.
 * Refused with 409 unless the row is live for the poll's pid; accepted → the session is waiting, as after a wait poll.
 */
export async function getPendingCount(sessionId: string, poll: WaitPoll): Promise<PendingCount> {
  const pending = await getPrisma().$transaction(async (tx) => {
    assertLiveFor(await lockOwnSession(tx, sessionId), poll.pid);
    const now = new Date();
    const count = await getWaitingCount(tx, sessionId, now, "wake");
    const rows = await tx.queueItem.findMany({ where: await getClaimableWhere(tx, sessionId, now, "wake"), orderBy: { id: "asc" }, take: ANSWERED_IDS_LIMIT, select: { id: true } });
    return { ...count, answeredItemIds: rows.map((row) => Number(row.id)) };
  });
  putWaitPoll(sessionId, Date.now());
  return pending;
}

/** True while the session's ask is held, and while its last accepted wait poll is younger than WAIT_FRESH_MS. */
export function isSessionWaiting(sessionId: string, now: Date = new Date()): boolean {
  if (isAskHeld(sessionId)) return true;
  const polledAt = lastWaitPollAt.get(sessionId);
  return polledAt !== undefined && now.getTime() - polledAt < WAIT_FRESH_MS;
}

/**
 * Acks one delivery. Valid only for a msg id of a Delivery row of this item, named by the owning session.
 * @returns "first" for the ack that moves the item to delivered; "already_handled" for every later one
 */
export async function ackItem(itemId: number, sessionId: string, msgId: string): Promise<AckResult> {
  const result = await getPrisma().$transaction(async (tx) => {
    await lockOwnSession(tx, sessionId);
    await assertOwnItem(tx, itemId, sessionId);
    const delivery = await tx.queueDelivery.findFirst({
      where: { msgId, itemId: BigInt(itemId) },
      select: { id: true, attempt: true, result: true, item: { select: { nextAttempt: true } } },
    });
    if (delivery === null) throw new QueueRequestError(404, "unknown_msg_id", "msg id belongs to no delivery of this item");
    const now = new Date();
    const moved = await tx.queueItem.updateMany({
      where: { id: BigInt(itemId), status: { in: ACKABLE } },
      data: { status: "delivered", deliveredAt: now },
    });
    if (moved.count === 0) return isNoticeDelivery(delivery) ? ackNotice(tx, itemId, delivery.id, now) : "already_handled";
    // an aborted resume row keeps its result → the abort-reason CHECK pairs reason with aborted
    if (delivery.result !== "aborted") {
      await tx.queueDelivery.update({ where: { id: delivery.id }, data: { result: "acked", receiptAt: now } });
    }
    return "first";
  });
  if (result === "first") queueChanges.publish();
  return result;
}

/** A withdrawn secret-approval item's scan-approval request, pending or approved, is removed once the withdraw commits. */
export async function withdrawItem(itemId: number, sessionId: string): Promise<void> {
  const requestId = await getPrisma().$transaction(async (tx) => {
    await lockOwnSession(tx, sessionId);
    const item = await assertOwnItem(tx, itemId, sessionId);
    const receivedAs = getReceivedName(item);
    if (receivedAs !== null) throw new QueueRequestError(409, "not_withdrawable", `${receivedAs} cannot be withdrawn by its session`);
    const moved = await tx.queueItem.updateMany({
      where: { id: BigInt(itemId), status: { in: WITHDRAWABLE } },
      data: { status: "withdrawn" },
    });
    if (moved.count === 0) await throwNotWithdrawable(tx, itemId, item.status);
    return item.secretRequestId;
  });
  if (requestId !== null && secretRequests.delete(requestId)) {
    logger.info({ itemId, requestId }, "scan approval request withdrawn by its session — removed from the store");
  }
  queueChanges.publish();
}

/** What the session received and never asked for, so it has nothing to withdraw; null for its own decision or report. */
function getReceivedName({ kind, sentOnFromId, promptReportId }: Pick<QueueItem, "kind" | "sentOnFromId" | "promptReportId">): string | null {
  if (promptReportId !== null) return "a permission prompt shown by the monitor";
  if (kind === "message") return "an owner message";
  if (kind === "relay") return "a relay";
  return sentOnFromId === null ? null : "an answer the owner sent on";
}

// Lapsed entries dropped on each write → the map holds only sessions polled within the window
function putWaitPoll(sessionId: string, nowMs: number): void {
  for (const [id, polledAt] of lastWaitPollAt) if (nowMs - polledAt >= WAIT_FRESH_MS) lastWaitPollAt.delete(id);
  lastWaitPollAt.set(sessionId, nowMs);
}

// A notice stays withdrawn → its first ack stamps it delivered (never claimable again) and settles that pull row
async function ackNotice(tx: Prisma.TransactionClient, itemId: number, deliveryId: bigint, now: Date): Promise<AckResult> {
  const stamped = await tx.queueItem.updateMany({
    where: { id: BigInt(itemId), ...UNACKED_NOTICE_WHERE },
    data: { deliveredAt: now },
  });
  if (stamped.count === 0) return "already_handled";
  await tx.queueDelivery.update({ where: { id: deliveryId }, data: { result: "acked", receiptAt: now } });
  return "first";
}

// Re-read after the guarded write missed → a monitor withdrawal committed meanwhile is named, not reported as the earlier read's state
async function throwNotWithdrawable(tx: Prisma.TransactionClient, itemId: number, readStatus: QueueItemStatus): Promise<never> {
  const item = await tx.queueItem.findUnique({ where: { id: BigInt(itemId) }, select: { status: true, withdrawReason: true } });
  if (item?.withdrawReason === "monitor_request_gone") {
    throw new QueueRequestError(409, "withdrawn_by_monitor", "the monitor already withdrew this item: its scan approval request is gone; nothing was approved or declined");
  }
  throw new QueueRequestError(409, "not_withdrawable", `item in state ${item?.status ?? readStatus} cannot be withdrawn`);
}

// An answer is claimed by its move to delivering; a notice by the pull row alone, read under the session lock (getClaimableWhere)
async function claimOne(tx: Prisma.TransactionClient, item: { id: bigint; nextAttempt: number; status: QueueItemStatus }, sentAt: Date): Promise<PullClaim | null> {
  if (item.status === "answered") {
    const moved = await tx.queueItem.updateMany({ where: { id: item.id, status: "answered" }, data: { status: "delivering" } });
    if (moved.count !== 1) return null;
  }
  const msgId = randomUUID();
  await tx.queueDelivery.create({
    data: { msgId, itemId: item.id, route: "pull", attempt: item.nextAttempt, result: "sent", sentAt, ackDeadlineAt: new Date(sentAt.getTime() + PULL.ACK_WINDOW_MS) },
  });
  return { id: { item: Number(item.id), msg: msgId } };
}

async function lockOwnSession(tx: Prisma.TransactionClient, sessionId: string): Promise<LockedSession> {
  const session = await lockSession(tx, sessionId);
  if (session === null) throw new QueueRequestError(404, "unknown_session", "session not registered");
  return session;
}

// An ended, replaced or re-registered row → this wait's conversation no longer owns the session's answers
function assertLiveFor(session: LockedSession, pid: number): void {
  if (session.state !== "live" || session.pid !== pid) {
    throw new QueueRequestError(409, "session_not_live", "the session is not live for this process — stop waiting");
  }
}

async function assertOwnItem(
  tx: Prisma.TransactionClient,
  itemId: number,
  sessionId: string,
): Promise<Pick<QueueItem, "status" | "kind" | "secretRequestId" | "sentOnFromId" | "promptReportId">> {
  const item = await tx.queueItem.findFirst({
    where: { id: BigInt(itemId), sessionId },
    select: { status: true, kind: true, secretRequestId: true, sentOnFromId: true, promptReportId: true },
  });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found for this session");
  return item;
}
