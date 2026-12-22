// Held-call store: the tool calls whose permission hook still waits for the owner, held in this process's memory only —
// never on disk, in the database, in a log or in an error. A call is a claim of a local process, and nothing here
// allows, denies or answers one.
//
// Digest rule — one rule for this store, the permission hook and the approval page; examples: test/fixtures/held-call-digests.json
// - input: every byte the host wrote to the hook's standard input, first to last, a trailing newline included
// - nothing decoded, trimmed, normalised, reordered or written out again before hashing
// - SHA-256 over those bytes → 64 lowercase hex digits

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { insertHeldCallEnd } from "../middleware/audit-log.js";
import { type EventReading, getEventReading } from "./call-marks.js";
import { QueueRequestError } from "./errors.js";
import type { HeldWait } from "./host-state.js";
import { getNameRepeat } from "./repeated-names.js";
import { permissionRequestEventSchema } from "./schemas.js";

/**
 * Past a cap the new call is not held; no cap removes, shortens or lapses another agent's call.
 * - CALL_BYTES / MACHINE.BYTES count received bytes · SESSION_CALLS / MACHINE.CALLS count calls held at once
 * - COUNTED_AGENTS: agents whose closes are counted; above MACHINE.CALLS → there is always one without a held call to forget
 * - CLOSED_CALLS: closed calls whose reason is still told; past it the one that closed first is forgotten
 * - LAPSE_MS runs from the hook's last ask, the opening included → several of its short asks may fail before the call goes
 * - CONFIRM_MS runs from the opening: how long a call inside an agent stays held without a listing that shows its session at a prompt
 */
export const HELD_CALL_LIMIT = {
  CALL_BYTES: 1024 * 1024,
  SESSION_CALLS: 16,
  MACHINE: { BYTES: 16 * 1024 * 1024, CALLS: 64 },
  COUNTED_AGENTS: 256,
  CLOSED_CALLS: 256,
  LAPSE_MS: 15_000,
  CONFIRM_MS: 3_000,
} as const;

const NONCE_BYTES = 32;

export type HeldCallAnswer = "deny" | "allow";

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
   * A name given twice inside the tool input → the deny alone, as the value shown may not be the value that runs.
   */
  readonly answers: readonly HeldCallAnswer[];
}

/** For the hook alone: `nonce` is the call's one-time value, handed out here once and never readable again. */
export interface OpenedCall {
  readonly id: string;
  readonly nonce: string;
}

/**
 * Why a held call ended.
 * - listing: the host's session listing ended the wait (host-state.ts → getHeldWaitVerdict)
 * - unconfirmed: CONFIRM_MS ran out → the dialog of a call inside an agent may open only once the hook lets go
 */
export type CloseReason = "newer_call" | "listing" | "unconfirmed" | "lapse" | "press" | "session_end";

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

/** In-memory store, at most one call per agent: its newest. Every access first removes the calls whose hook stopped asking. */
export class HeldCallRepository {
  private readonly stored = new Map<string, StoredCall>();
  /** By getAgentKey, the agent with the latest close last; reasons and numbers alone, nothing of the calls. */
  private readonly closeCounts = new Map<string, CloseCounts>();
  /** By call id, the latest close last. */
  private readonly closed = new Map<string, ClosedCall>();

  /** @param elapsedMs - measures the lapse; unlike the wall clock nobody can set it → a time change neither drops nor keeps a call */
  constructor(
    private readonly onClose: CloseListener,
    private readonly now: () => Date = () => new Date(),
    private readonly elapsedMs: () => number = () => performance.now(),
  ) {}

  /**
   * Holds one call, its session and agent read from the bytes themselves.
   * The agent's older call closes even when the new one is past a cap → an owner's answer never meets a call the agent has left.
   * @param digest - the hook's own, by the digest rule
   * @throws QueueRequestError — 400 `held_call_digest_mismatch` or `held_call_malformed` · 422 `held_call_repeated_name`; these three
   * leave every call held, as nothing certain says whose call this is · 422 `held_call_size` · 429 `held_call_cap`; none carries call text
   */
  open(bytes: Uint8Array, digest: string): OpenedCall {
    if (getHash(bytes).toString("hex") !== digest) {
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
    // new Uint8Array copies, where Buffer's own slice would share the sender's memory
    const call = { id, ...agent, digest, bytes: new Uint8Array(bytes), openedAt: this.now(), answers };
    const openedMs = this.elapsedMs();
    this.stored.set(id, { call, nonceHash: getHash(nonce), openedMs, askedMs: openedMs, seenMs: null });
    return { id, nonce };
  }

  /** The hook asks on → true and the call lives on; false once the call is gone, and alike for a value that is not its own. */
  ask(id: string, nonce: string): boolean {
    this.deleteLapsed();
    const stored = this.stored.get(id);
    // equal-length hashes → timingSafeEqual never throws
    if (stored === undefined || !timingSafeEqual(getHash(nonce), stored.nonceHash)) return false;
    this.stored.set(id, { ...stored, askedMs: this.elapsedMs() });
    return true;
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

  /** Removes every call whose hook has not asked for LAPSE_MS → how many. */
  deleteLapsed(): number {
    const nowMs = this.elapsedMs();
    let removed = 0;
    for (const [id, { askedMs }] of this.stored) {
      if (nowMs - askedMs < HELD_CALL_LIMIT.LAPSE_MS) continue;
      this.deleteCall(id, "lapse");
      removed += 1;
    }
    return removed;
  }

  private deleteAgentCall({ sessionId, agentId }: CallAgent): void {
    for (const [id, { call }] of this.stored) {
      if (call.sessionId === sessionId && call.agentId === agentId) this.deleteCall(id, "newer_call");
    }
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

function getAnswersOrThrow(reading: EventReading | null): readonly HeldCallAnswer[] {
  const repeat = getNameRepeat(reading);
  if (repeat === "message") {
    throw new QueueRequestError(422, "held_call_repeated_name", "the received call gives a name twice outside its tool input, or cannot be searched for one");
  }
  return repeat === "none" ? ["deny", "allow"] : ["deny"];
}
