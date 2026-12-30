// Session relay: one queue item per recipient that a session sends to its peers, delivered with no owner act.
// Every rule a relay must pass is decided here, never in a front end: sender, recipients, envelope token, secret scan,
// caps, the relay it answers and hop. A refusal is a returned value, not a throw, so its caller records it before it answers.

import { randomUUID } from "node:crypto";

import { Prisma } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import type { AuditTarget } from "../middleware/audit-log.js";
import { queueChanges } from "./changes.js";
import { getComparableText, getStrippedText, hasEnvelopeToken } from "./envelope.js";
import { QueueRequestError } from "./errors.js";
import { assertLinkedDocsExist } from "./items.js";
import { getNameKey } from "./name-key.js";
import { type ListedSessionRow, createCopies, getPeerRows } from "./owner-sessions.js";
import { RELAY_REFUSAL_FILTER, SESSION_ID_PREFIX_LENGTH, getSessionIdPrefix, getSessionName } from "./owner-views.js";
import { scanText } from "./relay-scan.js";
import { type LockedSessionRow, lockSessions } from "./registry.js";
import type { RelayBody } from "./schemas.js";

export const RELAY = {
  CAP_WINDOW_MS: 3_600_000,
  PER_SENDER: 60,
  PER_PAIR: 20,
  MACHINE: 120,
  HOP_WINDOW_MS: 24 * 3_600_000,
  /** The first hop refused. */
  HOP_LIMIT: 24,
  /** An undelivered relay on a row ended this long lapses (sweep.ts); a replaced row's lapses at once. */
  LAPSE_MS: 3 * 24 * 3_600_000,
  /** Refusals a sender draws per cap window before its calls get one answer with no lookup, scan or further record. */
  REFUSALS_PER_SENDER: 20,
  /** The longest id prefix a recipient may name: the id's first two groups → a probe never confirms a full id. */
  RECIPIENT_PREFIX_MAX: 13,
} as const;
const HOP_WINDOW_HOURS = RELAY.HOP_WINDOW_MS / 3_600_000;
// Every relay transaction takes it first → the machine-wide count, the already-answered check and the insert never interleave across senders
const RELAY_LOCK_KEY = 771_113_403;

export type RelayRefusalReason =
  | "sender_probe"
  | "sender_not_live"
  | "self"
  | "recipient"
  | "recipient_ambiguous"
  | "token"
  | "secret"
  | "scan_unavailable"
  | "sender_cap"
  | "pair_cap"
  | "machine_cap"
  | "answers"
  | "hop"
  | "refusal_cap";

const REFUSAL: Record<RelayRefusalReason, { statusCode: number; message: string }> = {
  sender_probe: { statusCode: 409, message: "a probe session sends no relay" },
  sender_not_live: { statusCode: 409, message: "the sending session is not live — a replaced or ended id sends no relay" },
  self: { statusCode: 409, message: "a session relays to its peers, never to itself" },
  recipient: { statusCode: 404, message: "every recipient must name one live, listed peer by its id prefix or name" },
  recipient_ambiguous: { statusCode: 409, message: "a recipient names more than one peer, or names that look alike — name it by the id prefix that sessions lists" },
  token: { statusCode: 400, message: "relay text may not carry an envelope header" },
  secret: { statusCode: 422, message: "relay text matches a credential pattern" },
  scan_unavailable: { statusCode: 503, message: "the secret scan could not run — relay refused" },
  sender_cap: { statusCode: 429, message: `a session sends at most ${RELAY.PER_SENDER} relay copies per rolling hour` },
  pair_cap: { statusCode: 429, message: `a session reaches one peer at most ${RELAY.PER_PAIR} times per rolling hour` },
  machine_cap: { statusCode: 429, message: `this Mac carries at most ${RELAY.MACHINE} relay copies per rolling hour` },
  answers: { statusCode: 409, message: "answersItemId must name a relay this session received, with that relay's sender as the one recipient" },
  hop: { statusCode: 409, message: `past the hop bound — it clears once this session acks a queued owner answer or message, or ${HOP_WINDOW_HOURS} hours after the last relay that counts; within ${HOP_WINDOW_HOURS} hours, the first answer to a received relay counts that relay alone when it names it, and is still refused when that relay came at the last hop` },
  refusal_cap: { statusCode: 429, message: `a session draws at most ${RELAY.REFUSALS_PER_SENDER} relay refusals per rolling hour — later calls are refused unchecked and unrecorded` },
};

