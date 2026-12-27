// Owner-side reads: the queue list and item detail, each item carrying its session, resume record, missed deliveries, deviation,
// sweep skip reason (Item states → Card precedence) and whether Resend, Remove and Send to another session are allowed.
// The skip reason is derived from stored rows at read time, by the same rules the sweep in sweep.ts / resume-claim.ts applies.

import { z } from "zod";

import {
  Prisma,
  type QueueAnswerRoute,
  type QueueAnswerSignal,
  type QueueDelivery,
  type QueueItem,
  type QueueItemKind,
  type QueueItemStatus,
  type QueueItemWithdrawReason,
  type QueueSession,
} from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { type CallEntry, type MarkedCall, getMarkedCall, getSegmentsText } from "./call-marks.js";
import { getCwdSegments, getCwdTail } from "./cwd-tail.js";
import { ACKABLE, isSessionWaiting } from "./delivery.js";
import { QueueRequestError } from "./errors.js";
import { type CallAgent, type CallCard, type CloseCounts, type CloseReason, type HeldCall, type HeldCallAnswer, type PressableCall, getCallDigest, heldCalls, isInBackgroundSession } from "./held-calls.js";
import { DIALOG_BY_TOOL } from "./host-state.js";
import { ITEM_IMAGES_ARGS, type ImageView, getImageViews } from "./images.js";
import { getNameKey } from "./name-key.js";
import type { UnheldReason } from "./permission-prompts.js";
import { type TextFinding, getDisplayText, getTextFinding } from "./prompt-target.js";
import { DELIVERY_RULE_SELECT, TERMINAL, getDeliveryState, getShownState } from "./registry.js";
import { buildResumeInFlightSql } from "./resume-claim.js";
import { type SecretLineView, secretRequests } from "./scan-approvals.js";
import { type OwnerListQuery, type OwnerOrdersQuery, type RecentResumesQuery, unheldReasonSchema } from "./schemas.js";

/** The item states the count route and the item views flag as deviations. */
export const DEVIATION_STATUSES = ["unacked", "held", "expired", "resume_pending"] as const satisfies readonly QueueItemStatus[];
// Every state an answer leads to; open, seen and withdrawn carry no answer → never "answered outside"
const ANSWERED_STATUSES = new Set<QueueItemStatus>([...ACKABLE, "delivered"]);
export const SESSION_ID_PREFIX_LENGTH = 8;
// an agent id's end, not its start: a teammate's id starts with its name, so only the end tells two apart
const AGENT_ID_TAIL_LENGTH = 8;
const PLAN_SUMMARY = "wants a plan approved";
const NOTEBOOK_TOOL = "NotebookEdit";
/** The shell, write and edit tools, the only ones whose call may keep the allow. */
const ALLOWABLE_TOOLS: ReadonlySet<string> = new Set(["Bash", "Write", "Edit"]);
/**
 * PIECES: fields plus the pieces of their names and texts; past it no text of the call is shown.
 * Measured: 64 KiB of source code are about 6,000 pieces · a view at the limit about 4 MiB of JSON · a list of digits at the store's size limit ten times that.
 */
export const CALL_VIEW_LIMIT = { PIECES: 50_000 } as const;
// ponytail: refusals past this cap in one page's time span are cut (isRefusalListCut) → upgrade: their own cursor
const REFUSAL_PAGE_MAX = 100;
// The relay refusals the relay module decided: only those audit rows carry a reason
export const RELAY_REFUSAL_FILTER = Prisma.sql`a."target_table" = 'queue-relay' AND a."result_code" = 'blocked' AND a."payload" -> 'change' ->> 'reason' IS NOT NULL`;
/** A prompt's wait reads as confirmed this long after the host last listed it: three sweep intervals (scheduler.ts); a test binds the two. */
export const PROMPT_CONFIRMED_MS = 90_000;
// Item rows `i` whose session is no probe → a probe session's item reaches no owner surface
export const NOT_PROBE_ITEM_FILTER = Prisma.sql`NOT EXISTS (SELECT 1 FROM "monitor"."queue_sessions" s WHERE s."session_id" = i."session_id" AND s."is_probe")`;

export type Deviation = (typeof DEVIATION_STATUSES)[number];

/** A marked row occupying the waiting session's worktree, named on its shared-worktree card. */
export interface MarkedOccupant {
  profileLabel: string;
  cwdTail: string;
  sessionIdPrefix: string;
}

/** First matching sweep skip row by card precedence; `in_flight` carries no card text. */
export type SkipReason =
  | { kind: "marker" }
  | { kind: "resume_used" }
  | { kind: "shared_worktree"; markedOccupants: MarkedOccupant[]; hasUnmarkedOccupant: boolean }
  | { kind: "in_flight" };

/** One naming rule for every owner surface: the registered name, else the start directory's basename. */
export interface SessionName {
  name: string;
  isNameRegistered: boolean;
}

/** getNameKey of each text the page compares across sessions, sent beside it: never drawn, never stored. */
export interface SessionKey {
  name: string;
  directory: string;
  idPrefix: string;
}

/** A sender's keys: its name's null where it registered none, as selfDeclaredName is. */
export interface SenderKey extends Omit<SessionKey, "name"> {
  name: string | null;
}

export interface OwnerSessionView extends SessionName {
  id: string;
  sessionIdPrefix: string;
  profileLabel: string;
  cwd: string;
  cwdTail: string;
  /** Present only when CLAUDE_CONFIG_DIR was recorded as set → the marker card's command carries it. */
  configDir: string | null;
  /** As shown to the owner (registry.ts → getShownState); the act rules read the stored one. */
  state: string;
  /** How an exited session ended; null on every other. */
  exitReason: string | null;
  /** A wait poll arrived within the freshness window (delivery.ts → WAIT_FRESH_MS). */
  isWaiting: boolean;
  permissionHint: string | null;
  /** Session marker: an automatic resume spawned and not yet registered; `bgId` from that spawn's resume rows. */
  marker: { setAt: string; bgId: string | null } | null;
  key: SessionKey;
}

export interface ResumeRecord {
  sentAt: string;
  attempt: number;
  result: string;
  abortReason: string | null;
  bgId: string | null;
}

/** A page-level resume record: the item it carried and the session it resumed. */
export interface RecentResume extends ResumeRecord {
  item: { id: number; title: string };
  session: { profileLabel: string; cwdTail: string };
}

