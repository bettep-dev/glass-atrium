// Queue items, session side: post, get by id (owning session only), the source facts of a pull claim, the count-only badge numbers,
// and the permission-prompt items the monitor writes and withdraws itself.

import { setTimeout } from "node:timers/promises";

import { Prisma, type QueueItem, type QueueItemWithdrawReason } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { logger } from "../logger.js";
import type { PullClaim } from "./delivery.js";
import { QueueRequestError } from "./errors.js";
import { type CallAgent, type CollectedDeny, heldCalls } from "./held-calls.js";
import { ITEM_IMAGES_ARGS, type SessionImageView, type SessionUploadView, getSessionImageViews, getSessionUploadViews, putItemImages } from "./images.js";
import { DEVIATION_STATUSES, NOT_PROBE_ITEM_FILTER, type RelaySender, type RelaySenderRow, SENDER_ARGS, type StoredPromptCall, toRelaySender } from "./owner-views.js";
import { type PromptCall, type PromptPress, type PromptReport, permissionPrompts } from "./permission-prompts.js";
import { lockSession } from "./registry.js";
import { SECRET_REQUEST_LIMIT, secretRequests } from "./scan-approvals.js";
import type { PostItemBody, SecretApprovalBody } from "./schemas.js";

const APPROVE_LABEL = "Approve this write once";

const UNLINKED_ITEM_DELETE = { ATTEMPTS: 3, PAUSE_MS: 100 } as const;

/** A secret-approval item's two option codes; the owner's answer with one of them approves or declines the linked request. */
export const SECRET_APPROVAL_CODE = { APPROVE: "R1", DECLINE: "R2" } as const;

/** A secret-approval item's fixed text → the owner judges the hook's own capture, shown beside it, never a session's words. */
const SECRET_APPROVAL_ITEM = {
  title: "Secret scan refused: approve one write?",
  body:
    `${APPROVE_LABEL} (${SECRET_APPROVAL_CODE.APPROVE}) lets the write this request names pass the secret-scan hook once: the same lines, file, rule and session, ` +
    `within ${SECRET_REQUEST_LIMIT.APPROVED_MS / 60_000} minutes of the answer. ` +
    `Decline (${SECRET_APPROVAL_CODE.DECLINE}) when a line holds a real password or key: the session then writes an environment-variable reference instead.`,
  options: [
    { code: SECRET_APPROVAL_CODE.APPROVE, label: APPROVE_LABEL, pros: "", cons: "A real secret in a line gets written to the file." },
    { code: SECRET_APPROVAL_CODE.DECLINE, label: "Decline", pros: "", cons: "" },
  ],
  recommendedCode: SECRET_APPROVAL_CODE.DECLINE,
};

/** A permission-prompt item's fixed text → a call's text stays in its own column, where the page shows it as data. */
const PROMPT_ITEM = {
  title: "Waiting at a permission prompt",
  body: "Reported by a program on this computer, not verified. Answer it in the session's terminal; this page can at most deny it.",
} as const;

/** The session's notice for an item the monitor withdrew: fixed words, never a captured line, hash, path or rule, nor a prompt's target. */
const WITHDRAWAL_NOTICE: Record<QueueItemWithdrawReason, string> = {
  monitor_request_gone:
    "Withdrawn by the monitor: the scan approval request is gone (expired or lost in a monitor restart) before the owner answered. " +
    "Nothing was approved and nothing was declined. To try again, retry the write; it registers a fresh request to post.",
  prompt_closed: "Withdrawn by the monitor: the permission prompt this item showed is closed. The withdrawal itself allowed and denied nothing.",
};

