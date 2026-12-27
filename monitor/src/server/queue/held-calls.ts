// Held-call store: the tool calls whose permission hook still waits for the owner, held in this process's memory only —
// never on disk, in the database, in a log or in an error. A call is a claim of a local process. The one answer the store
// ever hands out is a deny, once, for a press of the owner: a release has no field for another answer.
//
// Digest rule — one rule for this store, the permission hook and the approval page; examples: test/fixtures/held-call-digests.json
// - input: every byte the host wrote to the hook's standard input, first to last, a trailing newline included
// - nothing decoded, trimmed, normalised, reordered or written out again before hashing
// - SHA-256 over those bytes → 64 lowercase hex digits

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { insertHeldCallEnd } from "../middleware/audit-log.js";
import { QueueRequestError } from "./errors.js";
import { type EventReading, getEventReading, getNameRepeat } from "./event-values.js";
import type { HeldWait } from "./host-state.js";
import { PROMPT_LIMIT } from "./permission-prompts.js";
import { type TargetDeps, getDisplayText, getShownProgram } from "./prompt-target.js";
import { heldCallEventSchema, permissionRequestEventSchema } from "./schemas.js";

/**
 * Past a cap the new call is not held; no cap removes, shortens or lapses another agent's call.
 * - CALL_BYTES / MACHINE.BYTES count received bytes · SESSION_CALLS / MACHINE.CALLS count calls held at once
 * - COUNTED_AGENTS: agents whose closes are counted; above MACHINE.CALLS → there is always one without a held call to forget
 * - CLOSED_CALLS: closed calls whose reason is still told; past it the one that closed first is forgotten
 * - LAPSE_MS runs from the hook's last ask, the opening included → several of its short asks may fail before the call goes
 * - RELEASE_MS runs from the release of a pressed deny: how long it waits for its hook, and never past that hook's lapse
 * - CONFIRM_MS runs from the opening: how long a call inside an agent stays held without a listing that shows its session at a prompt
 */
export const HELD_CALL_LIMIT = {
  CALL_BYTES: 1024 * 1024,
  SESSION_CALLS: 16,
  MACHINE: { BYTES: 16 * 1024 * 1024, CALLS: 64 },
  COUNTED_AGENTS: 256,
  CLOSED_CALLS: 256,
  LAPSE_MS: 15_000,
  RELEASE_MS: 10_000,
  CONFIRM_MS: 3_000,
} as const;

const NONCE_BYTES = 32;
const INTERACTIVE_KIND = "interactive";

export type HeldCallAnswer = "deny" | "allow";

/** All a card says of a held call, on a registered device too; from the held bytes alone, never from a display report. */
export interface CallCard {
  /** null → its name is no string. */
  readonly tool: string | null;
  /** A shell call's one program; null → every other tool, not searched yet, or withheld (prompt-target.ts → getShownProgram). */
  readonly program: string | null;
  /** When the hold began, ISO 8601. */
  readonly since: string;
}

export interface HeldCall {
  readonly id: string;
  /** Inside an agent this is the parent session's id. */
  readonly sessionId: string;
  /** null → the main session. */
  readonly agentId: string | null;
  /** By the digest rule above. */
  readonly digest: string;
  /** As received → the only source of every view of the call. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly openedAt: Date;
  /**
   * The answers the call's own text leaves possible, the one place every route asks. A route may narrow them, never widen them.
   * - a name given twice inside the tool input → the deny alone, as the value shown may not be the value that runs
   * - no whole call → none, as nothing of it can be shown
   */
  readonly answers: readonly HeldCallAnswer[];
  /** The host's own word for the session, `interactive` or `background` so far; null → no complete listing named the session yet. */
  readonly sessionKind: string | null;
  readonly card: CallCard;
}

/** For the hook alone: `nonce` is the call's one-time value, handed out here once and never readable again. */
export interface OpenedCall {
  readonly id: string;
  readonly nonce: string;
}

/** What a press names: the call, the digest that was shown, and the answer it asks for. */
export interface CallPress extends Pick<HeldCall, "id" | "digest"> {
  readonly answer: HeldCallAnswer;
}

/** What the owner's page needs to draw a call with its press. */
export type PressableCall = Pick<HeldCall, "id" | "digest" | "card">;

/** Which call was pressed; `nonceHash` names it in the press record and belongs in no reply, log line or audit row. */
export interface PressedCall extends CallAgent, Pick<HeldCall, "card"> {
  readonly nonceHash: Uint8Array<ArrayBuffer>;
}

