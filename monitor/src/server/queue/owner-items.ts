// Owner-side item transitions: answer (decision), reply and Seen (report), Later (any open item), Resend, removal, send to another session, relay redaction,
// and the press that denies a held permission call.
// Each item transition is a status-guarded update, so a concurrent transition loses with a conflict instead of overwriting.

import type { Prisma, QueueItem, QueueItemStatus, QueueItemWithdrawReason } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { logger } from "../logger.js";
import type { AuditTarget } from "../middleware/audit-log.js";
import type { PageOriginSignal } from "../request-guards.js";
import { queueChanges } from "./changes.js";
import { QueueRequestError } from "./errors.js";
import { type CallPress, heldCalls } from "./held-calls.js";
import { putItemImages, putSentOnImages } from "./images.js";
import { SECRET_APPROVAL_CODE, putPressSent, putPromptItemSeen } from "./items.js";
import { getPeerRows } from "./owner-sessions.js";
import { type PromptPressView, REMOVE_RULE_SELECT, type SendOnRefusal, canRemove, canResend, getSendOnRefusal } from "./owner-views.js";
import { type Press, createPress } from "./presses.js";
import { lockSession, lockSessions } from "./registry.js";
import { secretRequests } from "./scan-approvals.js";
import type { AnswerBody, ReplyBody } from "./schemas.js";

const RESENDABLE: QueueItemStatus[] = ["unacked", "expired", "resume_pending"];
/** The one text a redacted relay carries in place of its title and body; no request supplies another. */
export const RELAY_REDACTION_MARKER = "[relay text redacted by the owner]";

/** The monitor's own reasons; every other one is an act of the owner. */
type MonitorReason = Extract<QueueItemWithdrawReason, "monitor_request_gone" | "prompt_closed">;

/** What an owner act on an item the monitor withdrew is answered with. */
const MONITOR_WITHDRAWAL: Record<MonitorReason, string> = {
  monitor_request_gone: "the monitor withdrew this item because its request is gone; nothing was approved",
  prompt_closed: "the monitor withdrew this item because its permission prompt was reported closed; the queue allowed and denied nothing",
};

/** What a removal's audit row names: ids and a state, never a text. */
export type RemovalTarget = { itemId: number; formerStatus: QueueItemStatus };

/** What a send's audit row names: the item and its session, and the new item with the receiver; never a text. */
export type SendOnTarget = RemovalTarget & { sessionId: string; sentOn: { itemId: number; sessionId: string } };

/** Writes an owner act's awaited audit row in the act's own transaction → no act stands without its record. */
export type ActRecord<Target extends AuditTarget> = (tx: Prisma.TransactionClient, target: Target) => Promise<void>;

const SEND_ON_REFUSAL: Record<SendOnRefusal | "receiver" | "moved", string> = {
  order: "an owner order is not sent on — remove it and send the other session a new one",
  relay: "a relay is not sent on",
  secret_approval: "a secret approval belongs to the session that asked for it",
  repeated: "this item's answer was already sent to another session",
  closed: "this item is already delivered, seen or withdrawn",
  delivering: "a delivery of this answer is running now",
  session_running: "this item's session still runs and takes its own answer",
  unanswered: "the owner has not answered this item",
  unrecorded: "this answer has no record of how the owner gave it",
  receiver: "the receiver must be another live, listed session",
  moved: "the item moved on",
};

/** Answer + its record (route, page-origin signal) in one guarded write; a secret-approval item's answer also decides its request. */
export async function putAnswer(id: number, body: AnswerBody, signal: PageOriginSignal): Promise<void> {
  const item = await getOpenItemOrThrow(id, "decision");
  if (body.code !== undefined && !getOptionCodes(item.options).includes(body.code)) {
    throw new QueueRequestError(400, "unknown_option", "the code is not one of this item's options");
  }
  // a secret approval is decided by its code alone → no text, and no images, which ride on words
  if ((body.text !== undefined || body.attachmentIds.length > 0) && item.secretRequestId !== null) {
    throw new QueueRequestError(400, "free_text_not_allowed", "this item takes an option code only");
  }
  if (item.secretRequestId === null) await putAnswerRow(id, body, signal);
  else await putScanApprovalAnswer(id, item.secretRequestId, body, signal);
}