export interface QueueItemView {
  id: number;
  kind: string;
  sessionId: string;
  title: string;
  body: string;
  linkedDocIds: number[];
  options: Prisma.JsonValue;
  recommendedCode: string | null;
  isApprovalClass: boolean;
  status: string;
  nextAttempt: number;
  /** Owner's answer: the chosen option code and/or free text; both null until answered. */
  answer: { code: string | null; text: string | null };
  askedAt: string;
  answeredAt: string | null;
  deliveredAt: string | null;
  /** Set only on an item the monitor withdrew; null on a session's own withdraw and every other item. */
  withdrawReason: QueueItemWithdrawReason | null;
  /** The monitor's fixed words for that withdrawal; null on every other item. */
  notice: string | null;
  /** The owner's images on this order, reply or answer, each a local file the session reads. */
  attachments: SessionImageView[];
  /** The session's own images it posted the item with. */
  uploads: SessionUploadView[];
  /** From the stored facts: a relay is a peer session's text, a monitor withdrawal or a permission prompt the monitor's own words, every other item the owner's answer or message. */
  source: "owner" | "peer" | "monitor";
  /** A relay's sender: provenance facts plus the sender-controlled name kept apart from them; null on every other kind. */
  sender: RelaySender | null;
}

type SourceFacts = Pick<QueueItemView, "source" | "sender">;
type SourceRow = Pick<QueueItem, "kind" | "withdrawReason" | "promptReportId">;

/** Badge numbers only: awaiting-owner items, deviations, and the oldest awaiting item's age. */
export interface QueueCount {
  awaiting: number;
  deviations: number;
  oldestAgeSeconds: number | null;
}

export async function createItem(body: PostItemBody): Promise<{ id: number }> {
  const created = await getPrisma().$transaction(async (tx) => {
    if ((await lockSession(tx, body.sessionId)) === null) {
      throw new QueueRequestError(404, "unknown_session", "session not registered");
    }
    if (body.kind === "secret-approval") await assertSecretRequestLinkable(tx, body);
    else await assertLinkedDocsExist(tx, body.linkedDocIds);
    const item = await tx.queueItem.create({ data: buildItemRow(body) });
    if (body.kind !== "secret-approval") await putItemImages(tx, [item.id], body.attachmentIds, body.sessionId);
    return { id: Number(item.id) };
  });
  if (body.kind === "secret-approval") await linkSecretRequest(created.id, body.requestId);
  return created;
}

/**
 * The open prompt items a withdrawal names: one report's, the whole session's, or one agent's.
 * Agent id null → with a call the main session, without one the agent nobody named.
 */
export type PromptItemTarget = { promptReportId: string } | { sessionId: string } | { sessionId: string; promptAgentId: string | null; hasCall: boolean };

/** What a prompt item shows: a report of the store, or an open item's own facts once its report is lost to a restart. */
export interface PromptItemReport extends Pick<PromptReport, "id" | "sessionId" | "agent" | "openedAt"> {
  readonly calls: ReadonlyArray<Omit<PromptCall, "id">>;
}

/**
 * Raises the item of one permission-prompt report, or brings the one it has up to date; the agent's item for an earlier
 * report is withdrawn. One item per report for good: read or withdrawn, it is neither raised again nor changed.
 * @param confirmedAt - when the host's listing showed the wait; null → this pass confirmed nothing, an earlier time stays
 * @returns the report's open item; null when none stands: closed before, or its session is unregistered or ended
 */
export async function putPromptItem(report: PromptItemReport, confirmedAt: Date | null): Promise<{ id: number } | null> {
  const facts = { promptCalls: report.calls.map(toStoredCall), ...(confirmedAt === null ? {} : { promptConfirmedAt: confirmedAt }) };
  return getPrisma().$transaction(async (tx) => {
    const session = await lockSession(tx, report.sessionId);
    if (session === null || session.state === "exited") return null;
    const stored = await tx.queueItem.findUnique({ where: { promptReportId: report.id }, select: { id: true } });
    if (stored !== null) {
      const moved = await tx.queueItem.updateMany({ where: { id: stored.id, status: "open" }, data: facts });
      return moved.count === 0 ? null : { id: Number(stored.id) };
    }
    await withdrawPromptItems({ sessionId: report.sessionId, promptAgentId: report.agent?.id ?? null, hasCall: report.calls.length > 0 }, tx);
    const item = await tx.queueItem.create({ data: { ...buildPromptRow(report), ...facts }, select: { id: true } });
    return { id: Number(item.id) };
  });
}