/** A relay's sender: provenance facts plus the sender-controlled name kept apart from them. */
export interface RelaySender {
  sessionIdPrefix: string;
  profileLabel: string;
  /** The name the sender registered; null when it registered none. */
  selfDeclaredName: string | null;
  /** Tells two same-named senders apart by where they ran. */
  cwdTail: string;
}

/** A relay's sender as the owner page reads it: the page compares names by these keys. */
export interface OwnerRelaySender extends RelaySender {
  key: SenderKey;
}

export type RelaySenderRow = Pick<QueueSession, "sessionId" | "profileLabel" | "name" | "cwd">;

export const SENDER_ARGS = { select: { sessionId: true, profileLabel: true, name: true, cwd: true } } as const satisfies Prisma.QueueSessionDefaultArgs;

/** The relay a relay's stored parent id names; which one that is → relay.ts (ChainPlace). */
export interface RelayParent {
  id: number;
  sender: OwnerRelaySender;
  sentAt: string;
}

/** What a relay entry adds to the owner item view. */
export interface RelayFacts {
  hop: number;
  parent: RelayParent | null;
  sender: OwnerRelaySender;
  /** The recipient's first fetch; null → never fetched. */
  fetchedAt: string | null;
  redaction: { at: string; length: number } | null;
  /** Set by the sweep's lapse (sweep.ts → isRelayLapsed). */
  lapsedAt: string | null;
}

/** One relay refusal record: who sent, whom it resolved to, why — the record holds no text. */
export interface RelayRefusalView {
  at: string;
  reason: string;
  senderIdPrefix: string;
  recipientIdPrefixes: string[];
  /** Recipient names that resolved to no single peer; null on a reason that resolves none. */
  unresolvedCount: number | null;
}

/** A scan-approval item's request as the store holds it now; never a line, a hash, the session id or the agent id. */
export interface ScanApprovalFacts {
  /** gone → declined, withdrawn, expired, used, or dropped by a monitor restart; every other fact null */
  state: "pending" | "approved" | "gone";
  lineCount: number | null;
  expiresAt: string | null;
  path: string | null;
  rule: string | null;
  agentType: string | null;
  /** Shown, never a key: no route acts on a request id alone */
  requestId: string | null;
}

/** The owner read of a pending request: the server's display form of each captured line beside what it binds. */
export interface ScanApprovalLines {
  path: string;
  rule: string;
  agentType: string;
  lines: SecretLineView[];
}

/**
 * Why a call gets the deny alone.
 * - repeated_name: the tool input gives a name twice, every value of it flagged where the call is shown
 * - too_long · secret_shape · scan_unavailable: prompt-target.ts → TextFinding
 * - too_large: past CALL_VIEW_LIMIT, so its text is neither shown nor scanned
 * - background_session: the host lists the main agent's session as no interactive one
 * - other_tool: neither the shell, write or edit tool nor a notebook edit, a tool name that is no string included
 */
export type DenyOnlyReason = "repeated_name" | Exclude<TextFinding, "clean"> | "too_large" | "agent" | "background_session" | "notebook_edit" | "other_tool";

interface CallViewFacts {
  id: string;
  /** As the call's own bytes report it; any local process can send them. */
  session: { id: string; isProven: false };
  /** null → the main session. */
  agentIdTail: string | null;
  /** How often calls of exactly this agent ended, by reason; `newer_call` → replaced. */
  closeCounts: CloseCounts;
}

/** A claim of a local process, built from the bytes it sent and nothing else. */
interface OpenCallFacts extends CallViewFacts {
  /** A press names the call by `id` and this. */
  digest: string;
  openedAt: string;
  /**
   * What the call's own bytes leave possible, never more than the store's record; `allow` here is no permission yet.
   * Not judged here, each of them deny only: a call whose session no listing named yet (held-calls.ts → HeldCall.sessionKind) · a host version without a fitting mark · a recorded change to the harness files.
   * The owner's settings are not asked either.
   */
  answers: HeldCallAnswer[];
  denyOnly: DenyOnlyReason[];
}

export interface HeldCallView extends OpenCallFacts {
  state: "held";
  call: MarkedCall;
}

/** A whole call in more pieces than CALL_VIEW_LIMIT → none of its text, as a part would look like the whole. */
export interface TooLargeCallView extends OpenCallFacts {
  state: "too_large";
  pieceCount: number;
}

/** Its bytes are not one whole call or not the digested ones → no text and no answers. */
export interface UnreadableCallView extends CallViewFacts {
  state: "unreadable";
}

type OpenCallView = HeldCallView | TooLargeCallView | UnreadableCallView;

export interface ClosedCallView extends CallViewFacts {
  state: "closed";
  reason: CloseReason;
}

/** Reads `prompt_calls` back. */
export const storedCallsSchema = z.array(
  z.object({
    tool: z.string(),
    target: z.string().nullable(),
    isWithheld: z.boolean(),
    reportedAt: z.string(),
    press: z
      .object({
        callId: z.string(),
        state: z.enum(["sent", "taken"]),
        card: z.object({ tool: z.string().nullable(), program: z.string().nullable(), since: z.string() }),
      })
      .optional(),
    unheldReason: unheldReasonSchema,
  }),
);

/** One call as `prompt_calls` stores it: the report's own display form, without the call id the report store keeps to itself. */
export type StoredPromptCall = z.infer<typeof storedCallsSchema>[number];

/** Who waits: `type` is a subagent's type or a teammate's own name; unknown → only the host's listing told of the prompt. */
export type PromptAsker = { kind: "main" } | { kind: "agent"; type: string | null; idTail: string } | { kind: "unknown" };

export interface PromptCallView {
  tool: string;
  /** What the call asks for, a shell command by its program name alone; null → withheld where `isWithheld`, else the tool shows its name alone or the item is closed. */
  summary: string | null;
  isWithheld: boolean;
  reportedAt: string;
}

/**
 * What became of the owner's latest deny on a call of this agent.
 * - sent: on record, not collected yet · denied: the hook collected it, which proves nothing of what the host did then
 * - not_taken: not collected in time, or lost in a monitor restart → the call takes no other press
 */
export interface PromptPressView {
  state: "sent" | "denied" | "not_taken";
  /** The monitor's fixed words for it. */
  notice: string;
  /** The pressed call, which may be none of the item's `calls`; its program is dropped once the item closed. */
  card: CallCard;
}

