/** A fixed number of places; callers past it wait in call order. */
export class TurnLine {
  readonly #places: number;
  readonly #waiting: Array<() => void> = [];
  #held = 0;

  constructor(places: number) {
    this.#places = places;
  }

  /** Places held plus callers waiting. */
  get length(): number {
    return this.#held + this.#waiting.length;
  }

  /**
   * Takes a place, waiting for one when all are held.
   * @param signal - aborted before the place is given → the caller leaves the line at once and never holds one
   * @returns gives the place back; call it exactly once
   * @throws the signal's reason
   */
  async take(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#held < this.#places) this.#held += 1;
    else await this.#waitForPlace(signal);
    return () => this.#giveBack();
  }

  #waitForPlace(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        this.#waiting.splice(this.#waiting.indexOf(start), 1);
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push(start);
    });
  }

  // handed straight to the next waiter → the held count stays, so no newcomer slips in between
  #giveBack(): void {
    const next = this.#waiting.shift();
    if (next === undefined) this.#held -= 1;
    else next();
  }
}