/**
 * The prompts are over → their items leave the owner's list; the withdrawal allows and denies nothing.
 * An item the owner marked as read stays as it is.
 * @returns how many items it closed
 */
export async function withdrawPromptItems(target: PromptItemTarget, client: Prisma.TransactionClient = getPrisma()): Promise<number> {
  return closePromptItems(target, Prisma.sql`"status" = 'withdrawn', "withdraw_reason" = 'prompt_closed'`, client);
}

/**
 * The owner marked a prompt item as read.
 * @returns whether the item was still open
 */
export async function putPromptItemSeen(promptReportId: string): Promise<boolean> {
  return (await closePromptItems({ promptReportId }, Prisma.sql`"status" = 'seen'`, getPrisma())) === 1;
}

/**
 * A deny on the agent's held call is on record → its open item says "sent" of that call, kept beside the newest one it shows.
 * The report in memory is told first → a sweep pass writes the same again should this write fail.
 */
export async function putPressSent({ sessionId, agentId }: CallAgent, call: Omit<PromptPress, "state">): Promise<void> {
  permissionPrompts.putPressSent({ sessionId, agentId }, call);
  const press: PromptPress = { ...call, state: "sent" };
  await getPrisma().$executeRaw`
    UPDATE "monitor"."queue_items"
    SET "prompt_calls" = jsonb_set("prompt_calls", '{-1,press}', ${JSON.stringify(press)}::jsonb), "updated_at" = now()
    WHERE ${getPromptTargetWhere({ sessionId, promptAgentId: agentId, hasCall: true })} AND "status" = 'open'`;
}

/**
 * Hands the hook its deny, once (held-calls.ts → collect), and lets the item say so.
 * The item's write is not awaited → no database trouble keeps a deny from its hook.
 */
export function takeDeny(callId: string, nonce: string): CollectedDeny | null {
  const deny = heldCalls.collect(callId, nonce);
  if (deny === null) return null;
  permissionPrompts.putPressTaken(callId);
  void putPressTaken(callId).catch((error: unknown) => logger.warn({ err: error, callId }, "deny collected by its hook but not marked on its item — the item reads as not taken after a restart"));
  return deny;
}

/** In any status: the item may have closed between the press and the collect. */
async function putPressTaken(callId: string): Promise<void> {
  await getPrisma().$executeRaw`
    UPDATE "monitor"."queue_items"
    SET "updated_at" = now(),
        "prompt_calls" = (
          SELECT jsonb_agg(CASE WHEN c.call #>> '{press,callId}' = ${callId} THEN jsonb_set(c.call, '{press,state}', '"taken"') ELSE c.call END ORDER BY c.place)
          FROM jsonb_array_elements("prompt_calls") WITH ORDINALITY AS c(call, place)
        )
    WHERE "prompt_report_id" IS NOT NULL AND "prompt_calls" @> ${JSON.stringify([{ press: { callId } }])}::jsonb`;
}

/** Closes the open items and drops their calls' targets, a pressed call's program included, in one write → no closed item keeps what a call asked for. */
async function closePromptItems(target: PromptItemTarget, closing: Prisma.Sql, client: Prisma.TransactionClient): Promise<number> {
  return client.$executeRaw`
    UPDATE "monitor"."queue_items"
    SET ${closing}, "updated_at" = now(),
        "prompt_calls" = (
          SELECT coalesce(jsonb_agg(jsonb_set(c.call || '{"target": null}'::jsonb, '{press,card,program}', 'null'::jsonb, false) ORDER BY c.place), '[]'::jsonb)
          FROM jsonb_array_elements("prompt_calls") WITH ORDINALITY AS c(call, place)
        )
    WHERE ${getPromptTargetWhere(target)} AND "status" = 'open'`;
}

function getPromptTargetWhere(target: PromptItemTarget): Prisma.Sql {
  if ("promptReportId" in target) return Prisma.sql`"prompt_report_id" = ${target.promptReportId}::uuid`;
  const session = Prisma.sql`"prompt_report_id" IS NOT NULL AND "session_id" = ${target.sessionId}::uuid`;
  if (!("hasCall" in target)) return session;
  return Prisma.sql`${session} AND "prompt_agent_id" IS NOT DISTINCT FROM ${target.promptAgentId}::text AND ("prompt_calls" <> '[]'::jsonb) = ${target.hasCall}`;
}

