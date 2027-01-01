// The notification switch in the Queue page's head, on this computer and on a registered device: real React + react-dom on a jsdom document over
// the shipped client files, with a browser's push interface and the monitor's answers stood in for. Every text is compared with the approved wording.
//
// Runner: npx tsx --test test/queue.push-switch.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";

import { getAddressDigest } from "../src/server/queue/push-subscriptions.js";
import { pushStateQuerySchema, pushSubscribeBodySchema, pushUnsubscribeBodySchema, remotePushSubscribeBodySchema } from "../src/server/queue/schemas.js";
import { MAC_PAGE_HEADER } from "../src/server/remote/admin-routes.js";
import { REMOTE_PUSH_PATH } from "../src/server/remote/push-routes.js";
import type { AccessState } from "../src/server/remote/start.js";
import { PUSH_WORKER } from "../src/server/response-headers.js";
import { PUSH_PATH } from "../src/server/routes/queue-push.js";
import { buildPushInput } from "./lib/push-fixtures.js";
import { EMPTY_LINE } from "./lib/queue-render-fixtures.js";
import { loadScreenModule } from "./lib/render-screen.js";

const TEXT = {
  P1: "Turn on notifications",
  P2: "A notification shows the kind and number of waiting items, never their text, and may appear on a locked screen. It goes encrypted through Google's push service. Google sees when one is sent, to which browser and from which internet address, not what it says. Chrome must be running to show it.",
  P43: "macOS must allow notifications from Chrome as well. If nothing appears, allow Chrome in the macOS notification settings and check that no Focus is on.",
  P4: "Notifications on",
  P5: "Notifications are blocked for this page. Allow them in the browser's site settings.",
  P7: "Notifications are not on. Try again in a minute.",
  P8: "Notifications stopped in this browser. Turn them on again.",
  P9: "The last notification was not sent. The monitor keeps trying.",
  P18: "Notifications are on in 2 browsers.",
  P19: "No notification? Allow Chrome in the macOS notification settings and check that no Focus is on.",
  P20: "To turn on notifications, open this page at http://127.0.0.1:16145.",
  P21: "Not turned on: notifications are already on in 10 browsers. Turn them off in all, then try again.",
  P22: "Notifications stopped: their key file cannot be used. Run glass-atrium doctor in a terminal.",
  P24: "A notification shows the kind and number of waiting items, never their text, and may appear on a locked screen. It goes encrypted through Google's push service. Google sees when one is sent, to which browser and from which internet address, not what it says. It arrives on any network, but the Queue opens only on the Mac's Wi-Fi.",
  P27: "Notifications stopped: their key file cannot be used. Run glass-atrium doctor in a terminal on the Mac.",
  P28: "Notifications do not work in this browser. Use Chrome on this computer.",
  P29: "Notifications do not work in this browser. Use Chrome on this phone and register it with a new code from the Mac.",
  P32: "Notifications do not work on this device yet.",
  P33: "No notification? Allow Chrome in the phone's notification settings and check that Do Not Disturb is off.",
  P35_ONE: "Notifications are on in 2 browsers, one of them on a registered device.",
  P35_SEVERAL: "Notifications are on in 4 browsers, 2 of them on registered devices.",
  P42: "Notifications are still on. Try again in a minute.",
  NOT_SENT: "The test was not sent. Try again in a minute.",
  NEW_KEY: "Turning them on here makes a new key. Any other browser that had notifications must turn them on again.",
  PAUSED: "None is sent until remote access is turned on again on the Mac.",
  WITHHELD: "Notifications need remote access. Turn it on again on the Mac.",
} as const;
type TextId = keyof typeof TEXT;