/** What a hook takes, once: `digest` is the call's own → the hook compares it with the one it computed. */
export interface CollectedDeny extends Pick<HeldCall, "id" | "digest"> {
  readonly answer: "deny";
}

/**
 * Why a held call ended.
 * - listing: the host's session listing ended the wait (host-state.ts → getHeldWaitVerdict)
 * - unconfirmed: CONFIRM_MS ran out → the dialog of a call inside an agent may open only once the hook lets go
 * - none for a session's end: what the registry says of one rests on local reports, which end no hold → the call lapses once its hook stops asking
 */
export type CloseReason = "newer_call" | "listing" | "unconfirmed" | "lapse" | "press";

/** A reason that never closed a call of the agent is absent. */
export type CloseCounts = Readonly<Partial<Record<CloseReason, number>>>;

export type CallAgent = Pick<HeldCall, "sessionId" | "agentId">;

/** What stays of a call that ended: whose it was and why it ended, nothing it asked for. */
export interface ClosedCall extends CallAgent {
  readonly reason: CloseReason;
}

/** Told of each close once, with nothing of the call but whose it was; must not throw. */
type CloseListener = (call: Pick<HeldCall, "id" | "sessionId">, reason: CloseReason) => void;

interface StoredCall {
  readonly call: HeldCall;
  readonly nonceHash: Buffer;
  // the three times are on the store's elapsed clock
  readonly openedMs: number;
  readonly askedMs: number;
  /** As HeldWait.seenMs. */
  readonly seenMs: number | null;
}

/** A pressed deny; it stands apart from its call → whatever closes the call leaves it to the hook that asked. */
interface StoredRelease {
  readonly digest: string;
  readonly nonceHash: Buffer;
  // both times are on the store's elapsed clock
  readonly askedMs: number;
  /** null → its press is not on record yet, so there is nothing to collect. */
  readonly releasedMs: number | null;
}

/** In-memory store, at most one call per agent: its newest. Every access first removes the calls whose hook stopped asking. */
export class HeldCallRepository {
  private readonly stored = new Map<string, StoredCall>();
  /** By getAgentKey, the agent with the latest close last; reasons and numbers alone, nothing of the calls. */
  private readonly closeCounts = new Map<string, CloseCounts>();
  /** By call id, the latest close last. */
  private readonly closed = new Map<string, ClosedCall>();
  /** By call id. */
  private readonly releases = new Map<string, StoredRelease>();

  /** @param elapsedMs - measures the lapse; unlike the wall clock nobody can set it → a time change neither drops nor keeps a call */
  constructor(
    private readonly onClose: CloseListener,
    private readonly now: () => Date = () => new Date(),
    private readonly elapsedMs: () => number = () => performance.now(),
  ) {}

  /**
   * Holds one call, its session and agent read from the bytes themselves.
   * The agent's older call closes even when the new one is past a cap → no press meets a call the agent has left; a deny pressed before stays for the older call's hook.
   * @param digest - the hook's own, by the digest rule
   * @throws QueueRequestError — 400 `held_call_digest_mismatch` or `held_call_malformed` · 422 `held_call_repeated_name`; these three
   * leave every call held, as nothing certain says whose call this is · 422 `held_call_size` · 429 `held_call_cap`; none carries call text
   */
  open(bytes: Uint8Array, digest: string): OpenedCall {
    if (getCallDigest(bytes) !== digest) {
      throw new QueueRequestError(400, "held_call_digest_mismatch", "the received call does not hash to the digest sent with it");
    }
    const reading = getEventReading(bytes);
    const agent = getEventAgentOrThrow(reading);
    const answers = getAnswersOrThrow(reading);
    this.deleteLapsed();
    this.deleteAgentCall(agent);
    this.assertCapacity(agent.sessionId, bytes.length);
    const id = randomUUID();
    const nonce = randomBytes(NONCE_BYTES).toString("base64url");
    const openedAt = this.now();
    const card = { tool: getToolName(reading), program: null, since: openedAt.toISOString() };
    // new Uint8Array copies, where Buffer's own slice would share the sender's memory
    const call = { id, ...agent, digest, bytes: new Uint8Array(bytes), openedAt, answers, sessionKind: null, card };
    const openedMs = this.elapsedMs();
    this.stored.set(id, { call, nonceHash: getHash(nonce), openedMs, askedMs: openedMs, seenMs: null });
    return { id, nonce };
  }

