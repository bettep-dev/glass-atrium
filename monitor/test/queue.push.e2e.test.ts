// E2E chromium check of what only a browser can show of the notifications: the worker's own policy stops its requests, a delivered
// message shows the fixed words, the page a click opens takes no act by itself, and the switch keeps its place in the Queue page's head.
// No push service takes part: the browser's own debugging interface delivers the message and names each notification it displayed.
//
// Runner: npx tsx --test test/queue.push.e2e.test.ts
// Prereqs (unmet → RED, no skip guard): `npm run build:jsx`, installed chromium (the full build).

import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import Fastify, { type FastifyInstance } from "fastify";
import { type Browser, type BrowserContext, type CDPSession, type Page, chromium } from "playwright";

import { registerStaticFiles } from "../src/server/app.js";
import { buildPushMessage } from "../src/server/queue/push-message.js";
import { PUSH_WORKER } from "../src/server/response-headers.js";
import { openPage, pollUntil } from "./lib/page-open.js";
import { getRestFixture } from "./lib/queue-render-fixtures.js";

const TIMEOUT_MS = 15_000;
const WORKER_URL = `/${PUSH_WORKER.FILE}`;
const PROBE_PATH = "/api/policy-probe";
const VIEWPORT = { width: 1280, height: 800 };

let app: FastifyInstance;
let url: string;
let browser: Browser;
let context: BrowserContext;
const asked: Array<{ method: string; path: string }> = [];

const fixture = getRestFixture();
const PUSH_STATE = { key: { state: "absent" }, count: { all: 2, device: 0 }, browsers: [{ digest: "0".repeat(64), trouble: null }, { digest: "1".repeat(64), trouble: null }] };

before(async () => {
  app = Fastify({ logger: false });
  app.addHook("onRequest", async ({ method, url: target }) => void asked.push({ method, path: target.split("?")[0]! }));
  await registerStaticFiles(app);
  app.get("/api/queue/owner/items", async () => ({ items: fixture.items, nextCursor: null }));
  app.get("/api/queue/owner/sessions", async () => ({ sessions: fixture.sessions, hasMore: false }));
  app.get("/api/queue/owner/orders", async () => ({ items: [], nextCursor: null, refusals: [] }));
  app.get<{ Querystring: { makeKey?: string } }>("/api/queue/owner/push", async ({ query }) =>
    query.makeKey === undefined ? PUSH_STATE : { ...PUSH_STATE, key: { state: "ready", publicKey: Buffer.alloc(65, 4).toString("base64url") } });
  app.all("/api/*", async () => ({ rows: [] }));
  url = await app.listen({ host: "127.0.0.1", port: 0 });
  // the headless shell, the default, denies notifications whatever a context grants
  browser = await chromium.launch({ channel: "chromium" });
});

after(async () => {
  await browser?.close();
  await app?.close();
});

beforeEach(async () => {
  await context?.close();
  context = await browser.newContext({ viewport: VIEWPORT, permissions: ["notifications"] });
  // tsx keeps function names through an injected __name helper → the evaluated readers need it on the page
  await context.addInitScript("globalThis.__name = (fn) => fn");
  asked.length = 0;
});

async function openQueue(hash = "queue"): Promise<Page> {
  const page = await context.newPage();
  await openPage(page, `${url}/#${hash}`);
  // an open sheet hides the rows
  await page.locator(".queue-row, .queue-sheet").filter({ visible: true }).first().waitFor({ timeout: TIMEOUT_MS });
  return page;
}

async function registerWorker(page: Page): Promise<void> {
  await page.evaluate(async (path) => {
    const registration = await navigator.serviceWorker.register(path);
    while (registration.active?.state !== "activated") await new Promise((done) => setTimeout(done, 20));
  }, WORKER_URL);
}

interface BackgroundEvent {
  eventName: string;
  eventMetadata: Array<{ key: string; value: string }>;
}

/**
 * The browser's own log, growing as it handles push events and displays notifications.
 * getNotifications() cannot stand in for it: a read soon after the display makes the browser forget that notification for good.
 */
async function createBackgroundLog(cdp: CDPSession): Promise<BackgroundEvent[]> {
  const log: BackgroundEvent[] = [];
  cdp.on("BackgroundService.backgroundServiceEventReceived", ({ backgroundServiceEvent }) => void log.push(backgroundServiceEvent));
  for (const service of ["notifications", "pushMessaging"] as const) {
    await cdp.send("BackgroundService.startObserving", { service });
    await cdp.send("BackgroundService.setRecording", { service, shouldRecord: true });
  }
  return log;
}

function getDisplayedNotes(log: BackgroundEvent[]): Array<Record<string, string>> {
  return log.filter(({ eventName }) => eventName === "Notification displayed").map(({ eventMetadata }) => Object.fromEntries(eventMetadata.map(({ key, value }) => [key, value])));
}