type PageWindow = Window & typeof globalThis;
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}
interface DomInstance {
  window: PageWindow;
  reconfigure: (settings: { url: string }) => void;
}
interface Answer {
  status: number;
  body: unknown;
}

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => DomInstance };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const MAC_PAGE = "http://127.0.0.1:16145/#queue";
const DEVICE_PAGE = "https://owner-mac.local:16146/#queue";
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: MAC_PAGE });
const { window } = dom;
const { document } = window;
window.Element.prototype.scrollIntoView = () => undefined;
const host = globalThis as Record<string, unknown>;
Object.assign(host, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require("react-dom/client") as { createRoot: (container: unknown) => Root };

const CHECK_MS = 15_000;
const REST_MS = 60_000;
const PUBLIC_KEY = Buffer.alloc(65, 4).toString("base64url");
const OLD_PUBLIC_KEY = Buffer.alloc(65, 5).toString("base64url");

/** What a browser says of itself: its user agent, and its brands where its engine names them. */
interface Agent {
  userAgent: string;
  brands: string[] | null;
}
const buildEngineAgent = (system: string, rest: string, ...brands: string[]): Agent => ({ userAgent: `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${rest}`, brands: ["Chromium", ...brands] });
const ANDROID = "Linux; Android 10; K";
const AGENT = {
  ANDROID_CHROME: buildEngineAgent(ANDROID, "Chrome/149.0.0.0 Mobile Safari/537.36", "Google Chrome"),
  ANDROID_SAMSUNG: buildEngineAgent(ANDROID, "SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36", "Samsung Internet"),
  ANDROID_EDGE: buildEngineAgent(ANDROID, "Chrome/149.0.0.0 Mobile Safari/537.36 EdgA/149.0.0.0", "Microsoft Edge"),
  ANDROID_FIREFOX: { userAgent: "Mozilla/5.0 (Android 16; Mobile; rv:147.0) Gecko/147.0 Firefox/147.0", brands: null },
  IPHONE: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", brands: null },
  WINDOWS_CHROME: buildEngineAgent("Windows NT 10.0; Win64; x64", "Chrome/149.0.0.0 Safari/537.36", "Google Chrome"),
} satisfies Record<string, Agent>;

/** One browser: its permission, its worker and its push subscription, each step written to `steps` in the order it happens. */
class FakeBrowser {
  agent: Agent = AGENT.ANDROID_CHROME;
  steps: string[] = [];
  permission = "default";
  /** what the owner answers to the browser's question */
  reply = "granted";
  isRegistered = false;
  subscription: { seed: number; publicKey: string } | null = null;
  nextSeed = 1;
  isSubscribeBroken = false;

  readonly Notification = Object.defineProperty(
    { requestPermission: async () => { this.steps.push("ask"); return (this.permission = this.reply); } },
    "permission",
    { get: () => this.permission },
  );

  readonly serviceWorker = {
    register: async (url: string) => {
      this.steps.push(`register ${url}`);
      this.isRegistered = true;
      return this.registration;
    },
    getRegistration: async () => (this.isRegistered ? this.registration : undefined),
  };

  readonly registration = {
    active: {},
    unregister: async () => {
      this.steps.push("unregister");
      this.isRegistered = false;
      this.subscription = null;
      return true;
    },
    pushManager: {
      getSubscription: async () => (this.subscription === null ? null : this.#getOwnSubscription(this.subscription)),
      subscribe: async ({ userVisibleOnly, applicationServerKey }: { userVisibleOnly: boolean; applicationServerKey: string }) => {
        this.steps.push("subscribe");
        assert.equal(userVisibleOnly, true);
        if (this.isSubscribeBroken) throw new Error("Registration failed - push service error");
        // a browser refuses a second key while a subscription of another one stands
        if (this.subscription !== null && this.subscription.publicKey !== applicationServerKey) throw new Error("InvalidStateError");
        this.subscription ??= { seed: this.nextSeed++, publicKey: applicationServerKey };
        return this.#getOwnSubscription(this.subscription);
      },
    },
  };

  #getOwnSubscription({ seed, publicKey }: { seed: number; publicKey: string }) {
    const { address, keys } = buildPushInput(seed);
    return {
      endpoint: address,
      options: { applicationServerKey: Uint8Array.from(Buffer.from(publicKey, "base64url")).buffer },
      toJSON: () => ({ endpoint: address, expirationTime: null, keys }),
      unsubscribe: async () => {
        this.steps.push("unsubscribe");
        this.subscription = null;
        return true;
      },
    };
  }

  /** On already, with the monitor's row for it. */
  static subscribed(publicKey = PUBLIC_KEY): FakeBrowser {
    return Object.assign(new FakeBrowser(), { permission: "granted", isRegistered: true, subscription: { seed: 1, publicKey }, nextSeed: 2 });
  }
}

/** The monitor's side: its key, its rows and what it refuses. */
class FakeMonitor {
  keyState = "absent";
  rows: Array<{ address: string; trouble: string | null }> = [];
  deviceCount = 0;
  /** answers a switch instead of the store */
  refusal: Answer | null = null;
  isDown = false;
  /** the answer to a press waits for it */
  hold: Promise<void> | null = null;
  posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  reads: string[] = [];

  read(url: URL): Answer {
    this.reads.push(url.search);
    if (this.isDown) return { status: 503, body: { error: "database_unavailable" } };
    const { makeKey } = pushStateQuerySchema.parse(Object.fromEntries(url.searchParams));
    if (makeKey !== undefined && this.keyState === "absent") this.keyState = "ready";
    return {
      status: 200,
      body: {
        key: this.keyState === "ready" ? { state: "ready", publicKey: PUBLIC_KEY } : { state: this.keyState },
        count: { all: this.rows.length + this.deviceCount, device: this.deviceCount },
        browsers: this.rows.map(({ address, trouble }) => ({ digest: getAddressDigest(address), trouble })),
      },
    };
  }

  post(path: string, body: Record<string, unknown>): Answer {
    this.posts.push({ path, body });
    if (this.refusal !== null) return this.refusal;
    if (path === PUSH_PATH.SUBSCRIBE) {
      const { address } = pushSubscribeBodySchema.parse(body);
      this.rows = [...this.rows.filter((row) => row.address !== address), { address, trouble: null }];
      return { status: 200, body: { ok: true } };
    }
    const parsed = pushUnsubscribeBodySchema.parse(body);
    const kept = "all" in parsed ? [] : this.rows.filter((row) => row.address !== parsed.address);
    const isKnown = "all" in parsed || kept.length < this.rows.length;
    this.rows = kept;
    return isKnown ? { status: 200, body: { ok: true } } : { status: 404, body: { error: "not_subscribed" } };
  }

  /** what a registered device reads of itself; `rows` holds its one subscription there */
  remoteAccess: AccessState = "on";
  /** what a refused switch of a device finds changed → the page's earlier read is out of date by then */
  found: Partial<Pick<FakeMonitor, "keyState" | "remoteAccess" | "rows">> = {};

  readDevice(): Answer {
    if (this.isDown) return { status: 503, body: { error: "database_unavailable" } };
    const [own] = this.rows;
    return {
      status: 200,
      body: {
        remoteAccess: this.remoteAccess,
        key: this.keyState === "ready" ? { state: "ready", publicKey: PUBLIC_KEY } : { state: this.keyState },
        subscription: own === undefined ? null : { digest: getAddressDigest(own.address), trouble: own.trouble },
      },
    };
  }

  postDevice(path: string, body: Record<string, unknown> | undefined): Answer {
    this.posts.push({ path, body: body! });
    if (this.refusal !== null) {
      Object.assign(this, this.found);
      return this.refusal;
    }
    if (path === REMOTE_PUSH_PATH.UNSUBSCRIBE) {
      if (body !== undefined) return { status: 400, body: { error: "body_not_allowed" } };
      const isKnown = this.rows.length > 0;
      this.rows = [];
      return isKnown ? { status: 200, body: { ok: true } } : { status: 404, body: { error: "not_subscribed" } };
    }
    const parsed = remotePushSubscribeBodySchema.parse(body);
    if (this.remoteAccess !== "on") return { status: 409, body: { error: "access_not_on" } };
    if ("makeKey" in parsed) {
      this.keyState = "ready";
      return { status: 200, body: { ok: true, publicKey: PUBLIC_KEY } };
    }
    this.rows = [{ address: parsed.address, trouble: null }];
    return { status: 200, body: { ok: true } };
  }
}

const OWN = buildPushInput(1).address;
const OTHER = buildPushInput(200).address;

interface PageState {
  root: Root | null;
  browser: FakeBrowser;
  monitor: FakeMonitor;
  check: () => Promise<void>;
  endRest: (() => void) | null;
  /** every request below a notification route, this computer's or a device's */
  pushCalls: string[];
}
const getRestPage = (): PageState => ({ root: null, browser: new FakeBrowser(), monitor: new FakeMonitor(), check: async () => undefined, endRest: null, pushCalls: [] });
const page = getRestPage();

const QUEUE_READS: Record<string, unknown> = { items: { items: [], nextCursor: null }, sessions: { sessions: [], hasMore: false }, orders: { items: [], nextCursor: null, refusals: [] }, line: EMPTY_LINE };

async function answerFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  const target = new URL(url, window.location.origin);
  // no change stream → the page's own checks alone read again (page.check)
  if (target.pathname.endsWith("/changes")) return Response.json({ error: "route_not_available" }, { status: 403 });
  if (/\/push(\/|$)/.test(target.pathname)) page.pushCalls.push(target.pathname);
  if (init.method === "POST") await page.monitor.hold;
  if (target.pathname.startsWith(REMOTE_PUSH_PATH.STATE)) return answerDevice(target, init);
  if (!target.pathname.startsWith(PUSH_PATH.STATE)) return Response.json(QUEUE_READS[target.pathname.split("/").at(-1) ?? ""] ?? {});
  if (init.headers?.[MAC_PAGE_HEADER.NAME] !== MAC_PAGE_HEADER.VALUE) return Response.json({ error: "not_mac_page" }, { status: 403 });
  const { status, body } = init.method === "POST" ? page.monitor.post(target.pathname, JSON.parse(init.body ?? "") as Record<string, unknown>) : page.monitor.read(target);
  return Response.json(body, { status });
}