  /** Puts a shell call's program on its card once the secret scan has passed the name; a call already gone stays gone. */
  async putProgram(id: string, targetDeps: TargetDeps): Promise<void> {
    const call = this.stored.get(id)?.call;
    // a name given twice in the input leaves the deny alone → which command would run is not known
    if (call === undefined || call.card.tool === null || !call.answers.includes("allow")) return;
    const event = heldCallEventSchema.parse(getEventReading(call.bytes)?.value);
    const program = await getShownProgram(call.card.tool, event.tool_input, targetDeps);
    const stored = this.stored.get(id);
    if (stored !== undefined) this.stored.set(id, { ...stored, call: { ...stored.call, card: { ...stored.call.card, program } } });
  }

  /** The hook asks on → true and the call, or its deny on the way, lives on; false once both are gone, and alike for a value that is not its own. */
  ask(id: string, nonce: string): boolean {
    this.deleteLapsed();
    const stored = this.stored.get(id);
    const release = this.releases.get(id);
    if (!isOwnNonce(stored ?? release, nonce)) return false;
    const askedMs = this.elapsedMs();
    if (stored !== undefined) this.stored.set(id, { ...stored, askedMs });
    if (release !== undefined) this.releases.set(id, { ...release, askedMs });
    return true;
  }

  /** Whether `collect` would hand this hook its deny now. */
  hasAnswer(id: string, nonce: string): boolean {
    this.deleteLapsed();
    const release = this.releases.get(id);
    return release !== undefined && release.releasedMs !== null && isOwnNonce(release, nonce);
  }

  /** The deny leaves the store in the step that finds it → of two collects one gets it; null, and nothing used up, for a value that is not the call's own. */
  collect(id: string, nonce: string): CollectedDeny | null {
    const release = this.hasAnswer(id, nonce) ? this.releases.get(id) : undefined;
    if (release === undefined) return null;
    this.releases.delete(id);
    return { id, digest: release.digest, answer: "deny" };
  }

  /**
   * Takes a press: the call takes no other, and its hook gets nothing before `setReleased`. From here a newer call or the listing closes the call but not the deny.
   * @throws QueueRequestError — 403 `held_call_allow_refused` or `held_call_background_session`, always for an allow · 409 `held_call_pressed`, `held_call_not_asking`,
   * `held_call_closed`, `held_call_digest_mismatch`, `held_call_no_deny` · 404 `unknown_held_call`; each leaves the store as it was
   */
  createRelease({ id, digest, answer }: CallPress): PressedCall {
    this.deleteLapsed();
    const stored = this.stored.get(id);
    if (answer !== "deny") throw getAllowRefusal(stored?.call ?? null);
    if (this.releases.has(id)) throw getGoneRefusal("press");
    if (stored === undefined) throw getGoneRefusal(this.closed.get(id)?.reason ?? null);
    assertDeniable(stored.call, digest);
    const { call, nonceHash, askedMs } = stored;
    this.releases.set(id, { digest, nonceHash, askedMs, releasedMs: null });
    return { sessionId: call.sessionId, agentId: call.agentId, card: call.card, nonceHash: Uint8Array.from(nonceHash) };
  }

  /**
   * The press is on record → its hook may collect the deny, and the call ends, its text with it.
   * @returns whether a deny waits now; false → its hook lapsed meanwhile, so it stays gone
   */
  setReleased(id: string): boolean {
    this.deleteLapsed();
    const release = this.releases.get(id);
    if (release !== undefined) this.releases.set(id, { ...release, releasedMs: this.elapsedMs() });
    this.deleteCall(id, "press");
    return release !== undefined;
  }

  /** The press could not be recorded → a call still held is open to a press again. */
  deleteRelease(id: string): void {
    this.releases.delete(id);
  }

  /** Whether a pressed deny of this call still waits for its record or its hook. */
  hasRelease(id: string): boolean {
    this.deleteLapsed();
    return this.releases.has(id);
  }

  /** What a press on exactly this agent's held call must name, with its card; null → no call of it is held and open to a deny. */
  findPressable(agent: CallAgent): PressableCall | null {
    this.deleteLapsed();
    const held = this.findByAgent(agent);
    if (held === null || !held.answers.includes("deny") || this.releases.has(held.id)) return null;
    return { id: held.id, digest: held.digest, card: { ...held.card } };
  }

  /** A copy, its bytes included; null once the call closed. */
  find(id: string): HeldCall | null {
    this.deleteLapsed();
    return structuredClone(this.stored.get(id)?.call ?? null);
  }

  /** null → the call is held, was never held, or closed before the last CLOSED_CALLS that did. */
  findClosed(id: string): ClosedCall | null {
    this.deleteLapsed();
    return this.closed.get(id) ?? null;
  }