/** A relay's first fetch is stamped → a relay read without a claim still counts toward its reader's hop. */
export async function getItemOrThrow(id: number, sessionId: string, imageDir: string): Promise<QueueItemView> {
  const item = await getPrisma().queueItem.findFirst({
    where: { id: BigInt(id), sessionId },
    include: { images: ITEM_IMAGES_ARGS, fromSession: SENDER_ARGS },
  });
  // another session's item answers the same as a missing one → no existence leak
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found for this session");
  if (item.kind === "relay" && item.relayFetchedAt === null) {
    await getPrisma().queueItem.updateMany({ where: { id: item.id, relayFetchedAt: null }, data: { relayFetchedAt: new Date() } });
  }
  return {
    ...toItemView(item),
    attachments: getSessionImageViews(imageDir, item.images),
    uploads: getSessionUploadViews(item.images, item.sessionId),
    ...getSourceFacts(item),
  };
}

/** A pull claim with the facts that tell a peer's relay from an owner item before the session fetches it. */
export type ClaimView = PullClaim & SourceFacts;

export async function getClaimViews(claims: PullClaim[]): Promise<ClaimView[]> {
  const items = await getPrisma().queueItem.findMany({
    where: { id: { in: claims.map((claim) => BigInt(claim.id.item)) } },
    select: { id: true, kind: true, withdrawReason: true, promptReportId: true, fromSession: SENDER_ARGS },
  });
  const byId = new Map(items.map((item) => [Number(item.id), item]));
  return claims.map((claim) => {
    const item = byId.get(claim.id.item);
    // claimed rows are never deleted → a miss is a broken invariant, not a caller error
    if (item === undefined) throw new Error(`claimed queue item ${claim.id.item} not found`);
    return { ...claim, ...getSourceFacts(item) };
  });
}

/** An answered item waits for its session's pull → never a deviation. */
export async function getCount(): Promise<QueueCount> {
  const [row] = await getPrisma().$queryRaw<Array<{ awaiting: bigint; deviations: bigint; oldest_age_seconds: number | null }>>`
    SELECT
      count(*) FILTER (WHERE "status" = 'open') AS "awaiting",
      count(*) FILTER (WHERE "status"::text IN (${Prisma.join(DEVIATION_STATUSES)})) AS "deviations",
      floor(extract(epoch FROM now() - min("asked_at") FILTER (WHERE "status" = 'open')))::int AS "oldest_age_seconds"
    FROM "monitor"."queue_items" i
    WHERE "status" NOT IN ('delivered', 'seen', 'withdrawn') AND "kind"::text <> 'relay'
      AND ${NOT_PROBE_ITEM_FILTER}`;
  return { awaiting: Number(row?.awaiting ?? 0), deviations: Number(row?.deviations ?? 0), oldestAgeSeconds: row?.oldest_age_seconds ?? null };
}

export async function assertLinkedDocsExist(tx: Prisma.TransactionClient, linkedDocIds: number[]): Promise<void> {
  if (linkedDocIds.length === 0) return;
  const [row] = await tx.$queryRaw<Array<{ found: number }>>`
    SELECT count(*)::int AS "found" FROM "monitor"."documents" WHERE "id" = ANY(${linkedDocIds.map(BigInt)}::bigint[])`;
  if (row?.found !== linkedDocIds.length) throw new QueueRequestError(400, "unknown_linked_doc", "every linked doc id must exist");
}

/** Pending, this session's, under the linked ceiling, no item yet; the caller's session lock serializes its posts → no racing link between read and insert. */
async function assertSecretRequestLinkable(tx: Prisma.TransactionClient, body: SecretApprovalBody): Promise<void> {
  const request = secretRequests.find(body.requestId);
  // another session's request answers the same as a missing one → no existence leak; Postgres uuid ignores letter case
  if (request === null || request.sessionId.toLowerCase() !== body.sessionId.toLowerCase()) {
    throw new QueueRequestError(404, "unknown_secret_request", "scan approval request not found for this session");
  }
  secretRequests.assertLinkable(body.requestId);
  const linked = await tx.queueItem.findUnique({ where: { secretRequestId: body.requestId }, select: { id: true } });
  if (linked !== null) throw new QueueRequestError(409, "secret_request_linked", "scan approval request already has its item");
}