// the server takes a content type without content for a broken body → the two come together or not at all
function answerDevice(target: URL, { method, headers, body }: { method?: string; headers?: Record<string, string>; body?: string }): Response {
  assert.equal(headers?.["Content-Type"] !== undefined, body !== undefined);
  const content = body === undefined ? undefined : JSON.parse(body) as Record<string, unknown>;
  const answer = method === "POST" ? page.monitor.postDevice(target.pathname, content) : page.monitor.readDevice();
  return Response.json(answer.body, { status: answer.status });
}

const getNavigator = ({ serviceWorker, agent: { userAgent, brands } }: FakeBrowser) => ({ serviceWorker, userAgent, ...(brands && { userAgentData: { brands: brands.map((brand) => ({ brand, version: "149" })) } }) });

// the screen's window: the document's own, with the push interface of the test's browser put on it
const screenWindow = new Proxy(window, {
  get: (target, name) => {
    if (name === "Notification") return page.browser.Notification;
    if (name === "PushManager") return "PushManager" in page.browser ? undefined : class {};
    if (name === "navigator") return getNavigator(page.browser);
    const value: unknown = Reflect.get(target, name, target);
    return typeof value === "function" && !/^[A-Z]/.test(String(name)) ? value.bind(target) : value;
  },
});

const env = {
  React, window: screenWindow, document, location: window.location, history: window.history, AbortController, URL, URLSearchParams, TextEncoder,
  setTimeout: (run: () => unknown, delay: number) => {
    if (delay === CHECK_MS) page.check = run as () => Promise<void>;
    if (delay === REST_MS) page.endRest = run as () => void;
    return 0;
  },
  clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined,
  fetch: answerFetch,
};
await loadScreenModule(resolve(SRC, "ui.jsx"), env);
const ScreenQueue = (await loadScreenModule(resolve(SRC, "screens/queue.jsx"), env, [resolve(SRC, "screens/queue-line.jsx")])).ScreenQueue as React.FunctionComponent;

afterEach(async () => {
  await React.act(async () => page.root?.unmount());
  Object.assign(page, getRestPage());
  dom.reconfigure({ url: MAC_PAGE });
});
after(() => {
  for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
});

// the digest is made off the main thread → a few macrotasks, not one
const settle = () => React.act(async () => {
  for (let turn = 0; turn < 8; turn += 1) await new Promise((done) => setTimeout(done, 1));
});

async function openPage({ browser = page.browser, monitor = page.monitor, url = MAC_PAGE } = {}): Promise<void> {
  Object.assign(page, { browser, monitor });
  dom.reconfigure({ url });
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenQueue)));
  await settle();
}

const checkPage = async () => {
  await React.act(async () => { void page.check(); });
  await settle();
};

const getButtons = (name: string) => Array.from(document.querySelectorAll("button")).filter((one) => one.textContent === name);

async function press(name: string): Promise<void> {
  const [button] = getButtons(name);
  assert.ok(button, `no button named ${name}`);
  await React.act(async () => { button.focus(); button.click(); });
  await settle();
}

/** The approved texts the page shows now, by their number. */
const getShownTexts = (): TextId[] => (Object.keys(TEXT) as TextId[]).filter((id) => (id === "P1" || id === "P4" ? hasOwnText(TEXT[id]) : document.body.textContent!.includes(TEXT[id])));
// P1 and P4 are words other sentences may hold → a whole element's text counts
const hasOwnText = (text: string) => Array.from(document.querySelectorAll("button, button > span, p")).some((one) => one.childElementCount === 0 && one.textContent === text);

const withMonitor = (patch: Partial<FakeMonitor>) => Object.assign(new FakeMonitor(), patch);
const withBrowser = (patch: Partial<FakeBrowser>) => Object.assign(new FakeBrowser(), patch);

