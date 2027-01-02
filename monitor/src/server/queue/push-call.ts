// The one way out to a push service: a single POST to an address the sender has just checked.
// SECURITY: no redirect is followed, the reply's body is never read, and a failure leaves as the system's code alone → an
// error's own text may name the host or the address.

import type { ClientRequest, IncomingMessage } from "node:http";
import { type RequestOptions, request as openHttps } from "node:https";

import { errnoCode } from "../errno.js";
import { TEST_DB_SELECTED_ENV, assertTestDatabaseSelected } from "../test-db-guard.js";
import type { PushRequest } from "./push-message.js";

const CALL = { PORT: 443, LIMIT_MS: 5_000, RETRY_AFTER_MAX_S: 3_600 } as const;

/** `status` null → no reply came: `timeout`, or the system's code. `retryAfterMs`: the wait the service asked for, an hour at most. */
export type PushAnswer = { readonly status: number; readonly retryAfterMs: number } | { readonly status: null; readonly reason: string };

/** @param stop - ends the call at once, answered as no reply */
export type PushCall = (request: PushRequest, stop: AbortSignal) => Promise<PushAnswer>;

/** The real call; a test hands the sender a stand-in instead. */
export const callPushService: PushCall = async (request, stop) => {
  if (isTestProcess()) throw new Error("push_call_in_test_process");
  return postOnce(request, { open: openHttps, stop, limitMs: CALL.LIMIT_MS });
};

/** The marker reaches a program a test started too; without it the database guard's own refusal tells. */
function isTestProcess(): boolean {
  if (process.env[TEST_DB_SELECTED_ENV] === "1") return true;
  try {
    assertTestDatabaseSelected();
    return false;
  } catch {
    return true;
  }
}

export interface PushTransport {
  readonly open: (options: RequestOptions, onReply: (reply: IncomingMessage) => void) => ClientRequest;
  readonly stop: AbortSignal;
  /** covers everything from the connection to the reply's status */
  readonly limitMs: number;
}

export function postOnce(request: PushRequest, { open, stop, limitMs }: PushTransport): Promise<PushAnswer> {
  const limit = AbortSignal.timeout(limitMs);
  return new Promise((resolve) => {
    const outgoing = open({ ...getOptions(request), signal: AbortSignal.any([stop, limit]) }, (reply) => {
      resolve({ status: reply.statusCode ?? 0, retryAfterMs: getRetryAfterMs(reply.headers["retry-after"]) });
      reply.destroy();
    });
    outgoing.on("error", (error) => resolve({ status: null, reason: limit.aborted ? "timeout" : (errnoCode(error) ?? "unknown") }));
    outgoing.end(request.body);
  });
}

function getOptions({ address, headers }: PushRequest): RequestOptions {
  const { hostname, pathname, search } = new URL(address);
  // an agent of its own and the check stated → no environment variable puts a proxy in between or turns the certificate check off
  return { host: hostname, port: CALL.PORT, path: `${pathname}${search}`, method: "POST", headers, agent: false, rejectUnauthorized: true };
}

/** The seconds form alone; a date or anything else → 0, the sender's own pause holds then. */
function getRetryAfterMs(text: string | undefined): number {
  return /^\d{1,9}$/.test(text ?? "") ? Math.min(Number(text), CALL.RETRY_AFTER_MAX_S) * 1_000 : 0;
}