/** @throws QueueRequestError 409 `not_replyable` on a permission prompt: no reply reaches the dialog, so none is taken as if it had */
export async function putReply(id: number, body: ReplyBody, signal: PageOriginSignal): Promise<void> {
  const item = await getOpenItemOrThrow(id, "report");
  if (item.promptReportId !== null) {
    throw new QueueRequestError(409, "not_replyable", "a permission prompt is answered in the session's terminal; this page cannot answer it");
  }
  // one transaction → a reply that loses the open race claims no image
  await getPrisma().$transaction(async (tx) => {
    await putOpenTransition(id, { status: "answered", answerText: body.text, answeredAt: new Date(), answerRoute: "reply", answerSignal: signal }, tx);
    await putItemImages(tx, [BigInt(id)], body.attachmentIds, null);
  });
  queueChanges.publish();
}

export async function putSeen(id: number): Promise<void> {
  const { promptReportId } = await getOpenItemOrThrow(id, "report");
  if (promptReportId !== null) {
    if (!(await putPromptItemSeen(promptReportId))) await throwNotOpen(id);
    return;
  }
  await putOpenTransition(id, { status: "seen" });
  queueChanges.publish();
}

/** Later: a fresh position from the shared sequence (distinct under concurrent writers) + one more deferral. */
export async function putLater(id: number): Promise<void> {
  const moved = await getPrisma().$executeRaw`
    UPDATE "monitor"."queue_items"
    SET "queue_position" = nextval('"monitor"."queue_items_queue_position_seq"'::regclass),
        "defer_count" = "defer_count" + 1,
        "updated_at" = now()
    WHERE "id" = ${BigInt(id)} AND "status" = 'open'`;
  if (moved === 0) await throwNotOpen(id);
  queueChanges.publish();
}

/**
 * Resend: status and next attempt only — no Delivery row (the next claim inserts it).
 * Locks the session row first (registry → items lock order) so the marker check and the update see one state.
 * @throws QueueRequestError 409 while the session marker is set, or when the item is not resendable
 */
export async function putResend(id: number): Promise<void> {
  const sessionId = await getSessionIdOrThrow(id);
  await getPrisma().$transaction(async (tx) => {
    await lockSession(tx, sessionId);
    const facts = await getResendFacts(tx, id);
    if (facts.isSessionMarked) {
      throw new QueueRequestError(409, "session_marker_set", "the session's automatic resume has not registered yet");
    }
    if (!canResend(facts)) throw new QueueRequestError(409, "not_resendable", `item in state ${facts.status} cannot be resent now`);
    const moved = await tx.queueItem.updateMany({
      where: { id: BigInt(id), status: { in: RESENDABLE }, nextAttempt: facts.nextAttempt },
      data: { status: "answered", nextAttempt: facts.nextAttempt + 1 },
    });
    if (moved.count !== 1) throw new QueueRequestError(409, "not_resendable", "the item moved on");
  });
  queueChanges.publish();
}

/**
 * Removal: the owner ends an item that has nowhere to go or that its session missed; the answer and its record stay on the row, for the owner's views.
 * Locks the session row first → an ack, a returned session or a resume that just claimed the item wins. No delivery row, no marker change.
 * A held scan-approval request is dropped once the removal commits.
 * @throws QueueRequestError 404 unknown_item · 409 not_removable
 */
export async function putRemoval(id: number, record: ActRecord<RemovalTarget>): Promise<void> {
  const sessionId = await getSessionIdOrThrow(id);
  const requestId = await getPrisma().$transaction(async (tx) => {
    await lockSession(tx, sessionId);
    const { status: formerStatus, secretRequestId } = await getRemovableItemOrThrow(tx, id);
    const isEnded = await putOwnerWithdrawal(tx, id, formerStatus, "owner_removed");
    if (!isEnded) throw new QueueRequestError(409, "not_removable", "the item moved on");
    await record(tx, { itemId: id, formerStatus });
    return secretRequestId;
  });
  if (requestId !== null && secretRequests.delete(requestId)) {
    logger.info({ itemId: id, requestId }, "scan approval request of an item the owner removed — removed from the store");
  }
  queueChanges.publish();
}