/** @param deviceCount - the registered devices that have notifications too */
const buildOn = ({ trouble = null as string | null, others = 0, deviceCount = 0, remoteAccess = "on" as AccessState } = {}): { browser: FakeBrowser; monitor: FakeMonitor } => ({
  browser: FakeBrowser.subscribed(),
  monitor: withMonitor({ keyState: "ready", deviceCount, remoteAccess, rows: [{ address: OWN, trouble }, ...Array.from({ length: others }, (_, index) => ({ address: buildPushInput(200 + index).address, trouble: null }))] }),
});

const SWITCH_BUTTONS = ["Turn off", "Turn off in all", "Send it again", "Turn on", "Cancel"];
const getSwitchButtons = () => SWITCH_BUTTONS.filter((label) => getButtons(label).length > 0);
interface OpenedRow {
  name: string;
  open: NonNullable<Parameters<typeof openPage>[0]>;
  texts: TextId[];
  /** of SWITCH_BUTTONS */
  buttons?: string[];
}
async function assertOpened({ open, texts, buttons = [] }: OpenedRow): Promise<void> {
  await openPage(open);
  assert.deepEqual(getShownTexts(), texts);
  // nothing to say → no switch at all, whatever words it would hold
  assert.equal(document.querySelectorAll(".queue-push-switch, .queue-push").length > 0, texts.length > 0);
  assert.deepEqual(getSwitchButtons().sort(), [...buttons].sort());
}

describe("what the page says of its notifications when it is opened", () => {
  const rows: OpenedRow[] = [
    { name: "never turned on", open: {}, texts: ["P1", "NEW_KEY"] },
    { name: "on", open: buildOn(), texts: ["P4", "P19"], buttons: ["Turn off", "Send it again"] },
    { name: "on, the last one not sent", open: buildOn({ trouble: "retrying" }), texts: ["P4", "P9", "P19"], buttons: ["Turn off", "Send it again"] },
    { name: "refused by the push service", open: buildOn({ trouble: "stopped" }), texts: ["P1", "P8"] },
    { name: "held by the browser, unknown to the monitor", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ keyState: "ready" }) }, texts: ["P1", "P8"] },
    { name: "known to the monitor, whose key is gone", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ rows: [{ address: OWN, trouble: null }] }) }, texts: ["P1", "P8", "NEW_KEY"] },
    { name: "a worker whose subscription the browser dropped", open: { browser: withBrowser({ isRegistered: true }), monitor: withMonitor({ keyState: "ready" }) }, texts: ["P1", "P8"] },
    { name: "blocked in the browser", open: { browser: withBrowser({ permission: "denied" }) }, texts: ["P5"] },
    { name: "a key file that cannot be used", open: { ...buildOn(), monitor: withMonitor({ keyState: "refused", rows: [{ address: OWN, trouble: null }] }) }, texts: ["P22"] },
    { name: "on here and in one more browser", open: buildOn({ others: 1 }), texts: ["P4", "P18", "P19"], buttons: ["Turn off", "Turn off in all", "Send it again"] },
    { name: "off here, on in two others", open: { monitor: withMonitor({ keyState: "ready", rows: [{ address: OTHER, trouble: null }, { address: buildPushInput(201).address, trouble: null }] }) }, texts: ["P1", "P18"], buttons: ["Turn off in all"] },
    { name: "off here, on in one other", open: { monitor: withMonitor({ keyState: "ready", rows: [{ address: OTHER, trouble: null }] }) }, texts: ["P1"] },
    { name: "a browser without push", open: { browser: withBrowser({ PushManager: undefined } as Partial<FakeBrowser>) }, texts: ["P28"] },
    { name: "opened under localhost", open: { url: "http://localhost:16145/#queue" }, texts: ["P20"] },
    { name: "opened under [::1]", open: { url: "http://[::1]:16145/#queue" }, texts: ["P20"] },
    { name: "on here and on one registered device", open: buildOn({ deviceCount: 1 }), texts: ["P4", "P19", "P35_ONE"], buttons: ["Turn off", "Turn off in all", "Send it again"] },
    { name: "on here, in one more browser and on two registered devices", open: buildOn({ others: 1, deviceCount: 2 }), texts: ["P4", "P19", "P35_SEVERAL"], buttons: ["Turn off", "Turn off in all", "Send it again"] },
    { name: "off here, on on one registered device", open: { monitor: withMonitor({ keyState: "ready", deviceCount: 1 }) }, texts: ["P1"] },
    { name: "the monitor cannot say", open: { monitor: withMonitor({ isDown: true }) }, texts: [] },
  ];
  for (const row of rows) test(row.name, () => assertOpened(row));

  test("a page load registers no worker, asks the owner nothing, makes no key and moves no focus", async () => {
    await openPage();
    assert.deepEqual([page.browser.steps, page.monitor.keyState, page.monitor.reads.filter((search) => search !== "")], [[], "absent", []]);
    assert.equal(document.activeElement?.tagName, "BODY");
  });

  test("the address the page points to is a link to the Queue there", async () => {
    await openPage({ url: "http://localhost:16145/#queue" });
    const link = Array.from(document.querySelectorAll("a")).find((one) => one.textContent === "http://127.0.0.1:16145");
    assert.equal(link?.getAttribute("href"), "http://127.0.0.1:16145/#queue");
    assert.deepEqual(page.monitor.reads, []);
  });

  test("a page left open says so when the push service stops taking its notifications", async () => {
    await openPage(buildOn());
    page.monitor.rows[0]!.trouble = "stopped";
    await checkPage();
    assert.deepEqual(getShownTexts(), ["P1", "P8"]);
  });
});

