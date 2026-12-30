// The Queue page's change stream (text/event-stream): says that something changed, never what → the page reads it through its own routes.
// One service per listener: it holds that listener's open streams and their bounds.

import { Readable } from "node:stream";

import type { QueueChanges } from "./changes.js";
import { QueueRequestError } from "./errors.js";

export const CHANGE_STREAM = {
  // open at once, `page` = all tabs on this Mac; each holds one of the few connections a browser opens to one address
  OPEN_MAX: { device: 2, page: 3, listener: 8 },
  HEARTBEAT_MS: 20_000,
  // its end sends the page through every check in front of the route again
  LIFE_MS: 15 * 60_000,
  // more than the heartbeats of a whole life → a full buffer holds a change mark
  BUFFER_BYTES: 1024,
} as const;

/** All that a stream ever carries. */
export const STREAM_MARK = { CHANGE: "data: changed\n\n", HEARTBEAT: ": heartbeat\n\n" } as const;

interface OpenStream {
  readonly holder: string;
  readonly release: () => void;
}

export class ChangeStreamService {
  readonly #open = new Map<Readable, OpenStream>();
  #isStopped = false;

  constructor(private readonly changes: Pick<QueueChanges, "subscribe">) {}

  /**
   * @param deviceId - the registered device the stream is for; null → the page on this Mac
   * @throws QueueRequestError 429 too_many_streams past a bound, the open ones untouched · 503 monitor_stopping
   */
  createStreamOrThrow(deviceId: bigint | null): Readable {
    const holder = deviceId === null ? "page" : `device:${deviceId}`;
    this.#assertRoom(holder, deviceId === null ? CHANGE_STREAM.OPEN_MAX.page : CHANGE_STREAM.OPEN_MAX.device);
    const stream = new Readable({ highWaterMark: CHANGE_STREAM.BUFFER_BYTES, read: () => undefined });
    const endListening = this.changes.subscribe(() => putMark(stream, STREAM_MARK.CHANGE));
    const heartbeat = setInterval(() => putMark(stream, STREAM_MARK.HEARTBEAT), CHANGE_STREAM.HEARTBEAT_MS);
    const life = setTimeout(() => this.#end(stream), CHANGE_STREAM.LIFE_MS);
    const release = (): void => {
      endListening();
      clearInterval(heartbeat);
      clearTimeout(life);
    };
    this.#open.set(stream, { holder, release });
    // the reply destroys the stream when its caller leaves
    stream.once("close", () => this.#release(stream));
    // the headers leave with the first bytes → the page knows at once that the stream is open
    putMark(stream, STREAM_MARK.HEARTBEAT);
    return stream;
  }

  /** Ends every stream and refuses new ones → a closing listener waits for none. */
  stop(): void {
    this.#isStopped = true;
    for (const stream of this.#open.keys()) this.#end(stream);
  }

  #assertRoom(holder: string, holderMax: number): void {
    if (this.#isStopped) throw new QueueRequestError(503, "monitor_stopping", "the monitor is stopping");
    const heldCount = [...this.#open.values()].filter((open) => open.holder === holder).length;
    if (heldCount >= holderMax || this.#open.size >= CHANGE_STREAM.OPEN_MAX.listener) {
      throw new QueueRequestError(429, "too_many_streams", "as many change streams are open as this listener keeps");
    }
  }

  #end(stream: Readable): void {
    this.#release(stream);
    stream.push(null);
  }

  #release(stream: Readable): void {
    this.#open.get(stream)?.release();
    this.#open.delete(stream);
  }
}

// a caller that reads nothing gets no further mark → what waits for it stays small, and one unread mark says as much as many
function putMark(stream: Readable, mark: string): void {
  if (stream.readableLength < CHANGE_STREAM.BUFFER_BYTES) stream.push(mark);
}
