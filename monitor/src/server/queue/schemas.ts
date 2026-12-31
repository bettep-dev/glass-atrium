// Zod request schemas for the session-side and owner queue routes: strict objects (unknown keys rejected), length caps, enums.

import { z } from "zod";

import { PROMPT_LIMIT } from "./permission-prompts.js";
import { PUSH } from "./push-subscriptions.js";
import { SECRET_REQUEST_LIMIT } from "./scan-approvals.js";
import { LINE_NAME_MAX } from "./waiting-line.js";

const MAX_PID = 2_147_483_647;
const MAX_PATH_LENGTH = 4096;
const MAX_LINKED_DOCS = 20;
// 9 options × (label + pros + cons) stays under the 20000-char options CHECK backstop
const OPTION_TEXT = { label: 200, pros: 800, cons: 800 } as const;

const MAX_TEXT = 20_000;
/** queue_items_relay_check → char_length("body") <= 4000; queue.schema.test.ts binds the two */
export const RELAY_TEXT_MAX = 4_000;
const RELAY_LIMIT = { RECIPIENTS: 5, LINKED_DOCS: 5 } as const;
// queue_items.title VARCHAR(200) → Postgres counts code points
export const ITEM_TITLE_MAX = 200;
// code points, as Zod's max and the VARCHAR(100) column both count → queue.schema.test.ts binds this schema to the column
export const SESSION_NAME_MAX = 100;
const MAX_LIST_LIMIT = 200;
const MAX_MESSAGE_TARGETS = 20;
// a post's image count → the queue CLI's and MCP adapter's copies are test-bound (queue.images.route.test.ts)
export const MAX_ATTACHMENTS = 8;
// the uploader's file name, kept as a label only (queue_images.name TEXT → this cap is the only one)
const IMAGE_NAME_MAX = 255;
const RECENT_RESUME_LIMIT = { DEFAULT: 10, MAX: 50 } as const;
const ORDER_PAGE_LIMIT = { DEFAULT: 30, MAX: 100 } as const;
/** Rows the owner session list returns at most → also the most sessions the history read takes, as the rail ticks only listed rows. */
export const SESSION_LIST_LIMIT = 200;

// Postgres uuid ignores letter case → lower-cased on entry, so every text comparison and stored record holds one spelling
const sessionId = z.uuid().toLowerCase();
// profile_label VARCHAR(64)
const profileLabel = z.string().min(1).max(64);
const optionCode = z.string().regex(/^R[1-9]$/);
const pid = z.int().min(1).max(MAX_PID);
const absolutePath = z
  .string()
  .min(2)
  .max(MAX_PATH_LENGTH)
  .refine((value) => value.startsWith("/") && !value.includes("\0"), "must be an absolute path");
const requiredText = (max: number) => z.string().max(max).refine((value) => value.trim() !== "", "must not be blank");
const oneLineText = (max: number) => requiredText(max).refine((value) => !/\p{Cc}/u.test(value), "must be one line with no control character");
const sessionName = oneLineText(SESSION_NAME_MAX);
// Postgres uuid ignores letter case → compare lower-cased
const uniqueIds = (ids: string[]) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
const attachmentIds = z.array(z.uuid()).max(MAX_ATTACHMENTS).refine(uniqueIds, "image ids must be unique").default([]);
const rowId = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const linkedDocIds = (max: number) =>
  z
    .array(rowId)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, "linked doc ids must be unique")
    .default([]);

export const PERMISSION_HINTS = ["default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"] as const;

export const registerBodySchema = z.strictObject({
  sessionId,
  pid,
  cwd: absolutePath,
  configDir: absolutePath.optional(),
  permissionHint: z.enum(PERMISSION_HINTS).optional(),
  name: sessionName.optional(),
  derivedName: sessionName.optional(),
  // The SessionStart payload's own path → kept only under the row's config dir (registry.ts → getTranscriptPath)
  transcriptPath: absolutePath.optional(),
  // Absent → not a probe: the flag comes from each register's own declaration
  isProbe: z.boolean().optional(),
});

// A register with no cwd: the name-only update a turn-end hook sends once the transcript has a title (registry.ts → putSessionName)
export const nameUpdateBodySchema = z.strictObject({ sessionId, pid, derivedName: sessionName });

export const registerRouteBodySchema = z.union([registerBodySchema, nameUpdateBodySchema]);

