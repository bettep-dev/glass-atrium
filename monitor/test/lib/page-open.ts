// Page open for the browser e2e files, instrumented: every open prints its duration and non-loopback request count;
// a timed-out open prints the requests still pending. Observes only — the wait, its bound and the error stay Playwright's.

import type { Page, Request } from "playwright";
import { errors } from "playwright";

import { isLoopbackHost } from "../../src/server/host-guard.js";

export interface PageOpenReading {
  durationMs: number;
  /** requests issued during the open whose host is not loopback (CDN scripts, styles, fonts) */
  nonLoopbackCount: number;
}

/**
 * page.goto(url) until the load event, measured.
 * @param timeoutMs - the navigation bound; omitted → Playwright's default
 * @throws the goto error unchanged; a TimeoutError is preceded by one stderr line per pending request
 */
export async function openPage(page: Page, url: string, timeoutMs?: number): Promise<PageOpenReading> {
  const pending = new Map<Request, number>();
  let nonLoopbackCount = 0;
  const onRequest = (request: Request): void => {
    pending.set(request, performance.now());
    if (isLeavingLoopback(request.url())) nonLoopbackCount += 1;
  };
  const onSettled = (request: Request): void => void pending.delete(request);
  page.on("request", onRequest).on("requestfinished", onSettled).on("requestfailed", onSettled);
  const startedAt = performance.now();
  try {
    await page.goto(url, timeoutMs === undefined ? { waitUntil: "load" } : { waitUntil: "load", timeout: timeoutMs });
  } catch (error) {
    if (error instanceof errors.TimeoutError) printPending(url, startedAt, pending);
    throw error;
  } finally {
    page.off("request", onRequest).off("requestfinished", onSettled).off("requestfailed", onSettled);
  }
  const reading = { durationMs: Math.round(performance.now() - startedAt), nonLoopbackCount };
  console.log(`[page-open] ${url} ${reading.durationMs}ms non-loopback=${reading.nonLoopbackCount}`);
  return reading;
}

// data:, blob: and about: URLs carry no hostname → never counted
function isLeavingLoopback(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname !== "" && !isLoopbackHost(hostname);
}

function printPending(url: string, startedAt: number, pending: Map<Request, number>): void {
  const now = performance.now();
  console.error(`[page-open] timeout ${url} after ${Math.round(now - startedAt)}ms, ${pending.size} pending`);
  for (const [request, requestedAt] of pending) {
    const elapsedMs = Math.round(now - requestedAt);
    console.error(`[page-open] pending host=${new URL(request.url()).host} elapsed=${elapsedMs}ms ${request.url()}`);
  }
}