/** A permission prompt as a local hook reported it: an unauthenticated claim; its wait began at the item's `askedAt`. */
export interface PromptFacts {
  asker: PromptAsker;
  /** Oldest first; past one, some may already be answered. Empty → no tool was reported. */
  calls: PromptCallView[];
  /** The host still shows the wait; false → "not confirmed", since `confirmedAt` where it ever was, and on every closed item. */
  isConfirmed: boolean;
  confirmedAt: string | null;
  /**
   * The agent's held call: what a deny of it must name, with the card that says which call that is, as it may be none of
   * `calls`; null → no call of it takes one now, as on every closed item.
   */
  heldCall: PressableCall | null;
  /** null → no call was pressed, or a call newer than the pressed one is held. */
  press: PromptPressView | null;
  /** The hook's word for why it holds nothing for the newest of `calls`; null → it gave none, `heldCall` is offered, or the item is closed. */
  unheldReason: UnheldReason | null;
}

/** How the owner's answer was made; its time is the item's `answeredAt`. */
export interface AnswerRecord {
  route: QueueAnswerRoute;
  signal: QueueAnswerSignal;
}

export interface OwnerItemView {
  id: number;
  kind: string;
  title: string;
  body: string;
  linkedDocIds: number[];
  options: Prisma.JsonValue;
  recommendedCode: string | null;
  isApprovalClass: boolean;
  status: string;
  queuePosition: number;
  deferCount: number;
  nextAttempt: number;
  answer: { code: string | null; text: string | null };
  askedAt: string;
  answeredAt: string | null;
  deliveredAt: string | null;
  /** When the owner's wait ended; null while open, and on every message and relay. */
  closedAt: string | null;
  /** Set only on an item the monitor or the owner withdrew; null on a session's own withdraw and every other item. */
  withdrawReason: QueueItemWithdrawReason | null;
  /** When the owner withdrew it; null without an owner reason. */
  ownerWithdrawnAt: string | null;
  /** Shared by every copy of one owner send; null → not a send, or a message sent before send ids existed. */
  sendId: string | null;
  /** The images on this item in the order linked: the session's it posted the item with, then the owner's on its order, reply or answer. */
  attachments: ImageView[];
  /** null → never answered, or answered with no record */
  answerRecord: AnswerRecord | null;
  /** Answered, yet no record → written outside the monitor (straight into the database); never a relay. */
  isAnsweredOutside: boolean;
  session: OwnerSessionView;
  /** Newest first. */
  resumes: ResumeRecord[];
  /** Of the current attempt (registry.ts → getDeliveryState), whatever the status says. */
  misses: { count: number; lastAt: string | null };
  /** A delivery of the current attempt may still be acked in time, whatever the status says. */
  isDeliveryWindowOpen: boolean;
  deviation: Deviation | null;
  skipReason: SkipReason | null;
  canResend: boolean;
  canRemove: boolean;
  canSendOn: boolean;
  /** The item this one's answer came from, and the new item the owner sent this one's answer on as; null where none. */
  sentOn: { fromId: number | null; toId: number | null };
  /** null on every kind but a relay. */
  relay: RelayFacts | null;
  /** null on every item but a secret-approval decision. */
  scanApproval: ScanApprovalFacts | null;
  /** null on every item but a permission prompt: that report takes no reply. */
  prompt: PromptFacts | null;
}

/** A history page; the relay thread adds the refusal records of the page's time span. */
export interface OwnerOrdersPage {
  items: OwnerItemView[];
  nextCursor: string | null;
  refusals?: RelayRefusalView[];
  isRefusalListCut?: boolean;
}

/** Inputs of the Resend rule, shared by the views and the resend transition so page and server agree. */
export interface ResendFacts {
  kind: QueueItemKind;
  status: QueueItemStatus;
  nextAttempt: number;
  isSessionMarked: boolean;
  resumeAttempts: number[];
}

/** What the Remove rule reads of an item: the views and the removal pass the row they hold, so page and server agree. */
export const REMOVE_RULE_SELECT = { kind: true, session: { select: { state: true } }, ...DELIVERY_RULE_SELECT } satisfies Prisma.QueueItemSelect;
export type RemoveFacts = Prisma.QueueItemGetPayload<{ select: typeof REMOVE_RULE_SELECT }>;

/** What the Send rule reads of an item, shared as the Remove rule's facts are. */
export type SendOnFacts = Pick<QueueItem, "kind" | "status" | "secretRequestId" | "answerRoute"> & { session: Pick<QueueSession, "state">; sentOnTo: Pick<QueueItem, "id"> | null };

/** Why an item's answer cannot go to another session now. */
export type SendOnRefusal = "order" | "relay" | "secret_approval" | "repeated" | "closed" | "delivering" | "session_running" | "unanswered" | "unrecorded";

type ItemWithRelations = Prisma.QueueItemGetPayload<{ include: typeof ITEM_RELATIONS }>;

/** One copy of a paged order; `cursor` names its order and is the next page's `before` when it ends a page. */
interface OrderCopyRow {
  id: bigint;
  cursor: string;
}

interface RefusalRow {
  at: Date;
  reason: string;
  senderId: string;
  recipientIds: string[];
  unresolvedCount: number | null;
}

interface SessionFacts {
  sessionId: string;
  worktreeRoot: string | null;
  profileLabel: string;
  cwd: string;
  isMarked: boolean;
  isLiveOrStale: boolean;
  hasResumeInFlight: boolean;
  lastResumeBgId: string | null;
}

/** Resend: unacked · expired, or resume-pending once its attempt's automatic resume is used; never while marked, never a relay. */
export function canResend(facts: ResendFacts): boolean {
  if (facts.isSessionMarked || facts.kind === "relay") return false;
  if (facts.status === "unacked" || facts.status === "expired") return true;
  return facts.status === "resume_pending" && facts.resumeAttempts.includes(facts.nextAttempt);
}

/**
 * Remove: an item with nowhere left to go, or one its session missed a delivery of; never a relay, never in a first delivery.
 * - exited session: an answer or order it never took, or a decision still open (an open report ends by Seen); never while a delivery's window is open
 * - live or stale session: an answer or order whose delivery failed or was missed, a later delivery in progress included; it still takes or waits on the rest
 */
export function canRemove(item: RemoveFacts, now: Date): boolean {
  const { kind, status, session } = item;
  if (kind === "relay") return false;
  const delivery = getDeliveryState(item, now);
  const isMissedOnce = delivery.misses.count > 0;
  if (session.state !== "exited") return status === "unacked" || status === "expired" || (isMissedOnce && ACKABLE.includes(status));
  if (status === "delivering") return isMissedOnce && !delivery.isWindowOpen;
  return ACKABLE.includes(status) || (status === "open" && kind === "decision");
}