describe("turning on", () => {
  test("the owner reads what a notification shows and what macOS must allow before the button, with the key there already", async () => {
    await openPage();
    await press(TEXT.P1);
    assert.deepEqual(getShownTexts(), ["P1", "P2", "P43"]);
    const [turnOn] = getButtons("Turn on");
    const system = Array.from(document.querySelectorAll("p")).find((one) => one.textContent === TEXT.P43)!;
    assert.ok(system.compareDocumentPosition(turnOn!) & window.Node.DOCUMENT_POSITION_FOLLOWING, "the hint stands above the button");
    assert.deepEqual([page.monitor.keyState, page.browser.steps], ["ready", []]);
  });

  test("the browser's question follows the press directly, then the page hands its subscription over", async () => {
    await openPage();
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual(page.browser.steps, ["ask", `register /${PUSH_WORKER.FILE}`, "subscribe"]);
    assert.deepEqual(page.monitor.posts, [{ path: PUSH_PATH.SUBSCRIBE, body: buildPushInput(1) }]);
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });

  test("Cancel leaves everything off and gives the focus back to the button that opened the question", async () => {
    await openPage();
    await press(TEXT.P1);
    await press("Cancel");
    assert.deepEqual(getShownTexts(), ["P1"]);
    assert.deepEqual([page.browser.steps, page.monitor.posts], [[], []]);
    assert.equal(document.activeElement?.textContent, TEXT.P1);
  });

  const refusals: Array<{ name: string; answer: Answer; texts: TextId[] }> = [
    { name: "ten browsers already", answer: { status: 409, body: { error: "list_full" } }, texts: ["P1", "P21"] },
    { name: "a push host that is not supported", answer: { status: 400, body: { error: "host_refused" } }, texts: ["P28"] },
    { name: "an address in use", answer: { status: 409, body: { error: "address_conflict" } }, texts: ["P1", "P7"] },
    { name: "too many presses", answer: { status: 429, body: { error: "too_many_requests" } }, texts: ["P1", "P7"] },
    { name: "a database that is away", answer: { status: 503, body: { error: "database_unavailable" } }, texts: ["P1", "P7"] },
  ];
  for (const { name, answer, texts } of refusals) {
    test(`refused for ${name}: the page says so and the browser keeps no subscription and no worker`, async () => {
      await openPage();
      await press(TEXT.P1);
      page.monitor.refusal = answer;
      await press("Turn on");
      assert.deepEqual(getShownTexts(), texts);
      assert.deepEqual([page.browser.subscription, page.browser.isRegistered], [null, false]);
    });
  }

  test("the next press after a refused address brings a new one", async () => {
    await openPage();
    await press(TEXT.P1);
    page.monitor.refusal = { status: 409, body: { error: "address_conflict" } };
    await press("Turn on");
    page.monitor.refusal = null;
    await press(TEXT.P1);
    await press("Turn on");
    const addresses = page.monitor.posts.map((post) => post.body.address);
    assert.deepEqual(addresses, [buildPushInput(1).address, buildPushInput(2).address]);
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });

  test("a full list is emptied by the button beside the text", async () => {
    await openPage();
    await press(TEXT.P1);
    page.monitor.refusal = { status: 409, body: { error: "list_full" } };
    await press("Turn on");
    page.monitor.refusal = null;
    await press("Turn off in all");
    assert.deepEqual(page.monitor.posts.at(-1), { path: PUSH_PATH.UNSUBSCRIBE, body: { all: true } });
    assert.deepEqual(getShownTexts(), ["P1"]);
  });

  test("a full list names the registered devices too, beside the one button that ends theirs with it", async () => {
    await openPage({ monitor: withMonitor({ keyState: "ready", deviceCount: 1, rows: [{ address: OTHER, trouble: null }] }) });
    await press(TEXT.P1);
    page.monitor.refusal = { status: 409, body: { error: "list_full" } };
    await press("Turn on");
    assert.deepEqual([getShownTexts(), getButtons("Turn off in all").length], [["P1", "P21", "P35_ONE"], 1]);
  });

  test("blocked by the owner: the page names the browser's settings and leaves nothing behind", async () => {
    await openPage();
    page.browser.reply = "denied";
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual(getShownTexts(), ["P5"]);
    assert.deepEqual([page.browser.steps, page.monitor.posts], [["ask"], []]);
  });

  test("the browser's question closed without an answer: not on, and nothing left behind", async () => {
    await openPage();
    page.browser.reply = "default";
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual([getShownTexts(), page.browser.steps], [["P1", "P7"], ["ask"]]);
  });

  test("no answer from the push service: not on, and no worker is left", async () => {
    await openPage();
    page.browser.isSubscribeBroken = true;
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual([getShownTexts(), page.browser.isRegistered, page.monitor.posts], [["P1", "P7"], false, []]);
  });

  test("a key file that cannot be used stops the first press already", async () => {
    await openPage();
    page.monitor.keyState = "refused";
    await press(TEXT.P1);
    assert.deepEqual([getShownTexts(), page.browser.steps], [["P22"], []]);
  });

  test("the monitor away at the first press: not on, and no question is shown", async () => {
    await openPage();
    page.monitor.isDown = true;
    await press(TEXT.P1);
    assert.deepEqual(getShownTexts(), ["P1", "P7", "NEW_KEY"]);
  });
});

describe("turning on again after it stopped", () => {
  test("a subscription the push service refused is handed over again, so its row and its place in the queue stay", async () => {
    await openPage(buildOn({ trouble: "stopped" }));
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual(page.monitor.posts.map((post) => post.body.address), [OWN]);
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });

  test("a subscription the monitor no longer knows is dropped first: the push service has given it up", async () => {
    await openPage({ browser: FakeBrowser.subscribed(), monitor: Object.assign(new FakeMonitor(), { keyState: "ready" }) });
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual(page.monitor.posts, [{ path: PUSH_PATH.SUBSCRIBE, body: buildPushInput(2) }]);
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });

  test("a subscription of an earlier key is replaced on both sides", async () => {
    await openPage({ ...buildOn({ trouble: "stopped" }), browser: FakeBrowser.subscribed(OLD_PUBLIC_KEY) });
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual(page.monitor.rows.map((row) => row.address), [buildPushInput(2).address]);
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });
});