  /** Every held call's wait, none of its text. */
  findWaits(): HeldWait[] {
    this.deleteLapsed();
    return [...this.stored.values()].map(({ call: { id, sessionId, agentId }, openedMs, seenMs }) => ({ id, sessionId, agentId, openedMs, seenMs }));
  }

  /** A listing begun at `seenMs` showed the call's session at a prompt; the latest one stays, and a call already gone stays gone. */
  setSeen(id: string, seenMs: number): void {
    const stored = this.stored.get(id);
    if (stored !== undefined) this.stored.set(id, { ...stored, seenMs: Math.max(seenMs, stored.seenMs ?? seenMs) });
  }

  /** The latest complete listing's word for the call's session; a call already gone stays gone. */
  setSessionKind(id: string, sessionKind: string): void {
    const stored = this.stored.get(id);
    if (stored !== undefined) this.stored.set(id, { ...stored, call: { ...stored.call, sessionKind } });
  }

  /** Ends one hold; a call already gone stays as it closed. */
  close(id: string, reason: CloseReason): void {
    this.deleteLapsed();
    this.deleteCall(id, reason);
  }

  /** A copy; how often calls of exactly this agent closed, by reason, while the agent is among the counted ones. */
  findCloseCounts(agent: CallAgent): CloseCounts {
    this.deleteLapsed();
    return { ...this.closeCounts.get(getAgentKey(agent)) };
  }

  /** Removes every call whose hook has not asked for LAPSE_MS → how many; a pressed deny goes then too, or once RELEASE_MS ran out. */
  deleteLapsed(): number {
    const nowMs = this.elapsedMs();
    let removed = 0;
    for (const [id, { askedMs }] of this.stored) {
      if (nowMs - askedMs < HELD_CALL_LIMIT.LAPSE_MS) continue;
      this.deleteCall(id, "lapse");
      removed += 1;
    }
    for (const [id, { askedMs, releasedMs }] of this.releases) {
      if (nowMs - askedMs >= HELD_CALL_LIMIT.LAPSE_MS || (releasedMs !== null && nowMs - releasedMs >= HELD_CALL_LIMIT.RELEASE_MS)) this.releases.delete(id);
    }
    return removed;
  }

  private findByAgent({ sessionId, agentId }: CallAgent): HeldCall | null {
    return [...this.stored.values()].find(({ call }) => call.sessionId === sessionId && call.agentId === agentId)?.call ?? null;
  }

  private deleteAgentCall(agent: CallAgent): void {
    const held = this.findByAgent(agent);
    if (held !== null) this.deleteCall(held.id, "newer_call");
  }

  /** The one way a call leaves the store: it removes, counts and reports, and creates, moves or releases nothing. */
  private deleteCall(id: string, reason: CloseReason): void {
    const stored = this.stored.get(id);
    if (stored === undefined) return;
    this.stored.delete(id);
    const { sessionId, agentId } = stored.call;
    this.closed.set(id, { sessionId, agentId, reason });
    const [oldestId] = this.closed.keys();
    if (this.closed.size > HELD_CALL_LIMIT.CLOSED_CALLS && oldestId !== undefined) this.closed.delete(oldestId);
    const key = getAgentKey(stored.call);
    const counts = this.closeCounts.get(key) ?? {};
    // Deleted first → set puts the agent last
    this.closeCounts.delete(key);
    this.closeCounts.set(key, { ...counts, [reason]: (counts[reason] ?? 0) + 1 });
    this.deleteOldestCounts();
    this.onClose({ id, sessionId }, reason);
  }

  /** Past the limit; an agent with a held call keeps its counts → a flood of other agents hides no replaced call from the owner. */
  private deleteOldestCounts(): void {
    if (this.closeCounts.size <= HELD_CALL_LIMIT.COUNTED_AGENTS) return;
    const heldKeys = new Set([...this.stored.values()].map(({ call }) => getAgentKey(call)));
    const oldest = [...this.closeCounts.keys()].find((key) => !heldKeys.has(key));
    if (oldest !== undefined) this.closeCounts.delete(oldest);
  }

  private assertCapacity(sessionId: string, size: number): void {
    const { CALL_BYTES, SESSION_CALLS, MACHINE } = HELD_CALL_LIMIT;
    if (size > CALL_BYTES) throw new QueueRequestError(422, "held_call_size", `a held call has at most ${CALL_BYTES} bytes`);
    const calls = [...this.stored.values()].map((stored) => stored.call);
    const sessionCount = calls.filter((call) => call.sessionId === sessionId).length;
    const heldBytes = calls.reduce((sum, call) => sum + call.bytes.length, 0);
    if (sessionCount >= SESSION_CALLS || calls.length >= MACHINE.CALLS || heldBytes + size > MACHINE.BYTES) {
      throw new QueueRequestError(429, "held_call_cap", "held calls are at their session or machine cap");
    }
  }
}

