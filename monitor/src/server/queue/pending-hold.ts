// Holds a waiting session's ask on the two pending routes until something is there for it or its time is over.
// A held ask keeps the connection to its caller and none to the database: every look is the route's whole work function, its checks included.

import { TurnLine } from "../turn-line.js";
import type { QueueChanges } from "./changes.js";
import { QueueRequestError } from "./errors.js";

export const PENDING_HOLD = {
  // also the longest a wait goes on after another took its lock: the CLI looks at the lock between two asks
  MAX_MS: 25_000,
  // sessions held at once over every listener; past it an ask is answered at once
  OPEN_MAX: 64,
  // looks under way at once after a change, over every held ask → what page reads leave of the pool is never all taken
  LOOKS_MAX: 2,
} as const;

type HoldEnd = "time_over" | "newer_ask" | "caller_gone" | "monitor_stopping";

/** One ask of a session and the work that answers it. */
export interface PendingAsk<T> {
  sessionId: string;
  /** 0 → answered at once; more than MAX_MS → MAX_MS */
  holdMs: number;
  /** aborted once the caller has left */
  caller: AbortSignal;
  /** Checks the session, then reads or claims, in one transaction of its own. */
  look: () => Promise<T>;
  hasAny: (answer: T) => boolean;
}

// session id → its held ask, over both routes and every listener
const openHolds = new Map<string, Hold>();
// ponytail: the signal names no session → one change costs one look per held ask; past some hundred sessions it should name them
const lookLine = new TurnLine(PENDING_HOLD.LOOKS_MAX);

export function isAskHeld(sessionId: string): boolean {
  return openHolds.has(sessionId);
}

/** The held asks of one listener: its own close ends them, another listener's close does not. */
export class PendingHoldService {
  readonly #own = new Set<Hold>();
  #isStopped = false;

  constructor(private readonly changes: Pick<QueueChanges, "subscribe">) {}

  /**
   * The ask's answer: at once when there is one, past OPEN_MAX or on a stopped listener; else at the first look that finds something, or
   * after the last one. A newer ask of the same session, once the checks accepted it, ends the older one, which is answered as empty
   * unless a read of it under way finds something.
   * @throws QueueRequestError 503 monitor_stopping when the listener closes during the hold; and whatever a look throws
   */
  async getAnswer<T>(ask: PendingAsk<T>): Promise<T> {
    if (ask.holdMs === 0) return ask.look();
    const hold = new Hold();
    // before the first look → a change that lands during it is looked at too
    const endListening = this.changes.subscribe(() => hold.putChange());
    try {
      const first = await ask.look();
      if (ask.caller.aborted) return first;
      endOlderAsk(ask.sessionId);
      if (ask.hasAny(first) || this.#isStopped || openHolds.size >= PENDING_HOLD.OPEN_MAX) return first;
      return await this.#hold(ask, hold, first);
    } finally {
      endListening();
    }
  }

  /** Ends every held ask of this listener → its close waits for none. */
  stop(): void {
    this.#isStopped = true;
    for (const hold of this.#own) hold.end("monitor_stopping");
  }

  async #hold<T>(ask: PendingAsk<T>, hold: Hold, empty: T): Promise<T> {
    const time = setTimeout(() => hold.end("time_over"), Math.min(ask.holdMs, PENDING_HOLD.MAX_MS));
    ask.caller.addEventListener("abort", () => hold.end("caller_gone"), { once: true });
    openHolds.set(ask.sessionId, hold);
    this.#own.add(hold);
    try {
      return await getHeldAnswer(ask, hold, empty);
    } finally {
      clearTimeout(time);
      this.#own.delete(hold);
      // a newer ask may stand in its place already
      if (openHolds.get(ask.sessionId) === hold) openHolds.delete(ask.sessionId);
    }
  }
}

async function getHeldAnswer<T>(ask: PendingAsk<T>, hold: Hold, empty: T): Promise<T> {
  for (let endTurn = await hold.takeTurn(); endTurn !== null; endTurn = await hold.takeTurn()) {
    const answer = await ask.look().finally(endTurn);
    if (ask.hasAny(answer)) return answer;
  }
  // an item can become claimable by time alone, which no change tells
  if (hold.endedBy === "time_over") return ask.look();
  if (hold.endedBy === "monitor_stopping") throw new QueueRequestError(503, "monitor_stopping", "the monitor is stopping");
  return empty;
}

// its place is free at once, not only when its reply is written
function endOlderAsk(sessionId: string): void {
  openHolds.get(sessionId)?.end("newer_ask");
  openHolds.delete(sessionId);
}

/** One held ask: whether a change came since its last look, and what ended it. */
class Hold {
  readonly #over = new AbortController();
  #endedBy: HoldEnd | null = null;
  #hasChange = false;
  #wake = (): void => undefined;

  get endedBy(): HoldEnd | null {
    return this.#endedBy;
  }

  putChange(): void {
    this.#hasChange = true;
    this.#wake();
  }

  /** The first end counts. */
  end(by: HoldEnd): void {
    this.#endedBy ??= by;
    this.#over.abort();
    this.#wake();
  }

  /**
   * Waits for a change, then for a turn to look.
   * @returns the call that ends the turn; null once the hold is over
   */
  async takeTurn(): Promise<(() => void) | null> {
    if (!this.#hasChange && this.#endedBy === null) await new Promise<void>((resolve) => (this.#wake = resolve));
    const endTurn = await lookLine.take(this.#over.signal).catch(() => null);
    // cleared with the turn in hand → changes that came while it waited cost one look together
    this.#hasChange = false;
    return endTurn;
  }
}