/** A peer a name or prefix matched: never its full id. */
export interface RecipientCandidate {
  sessionIdPrefix: string;
  name: string;
}

export interface RelayRefusal {
  reason: RelayRefusalReason;
  /** Sessions the recipients resolved to before the refusal; none for a refusal decided on the sender alone. */
  recipientIds: string[];
  /** Recipient inputs that named no single session → recorded as a count, never as the caller's string. */
  unresolvedCount?: number;
  candidates?: RecipientCandidate[];
  /** The scanner's pattern code on a match; null when its reply named none. */
  pattern?: string | null;
  /** false → the window's first refusal_cap row already records this answer. */
  isRecorded?: boolean;
}

export interface CreatedRelay {
  sendId: string;
  hop: number;
  /** True → no relay can answer this one until its recipient's hop count clears. */
  isLastHop: boolean;
  copies: Array<{ id: number; sessionIdPrefix: string }>;
}

export type RelayOutcome = { relay: CreatedRelay } | { refusal: RelayRefusal };

interface SenderRow {
  id: string;
  name: string | null;
  cwd: string;
  state: string;
  isProbe: boolean;
}

/** Where a relay stands in its chain. */
interface ChainPlace {
  hop: number;
  /** The relay it answers by name, at hop 0 too, else the one whose hop it continues; null → neither. */
  parentId: bigint | null;
}

interface NamedRelay {
  id: bigint;
  hop: number;
  senderId: string;
  /** Received inside the hop window, with no relay sent back to its sender on it yet, named or not. */
  isFirstAnswer: boolean;
}

/**
 * Sends one relay copy per recipient, all or nothing. The secret scan runs before any row lock.
 * @throws QueueRequestError 404 unknown_session · 400 unknown_linked_doc
 */
export async function createRelay(body: RelayBody, scannerPath: string): Promise<RelayOutcome> {
  const sender = await getSenderOrThrow(body.sessionId);
  const bound = await getRefusalBound(sender.id);
  if (bound !== null) return bound;
  if (sender.isProbe) return refuse("sender_probe");
  if (sender.state !== "live") return refuse("sender_not_live");
  const recipients = await resolveRecipients(sender, body.recipients);
  if ("refusal" in recipients) return recipients;
  if (hasEnvelopeToken(body.text)) return refuse("token", recipients.ids);
  // the locked re-check in insertRelay stays the one that counts; this one spares a capped call the scan
  const capRefusal = await getCapRefusal(getPrisma(), sender.id, recipients.ids);
  if (capRefusal !== null) return refuse(capRefusal, recipients.ids);
  // each form on its own line → a match never depends on the scanner's case handling
  const scan = await scanText(scannerPath, [body.text, getStrippedText(body.text), getComparableText(body.text)].join("\n"), { route: "relay" });
  if (scan.verdict === "match") return { refusal: { reason: "secret", recipientIds: recipients.ids, pattern: scan.pattern } };
  if (scan.verdict === "unavailable") return refuse("scan_unavailable", recipients.ids);
  const outcome = await getPrisma().$transaction((tx) => insertRelay(tx, body, recipients.ids));
  if ("relay" in outcome) queueChanges.publish();
  return outcome;
}

/**
 * Status and body a refusal answers with — the reason code, its fixed message, never any caller text — and its audit
 * record: sender, resolved recipients, reason and the unresolved count, never the text.
 */