/** The process's one store: the routes of every listener and the sweep share it. */
export const heldCalls = new HeldCallRepository((call, reason) => void insertHeldCallEnd(call, reason));

function getAgentKey({ sessionId, agentId }: CallAgent): string {
  return JSON.stringify([sessionId, agentId]);
}

// equal-length hashes → timingSafeEqual never throws
function isOwnNonce(entry: Pick<StoredCall, "nonceHash"> | undefined, nonce: string): boolean {
  return entry !== undefined && timingSafeEqual(getHash(nonce), entry.nonceHash);
}

/** By the digest rule above. */
export function getCallDigest(bytes: Uint8Array): string {
  return getHash(bytes).toString("hex");
}

function getHash(input: Uint8Array | string): Buffer {
  return createHash("sha256").update(input).digest();
}

/**
 * Whose call the bytes say they are, unproven: neither the digest nor a name given twice is checked here (open checks both).
 * @throws QueueRequestError 400 `held_call_malformed`
 */
export function getCallAgentOrThrow(bytes: Uint8Array): CallAgent {
  return getEventAgentOrThrow(getEventReading(bytes));
}

function getEventAgentOrThrow(reading: EventReading | null): CallAgent {
  const event = permissionRequestEventSchema.safeParse(reading?.value);
  if (!event.success) {
    throw new QueueRequestError(400, "held_call_malformed", "the received call is not a permission request of the host in valid UTF-8 JSON");
  }
  return { sessionId: event.data.session_id, agentId: event.data.agent_id ?? null };
}

/** The host lists the call's session as something other than interactive → the call takes a deny alone. */
export function isInBackgroundSession({ sessionKind }: Pick<HeldCall, "sessionKind">): boolean {
  return sessionKind !== null && sessionKind !== INTERACTIVE_KIND;
}

function assertDeniable(call: HeldCall, digest: string): void {
  if (call.digest !== digest) {
    throw new QueueRequestError(409, "held_call_digest_mismatch", "the held call is not the one that was shown; nothing was sent, so open the item again");
  }
  if (!call.answers.includes("deny")) {
    throw new QueueRequestError(409, "held_call_no_deny", "this call cannot be shown whole, so it takes no answer here; answer in the session's terminal");
  }
}

function getAllowRefusal(call: HeldCall | null): QueueRequestError {
  if (call !== null && isInBackgroundSession(call)) {
    return new QueueRequestError(403, "held_call_background_session", "a call in a background session takes a deny alone; allow it in the session's terminal");
  }
  return new QueueRequestError(403, "held_call_allow_refused", "a press here can only deny; allow the call in the session's terminal");
}

const CLOSED_TEXT: Record<CloseReason, string> = {
  newer_call: "the agent asked for a newer call, so this one is closed",
  listing: "the host no longer shows this call waiting, so it is closed",
  unconfirmed: "the call was let go to the terminal, as the host did not show it waiting",
  lapse: "the permission hook no longer asks about this call",
  press: "this call already had its one press",
};

/** @param reason - null → no call had this id, or it closed too long ago or before a restart */
function getGoneRefusal(reason: CloseReason | null): QueueRequestError {
  if (reason === null) return new QueueRequestError(404, "unknown_held_call", "no call with this id is held or closed lately; answer in the session's terminal");
  const code = reason === "press" ? "held_call_pressed" : reason === "lapse" ? "held_call_not_asking" : "held_call_closed";
  return new QueueRequestError(409, code, `${CLOSED_TEXT[reason]}; nothing was sent now, so a question still open is answered in the session's terminal`, { closeReason: reason });
}

function getToolName(reading: EventReading | null): string | null {
  const event = heldCallEventSchema.safeParse(reading?.value);
  return event.success && typeof event.data.tool_name === "string" ? getDisplayText(event.data.tool_name, PROMPT_LIMIT.NAME_LENGTH) : null;
}

function getAnswersOrThrow(reading: EventReading | null): readonly HeldCallAnswer[] {
  const repeat = getNameRepeat(reading);
  if (repeat === "message") {
    throw new QueueRequestError(422, "held_call_repeated_name", "the received call gives a name twice outside its tool input, or cannot be searched for one");
  }
  if (!heldCallEventSchema.safeParse(reading?.value).success) return [];
  return repeat === "none" ? ["deny", "allow"] : ["deny"];
}