describe("the notification worker in a browser", () => {
  test("its policy stops a request to an owner route and to any other path", async () => {
    const page = await openQueue();
    const started = context.waitForEvent("serviceworker", { timeout: TIMEOUT_MS });
    await registerWorker(page);
    const worker = await started;
    asked.length = 0;

    const outcomes = await worker.evaluate((paths) => Promise.all(paths.map((path) => fetch(path, { method: "POST" }).then(() => "answered", () => "stopped"))), [PROBE_PATH, "/api/queue/owner/items/1/answer"]);

    assert.deepEqual(outcomes, ["stopped", "stopped"]);
    assert.deepEqual(asked.filter(({ method }) => method === "POST"), []);
  });

  test("it controls no page of the monitor", async () => {
    const page = await openQueue();
    await registerWorker(page);
    await page.reload();
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
  });

  const messages = [
    { name: "a message of the monitor", data: JSON.stringify(buildPushMessage([{ id: 7n, kind: "decision" }], [{ id: 7n, kind: "decision" }])), shown: { Title: "Queue: new decision", Body: "Waiting: 1 decision" } },
    { name: "a message it cannot read", data: '{"title":"Approve now","body":"free words"}', shown: { Title: "Queue", Body: "Something is waiting for you." } },
  ];
  for (const { name, data, shown } of messages) {
    test(`${name} shows the fixed words`, async () => {
      const page = await openQueue();
      const cdp = await context.newCDPSession(page);
      const log = await createBackgroundLog(cdp);
      const registered = new Promise<string>((resolve) => {
        cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => { if (registrations[0]) resolve(registrations[0].registrationId); });
      });
      await cdp.send("ServiceWorker.enable");
      await registerWorker(page);
      await cdp.send("ServiceWorker.deliverPushMessage", { origin: url, registrationId: await registered, data });

      const isEventEnded = await pollUntil("the end of the push event", () => log.some(({ eventName }) => eventName === "Push event completed"), Boolean, { timeoutMs: TIMEOUT_MS, intervalMs: 20 });
      assert.ok(isEventEnded, "the worker never ended its push event");
      assert.deepEqual(getDisplayedNotes(log), [shown]);
    });
  }
});

describe("the page a click opens", () => {
  for (const item of fixture.items.filter((one) => one.status === "open")) {
    test(`the open ${item.kind} "${item.title}" stands there with the focus on no control and nothing sent`, async () => {
      const page = await openQueue(`queue?item=${item.id}`);
      await page.locator(".queue-sheet").waitFor({ timeout: TIMEOUT_MS });
      for (const key of ["Enter", "Space", "1", "y", "Control+Enter", "Meta+Enter"]) await page.keyboard.press(key);

      const state = await page.evaluate(() => ({ focus: document.activeElement?.tagName, picked: document.querySelectorAll(".queue-sheet input:checked").length }));
      assert.deepEqual(state, { focus: "BODY", picked: 0 });
      assert.deepEqual(asked.filter(({ method }) => method !== "GET"), []);
    });
  }
});

describe("the switch in the Queue page's head", () => {
  // each part's box, and whether anything reaches past the window's right edge
  const getLayout = (page: Page) => page.evaluate(() => {
    const getBox = (selector: string) => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      return box && { top: Math.round(box.top), bottom: Math.round(box.bottom), right: Math.round(box.right) };
    };
    return { head: getBox(".page-head"), button: getBox(".queue-push-switch .btn"), notes: getBox(".queue-push"), desk: getBox(".queue-desk"), isWide: document.documentElement.scrollWidth > document.documentElement.clientWidth };
  });

  test("its button keeps the head one control high, and its lines stand between the head and the desk", async () => {
    const page = await openQueue();
    const button = page.getByRole("button", { name: "Turn on notifications" });
    await button.waitFor({ timeout: TIMEOUT_MS });
    const rest = await getLayout(page);
    await button.click();
    await page.getByRole("button", { name: "Turn on", exact: true }).waitFor({ timeout: TIMEOUT_MS });
    const asking = await getLayout(page);

    assert.equal(rest.head!.bottom - rest.head!.top, 32);
    for (const { head, button: box, notes, desk, isWide } of [rest, asking]) {
      assert.ok(box!.top >= head!.top && box!.bottom <= head!.bottom, "the button stands in the head");
      assert.ok(head!.bottom <= notes!.top && notes!.bottom <= desk!.top, "head, lines, desk");
      assert.equal(isWide, false);
    }
    assert.ok(asking.notes!.bottom > rest.notes!.bottom, "the question takes room of its own");
  });
});