export const deregisterBodySchema = z.strictObject({
  sessionId,
  pid: pid.optional(),
  socketPath: absolutePath.optional(),
});

export const sessionBodySchema = z.strictObject({ sessionId });

// A wait poll (the CLI's `wait`) carries its owning Claude pid; a plain pull carries neither
export const pendingBodySchema = z
  .strictObject({ sessionId, wait: z.literal(true).optional(), pid: pid.optional() })
  .refine((body) => (body.wait === undefined) === (body.pid === undefined), "wait and pid come together");

// The listener's count read always names its Claude pid → every accepted read is a live poll
export const pendingCountBodySchema = z.strictObject({ sessionId, pid });

/**
 * The wish of either ask to be held, in seconds (pending-hold.ts). In the query, not in the strict body: a monitor that holds nothing never reads it.
 * An unreadable wish counts as none → a refusal would end the caller's wait.
 */
export const pendingHoldQuerySchema = z.object({ holdS: z.string().regex(/^\d{1,4}$/).transform(Number).catch(0) });

export const ackBodySchema = z.strictObject({ sessionId, msgId: z.uuid() });

const optionSchema = z.strictObject({
  code: optionCode,
  label: requiredText(OPTION_TEXT.label),
  pros: z.string().max(OPTION_TEXT.pros),
  cons: z.string().max(OPTION_TEXT.cons),
});

const itemFields = {
  sessionId,
  title: requiredText(ITEM_TITLE_MAX),
  body: requiredText(MAX_TEXT),
  linkedDocIds: linkedDocIds(MAX_LINKED_DOCS),
  // the session's own uploads (images.ts → putItemImages); a secret-approval post has no such field
  attachmentIds,
  // retired key a session registered before its removal still sends → accepted, its value dropped here; remove once no such session is live
  isFreeTextAllowed: z.boolean().transform(() => undefined).optional(),
};

const reportSchema = z.strictObject({ kind: z.literal("report"), ...itemFields });

const decisionSchema = z
  .strictObject({
    kind: z.literal("decision"),
    ...itemFields,
    options: z.array(optionSchema).min(2).max(9),
    recommendedCode: optionCode,
    isApprovalClass: z.boolean().default(false),
  })
  .refine((item) => new Set(item.options.map((option) => option.code)).size === item.options.length, {
    message: "option codes must be unique",
    path: ["options"],
  })
  .refine((item) => item.options.some((option) => option.code === item.recommendedCode), {
    message: "recommended code must be one of the option codes",
    path: ["recommendedCode"],
  });

// No text of the session's: the server writes the item (items.ts) → a field beyond the two ids is rejected, never stored
const secretApprovalSchema = z.strictObject({ kind: z.literal("secret-approval"), sessionId, requestId: z.uuid() });

export const postItemBodySchema = z.discriminatedUnion("kind", [reportSchema, decisionSchema, secretApprovalSchema]);

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
// line count, the request's byte total and the rule are the store's checks; one line over the store's byte limit is refused here, before the store
const lineText = z.string().refine((text) => Buffer.byteLength(text, "utf8") <= SECRET_REQUEST_LIMIT.REQUEST_BYTES);
const scanFieldLength = SECRET_REQUEST_LIMIT.FIELD_LENGTH;
const scanTarget = { sessionId: sessionId.max(scanFieldLength.SESSION_ID), path: absolutePath.max(scanFieldLength.PATH), rule: z.string().max(16) };

/** The hook's capture of a refused write; the main session has no agent id → an empty id and type. */
export const scanApprovalRegisterBodySchema = z.strictObject({
  ...scanTarget,
  agent: z.strictObject({ id: z.string().max(scanFieldLength.AGENT_ID), type: z.string().max(scanFieldLength.AGENT_TYPE) }),
  lines: z.array(z.strictObject({ text: lineText, hash: sha256Hex })),
});

/** The hook's retry of the refused write: its tuple and the hash of every SEC-013 line, never a line. */
export const scanApprovalConsumeBodySchema = z.strictObject({ ...scanTarget, hashes: z.array(sha256Hex) });

// The host's own id, kept as written → text a database column takes; an agent's holds its free-text name
const hostId = oneLineText(PROMPT_LIMIT.NAME_LENGTH).refine((value) => !/\p{Cs}/u.test(value), "must hold no lone surrogate");

