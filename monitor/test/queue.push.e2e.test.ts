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
import { getAddressDigest } from "../src/server/queue/push-subscriptions.js";
import { PUSH_WORKER } from "../src/server/response-headers.js";
import { openPage, pollUntil } from "./lib/page-open.js";
import { buildPushAddress } from "./lib/push-fixtures.js";
import { getDoneFixture, getRestFixture } from "./lib/queue-render-fixtures.js";
import { createStandInTls } from "./lib/remote-tls.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const TIMEOUT_MS = 15_000;
const WORKER_URL = `/${PUSH_WORKER.FILE}`;
const PROBE_PATH = "/api/policy-probe";
const VIEWPORT = { width: 1280, height: 800 };

const TLS_PREFIX = "remote-tls-";

let app: FastifyInstance;
let url: string;
// the page as a registered device has it: under https, with that listener's own routes
let deviceApp: FastifyInstance;
let deviceUrl: string;
let tlsDir: string;
let browser: Browser;
let context: BrowserContext;
const asked: Array<{ method: string; path: string }> = [];

const fixture = getRestFixture();
const PUSH_STATE = { key: { state: "absent" }, count: { all: 2, device: 0 }, browsers: [{ digest: "0".repeat(64), trouble: null }, { digest: "1".repeat(64), trouble: null }] };

const READY_KEY = { state: "ready", publicKey: Buffer.alloc(65, 4).toString("base64url") };
const DEVICE_ADDRESS = buildPushAddress(1);
const DEVICE_OFF = { remoteAccess: "on", key: { state: "absent" }, subscription: null };
const buildDeviceOn = (trouble: string | null = null) => ({ remoteAccess: "on", key: READY_KEY, subscription: { digest: getAddressDigest(DEVICE_ADDRESS), trouble } });
interface DeviceState {
  remoteAccess: string;
  key: { state: string; publicKey?: string };
  subscription: { digest: string; trouble: string | null } | null;
}
let deviceState: DeviceState = DEVICE_OFF;
let macState: Omit<typeof PUSH_STATE, "key"> & Pick<DeviceState, "key"> = PUSH_STATE;
const [doneItem] = getDoneFixture().done!;

/** The page's files and its reads; the notification routes are the listener's own. */
async function registerPage(target: FastifyInstance): Promise<void> {
  target.addHook("onRequest", async ({ method, url: path }) => void asked.push({ method, path: path.split("?")[0]! }));
  await registerStaticFiles(target);
  target.get("/api/queue/owner/items", async () => ({ items: fixture.items, nextCursor: null }));
  target.get("/api/queue/owner/sessions", async () => ({ sessions: fixture.sessions, hasMore: false }));
  target.get<{ Querystring: { kind?: string } }>("/api/queue/owner/orders", async ({ query }) => ({ items: query.kind === "item" ? [doneItem] : [], nextCursor: null, refusals: [] }));
  target.all("/api/*", async () => ({ rows: [] }));
}

before(async () => {
  app = Fastify({ logger: false });
  await registerPage(app);
  app.get<{ Querystring: { makeKey?: string } }>("/api/queue/owner/push", async ({ query }) => {
    if (query.makeKey !== undefined) macState = { ...macState, key: READY_KEY };
    return macState;
  });
  url = await app.listen({ host: "127.0.0.1", port: 0 });

  const tls = await createStandInTls();
  tlsDir = tls.dir;
  // Fastify types an instance by its server → nothing here reads the server, and the page's files register alike on both
  deviceApp = Fastify({ logger: false, https: { key: tls.key, cert: tls.cert } }) as unknown as FastifyInstance;
  await registerPage(deviceApp);
  deviceApp.get("/api/remote/session", async () => ({ csrf: "c3Jm", device: { id: "3", label: "Galaxy S26" } }));
  deviceApp.get("/api/remote/push", async () => deviceState);
  deviceApp.post("/api/remote/push/subscribe", async () => {
    deviceState = { ...deviceState, key: READY_KEY };
    return { ok: true, publicKey: READY_KEY.publicKey };
  });
  deviceUrl = await deviceApp.listen({ host: "127.0.0.1", port: 0 });
  // the headless shell, the default, denies notifications whatever a context grants · no browser registers a worker behind a certificate it does not trust
  browser = await chromium.launch({ channel: "chromium", args: ["--ignore-certificate-errors"] });
});

