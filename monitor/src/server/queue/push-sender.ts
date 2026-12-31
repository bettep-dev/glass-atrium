// The sender of the queue's browser notifications: on a clock of its own it reads the items that wait for the owner and tells
// each subscribed browser about those above the last number announced to it. main.ts starts it, never a route registration →
// a test that builds the app sends nothing.
// SECURITY: a log line holds a fixed code, a row number and a fixed reason → never an address, a key, a token or an error's text.

import type { Prisma } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { getErrorFacts } from "../errno.js";
import { logger } from "../logger.js";
import type { AccessState } from "../remote/start.js";
import { type WaitingItem, findWaitingItems } from "./items.js";
import { type PushAnswer, type PushCall, callPushService } from "./push-call.js";
import { PUSH_KEY, type PushKeyState, type PushSigner, getPushSigner } from "./push-key.js";
import { type PushMessage, buildPushMessage, buildPushRequest } from "./push-message.js";
import {
  PushStoreError,
  type PushTarget,
  deleteEveryDeviceSubscription,
  deleteSubscription,
  findSubscription,
  findSubscriptions,
  getAddressRefusal,
  setLastAnnouncedItem,
} from "./push-subscriptions.js";

export const PUSH_PACE = {
  TICK_MS: 5_000,
  /**
   * How long an item has been seen before its number may be passed. Longer than an insert's transaction may stay open (5 s,
   * the client's default) → a lower number still being written is seen before the higher one is announced.
   */
  SETTLE_MS: 10_000,
  /** Between two attempts to one browser, whatever they were for; `reports` when nothing but reports is new. */
  GAP_MS: { any: 60_000, reports: 600_000 },
  /** The longest pause after failures in a row; the first is GAP_MS.any, each next one twice as long. */
  PAUSE_MAX_MS: 3_600_000,
} as const;

export interface PushSenderDeps {
  readonly now: () => number;
  readonly store: {
    readonly findSubscriptions: () => Promise<PushTarget[]>;
    readonly findSubscription: (id: bigint) => Promise<PushTarget | null>;
    readonly setLastAnnouncedItem: (id: bigint, itemId: bigint) => Promise<void>;
    readonly deleteSubscription: (id: bigint) => Promise<boolean>;
    /** every registered device's, unless access is not off any more once it can begin; this computer's stay */
    readonly deleteEveryDeviceSubscription: () => Promise<void>;
  };
  /** A registered device is sent to only while this is `on`; this computer's browsers do not depend on it. */
  readonly getRemoteState: () => AccessState;
  /** oldest first */
  readonly findWaitingItems: () => Promise<WaitingItem[]>;
  readonly getSigner: () => Promise<PushKeyState<PushSigner>>;
  readonly call: PushCall;
}

export function getPushSenderDeps(getRemoteState: () => AccessState, getDb: () => Prisma.TransactionClient = getPrisma): PushSenderDeps {
  return {
    now: Date.now,
    store: {
      findSubscriptions: () => findSubscriptions(getDb()),
      findSubscription: (id) => findSubscription(getDb(), id),
      setLastAnnouncedItem: (id, itemId) => setLastAnnouncedItem(getDb(), id, itemId),
      deleteSubscription: (id) => deleteSubscription(getDb(), id),
      deleteEveryDeviceSubscription: () => deleteEveryDeviceSubscription(getDb(), () => getRemoteState() === "off"),
    },
    getRemoteState,
    findWaitingItems: () => findWaitingItems(getDb()),
    getSigner: () => getPushSigner(PUSH_KEY.DIR),
    call: callPushService,
  };
}

/** `stopped`: the push service refused the message, nothing more is sent · `retrying`: it goes again after a pause. */
export type PushTrouble = "stopped" | "retrying";

interface Trouble {
  readonly failureCount: number;
  /** the monitor's own pause, endless once stopped; a test the owner asks for ends it */
  readonly pausedUntil: number;
  /** the push service's own word; nothing ends it early */
  readonly heldUntil: number;
}

/** One message that is due. */
interface Notice {
  readonly target: PushTarget;
  readonly message: PushMessage;
  /** null → nothing new in it, the number stays */
  readonly lastItemId: bigint | null;
}

/** The lines about a whole pass, not about one subscription, each with the one for a pass that did not meet the problem; its cause may still be there. */
const PROBLEM_OVER = { push_not_sending: "push_not_sending_over", push_devices_not_deleted: "push_devices_not_deleted_over" } as const;
type ProblemLine = keyof typeof PROBLEM_OVER;

const NO_TROUBLE: Trouble = { failureCount: 0, pausedUntil: 0, heldUntil: 0 };