/**
 * Send to another session: the owner's recorded answer goes on one new item for the receiver, and the original ends as withdrawn.
 * Locks both session rows first → a returned session, a resume that just claimed the item or a receiver that ended wins.
 * No delivery row, no marker change: the receiver's own claim delivers the new item.
 * @param receiverId - one of the original session's listed live peers, read again under the locks
 * @throws QueueRequestError 404 unknown_item · 409 send_on_<a key of SEND_ON_REFUSAL>
 */
export async function putSendOn(id: number, receiverId: string, record: ActRecord<SendOnTarget>): Promise<void> {
  const sessionId = await getSessionIdOrThrow(id);
  const peer = (await getPeerRows(sessionId)).find((row) => row.id === receiverId);
  await getPrisma().$transaction(async (tx) => {
    const locked = await lockSessions(tx, peer === undefined ? [sessionId] : [sessionId, peer.id]);
    const original = await getSendableItemOrThrow(tx, id);
    const receiver = locked.find((row) => row.sessionId === peer?.id && row.state === "live" && !row.isProbe);
    if (receiver === undefined) throw buildSendOnError("receiver");
    if (!(await putOwnerWithdrawal(tx, id, original.status, "owner_sent_on"))) throw buildSendOnError("moved");
    const newId = await createSentOnItem(tx, original, receiver.sessionId);
    await record(tx, { itemId: id, sessionId, formerStatus: original.status, sentOn: { itemId: Number(newId), sessionId: receiver.sessionId } });
  });
  queueChanges.publish();
}

/**
 * Redaction: a relay's title and body → the fixed marker, stamped with the time and the original body length; first wins.
 * @param record - the awaited audit row, written in the same transaction → no redaction stands without its record
 * @throws QueueRequestError 404 unknown_item · 409 wrong_kind · 409 already_redacted
 */
export async function putRedaction(id: number, record: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  await getPrisma().$transaction(async (tx) => {
    // SET reads the row as it was → the stored length is the original body's, in the unit the relay CHECK counts
    const moved = await tx.$executeRaw`
      UPDATE "monitor"."queue_items"
      SET "relay_redacted_length" = char_length("body"), "relay_redacted_at" = now(),
          "title" = ${RELAY_REDACTION_MARKER}, "body" = ${RELAY_REDACTION_MARKER}, "updated_at" = now()
      WHERE "id" = ${BigInt(id)} AND "kind"::text = 'relay' AND "relay_redacted_at" IS NULL`;
    if (moved === 0) await throwNotRedactable(tx, id);
    await record(tx);
  });
  queueChanges.publish();
}

/**
 * The owner's deny of one held call, in this order: the store takes it, the record commits, the item says "sent", the hook may collect it.
 * - no record → no release, and a call still held takes a press again
 * - an item that could not be marked keeps no deny from its hook
 * @param source - the door the press came through, with the device behind it
 * @returns as the item says it: `not_taken` → the hook stopped asking while the record was written, so the deny reaches nobody
 * @throws QueueRequestError as HeldCallRepository.createRelease and createPress do; an allow is refused by the first, before anything is written
 */
export async function putPress(press: CallPress, source: Pick<Press, "door" | "deviceId">): Promise<Exclude<PromptPressView["state"], "denied">> {
  const { nonceHash, card, ...agent } = heldCalls.createRelease(press);
  try {
    await createPress({ nonceHash, pressed: "deny", ...source });
  } catch (error) {
    heldCalls.deleteRelease(press.id);
    throw error;
  }
  const ids = { callId: press.id, door: source.door };
  await putPressSent(agent, { callId: press.id, card }).catch((error: unknown) => logger.warn({ err: error, ...ids }, "deny recorded but not marked on its item — its release goes on"));
  if (!heldCalls.setReleased(press.id)) {
    logger.warn(ids, "deny recorded but its hook stopped asking meanwhile — nothing waits to be collected");
    return "not_taken";
  }
  logger.info(ids, "held permission call denied by the owner — its hook may collect the deny once");
  return "sent";
}