export function getRefusalResponse(senderId: string, refusal: RelayRefusal): { statusCode: number; body: object; record: AuditTarget } {
  const { statusCode, message } = REFUSAL[refusal.reason];
  const { reason, recipientIds, unresolvedCount } = refusal;
  const record = { reason, senderId, recipientIds, ...(unresolvedCount === undefined ? {} : { unresolvedCount }) };
  return { statusCode, body: { error: `relay_${reason}`, reason: message, ...pickDetails(refusal) }, record };
}

function pickDetails(refusal: RelayRefusal): object {
  if (refusal.candidates !== undefined) return { candidates: refusal.candidates };
  if (refusal.pattern !== undefined) return { pattern: refusal.pattern };
  return {};
}

function refuse(reason: RelayRefusalReason, recipientIds: string[] = []): { refusal: RelayRefusal } {
  return { refusal: { reason, recipientIds } };
}

// Counted from the refusal rows the relay module records; the refusal_cap row itself counts too
async function getRefusalBound(senderId: string): Promise<{ refusal: RelayRefusal } | null> {
  const windowStart = new Date(Date.now() - RELAY.CAP_WINDOW_MS);
  const [row] = await getPrisma().$queryRaw<Array<{ refused: number; isBoundRecorded: boolean | null }>>`
    SELECT count(*)::int AS "refused", bool_or(a."payload" -> 'change' ->> 'reason' = 'refusal_cap') AS "isBoundRecorded"
    FROM "monitor"."audit_log" a
    WHERE ${RELAY_REFUSAL_FILTER} AND a."payload" -> 'change' ->> 'senderId' = ${senderId} AND a."event_ts" >= ${windowStart}`;
  if ((row?.refused ?? 0) < RELAY.REFUSALS_PER_SENDER) return null;
  return { refusal: { reason: "refusal_cap", recipientIds: [], isRecorded: row?.isBoundRecorded !== true } };
}

async function getSenderOrThrow(sessionId: string): Promise<SenderRow> {
  const row = await getPrisma().queueSession.findUnique({ where: { sessionId }, select: { name: true, cwd: true, state: true, isProbe: true } });
  if (row === null) throw new QueueRequestError(404, "unknown_session", "session not registered");
  return { id: sessionId, ...row };
}

// Every input is resolved before any refusal → the record names all the sessions the call did resolve to
async function resolveRecipients(sender: SenderRow, recipients: string[]): Promise<{ ids: string[] } | { refusal: RelayRefusal }> {
  const peers = await getPeerRows(sender.id);
  const matches = recipients.map((recipient) => ({ isSelf: isNamedBy(sender, recipient), peers: peers.filter((peer) => isNamedBy(peer, recipient)) }));
  // the sender alone → self; the sender beside a peer → ambiguous, the peers alone listed
  if (matches.some((match) => match.isSelf && match.peers.length === 0)) return refuse("self", [sender.id]);
  const ids = [...new Set(matches.filter(isResolved).flatMap((match) => match.peers.map((peer) => peer.id)))];
  const unresolvedCount = matches.filter((match) => !isResolved(match)).length;
  if (matches.some((match) => match.peers.length === 0)) return { refusal: { reason: "recipient", recipientIds: ids, unresolvedCount } };
  const ambiguous = matches.find((match) => !isResolved(match));
  if (ambiguous !== undefined) return { refusal: { reason: "recipient_ambiguous", recipientIds: ids, unresolvedCount, candidates: ambiguous.peers.map(toCandidate) } };
  return { ids };
}

// No exact-spelling tie-break: the sender cannot know which of two look-alike names is genuine
function isResolved(match: { isSelf: boolean; peers: ListedSessionRow[] }): boolean {
  return !match.isSelf && match.peers.length === 1;
}

// An id prefix as the peers read shows it (or a few characters longer), or a shown name whose key is the recipient's
function isNamedBy(row: Pick<ListedSessionRow, "id" | "name" | "cwd">, recipient: string): boolean {
  const isPrefixLength = recipient.length >= SESSION_ID_PREFIX_LENGTH && recipient.length <= RELAY.RECIPIENT_PREFIX_MAX;
  const isPrefix = isPrefixLength && row.id.startsWith(recipient.toLowerCase());
  return isPrefix || getNameKey(getSessionName(row).name) === getNameKey(recipient);
}