/**
 * Send to another session: a recorded answer its ended session never took; null → allowed.
 * An order never goes on (the owner sends a new one), and a secret approval's request belongs to its session.
 */
export function getSendOnRefusal({ kind, status, secretRequestId, answerRoute, session, sentOnTo }: SendOnFacts): SendOnRefusal | null {
  if (kind === "message") return "order";
  if (kind === "relay") return "relay";
  if (secretRequestId !== null) return "secret_approval";
  if (sentOnTo !== null) return "repeated";
  if (TERMINAL.includes(status)) return "closed";
  if (status === "delivering") return "delivering";
  if (session.state !== "exited") return "session_running";
  if (status === "open") return "unanswered";
  // a fresh record would turn an answer written outside the monitor into a recorded one
  return answerRoute === null ? "unrecorded" : null;
}

export async function getOwnerItems(query: OwnerListQuery): Promise<{ items: OwnerItemView[]; nextCursor: number | null }> {
  const rows = await getPrisma().queueItem.findMany({
    where: {
      // a relay copy is inserted answered → non-terminal = on its way to its recipient, as for an owner order
      status: { notIn: TERMINAL },
      // the owner took a redacted relay's text out of the record → read in the relay thread only
      relayRedactedAt: null,
      ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
      session: { isProbe: false, ...(query.profile === undefined ? {} : { profileLabel: query.profile }) },
      ...(query.after === undefined ? {} : { queuePosition: { gt: BigInt(query.after) } }),
    },
    orderBy: { queuePosition: "asc" },
    take: query.limit + 1,
    include: ITEM_RELATIONS,
  });
  const page = rows.slice(0, query.limit);
  const items = await buildViews(page);
  const last = page[page.length - 1];
  return { items, nextCursor: rows.length > query.limit && last !== undefined ? Number(last.queuePosition) : null };
}

/**
 * A history thread, newest first, paged by order: the owner's orders (message items and reports carrying an owner reply)
 * or relays, in every status, or decisions and reports no longer open. Every copy of a paged order to a non-probe session
 * is on that page, the copies to sessions the filter leaves out included; an order sent only to probe sessions is left out.
 * Items come order by order, the copies of one order in id order.
 */
export async function getOwnerOrders(query: OwnerOrdersQuery): Promise<OwnerOrdersPage> {
  const rows = await getOrderCopyRows(query);
  const cursors = [...new Set(rows.map((row) => row.cursor))];
  const paged = new Set(cursors.slice(0, query.limit));
  const pageRows = rows.filter((row) => paged.has(row.cursor));
  const found = await getPrisma().queueItem.findMany({ where: { id: { in: pageRows.map((row) => row.id) } }, include: ITEM_RELATIONS });
  const itemById = new Map(found.map((item) => [item.id, item]));
  const items = await buildViews(pageRows.flatMap((row) => itemById.get(row.id) ?? []));
  const nextCursor = cursors.length > query.limit ? (cursors[query.limit - 1] ?? null) : null;
  if (query.kind !== "relay") return { items, nextCursor };
  return { items, nextCursor, ...(await getRefusalPage(query, nextCursor)) };
}

/**
 * Newest resume Delivery rows across every item, terminal ones included → a resume stays visible after its item is delivered.
 * Id order = claim order: a resume row's sent time is set by the claim that inserts it.
 */
export async function getRecentResumes(query: RecentResumesQuery): Promise<{ resumes: RecentResume[] }> {
  const rows = await getPrisma().queueDelivery.findMany({
    where: { route: "resume" },
    orderBy: { id: "desc" },
    take: query.limit,
    include: { item: { select: { id: true, title: true, session: { select: { profileLabel: true, cwd: true } } } } },
  });
  return {
    resumes: rows.map(({ item, ...delivery }) => ({
      ...toResumeRecord(delivery),
      item: { id: Number(item.id), title: item.title },
      session: { profileLabel: item.session.profileLabel, cwdTail: getCwdTail(item.session.cwd) },
    })),
  };
}

export async function getOwnerItemOrThrow(id: number): Promise<OwnerItemView> {
  const item = await getPrisma().queueItem.findUnique({ where: { id: BigInt(id) }, include: ITEM_RELATIONS });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found");
  const [view] = await buildViews([item]);
  if (view === undefined) throw new Error(`item ${id} view not built`);
  return view;
}

/**
 * The one read of a request's captured lines → the owner's screen; lines leave the store only while it is pending.
 * @throws QueueRequestError — 404 `unknown_item` · 404 `not_scan_approval` · 409 `secret_request_gone` (approved, declined, expired or used)
 */
export async function getScanApprovalLinesOrThrow(id: number): Promise<ScanApprovalLines> {
  const item = await getPrisma().queueItem.findUnique({ where: { id: BigInt(id) }, select: { secretRequestId: true } });
  if (item === null) throw new QueueRequestError(404, "unknown_item", "item not found");
  if (item.secretRequestId === null) throw new QueueRequestError(404, "not_scan_approval", "item is not a scan approval");
  const request = secretRequests.find(item.secretRequestId);
  const lines = secretRequests.findLines(item.secretRequestId);
  if (request === null || lines === null) throw new QueueRequestError(409, "secret_request_gone", "the request's lines are gone: approved, declined, expired or used");
  return { path: request.path, rule: request.rule, agentType: request.agent.type, lines };
}

/**
 * The view of exactly this call, never of the one that replaced it.
 * @throws QueueRequestError 404 `unknown_held_call` — no call had this id, or it closed too long ago to be told
 */
export async function getCallViewOrThrow(id: string, scannerPath: string): Promise<OpenCallView | ClosedCallView> {
  const call = heldCalls.find(id);
  if (call !== null) {
    const scan = (texts: readonly string[]) => getTextFinding(texts, scannerPath);
    const view = await buildOpenCallView(call, { scan, closeCounts: heldCalls.findCloseCounts(call) });
    // the call may have closed during the scan → its text is dropped with it
    if (heldCalls.find(id) !== null) return view;
  }
  const closed = heldCalls.findClosed(id);
  if (closed === null) throw new QueueRequestError(404, "unknown_held_call", "no call with this id is held or closed lately");
  return { state: "closed", ...getCallViewFacts(id, closed, heldCalls.findCloseCounts(closed)), reason: closed.reason };
}

