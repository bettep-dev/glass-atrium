// Page open for the browser e2e files, instrumented: every open prints its duration and non-loopback request count at its load state;
// any Playwright call that times out prints the requests still pending on each page opened here and not yet closed.
// A test's own Node-side wait (a deadline loop that ends in an assertion) prints the same lines through pollUntil or printPendingRequests.
// Observes only — the waits, their bounds and the error stay the caller's and Playwright's.

import type { Page, Request } from "playwright";

import { isLoopbackHost } from "../../src/server/host-guard.js";

export interface PageOpenReading {
  durationMs: number;
  /** requests issued before the load event whose host is not loopback (none for the shell itself; a suite's own stand-in origin counts here) */
  nonLoopbackCount: number;
}

type LoadState = NonNullable<Parameters<Page["goto"]>[1]>["waitUntil"];

export interface PageOpenOptions {
  /** the navigation bound; omitted → Playwright's default */
  timeoutMs?: number;
  /** the load state the navigation settles at; omitted → "load" */
  waitUntil?: LoadState;
}

/** Playwright's client instrumentation — the hook its own test runner reads; each API call's end arrives here before its caller sees it */
interface ClientInstrumentation {
  addListener(listener: { onApiCallEnd: (call: ApiCall) => void }): void;
}

interface ApiCall {
  apiName: string;
  error?: Error;
}

interface RequestWatch {
  pending: Map<Request, number>;
  nonLoopbackCount: number;
  stop: () => void;
}

const watches = new Map<Page, RequestWatch>();
const instrumentations = new WeakSet<ClientInstrumentation>();

/**
 * page.goto(url) until its load state, measured.
 * @throws the goto error unchanged
 */
export async function openPage(page: Page, url: string, options: PageOpenOptions = {}): Promise<PageOpenReading> {
  const requests = getRequestWatch(page);
  const countAtStart = requests.nonLoopbackCount;
  const startedAt = performance.now();
  await page.goto(url, { waitUntil: options.waitUntil ?? "load", timeout: options.timeoutMs });
  const reading = { durationMs: Math.round(performance.now() - startedAt), nonLoopbackCount: requests.nonLoopbackCount - countAtStart };
  console.log(`[page-open] ${url} ${reading.durationMs}ms non-loopback=${reading.nonLoopbackCount}`);
  return reading;
}

export interface PollOptions {
  /** the wait's bound, measured from the call */
  timeoutMs: number;
  /** the pause between two reads */
  intervalMs: number;
}

/**
 * Reads until `isDone` accepts a value or `timeoutMs` has passed. On expiry it prints the requests still pending on each page
 * opened here, under `label`, the same lines a Playwright timeout prints, and returns the last value read.
 * The verdict stays the caller's: the caller asserts on the returned value, so the wait's outcome is unchanged.
 */
export async function pollUntil<T>(label: string, read: () => T | Promise<T>, isDone: (value: T) => boolean, options: PollOptions): Promise<T> {
  const deadline = performance.now() + options.timeoutMs;
  for (;;) {
    const value = await read();
    if (isDone(value)) return value;
    if (performance.now() >= deadline) {
      printPendingRequests(label);
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
  }
}

/** Prints, under `label`, the requests still pending on each page opened here and not yet closed — for a wait that expired outside Playwright. */
export function printPendingRequests(label: string): void {
  for (const [page, watch] of watches) printPending(label, page.url(), watch.pending);
}

// one watch per page for its life → a later wait sees requests issued at open; reopening reuses it, close detaches it
function getRequestWatch(page: Page): RequestWatch {
  const existing = watches.get(page);
  if (existing) return existing;
  addTimeoutListener(page);
  const watch = createRequestWatch(page);
  watches.set(page, watch);
  page.once("close", () => {
    watch.stop();
    watches.delete(page);
  });
  return watch;
}

// one listener per Playwright connection, for the process — not per page or test
function addTimeoutListener(page: Page): void {
  // not in Playwright's public types → read through the narrow shape above; absent → the instrument's own test goes red
  const instrumentation = (page as unknown as { _instrumentation?: ClientInstrumentation })._instrumentation;
  if (!instrumentation || instrumentations.has(instrumentation)) return;
  instrumentations.add(instrumentation);
  instrumentation.addListener({ onApiCallEnd: printPendingOnTimeout });
}

// timeouts only → a call that fails by design in a passing run (a route answered after its page closed) prints nothing
function printPendingOnTimeout({ apiName, error }: ApiCall): void {
  if (error?.name !== "TimeoutError") return;
  printPendingRequests(apiName);
}

function createRequestWatch(page: Page): RequestWatch {
  const onRequest = (request: Request): void => {
    watch.pending.set(request, performance.now());
    if (isLeavingLoopback(request.url())) watch.nonLoopbackCount += 1;
  };
  const onSettled = (request: Request): void => void watch.pending.delete(request);
  const watch: RequestWatch = {
    pending: new Map(),
    nonLoopbackCount: 0,
    stop: () => void page.off("request", onRequest).off("requestfinished", onSettled).off("requestfailed", onSettled),
  };
  page.on("request", onRequest).on("requestfinished", onSettled).on("requestfailed", onSettled);
  return watch;
}

// data:, blob: and about: URLs carry no hostname → never counted
function isLeavingLoopback(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname !== "" && !isLoopbackHost(hostname);
}

function printPending(apiName: string, url: string, pending: Map<Request, number>): void {
  const now = performance.now();
  console.error(`[page-open] ${apiName} timed out · ${url} · ${pending.size} pending`);
  for (const [request, requestedAt] of pending) {
    const elapsedMs = Math.round(now - requestedAt);
    console.error(`[page-open] pending host=${new URL(request.url()).host} elapsed=${elapsedMs}ms ${request.url()}`);
  }
}