/** Pace, pauses and tests live in memory: after a restart one attempt more is possible, and a stopped browser is tried once again. */
export class PushSender {
  readonly #stop = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | null = null;
  /** item → when this process first saw it waiting */
  #seenAt: ReadonlyMap<bigint, number> = new Map();
  /** by getPaceKey */
  readonly #attemptedAt = new Map<string, number>();
  readonly #trouble = new Map<bigint, Trouble>();
  readonly #tests = new Set<bigint>();
  /** what each line said last; null → the last pass did not meet the problem */
  readonly #loggedProblem: Record<ProblemLine, string | null> = { push_not_sending: null, push_devices_not_deleted: null };

  constructor(private readonly deps: PushSenderDeps) {}

  /** Starts the clock once `ready` has ended, well or not; after a stop it stays still. */
  async start(ready: Promise<unknown>): Promise<void> {
    await ready.catch(() => undefined);
    if (this.#stop.signal.aborted) return;
    void this.runPass();
    this.#timer = setInterval(() => void this.runPass(), PUSH_PACE.TICK_MS);
    this.#timer.unref();
  }

  /** Ends a call under way and waits for its pass. */
  async stop(): Promise<void> {
    this.#stop.abort();
    clearInterval(this.#timer);
    await this.#running;
  }

  /** For a browser the owner has just turned on, again or for the first time: one message with the next pass its pace allows. */
  requestTest(subscriptionId: bigint): void {
    this.#tests.add(subscriptionId);
    const trouble = this.#trouble.get(subscriptionId);
    if (trouble !== undefined) this.#trouble.set(subscriptionId, { ...trouble, pausedUntil: 0 });
  }

  /** null → the last message was taken, or none was sent yet */
  getTrouble(subscriptionId: bigint): PushTrouble | null {
    const trouble = this.#trouble.get(subscriptionId);
    if (trouble === undefined) return null;
    return trouble.pausedUntil === Infinity ? "stopped" : "retrying";
  }

  /** One reading of the queue and the messages it calls for; a call meanwhile joins it → one send in flight per browser. Never rejects. */
  runPass(): Promise<void> {
    this.#running ??= this.#sendDue()
      .catch(getReason)
      .then((problem) => this.#logProblem("push_not_sending", problem))
      .finally(() => {
        this.#running = null;
      });
    return this.#running;
  }

  /** @returns why nothing could be sent though a message was due */
  async #sendDue(): Promise<string | null> {
    // before the read → a test asked for while it runs is not taken for a gone browser's
    const known = [...this.#trouble.keys(), ...this.#tests];
    this.#logProblem("push_devices_not_deleted", this.deps.getRemoteState() === "off" ? await this.#deleteDeviceRows() : null);
    const stored = await this.deps.store.findSubscriptions();
    this.#forgetGone(known, stored);
    const targets = stored.filter((target) => this.#isAllowed(target));
    if (targets.length === 0) return null;
    const waiting = await this.deps.findWaitingItems();
    this.#putSeen(waiting);
    const due = targets.flatMap((target) => this.#getNotice(target, waiting) ?? []);
    if (due.length === 0) return null;
    const held = await this.deps.getSigner();
    if (held.state !== "ready") return held.state === "absent" ? "key_absent" : `key_${held.reason}`;
    await Promise.all(due.map((notice) => this.#send(notice, held.key)));
    return null;
  }

  /**
   * With every pass while access is off → rows that a failed removal left go too.
   * @returns why they could not be deleted, never thrown → a failure holds up no browser of this computer
   */
  async #deleteDeviceRows(): Promise<string | null> {
    try {
      await this.deps.store.deleteEveryDeviceSubscription();
      return null;
    } catch (error) {
      return getReason(error);
    }
  }

  #isAllowed({ remoteDeviceId }: Pick<PushTarget, "remoteDeviceId">): boolean {
    return remoteDeviceId === null || this.deps.getRemoteState() === "on";
  }

  #forgetGone(known: readonly bigint[], targets: readonly PushTarget[]): void {
    const ids = new Set(targets.map((target) => target.id));
    for (const id of known) {
      if (ids.has(id)) continue;
      this.#trouble.delete(id);
      this.#tests.delete(id);
    }
    for (const [key, at] of this.#attemptedAt) if (this.deps.now() - at >= PUSH_PACE.GAP_MS.reports) this.#attemptedAt.delete(key);
  }

  #putSeen(waiting: readonly WaitingItem[]): void {
    this.#seenAt = new Map(waiting.map(({ id }) => [id, this.#seenAt.get(id) ?? this.deps.now()]));
  }

  #getNotice(target: PushTarget, waiting: readonly WaitingItem[]): Notice | null {
    const fresh = this.#getSettled(waiting.filter((item) => item.id > target.lastAnnouncedItemId));
    const isTest = this.#tests.has(target.id);
    if (fresh.length === 0 && !isTest) return null;
    const isReportsOnly = !isTest && fresh.every((item) => item.kind === "report");
    if (this.deps.now() < this.#getOpenAt(target, isReportsOnly ? PUSH_PACE.GAP_MS.reports : PUSH_PACE.GAP_MS.any)) return null;
    return { target, message: buildPushMessage(fresh, waiting), lastItemId: fresh.at(-1)?.id ?? null };
  }

  /** The items before the first one seen too recently → the announced number never passes a younger one. */
  #getSettled(items: readonly WaitingItem[]): readonly WaitingItem[] {
    const settledAt = this.deps.now() - PUSH_PACE.SETTLE_MS;
    const youngIndex = items.findIndex((item) => (this.#seenAt.get(item.id) ?? Infinity) > settledAt);
    return youngIndex === -1 ? items : items.slice(0, youngIndex);
  }

  #getOpenAt(target: PushTarget, gapMs: number): number {
    const { pausedUntil, heldUntil } = this.#trouble.get(target.id) ?? NO_TROUBLE;
    return Math.max((this.#attemptedAt.get(getPaceKey(target)) ?? -Infinity) + gapMs, pausedUntil, heldUntil);
  }

  async #send(notice: Notice, signer: PushSigner): Promise<void> {
    const { id } = notice.target;
    try {
      const target = await this.deps.store.findSubscription(id);
      // no wait from here to the call → access turned off by now sends nothing
      if (target === null || !this.#isAllowed(target) || this.#stop.signal.aborted) return;
      const refusal = getAddressRefusal(target.address, target.remoteDeviceId);
      if (refusal !== null) return this.#putStopped(id, refusal);
      const request = buildPushRequest(target, notice.message, signer, this.deps.now());
      this.#attemptedAt.set(getPaceKey(target), this.deps.now());
      await this.#putAnswer(notice, await this.deps.call(request, this.#stop.signal));
    } catch (error) {
      // the database's failures pass; a message that cannot be built would fail every time
      if (error instanceof PushStoreError) logger.warn({ subscriptionId: Number(id), reason: getReason(error) }, "push_store_failed");
      else this.#putStopped(id, getReason(error));
    }
  }

  async #putAnswer({ target: { id }, lastItemId }: Notice, answer: PushAnswer): Promise<void> {
    const verdict = getVerdict(answer.status);
    if (verdict === "retry") return this.#putPause(id, answer);
    if (verdict === "refused") return this.#putStopped(id, `status_${answer.status}`);
    this.#tests.delete(id);
    this.#trouble.delete(id);
    logger.info({ subscriptionId: Number(id) }, verdict === "gone" ? "push_subscription_gone" : "push_accepted");
    if (verdict === "gone") await this.deps.store.deleteSubscription(id);
    else if (lastItemId !== null) await this.deps.store.setLastAnnouncedItem(id, lastItemId);
  }

  #putPause(id: bigint, answer: PushAnswer): void {
    const failureCount = (this.#trouble.get(id)?.failureCount ?? 0) + 1;
    const pauseMs = Math.min(PUSH_PACE.GAP_MS.any * 2 ** (failureCount - 1), PUSH_PACE.PAUSE_MAX_MS);
    const now = this.deps.now();
    this.#trouble.set(id, { failureCount, pausedUntil: now + pauseMs, heldUntil: now + (answer.status === null ? 0 : answer.retryAfterMs) });
    logger.warn({ subscriptionId: Number(id), reason: answer.status === null ? answer.reason : `status_${answer.status}` }, "push_not_accepted");
  }

  #putStopped(id: bigint, reason: string): void {
    this.#tests.delete(id);
    this.#trouble.set(id, { ...(this.#trouble.get(id) ?? NO_TROUBLE), pausedUntil: Infinity });
    logger.warn({ subscriptionId: Number(id), reason }, "push_stopped");
  }

  /** Once per change, not once per pass. */
  #logProblem(line: ProblemLine, problem: string | null): void {
    if (problem === this.#loggedProblem[line]) return;
    this.#loggedProblem[line] = problem;
    if (problem === null) logger.info(PROBLEM_OVER[line]);
    else logger.warn({ reason: problem }, line);
  }
}

/** Whose attempts share one pace: a registered device's, whatever row it holds at the time, or one browser's of this computer. */
export function getPaceKey({ id, remoteDeviceId }: Pick<PushTarget, "id" | "remoteDeviceId">): string {
  return remoteDeviceId === null ? `browser ${id}` : `device ${remoteDeviceId}`;
}

/** No reply counts as a timeout → a computer without a network tries again; whatever is not named here is a refusal, a redirect included. */
function getVerdict(status: number | null): "accepted" | "gone" | "retry" | "refused" {
  if (status === null || status === 408 || status === 429 || status >= 500) return "retry";
  if (status === 404 || status === 410) return "gone";
  return status >= 200 && status < 300 ? "accepted" : "refused";
}

/** The store's own error says class and code already; of any other only these two are taken. */
function getReason(error: unknown): string {
  if (error instanceof PushStoreError) return error.message;
  const { errorClass, code } = getErrorFacts(error);
  return code === undefined ? errorClass : `${errorClass} ${code}`;
}