/**
 * The hook's report of one call at a permission prompt.
 * `target` is the call's one short field, never its whole input: for a shell command the program name alone (prompt-target.ts → TARGET_FORM).
 * No cap on the tool, the agent type and the target: the store shortens the names and withholds an overlong target, as a refusal would hide the prompt.
 */
export const promptOpenedBodySchema = z.strictObject({
  sessionId,
  promptId: hostId,
  // null = the main session, always stated → a report that lost its agent is refused, never taken for the main session's
  agent: z.strictObject({ id: hostId, type: z.string() }).nullable(),
  tool: z.string().min(1),
  target: z.string().optional(),
});

/** The hook's report that one agent waits no longer; null = the main session, always stated. */
export const promptEndedBodySchema = z.strictObject({ sessionId, agentId: hostId.nullable() });

/**
 * What the held-call store reads from the host's own event: whose call it is (held-calls.ts → getCallAgentOrThrow).
 * No `agent_id` → the main session; every other field passes unread.
 */
export const permissionRequestEventSchema = z.object({
  hook_event_name: z.literal("PermissionRequest"),
  session_id: sessionId,
  agent_id: hostId.optional(),
});

/** What a whole call holds beside whose it is: any tool name, and an object as the tool's input (call-marks.ts → getMarkedCall shows no other). */
export const heldCallEventSchema = z.object({ tool_name: z.json(), tool_input: z.record(z.string(), z.unknown()) });

/** Names the SHA-256 the hook took over the call it sends; a header, as the body is the call itself. */
export const CALL_DIGEST_HEADER = "x-glass-atrium-call-digest";

// Every other header of the request passes unread
export const heldCallHeadersSchema = z.object({ [CALL_DIGEST_HEADER]: sha256Hex });

/** One held call's id and the one-time value its `open` reply gave: 32 bytes in base64url (held-calls.ts → OpenedCall). */
export const heldCallClaimSchema = z.strictObject({ id: z.uuid(), nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u) });

/** The owner page's read of one held call: its id and nothing else. */
export const heldCallViewSchema = z.strictObject({ params: z.strictObject({ id: z.uuid() }), query: z.strictObject({}) });

/** The owner's press on one held call; an allow is read so that its refusal can say why (held-calls.ts → createRelease). */
export const heldCallPressSchema = z.strictObject({
  params: z.strictObject({ id: z.uuid() }),
  body: z.strictObject({ digest: sha256Hex, answer: z.enum(["deny", "allow"]) }),
});

export const emptyBodySchema = z.strictObject({});

// shape and size only → push-subscriptions.ts judges the host, the address and the keys themselves
const pushAddress = z.string().min(1).max(PUSH.ADDRESS_LENGTH_MAX);
const base64UrlText = (byteCount: number) => z.string().min(1).max(Math.ceil((byteCount * 4) / 3));

/** `makeKey` is what the page adds after the owner's press; a plain page load sends no query. */
export const pushStateQuerySchema = z.strictObject({ makeKey: z.literal("true").optional() });

export const pushSubscribeBodySchema = z.strictObject({
  address: pushAddress,
  keys: z.strictObject({ p256dh: base64UrlText(PUSH.KEY_BYTES.p256dh), auth: base64UrlText(PUSH.KEY_BYTES.auth) }),
});

/** A registered device's turning on: its browser, or the making of the key its browser subscribes with. */
export const remotePushSubscribeBodySchema = z.union([pushSubscribeBodySchema, z.strictObject({ makeKey: z.literal(true) })]);

/** One browser of this computer, or every subscription there is. */
export const pushUnsubscribeBodySchema = z.union([z.strictObject({ address: pushAddress }), z.strictObject({ all: z.literal(true) })]);

export const answerBodySchema = z
  .strictObject({ code: optionCode.optional(), text: requiredText(MAX_TEXT).optional(), attachmentIds })
  .refine((body) => body.code !== undefined || body.text !== undefined, "an option code or free text is required");

export const replyBodySchema = z.strictObject({ text: requiredText(MAX_TEXT), attachmentIds });

// The one receiving session and nothing else → no request supplies a text, a reason, an answer or a second receiver
export const sendOnBodySchema = z.strictObject({ sessionId });

// A lock's or a project's name as the page shows it
const lineName = z.string().min(1).max(LINE_NAME_MAX);

