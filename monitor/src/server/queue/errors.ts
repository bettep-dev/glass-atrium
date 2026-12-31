// Queue failures the route layer maps onto an HTTP status itself; any other error is treated as a DB failure.

import { errnoCode } from "../errno.js";

export type QueueRequestStatus = 400 | 403 | 404 | 409 | 415 | 422 | 429 | 503;

export class QueueRequestError extends Error {
  constructor(
    readonly statusCode: QueueRequestStatus,
    readonly code: string,
    message: string,
    /** Stored facts the refusal body carries beside `error` and `reason`; never caller text. */
    readonly facts: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = "QueueRequestError";
  }
}

/** Host-side read failure (process table, filesystem) → 500, so an outage page never points at Postgres. */
export class QueueEnvironmentError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = "QueueEnvironmentError";
  }
}

/** The push key file could not be made; the file system's code alone, because its message names the path. */
export class PushKeyError extends Error {
  constructor(cause: unknown) {
    super(`push key file not made: ${errnoCode(cause) ?? "without a code"}`);
    this.name = "PushKeyError";
  }
}
