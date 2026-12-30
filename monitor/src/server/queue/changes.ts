// The one signal that a saved queue row changed: an item, a delivery or a session. It never says what changed.
// In this process alone: every writer of these rows stands in this folder and runs here.

import { logger } from "../logger.js";

export class QueueChanges {
  readonly #listeners = new Set<() => void>();

  /** @returns the call that ends the listening */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /**
   * Call once per act, after its rows are committed: inside the transaction a listener would read the former rows.
   * A listener that throws fails neither the saved act nor the other listeners.
   */
  publish(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        logger.error({ err: error }, "queue change listener failed — the change is saved, this listener missed it");
      }
    }
  }
}

export const queueChanges = new QueueChanges();