describe("turning off", () => {
  test("the monitor forgets this browser, and the browser drops its subscription and the worker", async () => {
    await openPage(buildOn());
    await press("Turn off");
    assert.deepEqual(page.monitor.posts, [{ path: PUSH_PATH.UNSUBSCRIBE, body: { address: OWN } }]);
    assert.deepEqual(page.browser.steps, ["unsubscribe", "unregister"]);
    assert.deepEqual(getShownTexts(), ["P1"]);
    assert.equal(document.activeElement?.textContent, TEXT.P1, "the focus stays at the switch");
  });

  test("a focus the owner moves while the press waits for its answer stays where it is", async () => {
    await openPage(buildOn());
    let answer = () => undefined as void;
    page.monitor.hold = new Promise((done) => { answer = done; });
    await press("Turn off");
    const menu = document.querySelector<HTMLElement>(".queue-menu")!;
    await React.act(async () => menu.focus());
    answer();
    await settle();
    assert.deepEqual([getShownTexts(), document.activeElement === menu], [["P1"], true]);
  });

  test("a browser the monitor had dropped meanwhile is off all the same", async () => {
    await openPage(buildOn());
    page.monitor.rows = [];
    await press("Turn off");
    assert.deepEqual([getShownTexts(), page.browser.isRegistered], [["P1"], false]);
  });

  test("a failed press says that they are still on, and nothing is dropped", async () => {
    await openPage(buildOn());
    page.monitor.refusal = { status: 503, body: { error: "database_unavailable" } };
    await press("Turn off");
    assert.deepEqual(getShownTexts(), ["P4", "P19", "P42"]);
    assert.deepEqual(page.browser.steps, []);
  });

  test("off in all ends every browser's, this one's subscription and worker included", async () => {
    await openPage(buildOn({ others: 1 }));
    await press("Turn off in all");
    assert.deepEqual(page.monitor.posts, [{ path: PUSH_PATH.UNSUBSCRIBE, body: { all: true } }]);
    assert.deepEqual([getShownTexts(), page.browser.isRegistered], [["P1"], false]);
  });

  test("a failed press on off in all says that they are still on", async () => {
    await openPage(buildOn({ others: 1 }));
    page.monitor.refusal = { status: 429, body: { error: "too_many_requests" } };
    await press("Turn off in all");
    assert.deepEqual(getShownTexts(), ["P4", "P18", "P19", "P42"]);
  });
});

describe("sending the test again", () => {
  test("hands the same subscription over again and then rests for a minute", async () => {
    await openPage(buildOn());
    await press("Send it again");
    await press("Send it again");
    assert.deepEqual(page.monitor.posts, [{ path: PUSH_PATH.SUBSCRIBE, body: buildPushInput(1) }]);
    assert.equal(getButtons("Send it again")[0]?.getAttribute("aria-disabled"), "true");

    await React.act(async () => page.endRest?.());
    await press("Send it again");
    assert.equal(page.monitor.posts.length, 2);
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });

  test("a failed press rests for a minute like any other and leaves the notifications on", async () => {
    await openPage(buildOn());
    page.monitor.refusal = { status: 503, body: { error: "database_unavailable" } };
    await press("Send it again");
    await press("Send it again");
    assert.deepEqual([page.monitor.posts.length, getButtons("Send it again")[0]?.getAttribute("aria-disabled")], [1, "true"]);
    assert.deepEqual(page.browser.steps, []);
  });

  test("the page says that a test was not sent from a failed press until one the monitor takes", async () => {
    await openPage(buildOn());
    page.monitor.refusal = { status: 503, body: { error: "database_unavailable" } };
    await press("Send it again");
    const failed = getShownTexts();
    await React.act(async () => page.endRest?.());
    page.monitor.refusal = null;
    await press("Send it again");
    assert.deepEqual([failed, getShownTexts()], [["P4", "P19", "NOT_SENT"], ["P4", "P19"]]);
  });

  test("a failed turning on is never told as a test that was not sent, even when the monitor starts sending again by itself", async () => {
    await openPage(buildOn({ trouble: "stopped" }));
    page.monitor.isDown = true;
    await press(TEXT.P1);
    page.monitor.isDown = false;
    page.monitor.rows[0]!.trouble = null;
    await checkPage();
    assert.deepEqual(getShownTexts(), ["P4", "P19"]);
  });

  test("a press refused for the address itself drops the subscription, though the monitor holds its row", async () => {
    await openPage(buildOn());
    page.monitor.refusal = { status: 409, body: { error: "address_conflict" } };
    await press("Send it again");
    assert.deepEqual([page.browser.subscription, page.browser.isRegistered], [null, false]);
    assert.deepEqual(getShownTexts(), ["P1", "P7"]);
  });
});

