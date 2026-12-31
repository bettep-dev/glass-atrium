// The notification switch in the Queue page's head: real React + react-dom on a jsdom document over the shipped client files,
// with a browser's push interface and the monitor's three answers stood in for. Every text is compared with the approved wording.
//
// Runner: npx tsx --test test/queue.push-switch.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";

import { getAddressDigest } from "../src/server/queue/push-subscriptions.js";
import { pushStateQuerySchema,pushSubscribeBodySchema, pushUnsubscribeBodySchema } from "../src/server/queue/schemas.js";
import { MAC_PAGE_HEADER } from "../src/server/remote/admin-routes.js";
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
  P28: "Notifications do not work in this browser. Use Chrome on this computer.",
  P42: "Notifications are still on. Try again in a minute.",
  NOT_SENT: "The test was not sent. Try again in a minute.",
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

/** One browser: its permission, its worker and its push subscription, each step written to `steps` in the order it happens. */
class FakeBrowser {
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
}

const OWN = buildPushInput(1).address;
const OTHER = buildPushInput(200).address;

interface PageState {
  root: Root | null;
  browser: FakeBrowser;
  monitor: FakeMonitor;
  check: () => Promise<void>;
  endRest: (() => void) | null;
}
const getRestPage = (): PageState => ({ root: null, browser: new FakeBrowser(), monitor: new FakeMonitor(), check: async () => undefined, endRest: null });
const page = getRestPage();

const QUEUE_READS: Record<string, unknown> = { items: { items: [], nextCursor: null }, sessions: { sessions: [], hasMore: false }, orders: { items: [], nextCursor: null, refusals: [] }, line: EMPTY_LINE };

async function answerFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  const target = new URL(url, window.location.origin);
  // no change stream → the page's own checks alone read again (page.check)
  if (target.pathname.endsWith("/changes")) return Response.json({ error: "route_not_available" }, { status: 403 });
  if (!target.pathname.startsWith(PUSH_PATH.STATE)) return Response.json(QUEUE_READS[target.pathname.split("/").at(-1) ?? ""] ?? {});
  if (init.headers?.[MAC_PAGE_HEADER.NAME] !== MAC_PAGE_HEADER.VALUE) return Response.json({ error: "not_mac_page" }, { status: 403 });
  const { status, body } = init.method === "POST" ? page.monitor.post(target.pathname, JSON.parse(init.body ?? "") as Record<string, unknown>) : page.monitor.read(target);
  return Response.json(body, { status });
}

// the screen's window: the document's own, with the push interface of the test's browser put on it
const screenWindow = new Proxy(window, {
  get: (target, name) => {
    if (name === "Notification") return page.browser.Notification;
    if (name === "PushManager") return "PushManager" in page.browser ? undefined : class {};
    if (name === "navigator") return { serviceWorker: page.browser.serviceWorker };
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
const hasOwnText = (text: string) => Array.from(document.querySelectorAll("button, p")).some((one) => one.childElementCount === 0 && one.textContent === text);

const buildOn = ({ trouble = null as string | null, others = 0 } = {}): { browser: FakeBrowser; monitor: FakeMonitor } => ({
  browser: FakeBrowser.subscribed(),
  monitor: Object.assign(new FakeMonitor(), { keyState: "ready", rows: [{ address: OWN, trouble }, ...Array.from({ length: others }, (_, index) => ({ address: buildPushInput(200 + index).address, trouble: null }))] }),
});

describe("what the page says of its notifications when it is opened", () => {
  const withMonitor = (patch: Partial<FakeMonitor>) => Object.assign(new FakeMonitor(), patch);
  const withBrowser = (patch: Partial<FakeBrowser>) => Object.assign(new FakeBrowser(), patch);
  const rows: Array<{ name: string; open: Parameters<typeof openPage>[0]; texts: TextId[]; buttons?: string[] }> = [
    { name: "never turned on", open: {}, texts: ["P1"] },
    { name: "on", open: buildOn(), texts: ["P4", "P19"], buttons: ["Turn off", "Send it again"] },
    { name: "on, the last one not sent", open: buildOn({ trouble: "retrying" }), texts: ["P4", "P9", "P19"], buttons: ["Turn off", "Send it again"] },
    { name: "refused by the push service", open: buildOn({ trouble: "stopped" }), texts: ["P1", "P8"] },
    { name: "held by the browser, unknown to the monitor", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ keyState: "ready" }) }, texts: ["P1", "P8"] },
    { name: "known to the monitor, whose key is gone", open: { browser: FakeBrowser.subscribed(), monitor: withMonitor({ rows: [{ address: OWN, trouble: null }] }) }, texts: ["P1", "P8"] },
    { name: "a worker whose subscription the browser dropped", open: { browser: withBrowser({ isRegistered: true }), monitor: withMonitor({ keyState: "ready" }) }, texts: ["P1", "P8"] },
    { name: "blocked in the browser", open: { browser: withBrowser({ permission: "denied" }) }, texts: ["P5"] },
    { name: "a key file that cannot be used", open: { ...buildOn(), monitor: withMonitor({ keyState: "refused", rows: [{ address: OWN, trouble: null }] }) }, texts: ["P22"] },
    { name: "on here and in one more browser", open: buildOn({ others: 1 }), texts: ["P4", "P18", "P19"], buttons: ["Turn off", "Turn off in all", "Send it again"] },
    { name: "off here, on in two others", open: { monitor: withMonitor({ keyState: "ready", rows: [{ address: OTHER, trouble: null }, { address: buildPushInput(201).address, trouble: null }] }) }, texts: ["P1", "P18"], buttons: ["Turn off in all"] },
    { name: "off here, on in one other", open: { monitor: withMonitor({ keyState: "ready", rows: [{ address: OTHER, trouble: null }] }) }, texts: ["P1"] },
    { name: "a browser without push", open: { browser: withBrowser({ PushManager: undefined } as Partial<FakeBrowser>) }, texts: ["P28"] },
    { name: "opened under localhost", open: { url: "http://localhost:16145/#queue" }, texts: ["P20"] },
    { name: "opened under [::1]", open: { url: "http://[::1]:16145/#queue" }, texts: ["P20"] },
    { name: "opened on a registered device", open: { ...buildOn(), url: "https://owner-mac.local:16146/#queue" }, texts: [] },
    { name: "the monitor cannot say", open: { monitor: withMonitor({ isDown: true }) }, texts: [] },
  ];
  const SWITCH_BUTTONS = ["Turn off", "Turn off in all", "Send it again", "Turn on", "Cancel"];
  for (const { name, open, texts, buttons = [] } of rows) {
    test(name, async () => {
      await openPage(open);
      assert.deepEqual(getShownTexts(), texts);
      // nothing to say → no switch at all, whatever words it would hold
      assert.equal(document.querySelectorAll(".queue-push-switch, .queue-push").length > 0, texts.length > 0);
      assert.deepEqual(SWITCH_BUTTONS.filter((label) => getButtons(label).length > 0).sort(), [...buttons].sort());
    });
  }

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
    assert.deepEqual(getShownTexts(), ["P1", "P7"]);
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

test("no line of the page claims that a notification was seen or shown", async () => {
  await openPage(buildOn());
  await press("Send it again");
  assert.doesNotMatch(document.body.textContent!, /\b(seen|delivered|arrived|was shown|sent to)\b/i);
});