/** The waiting call the owner moves to the front, by what the page shows of it: compared with the script's listing, never part of a path or a command. */
export const lineRaiseBodySchema = z.strictObject({ lock: lineName, project: lineName.nullable(), since: z.iso.datetime() });

// Query strings arrive as text → numbers coerced, then bounded
export const ownerListQuerySchema = z.strictObject({
  profile: profileLabel.optional(),
  sessionId: sessionId.optional(),
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).default(100),
});

export const ownerSessionsQuerySchema = z.strictObject({ profile: profileLabel.optional(), includeHidden: z.stringbool().default(false) });

export const messageBodySchema = z.strictObject({
  sessionIds: z
    .array(sessionId)
    .min(1)
    .max(MAX_MESSAGE_TARGETS)
    .refine(uniqueIds, "session ids must be unique"),
  text: requiredText(MAX_TEXT),
  attachmentIds,
  // one per composed order → a repeat after a cut connection answers with the stored order (owner-sessions.ts → createMessages)
  sendKey: z.uuid().optional(),
});

// A recipient is named by an id prefix or its shown name (owner-sessions.ts → getPeerRows); no image, no caller-chosen kind
export const relayBodySchema = z.strictObject({
  sessionId,
  recipients: z.array(sessionName).min(1).max(RELAY_LIMIT.RECIPIENTS),
  text: requiredText(RELAY_TEXT_MAX),
  linkedDocIds: linkedDocIds(RELAY_LIMIT.LINKED_DOCS),
  // the received relay this text answers; whether the session may name it → relay.ts (getChainPlace)
  answersItemId: rowId.optional(),
});

const imageName = oneLineText(IMAGE_NAME_MAX);

export const imageUploadQuerySchema = z.strictObject({ name: imageName });

// The bytes are the body → no field names a path
export const sessionUploadQuerySchema = z.strictObject({ sessionId, name: imageName });

// One flag and nothing else → the serve route reads no other caller value
export const imageServeSchema = z.strictObject({
  params: z.strictObject({ id: z.uuid() }),
  query: z.strictObject({ download: z.literal("1").optional() }),
});

// "<order time epoch µs>:<first copy id>" from the previous page → 18 digits each stay inside int8
const orderCursor = z
  .string()
  .regex(/^\d{1,18}:\d{1,18}$/, "must be a cursor the history read returned")
  .transform((value) => {
    const [at = "", id = ""] = value.split(":");
    return { at: BigInt(at), id: BigInt(id) };
  });

// The thread a history read pages: the owner's orders, relays, or decisions and reports no longer open
export const ownerOrdersQuerySchema = z
  .strictObject({
    kind: z.enum(["order", "relay", "item"]).default("order"),
    sessionIds: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(sessionId).min(1).max(SESSION_LIST_LIMIT))
      .optional(),
    profile: profileLabel.optional(),
    before: orderCursor.optional(),
    limit: z.coerce.number().int().min(1).max(ORDER_PAGE_LIMIT.MAX).default(ORDER_PAGE_LIMIT.DEFAULT),
  })
  // an order or relay folds copies across sessions → a per-copy account filter would split an order
  .refine((query) => query.profile === undefined || query.kind === "item", { message: "profile filters the item thread only", path: ["profile"] });

export const recentResumesQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(RECENT_RESUME_LIMIT.MAX).default(RECENT_RESUME_LIMIT.DEFAULT),
});

export type RegisterBody = z.infer<typeof registerBodySchema>;
export type NameUpdateBody = z.infer<typeof nameUpdateBodySchema>;
export type DeregisterBody = z.infer<typeof deregisterBodySchema>;
export type PostItemBody = z.infer<typeof postItemBodySchema>;
export type SecretApprovalBody = z.infer<typeof secretApprovalSchema>;
export type AckBody = z.infer<typeof ackBodySchema>;
export type AnswerBody = z.infer<typeof answerBodySchema>;
export type ReplyBody = z.infer<typeof replyBodySchema>;
export type OwnerListQuery = z.infer<typeof ownerListQuerySchema>;
export type OwnerOrdersQuery = z.infer<typeof ownerOrdersQuerySchema>;
export type RecentResumesQuery = z.infer<typeof recentResumesQuerySchema>;
export type OwnerSessionsQuery = z.infer<typeof ownerSessionsQuerySchema>;
export type MessageBody = z.infer<typeof messageBodySchema>;
export type RelayBody = z.infer<typeof relayBodySchema>;