/** @param sources.scan - searches the call's text, one line per field, for a credential */
export async function buildOpenCallView(
  call: HeldCall,
  { scan, closeCounts }: { scan: (texts: readonly string[]) => Promise<TextFinding>; closeCounts: CloseCounts },
): Promise<OpenCallView> {
  const facts = getCallViewFacts(call.id, call, closeCounts);
  const marked = getCallDigest(call.bytes) === call.digest ? getMarkedCall(call.bytes) : null;
  if (marked === null) return { state: "unreadable", ...facts };
  const entries = [...marked.host, ...marked.input];
  const pieceCount = getPieceCount(entries);
  const isTooLarge = pieceCount > CALL_VIEW_LIMIT.PIECES;
  const denyOnly = getDenyOnlyReasons(call, marked, isTooLarge ? "too_large" : await scan(entries.map(getEntryLine)));
  const answers = call.answers.filter((answer) => answer === "deny" || denyOnly.length === 0);
  const open = { ...facts, digest: call.digest, openedAt: call.openedAt.toISOString(), answers, denyOnly };
  return isTooLarge ? { state: "too_large", ...open, pieceCount } : { state: "held", ...open, call: marked };
}

function getPieceCount(entries: readonly CallEntry[]): number {
  return entries.reduce((sum, { name, value }) => sum + 1 + (name?.length ?? 0) + (value.kind === "text" ? value.segments.length : 0), 0);
}

function getCallViewFacts(id: string, { sessionId, agentId }: CallAgent, closeCounts: CloseCounts): CallViewFacts {
  return { id, session: { id: sessionId, isProven: false }, agentIdTail: agentId === null ? null : getAgentIdTail(agentId), closeCounts };
}

function getDenyOnlyReasons(call: HeldCall, { host, input }: MarkedCall, finding: TextFinding | "too_large"): DenyOnlyReason[] {
  const tool = host.find(({ depth, name }) => depth === 0 && name !== null && getSegmentsText(name) === "tool_name");
  const reasons: Array<DenyOnlyReason | null> = [
    input.some((entry) => entry.isRepeated) ? "repeated_name" : null,
    finding === "clean" ? null : finding,
    call.agentId === null ? null : "agent",
    call.agentId === null && isInBackgroundSession(call) ? "background_session" : null,
    getToolReason(tool?.value.kind === "text" ? getValueText(tool) : null),
  ];
  return reasons.filter((reason) => reason !== null);
}

/** @param tool - null → the call's tool name is no string */
function getToolReason(tool: string | null): DenyOnlyReason | null {
  if (tool === NOTEBOOK_TOOL) return "notebook_edit";
  return tool !== null && ALLOWABLE_TOOLS.has(tool) ? null : "other_tool";
}

/** Name and value on one line, as a setting is written → the scan reads a secret by its name too. */
function getEntryLine(entry: CallEntry): string {
  return entry.name === null ? getValueText(entry) : `${getSegmentsText(entry.name)}: ${getValueText(entry)}`;
}

function getValueText({ value }: CallEntry): string {
  if (value.kind === "text") return getSegmentsText(value.segments);
  return value.kind === "literal" ? value.source : "";
}

/**
 * The refusal records of a relay history page's time span: before the page's cursor, and from its last order's time
 * on unless it is the last page → each record lands on exactly one page. Either end in the session filter.
 * Read lower-cased, as the filter's ids are: a stored record may hold its sender's id in another letter case.
 */
async function getRefusalPage(query: OwnerOrdersQuery, nextCursor: string | null): Promise<Pick<OwnerOrdersPage, "refusals" | "isRefusalListCut">> {
  const at = getEpochMicrosSql(Prisma.sql`a."event_ts"`);
  const sinceAt = nextCursor === null ? null : BigInt(nextCursor.split(":")[0] ?? "");
  const rows = await getPrisma().$queryRaw<RefusalRow[]>`
    SELECT a."event_ts" AS "at", c ->> 'reason' AS "reason", "senderId",
      ARRAY(SELECT jsonb_array_elements_text(c -> 'recipientIds')) AS "recipientIds", (c ->> 'unresolvedCount')::int AS "unresolvedCount"
    FROM "monitor"."audit_log" a CROSS JOIN LATERAL (SELECT a."payload" -> 'change' AS c, lower(a."payload" -> 'change' ->> 'senderId') AS "senderId") change
    WHERE ${RELAY_REFUSAL_FILTER}
      AND ${query.before === undefined ? Prisma.sql`TRUE` : Prisma.sql`${at} < ${query.before.at}::bigint`}
      AND ${sinceAt === null ? Prisma.sql`TRUE` : Prisma.sql`${at} >= ${sinceAt}::bigint`}
      AND ${query.sessionIds === undefined ? Prisma.sql`TRUE` : Prisma.sql`("senderId" = ANY(${query.sessionIds}::text[])
        OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(c -> 'recipientIds') r WHERE r = ANY(${query.sessionIds}::text[])))`}
    ORDER BY a."event_ts" DESC, a."id" DESC LIMIT ${REFUSAL_PAGE_MAX + 1}`;
  return { refusals: rows.slice(0, REFUSAL_PAGE_MAX).map(toRefusalView), isRefusalListCut: rows.length > REFUSAL_PAGE_MAX };
}

function toRefusalView(row: RefusalRow): RelayRefusalView {
  return { at: row.at.toISOString(), reason: row.reason, senderIdPrefix: getSessionIdPrefix(row.senderId), recipientIdPrefixes: row.recipientIds.map(getSessionIdPrefix), unresolvedCount: row.unresolvedCount };
}

// The send threads: which items, the order time, and the fold key of an item with no send id
const SEND_THREADS = {
  order: {
    items: Prisma.sql`i."answered_at" IS NOT NULL AND (i."kind" = 'message' OR (i."kind" = 'report' AND i."answer_text" IS NOT NULL))`,
    time: Prisma.sql`i."answered_at"`,
    // a message sent before send ids: one transaction stamped its copies' answered_at and body alike
    unsentKey: Prisma.sql`CASE WHEN i."kind" = 'message' THEN concat('m:', t."at", ':', md5(i."body")) ELSE concat('i:', i."id") END`,
  },
  relay: {
    items: Prisma.sql`i."kind" = 'relay'`,
    time: Prisma.sql`i."asked_at"`,
    unsentKey: Prisma.sql`concat('i:', i."id")`,
  },
} as const satisfies Record<Exclude<OwnerOrdersQuery["kind"], "item">, Record<"items" | "time" | "unsentKey", Prisma.Sql>>;