function toCandidate(row: ListedSessionRow): RecipientCandidate {
  return { sessionIdPrefix: getSessionIdPrefix(row.id), name: getSessionName(row).name };
}

async function insertRelay(tx: Prisma.TransactionClient, body: RelayBody, recipientIds: string[]): Promise<RelayOutcome> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RELAY_LOCK_KEY})`;
  const lockRefusal = getLockedRefusal(await lockSessions(tx, [body.sessionId, ...recipientIds]), body.sessionId);
  if (lockRefusal !== null) return refuse(lockRefusal, recipientIds);
  const capRefusal = await getCapRefusal(tx, body.sessionId, recipientIds);
  if (capRefusal !== null) return refuse(capRefusal, recipientIds);
  const place = await getChainPlace(tx, body, recipientIds);
  if (place === null) return refuse("answers", recipientIds);
  const { hop, parentId } = place;
  if (hop >= RELAY.HOP_LIMIT) return refuse("hop", recipientIds);
  await assertLinkedDocsExist(tx, body.linkedDocIds);
  const sendId = randomUUID();
  const fields = { kind: "relay", fromSessionId: body.sessionId, relayHop: hop, relayParentId: parentId, linkedDocIds: body.linkedDocIds.map(BigInt) } as const;
  const copies = await createCopies(tx, { sessionIds: recipientIds, text: body.text, sendId }, fields);
  return { relay: { sendId, hop, isLastHop: hop === RELAY.HOP_LIMIT - 1, copies: copies.map((copy) => ({ id: copy.id, sessionIdPrefix: getSessionIdPrefix(copy.sessionId) })) } };
}

// Re-read under the row locks: the sender or a recipient may have ended, been replaced or turned probe since resolution
function getLockedRefusal(locked: LockedSessionRow[], senderId: string): RelayRefusalReason | null {
  const sender = locked.find((row) => row.sessionId === senderId);
  if (sender?.isProbe === true) return "sender_probe";
  if (sender?.state !== "live") return "sender_not_live";
  return locked.every((row) => row.state === "live" && !row.isProbe) ? null : "recipient";
}

async function getCapRefusal(tx: Prisma.TransactionClient, senderId: string, recipientIds: string[]): Promise<RelayRefusalReason | null> {
  const windowStart = new Date(Date.now() - RELAY.CAP_WINDOW_MS);
  const [count] = await tx.$queryRaw<Array<{ sender: number; pair: number; machine: number }>>`
    SELECT
      (SELECT count(*) FROM "monitor"."queue_items" i
        WHERE i."kind"::text = 'relay' AND i."from_session_id" = ${senderId}::uuid AND i."asked_at" >= ${windowStart})::int AS "sender",
      (SELECT COALESCE(max(p."copies"), 0) FROM (
        SELECT count(*) AS "copies" FROM "monitor"."queue_items" i
        WHERE i."kind"::text = 'relay' AND i."from_session_id" = ${senderId}::uuid AND i."session_id" = ANY(${recipientIds}::uuid[])
          AND i."asked_at" >= ${windowStart}
        GROUP BY i."session_id") p)::int AS "pair",
      (SELECT count(*) FROM "monitor"."queue_items" i WHERE i."kind"::text = 'relay' AND i."asked_at" >= ${windowStart})::int AS "machine"`;
  if ((count?.sender ?? 0) + recipientIds.length > RELAY.PER_SENDER) return "sender_cap";
  if ((count?.pair ?? 0) + 1 > RELAY.PER_PAIR) return "pair_cap";
  if ((count?.machine ?? 0) + recipientIds.length > RELAY.MACHINE) return "machine_cap";
  return null;
}

/**
 * The place of the sender's next relay.
 * - names no relay → one past the highest-hop relay that counts
 * - first answer to a relay received inside the hop window → one past that relay, or the place of naming none when lower
 * - names a relay already answered or received before the window → as naming none; one lowered answer per relay, so two
 *   sessions never keep answering each other with no owner act
 * @returns null when it names a relay the sender did not receive, or goes to anyone but that relay's sender
 */
async function getChainPlace(tx: Prisma.TransactionClient, body: RelayBody, recipientIds: string[]): Promise<ChainPlace | null> {
  const highest = await findHopParent(tx, body.sessionId);
  const unnamed = highest === null ? { hop: 0, parentId: null } : { hop: highest.hop + 1, parentId: highest.id };
  if (body.answersItemId === undefined) return unnamed;
  const named = await findNamedRelay(tx, body.sessionId, body.answersItemId);
  if (named === null || recipientIds.length !== 1 || recipientIds[0] !== named.senderId) return null;
  return named.isFirstAnswer ? { hop: Math.min(named.hop + 1, unnamed.hop), parentId: named.id } : unnamed;
}

/** Null for every id but a relay this session received → the caller's one refusal confirms no item. */
async function findNamedRelay(tx: Prisma.TransactionClient, sessionId: string, itemId: number): Promise<NamedRelay | null> {
  const windowStart = new Date(Date.now() - RELAY.HOP_WINDOW_MS);
  const rows = await tx.$queryRaw<NamedRelay[]>`
    SELECT "received"."id", "received"."hop", "received"."sender_id"::text AS "senderId",
      "received"."at" >= ${windowStart} AND NOT EXISTS (
        SELECT 1 FROM "monitor"."queue_items" a
        WHERE a."relay_parent_id" = "received"."id" AND a."from_session_id" = ${sessionId}::uuid AND a."session_id" = "received"."sender_id"
      ) AS "isFirstAnswer"
    FROM (${getReceivedSql(sessionId)}) "received"
    WHERE "received"."id" = ${BigInt(itemId)} AND "received"."at" IS NOT NULL`;
  return rows[0] ?? null;
}

/**
 * The highest-hop relay the sender claimed (a Delivery row) or fetched within the hop window, counted only after the
 * newest owner answer or message it acked; null when none → hop 0. Delivered with no withdraw reason → the ack of a
 * withdrawal notice, which stamps the same column, restarts nothing.
 */
async function findHopParent(tx: Prisma.TransactionClient, senderId: string): Promise<{ id: bigint; hop: number } | null> {
  const windowStart = new Date(Date.now() - RELAY.HOP_WINDOW_MS);
  const rows = await tx.$queryRaw<Array<{ id: bigint; hop: number }>>`
    WITH "reset" AS (
      SELECT max("delivered_at") AS "at" FROM "monitor"."queue_items"
      WHERE "session_id" = ${senderId}::uuid AND "kind"::text <> 'relay' AND "status" = 'delivered' AND "withdraw_reason" IS NULL
    ), "received" AS (${getReceivedSql(senderId)})
    SELECT "received"."id", "received"."hop" FROM "received" CROSS JOIN "reset"
    WHERE "received"."at" >= ${windowStart} AND ("reset"."at" IS NULL OR "received"."at" > "reset"."at")
    ORDER BY "received"."hop" DESC, "received"."at" DESC, "received"."id" DESC
    LIMIT 1`;
  return rows[0] ?? null;
}

/** The relays sent to a session; "at" → the later of its newest claim (a Delivery row) and its first fetch, null when it never received the relay. */
function getReceivedSql(sessionId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT r."id", r."relay_hop"::int AS "hop", r."from_session_id" AS "sender_id",
      GREATEST(r."relay_fetched_at", (SELECT max(d."sent_at") FROM "monitor"."queue_deliveries" d WHERE d."item_id" = r."id")) AS "at"
    FROM "monitor"."queue_items" r
    WHERE r."session_id" = ${sessionId}::uuid AND r."kind"::text = 'relay'`;
}