describe("on a registered device", () => {
  const openDevice = (open: NonNullable<Parameters<typeof openPage>[0]> = {}) => openPage({ ...open, url: DEVICE_PAGE });
  const byAgent = (agent: Agent) => ({ browser: withBrowser({ agent }) });
  /** every notification request goes to the device's own routes: this computer's are refused there, and each refusal leaves an audit row */
  const assertOwnRoutesAlone = () => assert.deepEqual(page.pushCalls.filter((path) => !path.startsWith(REMOTE_PUSH_PATH.STATE)), []);

  const rows: OpenedRow[] = [
    { name: "never turned on", open: {}, texts: ["P1", "NEW_KEY"] },
    { name: "on", open: buildOn(), texts: ["P4"], buttons: ["Turn off"] },
    { name: "on, the last one not sent", open: buildOn({ trouble: "retrying" }), texts: ["P4", "P9"], buttons: ["Turn off"] },
    { name: "refused by the push service", open: buildOn({ trouble: "stopped" }), texts: ["P1", "P8"] },
    { name: "ended from the Mac", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ keyState: "ready" }) }, texts: ["P1", "P8"] },
    { name: "known to the monitor, whose key is gone", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ rows: [{ address: OWN, trouble: null }] }) }, texts: ["P1", "P8", "NEW_KEY"] },
    { name: "known to the monitor with another address than the browser's", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ keyState: "ready", rows: [{ address: OTHER, trouble: null }] }) }, texts: ["P1", "P8"] },
    { name: "blocked in the browser", open: { browser: withBrowser({ permission: "denied" }) }, texts: ["P5"] },
    { name: "a key file that cannot be used", open: { ...buildOn(), monitor: withMonitor({ keyState: "refused", rows: [{ address: OWN, trouble: null }] }) }, texts: ["P27"] },
    { name: "Samsung Internet on an Android phone", open: byAgent(AGENT.ANDROID_SAMSUNG), texts: ["P29"] },
    { name: "Edge on an Android phone", open: byAgent(AGENT.ANDROID_EDGE), texts: ["P29"] },
    { name: "Firefox on an Android phone", open: byAgent(AGENT.ANDROID_FIREFOX), texts: ["P29"] },
    { name: "Chrome without push on an Android phone", open: { browser: withBrowser({ PushManager: undefined } as Partial<FakeBrowser>) }, texts: ["P29"] },
    { name: "an iPhone", open: byAgent(AGENT.IPHONE), texts: ["P32"] },
    { name: "Chrome on another computer", open: byAgent(AGENT.WINDOWS_CHROME), texts: ["P32"] },
    { name: "on, while it is not known whether remote access is on", open: buildOn({ remoteAccess: "unknown" }), texts: ["P4", "PAUSED"], buttons: ["Turn off"] },
    { name: "never turned on, while it is not known whether remote access is on", open: { monitor: withMonitor({ remoteAccess: "unknown" }) }, texts: ["WITHHELD"] },
    { name: "ended with remote access off", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ keyState: "ready", remoteAccess: "off" }) }, texts: ["WITHHELD"] },
    { name: "the monitor cannot say", open: { monitor: withMonitor({ isDown: true }) }, texts: [] },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      await assertOpened({ ...row, open: { ...row.open, url: DEVICE_PAGE } });
      assertOwnRoutesAlone();
    });
  }

  test("a page load registers no worker, asks the owner nothing, makes no key and moves no focus", async () => {
    await openDevice();
    assert.deepEqual([page.browser.steps, page.monitor.keyState, page.monitor.posts], [[], "absent", []]);
    assert.equal(document.activeElement?.tagName, "BODY");
  });

  test("a device that cannot have them asks the monitor nothing", async () => {
    for (const agent of [AGENT.IPHONE, AGENT.ANDROID_SAMSUNG]) {
      await openDevice(byAgent(agent));
      await checkPage();
      assert.deepEqual(page.pushCalls, []);
      await React.act(async () => page.root?.unmount());
    }
  });

  test("the first press makes the key, the second puts the browser's question at once and hands its subscription over", async () => {
    await openDevice();
    await press(TEXT.P1);
    assert.deepEqual([getShownTexts(), page.browser.steps], [["P1", "P24"], []]);
    await press("Turn on");
    assert.deepEqual(page.browser.steps, ["ask", `register /${PUSH_WORKER.FILE}`, "subscribe"]);
    assert.deepEqual(page.monitor.posts, [{ path: REMOTE_PUSH_PATH.SUBSCRIBE, body: { makeKey: true } }, { path: REMOTE_PUSH_PATH.SUBSCRIBE, body: buildPushInput(1) }]);
    assert.deepEqual(getShownTexts(), ["P4"]);
    assertOwnRoutesAlone();
  });

  test("turning on is announced: the status region that was there says so", async () => {
    await openDevice({ monitor: withMonitor({ keyState: "ready" }) });
    const status = document.querySelector(".queue-push-switch > [role=status]")!;
    const before = status.textContent;
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual([before, status.isConnected, status.textContent], ["", true, TEXT.P4]);
  });

  test("while on, the state's own words open what to do when none appears, and close it", async () => {
    await openDevice(buildOn());
    const getFold = () => {
      const words = getButtons(TEXT.P4)[0];
      const id = words?.getAttribute("aria-controls") ?? null;
      const controlled = id === null ? "names nothing" : document.getElementById(id)?.querySelector("p")?.textContent ?? "names what is not there";
      return [words?.getAttribute("aria-expanded"), controlled, getShownTexts(), getSwitchButtons()];
    };
    const atFirst = getFold();
    await press(TEXT.P4);
    const opened = getFold();
    await press(TEXT.P4);
    const closed = ["false", "names nothing", ["P4"], ["Turn off"]];
    assert.deepEqual([atFirst, opened, getFold()], [closed, ["true", TEXT.P33, ["P4", "P33"], ["Turn off", "Send it again"]], closed]);
  });

  test("what to do when none appears, opened before they were turned off, is closed once they are on again", async () => {
    await openDevice(buildOn());
    await press(TEXT.P4);
    await press("Turn off");
    await press(TEXT.P1);
    await press("Turn on");
    assert.deepEqual([getShownTexts(), getSwitchButtons()], [["P4"], ["Turn off"]]);
  });

  test("turned on, the button that turns them off takes the focus, not the words the status region has just said", async () => {
    await openDevice({ monitor: withMonitor({ keyState: "ready" }) });
    await press(TEXT.P1);
    await press("Turn on");
    assert.equal(document.activeElement?.textContent, "Turn off");
  });

  test("a key that is there already is read, not asked for: the press takes none of the device's switches", async () => {
    await openDevice({ monitor: withMonitor({ keyState: "ready" }) });
    await press(TEXT.P1);
    assert.deepEqual([getShownTexts(), page.monitor.posts], [["P1", "P24"], []]);
  });

  interface Refusal {
    name: string;
    answer: Answer;
    found?: FakeMonitor["found"];
    texts: TextId[];
  }
  const refuse = (status: number, error: string): Answer => ({ status, body: { error } });
  const pressRefusals: Refusal[] = [
    { name: "a key file that cannot be written", answer: refuse(503, "key_not_made"), texts: ["P1", "P7", "NEW_KEY"] },
    { name: "too many presses", answer: refuse(429, "too_many_requests"), texts: ["P1", "P7", "NEW_KEY"] },
    { name: "a key file found unusable", answer: refuse(409, "key_refused"), found: { keyState: "refused" }, texts: ["P27"] },
    { name: "remote access not known to be on any more", answer: refuse(409, "access_not_on"), found: { remoteAccess: "unknown" }, texts: ["P7", "WITHHELD"] },
  ];
  for (const { name, answer, found = {}, texts } of pressRefusals) {
    test(`the first press refused for ${name}: no question, and the page says what it has read again`, async () => {
      await openDevice();
      Object.assign(page.monitor, { refusal: answer, found });
      await press(TEXT.P1);
      assert.deepEqual([getShownTexts(), getSwitchButtons(), page.browser.steps], [texts, [], []]);
      assert.deepEqual(page.monitor.posts, [{ path: REMOTE_PUSH_PATH.SUBSCRIBE, body: { makeKey: true } }]);
    });
  }

  test("a first press after remote access was lost posts nothing and says that they are not on", async () => {
    await openDevice();
    page.monitor.remoteAccess = "off";
    await press(TEXT.P1);
    assert.deepEqual([getShownTexts(), getSwitchButtons(), page.monitor.posts], [["P7", "WITHHELD"], [], []]);
  });

  const turnOnRefusals: Refusal[] = [
    { name: "a push host that is not supported", answer: refuse(400, "host_refused"), texts: ["P29"] },
    { name: "an address in use", answer: refuse(409, "address_conflict"), texts: ["P1", "P7"] },
    { name: "a key that is gone", answer: refuse(409, "key_absent"), found: { keyState: "absent" }, texts: ["P1", "P7", "NEW_KEY"] },
    { name: "a record that cannot be written", answer: refuse(503, "audit_unavailable"), texts: ["P1", "P7"] },
    // the monitor may have stored it before it looked at remote access again
    { name: "remote access not known to be on any more", answer: refuse(409, "access_not_on"), found: { remoteAccess: "unknown", rows: [{ address: OWN, trouble: null }] }, texts: ["P7", "WITHHELD"] },
  ];
  for (const { name, answer, found = {}, texts } of turnOnRefusals) {
    test(`turning on refused for ${name}: the page says so and the browser keeps no subscription and no worker`, async () => {
      await openDevice();
      await press(TEXT.P1);
      Object.assign(page.monitor, { refusal: answer, found });
      await press("Turn on");
      assert.deepEqual([getShownTexts(), getSwitchButtons()], [texts, []]);
      assert.deepEqual([page.browser.subscription, page.browser.isRegistered], [null, false]);
    });
  }

  for (const remoteAccess of ["on", "unknown"] as const) {
    test(`Turn off names nothing to the monitor, and the browser drops its subscription and the worker, with remote access ${remoteAccess}`, async () => {
      await openDevice(buildOn({ remoteAccess }));
      await press("Turn off");
      assert.deepEqual(page.monitor.posts, [{ path: REMOTE_PUSH_PATH.UNSUBSCRIBE, body: undefined }]);
      assert.deepEqual([page.browser.steps, page.monitor.rows], [["unsubscribe", "unregister"], []]);
      assert.deepEqual(getShownTexts(), remoteAccess === "on" ? ["P1"] : ["WITHHELD"]);
    });
  }

  test("turned off while remote access is not known to be on, which leaves no button: the switch's own words take the focus", async () => {
    await openDevice(buildOn({ remoteAccess: "unknown" }));
    await press("Turn off");
    assert.deepEqual([getSwitchButtons(), document.activeElement?.matches(".queue-push-switch > [role=status]")], [[], true]);
    assert.equal(document.activeElement?.textContent, TEXT.WITHHELD);
  });

  test("a permission taken back while the page is open is said at the next read", async () => {
    await openDevice(buildOn());
    page.browser.permission = "denied";
    await checkPage();
    assert.deepEqual([getShownTexts(), getSwitchButtons()], [["P5"], []]);
  });

  test("turned off from the Mac meanwhile, the device is off all the same", async () => {
    await openDevice(buildOn());
    page.monitor.rows = [];
    await press("Turn off");
    assert.deepEqual([getShownTexts(), page.browser.isRegistered], [["P1"], false]);
  });

  test("a failed press on Turn off says that they are still on, and nothing is dropped", async () => {
    await openDevice(buildOn());
    page.monitor.refusal = refuse(429, "too_many_requests");
    await press("Turn off");
    assert.deepEqual([getShownTexts(), page.browser.steps], [["P4", "P42"], []]);
  });

  test("the test hands the same subscription over again and then rests for a minute", async () => {
    await openDevice(buildOn());
    await press(TEXT.P4);
    await press("Send it again");
    await press("Send it again");
    assert.deepEqual(page.monitor.posts, [{ path: REMOTE_PUSH_PATH.SUBSCRIBE, body: buildPushInput(1) }]);
    assert.deepEqual([getShownTexts(), getButtons("Send it again")[0]?.getAttribute("aria-disabled")], [["P4", "P33"], "true"]);
  });

  test("a test refused because remote access is not known to be on: not sent, still on here, and no further test offered", async () => {
    await openDevice(buildOn());
    await press(TEXT.P4);
    page.monitor.remoteAccess = "unknown";
    await press("Send it again");
    assert.deepEqual([getShownTexts(), getSwitchButtons(), page.browser.isRegistered], [["P4", "NOT_SENT", "PAUSED"], ["Turn off"], true]);
  });
});

test("no line of the page claims that a notification was seen or shown", async () => {
  for (const url of [MAC_PAGE, DEVICE_PAGE]) {
    await openPage({ ...buildOn(), url });
    if (url === DEVICE_PAGE) await press(TEXT.P4);
    await press("Send it again");
    assert.doesNotMatch(document.body.textContent!, /\b(seen|delivered|arrived|was shown|sent to)\b/i);
    await React.act(async () => page.root?.unmount());
  }
});