/**
 * Copies of the page's orders plus one order past it, newest order first.
 * Fold key: the send id, else the thread's key for an unsent item. Order time = its newest copy's thread time; ties
 * broken by its lowest copy id. The session filter matches either end: recipient, or a relay's sender.
 */
async function getOrderCopyRows(query: OwnerOrdersQuery): Promise<OrderCopyRow[]> {
  if (query.kind === "item") return getClosedItemRows(query);
  const thread = SEND_THREADS[query.kind];
  const sessionFilter =
    query.sessionIds === undefined
      ? Prisma.sql`TRUE`
      : Prisma.sql`bool_or(c."session_id" = ANY(${query.sessionIds}::uuid[]) OR c."from_session_id" = ANY(${query.sessionIds}::uuid[]))`;
  const cursorFilter =
    query.before === undefined ? Prisma.sql`TRUE` : Prisma.sql`(o."at", o."first_id") < (${query.before.at}::bigint, ${query.before.id}::bigint)`;
  return getPrisma().$queryRaw<OrderCopyRow[]>`
    WITH copies AS (
      SELECT i."id", i."session_id", i."from_session_id", t."at", COALESCE(i."send_id"::text, ${thread.unsentKey}) AS "order_key"
      FROM "monitor"."queue_items" i
      CROSS JOIN LATERAL (SELECT ${getEpochMicrosSql(thread.time)} AS "at") t
      WHERE ${thread.items} AND ${NOT_PROBE_ITEM_FILTER}
    ),
    orders AS (
      SELECT c."order_key", max(c."at") AS "at", min(c."id") AS "first_id" FROM copies c GROUP BY c."order_key" HAVING ${sessionFilter}
    ),
    page AS (
      SELECT o.* FROM orders o WHERE ${cursorFilter} ORDER BY o."at" DESC, o."first_id" DESC LIMIT ${query.limit + 1}
    )
    SELECT c."id", concat(p."at", ':', p."first_id") AS "cursor"
    FROM page p JOIN copies c ON c."order_key" = p."order_key"
    ORDER BY p."at" DESC, p."first_id" DESC, c."id"`;
}

/**
 * The item thread's page plus one item past it, newest close time first, an equal time broken by the higher id.
 * No decision or report write sets a send id → one item per order, read in queue_items_closed_at_idx order with no fold.
 * The profile filter matches the item's session.
 */
async function getClosedItemRows(query: OwnerOrdersQuery): Promise<OrderCopyRow[]> {
  const sessionFilter = query.sessionIds === undefined ? Prisma.sql`TRUE` : Prisma.sql`i."session_id" = ANY(${query.sessionIds}::uuid[])`;
  // the cursor's epoch microseconds back to a timestamp, exact → the row compare stays an index condition
  const cursorFilter =
    query.before === undefined
      ? Prisma.sql`TRUE`
      : Prisma.sql`(i."closed_at", i."id") < (timestamptz 'epoch' + ${query.before.at}::bigint * interval '1 microsecond', ${query.before.id}::bigint)`;
  // CHECK queue_items_closed_check → closed_at set ⇔ a decision or report no longer open
  return getPrisma().$queryRaw<OrderCopyRow[]>`
    SELECT i."id", concat(${getEpochMicrosSql(Prisma.sql`i."closed_at"`)}, ':', i."id") AS "cursor"
    FROM "monitor"."queue_items" i
    WHERE i."closed_at" IS NOT NULL AND ${NOT_PROBE_ITEM_FILTER} AND ${getProfileFilterSql(query.profile)} AND ${sessionFilter} AND ${cursorFilter}
    ORDER BY i."closed_at" DESC, i."id" DESC
    LIMIT ${query.limit + 1}`;
}

function getProfileFilterSql(profile: string | undefined): Prisma.Sql {
  if (profile === undefined) return Prisma.sql`TRUE`;
  return Prisma.sql`EXISTS (SELECT 1 FROM "monitor"."queue_sessions" s WHERE s."session_id" = i."session_id" AND s."profile_label" = ${profile})`;
}