after(async () => {
  await browser?.close();
  await app?.close();
  await deviceApp?.close();
  if (tlsDir !== undefined) deleteTempDirectory(tlsDir, TLS_PREFIX);
});

beforeEach(async () => {
  await context?.close();
  context = await browser.newContext({ viewport: VIEWPORT, permissions: ["notifications"] });
  // tsx keeps function names through an injected __name helper → the evaluated readers need it on the page
  await context.addInitScript("globalThis.__name = (fn) => fn");
  macState = PUSH_STATE;
  deviceState = DEVICE_OFF;
  asked.length = 0;
});

async function openQueue(hash = "queue", origin = url): Promise<Page> {
  const page = await context.newPage();
  await openPage(page, `${origin}/#${hash}`);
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
  const pages = [
    { name: "this computer", getOrigin: () => url, line: "" },
    { name: "a registered device", getOrigin: () => deviceUrl, line: "\nOpens only on the Mac's Wi-Fi." },
  ];
  for (const { name, data, shown, page: { name: place, getOrigin, line } } of messages.flatMap((message) => pages.map((page) => ({ ...message, page })))) {
    test(`${name} shows the fixed words on ${place}`, async () => {
      const page = await openQueue("queue", getOrigin());
      const cdp = await context.newCDPSession(page);
      const log = await createBackgroundLog(cdp);
      const registered = new Promise<string>((resolve) => {
        cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => { if (registrations[0]) resolve(registrations[0].registrationId); });
      });
      await cdp.send("ServiceWorker.enable");
      await registerWorker(page);
      await cdp.send("ServiceWorker.deliverPushMessage", { origin: getOrigin(), registrationId: await registered, data });

      const isEventEnded = await pollUntil("the end of the push event", () => log.some(({ eventName }) => eventName === "Push event completed"), Boolean, { timeoutMs: TIMEOUT_MS, intervalMs: 20 });
      assert.ok(isEventEnded, "the worker never ended its push event");
      assert.deepEqual(getDisplayedNotes(log), [{ ...shown, Body: `${shown.Body}${line}` }]);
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

describe("a registered phone's Queue page, at the phone's width", () => {
  const PHONE = { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true };
  const USER_AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Mobile Safari/537.36";
  // a control as large to the finger as the page's others there (base.css → a phone's targets)
  const TARGET_PX = 44;

  interface Phone {
    brand?: string;
    userAgent?: string;
    /** the browser holds the subscription the device's state names */
    isSubscribed?: boolean;
    permission?: string;
  }
  // no push service takes part → what the browser holds, and its brand, are set before the page's scripts run
  async function openPhone({ brand = "Google Chrome", userAgent = USER_AGENT, isSubscribed = false, permission }: Phone = {}, hash = "queue"): Promise<Page> {
    await context.close();
    context = await browser.newContext({ ...PHONE, userAgent, permissions: ["notifications"] });
    await context.addInitScript("globalThis.__name = (fn) => fn");
    await context.addInitScript(({ shownBrand, address, shownPermission }) => {
      Object.defineProperty(Navigator.prototype, "userAgentData", { get: () => ({ brands: [{ brand: shownBrand, version: "149" }] }) });
      if (shownPermission !== null) Object.defineProperty(Notification, "permission", { get: () => shownPermission });
      if (address !== null) ServiceWorkerContainer.prototype.getRegistration = async () => ({ pushManager: { getSubscription: async () => ({ endpoint: address }) } }) as unknown as ServiceWorkerRegistration;
    }, { shownBrand: brand, address: isSubscribed ? DEVICE_ADDRESS : null, shownPermission: permission ?? null });
    return openQueue(hash, deviceUrl);
  }

  /** The switch's lines and buttons that draw a box, and what the phone's width does to them. */
  const getFacts = (page: Page) => page.evaluate(() => {
    const parts = [".queue-push-switch", ".queue-push"].map((selector) => document.querySelector(selector)).filter((part) => part !== null);
    const getShown = (selector: string) => parts.flatMap((part) => Array.from(part.querySelectorAll<HTMLElement>(selector))).filter((node) => node.getClientRects().length > 0);
    const getBox = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const buttons = getShown("button");
    const width = document.documentElement.clientWidth;
    const [head, notes, desk] = [getBox(".page-head")!, getBox(".queue-push"), getBox(".queue-desk")!];
    return {
      // without the mark before a toned line
      lines: getShown("p").map((node) => (node.textContent ?? "").replace(/^[^\p{L}]+/u, "")),
      buttons: buttons.map((button) => button.textContent),
      smallest: Math.min(...buttons.map((button) => Math.min(button.getBoundingClientRect().width, button.getBoundingClientRect().height))),
      isInside: [...buttons, ...getShown("p")].every((node) => node.getBoundingClientRect().left >= 0 && node.getBoundingClientRect().right <= width),
      isWide: document.documentElement.scrollWidth > width,
      isInOrder: head.bottom <= (notes?.top ?? desk.top) && (notes?.bottom ?? head.bottom) <= desk.top,
    };
  });

  const P33 = "No notification? Allow Chrome in the phone's notification settings and check that Do Not Disturb is off.";
  const ON = "Notifications on";
  const states: Array<{ name: string; state?: DeviceState; phone?: Phone; /** the button tapped first */ tapped?: string; lines: string[]; buttons: string[] }> = [
    { name: "off, with no key yet", lines: ["Turning them on here makes a new key. Any other browser that had notifications must turn them on again."], buttons: ["Turn on notifications"] },
    { name: "off", state: { ...DEVICE_OFF, key: READY_KEY }, lines: [], buttons: ["Turn on notifications"] },
    { name: "on, with remote access not known to be on", state: { ...buildDeviceOn(), remoteAccess: "unknown" }, phone: { isSubscribed: true }, lines: [ON, "None is sent until remote access is turned on again on the Mac."], buttons: ["Turn off"] },
    { name: "off, with remote access not known to be on", state: { ...DEVICE_OFF, remoteAccess: "unknown" }, lines: ["Notifications need remote access. Turn it on again on the Mac."], buttons: [] },
    { name: "on", state: buildDeviceOn(), phone: { isSubscribed: true }, lines: [], buttons: [ON, "Turn off"] },
    { name: "on, its words tapped", state: buildDeviceOn(), phone: { isSubscribed: true }, tapped: ON, lines: [P33], buttons: [ON, "Turn off", "Send it again"] },
    { name: "on, the last one not sent", state: buildDeviceOn("retrying"), phone: { isSubscribed: true }, lines: ["The last notification was not sent. The monitor keeps trying."], buttons: [ON, "Turn off"] },
    { name: "stopped", state: buildDeviceOn("stopped"), phone: { isSubscribed: true }, lines: ["Notifications stopped in this browser. Turn them on again."], buttons: ["Turn on notifications"] },
    { name: "blocked", phone: { permission: "denied" }, lines: ["Notifications are blocked for this page. Allow them in the browser's site settings."], buttons: [] },
    { name: "a key file that cannot be used", state: { ...DEVICE_OFF, key: { state: "refused" } }, lines: ["Notifications stopped: their key file cannot be used. Run glass-atrium doctor in a terminal on the Mac."], buttons: [] },
    { name: "another browser", phone: { brand: "Samsung Internet" }, lines: ["Notifications do not work in this browser. Use Chrome on this phone and register it with a new code from the Mac."], buttons: [] },
    { name: "a device of another kind", phone: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", brand: "" }, lines: ["Notifications do not work on this device yet."], buttons: [] },
  ];
  for (const { name, state = DEVICE_OFF, phone, tapped, lines, buttons } of states) {
    test(`${name}: its own lines and buttons, each inside the screen, each button large enough for a finger`, async () => {
      deviceState = state;
      const page = await openPhone(phone);
      await page.locator(".queue-push-switch").waitFor({ timeout: TIMEOUT_MS });
      if (tapped !== undefined) await page.getByRole("button", { name: tapped }).tap({ timeout: TIMEOUT_MS });
      const facts = await getFacts(page);

      assert.deepEqual({ lines: facts.lines, buttons: facts.buttons }, { lines, buttons });
      assert.deepEqual([facts.isInside, facts.isWide, facts.isInOrder], [true, false, true]);
      assert.ok(facts.smallest >= TARGET_PX, `smallest ${facts.smallest}`);
    });
  }

  test("on, the keyboard reaches the state's words, which Enter opens, and the button that turns them off", async () => {
    deviceState = buildDeviceOn();
    const page = await openPhone({ isSubscribed: true });
    await page.getByRole("button", { name: "Turn off", exact: true }).waitFor({ timeout: TIMEOUT_MS });
    await page.getByRole("button", { name: "Open the menu" }).focus();
    const reached: Array<string | null | undefined> = [];
    for (const key of ["Tab", "Enter", "Tab"]) {
      await page.keyboard.press(key);
      reached.push(await page.evaluate(() => document.activeElement?.textContent));
    }
    assert.deepEqual([reached, await page.getByText(P33).isVisible()], [[ON, ON, "Turn off"], true]);
  });

  test("the question stands under the head with its two buttons, above the list", async () => {
    const page = await openPhone();
    await page.getByRole("button", { name: "Turn on notifications" }).tap();
    await page.getByRole("button", { name: "Turn on", exact: true }).waitFor({ timeout: TIMEOUT_MS });
    const facts = await getFacts(page);

    assert.deepEqual([facts.lines.length, facts.buttons], [1, ["Turn on notifications", "Turn on", "Cancel"]]);
    assert.match(facts.lines[0]!, /It arrives on any network, but the Queue opens only on the Mac's Wi-Fi\.$/);
    assert.deepEqual([facts.isInside, facts.isWide, facts.isInOrder, facts.smallest >= TARGET_PX], [true, false, true, true]);
  });

  const CLOSED = "This item is already closed.";
  const openItem = fixture.items.find((item) => item.status === "open")!;
  const landings = [
    { name: "an open item in the list opens", id: openItem.id, title: openItem.title, isClosed: false },
    { name: "a closed one among the Done rows opens and is said to be closed", id: doneItem!.id, title: doneItem!.title, isClosed: true },
    { name: "one in neither leaves the list alone", id: 424_242, title: null, isClosed: false },
  ];
  for (const { name, id, title, isClosed } of landings) {
    test(`a tap on a notification: ${name}, and no single item is asked for`, async () => {
      const page = await openPhone({}, `queue?item=${id}`);
      if (title === null) await page.locator(".queue-row").first().waitFor({ timeout: TIMEOUT_MS });
      else await page.locator(".queue-sheet").getByText(title).first().waitFor({ timeout: TIMEOUT_MS });
      if (isClosed) await page.getByText(CLOSED).filter({ visible: true }).waitFor({ timeout: TIMEOUT_MS });

      const state = await page.evaluate(() => ({ focus: document.activeElement?.tagName, sheets: document.querySelectorAll(".queue-sheet").length }));
      assert.deepEqual(state, { focus: "BODY", sheets: title === null ? 0 : 1 });
      assert.equal(await page.getByText(CLOSED).count(), isClosed ? 1 : 0);
      assert.deepEqual(asked.filter(({ method, path }) => method !== "GET" || path.startsWith("/api/queue/owner/items/")), []);
    });
  }
});