async function putAnswerRow(id: number, body: AnswerBody, signal: PageOriginSignal, answeredAt: Date = new Date()): Promise<void> {
  // one transaction → no answer stands without its images, and a failed image claim records no answer
  await getPrisma().$transaction(async (tx) => {
    await putOpenTransition(
      id,
      { status: "answered", answerCode: body.code ?? null, answerText: body.text ?? null, answeredAt, answerRoute: "answer", answerSignal: signal },
      tx,
    );
    await putItemImages(tx, [BigInt(id)], body.attachmentIds, null);
  });
  queueChanges.publish();
}

/**
 * The owner's answer on a secret-approval item decides its scan-approval request; logs carry ids only.
 * - approve: the request is checked pending before the answer's write → a gone or expired request is a 409, no answer recorded
 * - it turns approved only after the answer commits → no write passes while the answer waits, or when it never commits
 * - the 10 minutes run from the recorded answer time · a request gone by the commit → the answer stands, nothing approved
 * - decline: the request is removed once the answer is recorded
 */
async function putScanApprovalAnswer(id: number, requestId: string, body: AnswerBody, signal: PageOriginSignal): Promise<void> {
  if (body.code !== SECRET_APPROVAL_CODE.APPROVE) {
    await putAnswerRow(id, body, signal);
    if (secretRequests.delete(requestId)) logger.info({ itemId: id, requestId }, "scan approval request declined by the owner — removed from the store");
    return;
  }
  secretRequests.assertPending(requestId);
  const answeredAt = new Date();
  await putAnswerRow(id, body, signal, answeredAt);
  try {
    secretRequests.approve(requestId, answeredAt);
  } catch (error) {
    logger.warn({ err: error, itemId: id, requestId }, "scan approval answer recorded but its request left the store before the commit — nothing approved");
    return;
  }
  logger.info({ itemId: id, requestId }, "scan approval request approved by the owner — lines removed, hashes kept");
}

async function throwNotRedactable(tx: Prisma.TransactionClient, id: number): Promise<never> {
  const item = await tx.queueItem.findUnique({ where: { id: BigInt(id) }, select: { kind: true } });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found");
  if (item.kind !== "relay") throw new QueueRequestError(409, "wrong_kind", `this action applies to a relay, not a ${item.kind}`);
  throw new QueueRequestError(409, "already_redacted", "this relay's text is already redacted");
}

/** The session a transition locks before it reads the item under that lock; an item never changes session. */
async function getSessionIdOrThrow(id: number): Promise<string> {
  const item = await getPrisma().queueItem.findUnique({ where: { id: BigInt(id) }, select: { sessionId: true } });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found");
  return item.sessionId;
}

async function getRemovableItemOrThrow(tx: Prisma.TransactionClient, id: number): Promise<Pick<QueueItem, "status" | "secretRequestId">> {
  const item = await tx.queueItem.findUniqueOrThrow({
    where: { id: BigInt(id) },
    select: { ...REMOVE_RULE_SELECT, secretRequestId: true },
  });
  if (!canRemove(item, new Date())) {
    throw new QueueRequestError(409, "not_removable", `a ${item.kind} in state ${item.status} of a session in state ${item.session.state} cannot be removed now`);
  }
  return item;
}

/** The owner's end of an item, guarded on the state read under its session's lock; false → the item moved on and nothing was written. */
async function putOwnerWithdrawal(tx: Prisma.TransactionClient, id: number, formerStatus: QueueItemStatus, withdrawReason: Exclude<QueueItemWithdrawReason, MonitorReason>): Promise<boolean> {
  const moved = await tx.queueItem.updateMany({
    where: { id: BigInt(id), status: formerStatus },
    // the next attempt is the notice's own → no earlier delivery counts as the notice's (registry.ts → isNoticeDelivery)
    data: { status: "withdrawn", withdrawReason, ownerWithdrawnAt: new Date(), nextAttempt: { increment: 1 } },
  });
  return moved.count === 1;
}