/** Links the request once its item has committed; a request lapsed or a ceiling reached by then → the item is removed and the post fails with the link error. */
async function linkSecretRequest(itemId: number, requestId: string): Promise<void> {
  try {
    secretRequests.link(requestId);
  } catch (error) {
    await deleteUnlinkedItem(itemId, requestId);
    throw error;
  }
}

/** A few tries against a transient database error; an item still left names a request the store no longer holds → one error log: the ids and the database error, never a line. */
async function deleteUnlinkedItem(itemId: number, requestId: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= UNLINKED_ITEM_DELETE.ATTEMPTS; attempt += 1) {
    if (attempt > 1) await setTimeout(UNLINKED_ITEM_DELETE.PAUSE_MS);
    try {
      await getPrisma().queueItem.delete({ where: { id: BigInt(itemId) } });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  logger.error({ err: lastError, itemId, requestId }, "secret-approval item left after its refused link — its removal failed, the item names a request the store does not hold");
}

function buildItemRow(body: PostItemBody): Prisma.QueueItemUncheckedCreateInput {
  if (body.kind === "secret-approval") {
    return { ...SECRET_APPROVAL_ITEM, kind: "decision", sessionId: body.sessionId, isApprovalClass: true, secretRequestId: body.requestId };
  }
  const shared = {
    kind: body.kind,
    sessionId: body.sessionId,
    title: body.title,
    body: body.body,
    linkedDocIds: body.linkedDocIds.map(BigInt),
  };
  if (body.kind === "report") return shared;
  return { ...shared, options: body.options, recommendedCode: body.recommendedCode, isApprovalClass: body.isApprovalClass };
}

function buildPromptRow(report: PromptItemReport) {
  return {
    ...PROMPT_ITEM,
    kind: "report",
    sessionId: report.sessionId,
    askedAt: report.openedAt,
    promptReportId: report.id,
    promptAgentId: report.agent?.id ?? null,
    promptAgentType: report.agent?.type ?? null,
  } satisfies Prisma.QueueItemUncheckedCreateInput;
}

function toStoredCall({ tool, target, isWithheld, reportedAt, press }: Omit<PromptCall, "id">): StoredPromptCall {
  return { tool, target, isWithheld, reportedAt: reportedAt.toISOString(), ...(press === undefined ? {} : { press }) };
}

function getSourceFacts(item: SourceRow & { fromSession: RelaySenderRow | null }): SourceFacts {
  return { source: getSource(item), sender: item.fromSession === null ? null : toRelaySender(item.fromSession) };
}

function getSource(item: SourceRow): QueueItemView["source"] {
  if (item.kind === "relay") return "peer";
  return item.withdrawReason === null && item.promptReportId === null ? "owner" : "monitor";
}

function toItemView(item: QueueItem): Omit<QueueItemView, "attachments" | "uploads" | "source" | "sender"> {
  return {
    id: Number(item.id),
    kind: item.kind,
    sessionId: item.sessionId,
    title: item.title,
    body: item.body,
    linkedDocIds: item.linkedDocIds.map(Number),
    options: item.options,
    recommendedCode: item.recommendedCode,
    isApprovalClass: item.isApprovalClass,
    status: item.status,
    nextAttempt: item.nextAttempt,
    answer: { code: item.answerCode, text: item.answerText },
    askedAt: item.askedAt.toISOString(),
    answeredAt: item.answeredAt?.toISOString() ?? null,
    deliveredAt: item.deliveredAt?.toISOString() ?? null,
    withdrawReason: item.withdrawReason,
    notice: item.withdrawReason === null ? null : WITHDRAWAL_NOTICE[item.withdrawReason],
  };
}
