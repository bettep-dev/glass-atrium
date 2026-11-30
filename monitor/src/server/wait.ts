/** Default wait bound on a store call, a listener close or an open → a stalled call counts as failed. */
const WAIT_TIMEOUT_MS = 5_000;

export interface WaitBound {
  /** tests pass a short one; WAIT_TIMEOUT_MS otherwise */
  readonly waitTimeoutMs?: number;
}

/** The wait bound passed → told apart from the work's own failure. */
export class WaitTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`no answer within ${timeoutMs} ms`);
    this.name = "WaitTimeoutError";
  }
}

/** @returns the work's value; rejects with WaitTimeoutError once the wait bound passes, the work left running */
export async function getWithin<T>(work: Promise<T>, bound: WaitBound): Promise<T> {
  const timeoutMs = bound.waitTimeoutMs ?? WAIT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new WaitTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