async function getSendableItemOrThrow(tx: Prisma.TransactionClient, id: number): Promise<QueueItem> {
  const item = await tx.queueItem.findUniqueOrThrow({ where: { id: BigInt(id) }, include: { session: { select: { state: true } }, sentOnTo: { select: { id: true } } } });
  const refusal = getSendOnRefusal(item);
  if (refusal !== null) throw buildSendOnError(refusal);
  return item;
}

function buildSendOnError(reason: keyof typeof SEND_ON_REFUSAL): QueueRequestError {
  return new QueueRequestError(409, `send_on_${reason}`, SEND_ON_REFUSAL[reason]);
}

/** The question with its asking time, the answer and its record as stored, never a fresh record; of the images, the owner's alone. */
async function createSentOnItem(tx: Prisma.TransactionClient, original: QueueItem, sessionId: string): Promise<bigint> {
  const { kind, title, body, linkedDocIds, options, recommendedCode, isApprovalClass, askedAt, answerCode, answerText, answeredAt, answerRoute, answerSignal } = original;
  const question = { kind, title, body, linkedDocIds, options: options ?? undefined, recommendedCode, isApprovalClass, askedAt };
  const answer = { answerCode, answerText, answeredAt, answerRoute, answerSignal };
  const item = await tx.queueItem.create({ data: { ...question, ...answer, sessionId, status: "answered", sentOnFromId: original.id }, select: { id: true } });
  await putSentOnImages(tx, { from: original.id, to: item.id });
  return item.id;
}

async function getResendFacts(tx: Prisma.TransactionClient, id: number) {
  const item = await tx.queueItem.findUniqueOrThrow({
    where: { id: BigInt(id) },
    select: {
      kind: true,
      status: true,
      nextAttempt: true,
      session: { select: { resumeAwaitingRegisterAt: true } },
      deliveries: { where: { route: "resume" }, select: { attempt: true } },
    },
  });
  return {
    kind: item.kind,
    status: item.status,
    nextAttempt: item.nextAttempt,
    isSessionMarked: item.session.resumeAwaitingRegisterAt !== null,
    resumeAttempts: item.deliveries.map((delivery) => delivery.attempt),
  };
}

async function getOpenItemOrThrow(id: number, kind: QueueItem["kind"]): Promise<QueueItem> {
  const item = await getPrisma().queueItem.findUnique({ where: { id: BigInt(id) } });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found");
  if (item.kind !== kind) throw new QueueRequestError(409, "wrong_kind", `this action applies to a ${kind}, not a ${item.kind}`);
  if (item.status !== "open") throw getNotOpenError(item);
  return item;
}

async function putOpenTransition(
  id: number,
  data: Prisma.QueueItemUpdateManyMutationInput,
  client: Prisma.TransactionClient = getPrisma(),
): Promise<void> {
  const moved = await client.queueItem.updateMany({ where: { id: BigInt(id), status: "open" }, data });
  if (moved.count === 0) await throwNotOpen(id);
}

async function throwNotOpen(id: number): Promise<never> {
  const item = await getPrisma().queueItem.findUnique({ where: { id: BigInt(id) }, select: { status: true, withdrawReason: true } });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found");
  throw getNotOpenError(item);
}

function isMonitorReason(reason: QueueItemWithdrawReason): reason is MonitorReason {
  return reason in MONITOR_WITHDRAWAL;
}

function getNotOpenError(item: Pick<QueueItem, "status" | "withdrawReason">): QueueRequestError {
  if (item.withdrawReason !== null && isMonitorReason(item.withdrawReason)) {
    return new QueueRequestError(409, "not_open", MONITOR_WITHDRAWAL[item.withdrawReason], { withdrawReason: item.withdrawReason });
  }
  return new QueueRequestError(409, "not_open", `item in state ${item.status} is no longer open`);
}

function getOptionCodes(options: Prisma.JsonValue): string[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option) =>
    option !== null && typeof option === "object" && !Array.isArray(option) && typeof option.code === "string" ? [option.code] : [],
  );
}
