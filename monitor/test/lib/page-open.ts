// Page open for the browser e2e files, instrumented: every open prints its duration and non-loopback request count at its load state;
// an open that fails — at load or in the caller's readiness wait — prints the requests still pending.
// Observes only — the waits, their bounds and the error stay the caller's and Playwright's.

import type { Page, Request } from "playwright";

import { isLoopbackHost } from "../../src/server/host-guard.js";

export interface PageOpenReading {
  durationMs: number;
  /** requests issued before the load event whose host is not loopback (CDN scripts, styles, fonts) */
  nonLoopbackCount: number;
}

type LoadState = NonNullable<Parameters<Page["goto"]>[1]>["waitUntil"];

export interface PageOpenOptions {
  /** the navigation bound; omitted → Playwright's default */
  timeoutMs?: number;
  /** the load state the navigation settles at; omitted → "load" */
  waitUntil?: LoadState;
  /** the caller's wait after load — requests stay tracked through it, so its failure prints those still pending */
  waitForReady?: () => Promise<unknown>;
}

interface RequestWatch {
  pending: Map<Request, number>;
  nonLoopbackCount: number;
  stop: () => void;
}

/**
 * page.goto(url) until its load state, measured, then the caller's readiness wait.
 * @throws the goto or readiness error unchanged
 */
export async function openPage(page: Page, url: string, options: PageOpenOptions = {}): Promise<PageOpenReading> {
  const requests = createRequestWatch(page);
  const startedAt = performance.now();
  let phase = "load";
  try {
    await page.goto(url, { waitUntil: options.waitUntil ?? "load", timeout: options.timeoutMs });
    const reading = { durationMs: Math.round(performance.now() - startedAt), nonLoopbackCount: requests.nonLoopbackCount };
    console.log(`[page-open] ${url} ${reading.durationMs}ms non-loopback=${reading.nonLoopbackCount}`);
    phase = "readiness";
    await options.waitForReady?.();
    return reading;
  } catch (error) {
    printPending(url, phase, startedAt, requests.pending);
    throw error;
  } finally {
    requests.stop();
  }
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

function printPending(url: string, phase: string, startedAt: number, pending: Map<Request, number>): void {
  const now = performance.now();
  console.error(`[page-open] ${phase} failed ${url} after ${Math.round(now - startedAt)}ms, ${pending.size} pending`);
  for (const [request, requestedAt] of pending) {
    const elapsedMs = Math.round(now - requestedAt);
    console.error(`[page-open] pending host=${new URL(request.url()).host} elapsed=${elapsedMs}ms ${request.url()}`);
  }
}