// The history cursor's time unit → one expression for order times and refusal times alike
function getEpochMicrosSql(column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(extract(epoch FROM ${column}) * 1000000)::bigint`;
}

const ITEM_RELATIONS = {
  session: true,
  deliveries: { orderBy: { id: "desc" } },
  images: ITEM_IMAGES_ARGS,
  fromSession: SENDER_ARGS,
  relayParent: { select: { id: true, askedAt: true, fromSession: SENDER_ARGS } },
  sentOnTo: { select: { id: true } },
} as const satisfies Prisma.QueueItemInclude;

async function buildViews(items: ItemWithRelations[]): Promise<OwnerItemView[]> {
  const factsById = await getSessionFacts(items);
  const now = new Date();
  return items.map((item) => toView(item, factsById, now));
}

// One query for every session the page needs: the listed ones plus each one sharing a listed worktree root
async function getSessionFacts(items: ItemWithRelations[]): Promise<Map<string, SessionFacts>> {
  if (items.length === 0) return new Map();
  const sessionIds = [...new Set(items.map((item) => item.sessionId))];
  const roots = [...new Set(items.flatMap((item) => (item.session.worktreeRoot === null ? [] : [item.session.worktreeRoot])))];
  const rows = await getPrisma().$queryRaw<SessionFacts[]>`
    SELECT
      s."session_id"::text AS "sessionId",
      s."worktree_root" AS "worktreeRoot",
      s."profile_label" AS "profileLabel",
      s."cwd",
      s."resume_awaiting_register_at" IS NOT NULL AS "isMarked",
      s."state" IN ('live', 'stale') AS "isLiveOrStale",
      ${buildResumeInFlightSql(Prisma.sql`s."session_id"`)} AS "hasResumeInFlight",
      (
        SELECT d."bg_id" FROM "monitor"."queue_deliveries" d
        JOIN "monitor"."queue_items" i ON i."id" = d."item_id"
        WHERE i."session_id" = s."session_id" AND d."route" = 'resume'
        ORDER BY d."id" DESC LIMIT 1
      ) AS "lastResumeBgId"
    FROM "monitor"."queue_sessions" s
    WHERE s."session_id" = ANY(${sessionIds}::uuid[]) OR s."worktree_root" = ANY(${roots}::text[])`;
  return new Map(rows.map((row) => [row.sessionId, row]));
}

function toView(item: ItemWithRelations, factsById: Map<string, SessionFacts>, now: Date): OwnerItemView {
  const resumes = getResumeDeliveries(item).map(toResumeRecord);
  const ruleItem = { ...item, deliveries: item.deliveries.filter((delivery) => delivery.result === DELIVERY_RULE_SELECT.deliveries.where.result) };
  const { misses, isWindowOpen: isDeliveryWindowOpen } = getDeliveryState(ruleItem, now);
  const isSessionMarked = item.session.resumeAwaitingRegisterAt !== null;
  return {
    id: Number(item.id),
    kind: item.kind,
    title: item.title,
    body: item.body,
    linkedDocIds: item.linkedDocIds.map(Number),
    options: item.options,
    recommendedCode: item.recommendedCode,
    isApprovalClass: item.isApprovalClass,
    status: item.status,
    queuePosition: Number(item.queuePosition),
    deferCount: item.deferCount,
    nextAttempt: item.nextAttempt,
    answer: { code: item.answerCode, text: item.answerText },
    askedAt: item.askedAt.toISOString(),
    answeredAt: item.answeredAt?.toISOString() ?? null,
    deliveredAt: item.deliveredAt?.toISOString() ?? null,
    closedAt: item.closedAt?.toISOString() ?? null,
    withdrawReason: item.withdrawReason,
    ownerWithdrawnAt: item.ownerWithdrawnAt?.toISOString() ?? null,
    sendId: item.sendId,
    attachments: getImageViews(item.images),
    ...getAnswerRecordView(item),
    session: toSessionView(item.session, factsById.get(item.sessionId)?.lastResumeBgId ?? null),
    resumes,
    misses: { count: misses.count, lastAt: misses.lastAt?.toISOString() ?? null },
    isDeliveryWindowOpen,
    deviation: item.kind === "relay" ? null : getDeviation(item.status),
    skipReason: item.status === "resume_pending" ? getSkipReason(item, factsById) : null,
    canResend: canResend({ kind: item.kind, status: item.status, nextAttempt: item.nextAttempt, isSessionMarked, resumeAttempts: resumes.map((resume) => resume.attempt) }),
    canRemove: canRemove(ruleItem, now),
    canSendOn: getSendOnRefusal(item) === null,
    sentOn: { fromId: toNumberOrNull(item.sentOnFromId), toId: toNumberOrNull(item.sentOnTo?.id) },
    relay: getRelayFacts(item),
    scanApproval: getScanApprovalFacts(item),
    prompt: getPromptFacts(item, now),
  };
}

function getResumeDeliveries(item: ItemWithRelations): QueueDelivery[] {
  return item.deliveries.filter((delivery) => delivery.route === "resume");
}

function toNumberOrNull(id: bigint | null | undefined): number | null {
  return id == null ? null : Number(id);
}

const GONE_FACTS: ScanApprovalFacts = { state: "gone", lineCount: null, expiresAt: null, path: null, rule: null, agentType: null, requestId: null };

// a withdraw reason means the request is gone: the monitor found none, or the owner's removal drops it → never a store read
function getScanApprovalFacts(item: Pick<QueueItem, "secretRequestId" | "withdrawReason">): ScanApprovalFacts | null {
  if (item.secretRequestId === null) return null;
  if (item.withdrawReason !== null) return GONE_FACTS;
  const request = secretRequests.find(item.secretRequestId);
  if (request === null) return GONE_FACTS;
  return {
    state: request.state,
    lineCount: request.hashes.length,
    expiresAt: request.expiresAt.toISOString(),
    path: request.path,
    rule: request.rule,
    agentType: request.agent.type,
    requestId: request.id,
  };
}

function getPromptFacts(item: QueueItem, now: Date): PromptFacts | null {
  if (item.promptReportId === null) return null;
  const calls = storedCallsSchema.parse(item.promptCalls);
  const confirmedAt = item.promptConfirmedAt;
  // without a call nobody knows which agent waits → no agent's held call is offered
  const heldCall = item.status === "open" && calls.length > 0 ? heldCalls.findPressable({ sessionId: item.sessionId, agentId: item.promptAgentId }) : null;
  return {
    asker: getPromptAsker(item, calls.length > 0),
    calls: calls.map(toPromptCallView),
    isConfirmed: item.status === "open" && confirmedAt !== null && now.getTime() - confirmedAt.getTime() < PROMPT_CONFIRMED_MS,
    confirmedAt: confirmedAt?.toISOString() ?? null,
    heldCall,
    press: heldCall === null ? getPressView(calls.flatMap(({ press }) => press ?? []).at(-1)) : null,
    unheldReason: item.status === "open" && heldCall === null ? (calls.at(-1)?.unheldReason ?? null) : null,
  };
}

const PRESS_NOTICE: Record<PromptPressView["state"], string> = {
  sent: "Deny sent, not yet taken: the waiting permission hook has not collected it.",
  denied: "Denied: the permission hook collected the deny, for this one call.",
  not_taken: "Deny not taken: the permission hook did not collect it in time. Answer in the session's terminal; this call cannot be denied here again.",
};

// `sent` is all a row can say of a deny that was never collected → the store alone knows whether it still waits
function getPressView(press: StoredPromptCall["press"]): PromptPressView | null {
  if (press === undefined) return null;
  const state = press.state === "taken" ? "denied" : heldCalls.hasRelease(press.callId) ? "sent" : "not_taken";
  return { state, notice: PRESS_NOTICE[state], card: press.card };
}

function getPromptAsker(item: Pick<QueueItem, "promptAgentId" | "promptAgentType">, hasCall: boolean): PromptAsker {
  if (item.promptAgentId === null) return { kind: hasCall ? "main" : "unknown" };
  return { kind: "agent", type: item.promptAgentType || null, idTail: getAgentIdTail(item.promptAgentId) };
}

function getAgentIdTail(agentId: string): string {
  return getDisplayText(agentId.slice(-AGENT_ID_TAIL_LENGTH), AGENT_ID_TAIL_LENGTH);
}

function toPromptCallView({ target, press: _press, unheldReason: _unheldReason, ...call }: StoredPromptCall): PromptCallView {
  return { ...call, summary: DIALOG_BY_TOOL.get(call.tool) === "plan" ? PLAN_SUMMARY : target };
}

// CHECK queue_items_relay_check: sender ⇔ hop ⇔ kind relay → either null means not a relay
function getRelayFacts(item: ItemWithRelations): RelayFacts | null {
  if (item.fromSession === null || item.relayHop === null) return null;
  const { relayRedactedAt: redactedAt, relayRedactedLength: redactedLength } = item;
  return {
    hop: item.relayHop,
    parent: getRelayParent(item.relayParent),
    sender: toOwnerSender(item.fromSession),
    fetchedAt: item.relayFetchedAt?.toISOString() ?? null,
    redaction: redactedAt === null || redactedLength === null ? null : { at: redactedAt.toISOString(), length: redactedLength },
    lapsedAt: item.relayClosedAt?.toISOString() ?? null,
  };
}

// A parent is itself a relay → its sender is set (queue_items_relay_check)
function getRelayParent(parent: ItemWithRelations["relayParent"]): RelayParent | null {
  if (parent?.fromSession == null) return null;
  return { id: Number(parent.id), sender: toOwnerSender(parent.fromSession), sentAt: parent.askedAt.toISOString() };
}

export function toRelaySender(session: RelaySenderRow): RelaySender {
  return {
    sessionIdPrefix: getSessionIdPrefix(session.sessionId),
    profileLabel: session.profileLabel,
    selfDeclaredName: session.name,
    cwdTail: getCwdTail(session.cwd),
  };
}

function toOwnerSender(session: RelaySenderRow): OwnerRelaySender {
  const sender = toRelaySender(session);
  return { ...sender, key: getSenderKey(sender) };
}

// CHECK queue_items_answer_record_check pairs the two columns → one null means both are
function getAnswerRecordView(item: QueueItem): Pick<OwnerItemView, "answerRecord" | "isAnsweredOutside"> {
  if (item.answerRoute !== null && item.answerSignal !== null) {
    return { answerRecord: { route: item.answerRoute, signal: item.answerSignal }, isAnsweredOutside: false };
  }
  // a relay is inserted answered by its sender, never by the owner → no record to miss
  return { answerRecord: null, isAnsweredOutside: item.kind !== "relay" && ANSWERED_STATUSES.has(item.status) };
}

function toSessionView(session: QueueSession, lastResumeBgId: string | null): OwnerSessionView {
  const markedAt = session.resumeAwaitingRegisterAt;
  const view = {
    id: session.sessionId,
    sessionIdPrefix: getSessionIdPrefix(session.sessionId),
    ...getSessionName(session),
    profileLabel: session.profileLabel,
    cwd: session.cwd,
    cwdTail: getCwdTail(session.cwd),
    configDir: session.isConfigDirSet ? session.configDir : null,
    state: getShownState(session.sessionId, session.state),
    exitReason: session.exitReason,
    isWaiting: isSessionWaiting(session.sessionId),
    permissionHint: session.permissionHint,
    marker: markedAt === null ? null : { setAt: markedAt.toISOString(), bgId: lastResumeBgId },
  };
  return { ...view, key: getSessionKey(view) };
}

function toResumeRecord(delivery: QueueDelivery): ResumeRecord {
  return {
    sentAt: delivery.sentAt.toISOString(),
    attempt: delivery.attempt,
    result: delivery.result,
    abortReason: delivery.abortReason,
    bgId: delivery.bgId,
  };
}

function getDeviation(status: QueueItemStatus): Deviation | null {
  return DEVIATION_STATUSES.find((deviation) => deviation === status) ?? null;
}

function getSkipReason(item: ItemWithRelations, factsById: Map<string, SessionFacts>): SkipReason | null {
  if (item.session.resumeAwaitingRegisterAt !== null) return { kind: "marker" };
  if (getResumeDeliveries(item).some((delivery) => delivery.attempt === item.nextAttempt)) return { kind: "resume_used" };
  const occupants = getOccupants(item.session, factsById);
  if (occupants.length > 0) {
    const marked = occupants.filter((occupant) => occupant.isMarked);
    return {
      kind: "shared_worktree",
      markedOccupants: marked.map(toMarkedOccupant),
      hasUnmarkedOccupant: marked.length < occupants.length,
    };
  }
  return factsById.get(item.sessionId)?.hasResumeInFlight ? { kind: "in_flight" } : null;
}

// Another row on an equal worktree root that is live, stale, marked, or has a resume in flight; no root → no sharing
function getOccupants(session: QueueSession, factsById: Map<string, SessionFacts>): SessionFacts[] {
  if (session.worktreeRoot === null) return [];
  return [...factsById.values()].filter(
    (facts) =>
      facts.sessionId !== session.sessionId &&
      facts.worktreeRoot === session.worktreeRoot &&
      (facts.isLiveOrStale || facts.isMarked || facts.hasResumeInFlight),
  );
}

function toMarkedOccupant(facts: SessionFacts): MarkedOccupant {
  return { profileLabel: facts.profileLabel, cwdTail: getCwdTail(facts.cwd), sessionIdPrefix: getSessionIdPrefix(facts.sessionId) };
}

export function getSessionName(session: { name: string | null; cwd: string }): SessionName {
  return { name: session.name ?? getCwdBasename(session.cwd), isNameRegistered: session.name !== null };
}

/** The keys of a session view's shown name, start-directory name and id prefix. */
export function getSessionKey(view: Pick<OwnerSessionView, "name" | "cwdTail" | "sessionIdPrefix">): SessionKey {
  return { ...getPlaceKey(view), name: getNameKey(view.name) };
}

export function getSenderKey(sender: Pick<RelaySender, "selfDeclaredName" | "cwdTail" | "sessionIdPrefix">): SenderKey {
  return { ...getPlaceKey(sender), name: sender.selfDeclaredName === null ? null : getNameKey(sender.selfDeclaredName) };
}

// the start-directory name is the tail's last segment
function getPlaceKey(view: Pick<OwnerSessionView, "cwdTail" | "sessionIdPrefix">): Omit<SessionKey, "name"> {
  return { directory: getNameKey(view.cwdTail.split("/").at(-1) ?? ""), idPrefix: getNameKey(view.sessionIdPrefix) };
}

/** The short id every surface shows in place of a session's full id. */
export function getSessionIdPrefix(sessionId: string): string {
  return sessionId.slice(0, SESSION_ID_PREFIX_LENGTH);
}

// cwd is an absolute realpath (queue_sessions_cwd_check) → "/" alone has no segment, shown as itself
function getCwdBasename(cwd: string): string {
  return getCwdSegments(cwd).at(-1) ?? cwd;
}
