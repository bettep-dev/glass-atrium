// What the owner reads and can do on the mounted Queue page: real React + react-dom on a jsdom document over the
// shipped client files. Assertions read page text, boxes by their label and controls by their name, never the markup behind them.
//
// Runner: npx tsx --test test/queue.page.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";
import {
  buildSentCopies, BUSY_LINE, EMPTY_LINE, FIXTURE_NOW, FIXTURE_SESSION_IDS, FORWARDED_RELAY, getAnswerNotReceivedFixture, getDoneFixture, getNotReceivedFixture, getRelayRowFixture, getRelayThreadFixture,
  getRestFixture, NOT_RECEIVED_ORDER, PAIR_CAP_REFUSAL, RELAY_ROW_IDS, type QueueFixture,
} from "./lib/queue-render-fixtures.js";
import { loadScreenModule } from "./lib/render-screen.js";
import { CHANGE_STREAM, STREAM_MARK } from "../src/server/queue/change-stream.js";
import type { LineEntry } from "../src/server/queue/waiting-line.js";

type PageWindow = Window & typeof globalThis;
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}
interface Post {
  path: string;
  body: Record<string, unknown>;
}
type Reply = (post: Post) => Response | Promise<Response>;
type Read = (url: URL, signal?: AbortSignal) => unknown;

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => { window: PageWindow; reconfigure: (settings: { url: string }) => void } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const ORIGIN = "http://localhost";
const OWNER_API = "/api/queue/owner";

// react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `${ORIGIN}/#queue` });
const { window } = dom;
const { document } = window;
// jsdom lays nothing out → no scroll to follow
window.Element.prototype.scrollIntoView = () => undefined;
const host = globalThis as Record<string, unknown>;
Object.assign(host, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require("react-dom/client") as { createRoot: (container: unknown) => Root };

const CHECK_MS = 15_000;
// the page's step once several of its checks in a row have failed
const SLOW_CHECK_MS = 60_000;
const DEFAULT_ZONE = "UTC";
const getRestPage = () => ({ check: async () => undefined, cadence: null, root: null, fixture: getRestFixture(), posts: [], reply: () => answer({ ok: true }), read: getRead, now: null, timers: new Map(), stream: () => answer({}) });
const page: {
  check: () => Promise<void>; cadence: number | null; root: Root | null; fixture: QueueFixture; posts: Post[]; reply: Reply; read: Read; now: string | null;
  timers: Map<number, { run: () => unknown; at: number }>; stream: (signal: AbortSignal) => Response | Promise<Response>;
} = getRestPage();
let lastTimer = 0;

// the screen's clock: the time a test set (page.now), else the machine's
class PageDate extends Date {
  constructor(...at: unknown[]) {
    // a constructor takes one overload of Date → its one-argument form stands for whatever the screen passed
    super(...((at.length > 0 ? at : [PageDate.now()]) as [number]));
  }

  static override now(): number {
    return page.now === null ? Date.now() : Date.parse(page.now);
  }
}
const env = {
  Date: PageDate,
  React, window, document, location: window.location, history: window.history, AbortController, URLSearchParams,
  URL: Object.assign(class extends URL {}, { createObjectURL: () => "blob:picked", revokeObjectURL: () => undefined }),
  // the page's own next check comes when a test calls for it (checkPage) → every other read is one the test's press started
  setTimeout: (run: () => Promise<void>, delay: number) => {
    if (delay === CHECK_MS || delay === SLOW_CHECK_MS) Object.assign(page, { check: run, cadence: delay });
    lastTimer += 1;
    page.timers.set(lastTimer, { run, at: PageDate.now() + delay });
    return lastTimer;
  },
  clearTimeout: (timer: number) => { page.timers.delete(timer); }, TextDecoder, setInterval: () => 0, clearInterval: () => undefined,
  fetch: async (url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }) => {
    const target = new URL(url, ORIGIN);
    if (getPath(target) === "/changes") return page.stream(init!.signal!);
    if (init?.method !== "POST") {
      const read = await page.read(target, init?.signal);
      return read instanceof Response ? read : answer(read);
    }
    const post = { path: getPath(target), body: typeof init.body === "string" ? JSON.parse(init.body) as Post["body"] : {} };
    page.posts.push(post);
    return page.reply(post);
  },
};
const { setDisplayTimezone } = (await loadScreenModule(resolve(SRC, "ui.jsx"), env)) as { setDisplayTimezone: (zone: string) => void };
const loadScreen = async () => (await loadScreenModule(resolve(SRC, "screens/queue.jsx"), env, [resolve(SRC, "screens/queue-line.jsx")])).ScreenQueue as React.FunctionComponent;
const ScreenQueue = await loadScreen();

afterEach(async () => {
  await React.act(async () => page.root?.unmount());
  Object.assign(page, getRestPage());
  setDisplayTimezone(DEFAULT_ZONE);
  window.sessionStorage.clear();
  dom.reconfigure({ url: `${ORIGIN}/#queue` });
});
after(() => {
  for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
});

const restItems = getRestFixture().items;
const decision = restItems.find((one) => one.kind === "decision")!;
const report = restItems.find((one) => one.kind === "report")!;

// open reports in queue order, `Report 1.` first
const buildReports = (count: number) => Array.from({ length: count }, (_, index) => ({ ...report, id: 1001 + index, queuePosition: index + 1, title: `Report ${index + 1}.` }));

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const neverAnswer = () => new Promise<Response>(() => undefined);

function getPath(url: URL): string {
  return url.pathname.replace(OWNER_API, "");
}

function getRead(url: URL): unknown {
  const { items, sessions, orders, resumes, relays, line = EMPTY_LINE } = page.fixture;
  const [path, kind, profile] = [getPath(url), url.searchParams.get("kind"), url.searchParams.get("profile")];
  if (path === "/items") return getItemPage(items, Number(url.searchParams.get("after") ?? 0), Number(url.searchParams.get("limit")));
  if (path.startsWith("/items/")) return items.find((item) => `/items/${item.id}` === path) ?? {};
  if (path === "/sessions") return { sessions: sessions.filter((row) => profile === null || row.profileLabel === profile), hasMore: false };
  if (path === "/orders" && kind === "relay") return { ...relays, nextCursor: null };
  if (path === "/orders") {
    const ids = url.searchParams.get("sessionIds")?.split(",");
    return { items: kind === null || kind === "order" ? orders.filter((copy) => ids?.includes(copy.session.id) ?? true) : [], nextCursor: null, refusals: [] };
  }
  if (path === "/line") return line;
  return path === "/resumes" ? { resumes } : {};
}

// the server's page: queue order from the cursor on, and the last row's position while more follow
function getItemPage(items: QueueFixture["items"], after: number, limit: number) {
  const rest = items.filter((item) => item.queuePosition > after).sort((a, b) => a.queuePosition - b.queuePosition);
  return { items: rest.slice(0, limit), nextCursor: rest.length > limit ? rest[limit - 1]!.queuePosition : null };
}

// an answer that lands when the test says so
function hold<T>(): { held: Promise<T>; land: (value: T) => Promise<void> } {
  let release: (value: T) => void = () => undefined;
  const held = new Promise<T>((done) => { release = done; });
  const land = async (value: T) => {
    await React.act(async () => release(value));
    await settle();
  };
  return { held, land };
}

// a slow link for the reads `isHeld` picks: each carries the state it was asked in and lands when the test says so
function holdReads(isHeld: (url: URL) => boolean, read: Read = getRead): () => Promise<void> {
  const { held, land } = hold<void>();
  page.read = async (url) => {
    const body = read(url);
    if (isHeld(url)) await held;
    return body;
  };
  return land;
}

// every stubbed answer settles in microtasks → one macrotask lets a whole read, and the reads it starts, land
const settle = () => React.act(async () => { await new Promise((done) => setTimeout(done, 0)); });

async function openPage(hash = "#queue", Screen = ScreenQueue): Promise<void> {
  window.history.replaceState(null, "", hash);
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(Screen)));
  await settle();
}

// a check whose reads are held stays open → started, never awaited
async function checkPage(): Promise<void> {
  await React.act(async () => { void page.check(); });
  await settle();
}

const getName = (control: Element) => (control.getAttribute("aria-label") ?? control.textContent ?? "").trim();

function getControls(name: string | RegExp): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("button, [role=option], input[type=checkbox]"))
    .filter((one) => (typeof name === "string" ? getName(one).includes(name) : name.test(getName(one))));
}

function getControl(name: string | RegExp): HTMLElement {
  const [control] = getControls(name);
  assert.ok(control, `no control named ${String(name)} on the page`);
  return control;
}

async function press(name: string | RegExp): Promise<void> {
  const control = getControl(name);
  await React.act(async () => control.click());
  await settle();
}

// on the open sheet of a relay
async function redact(): Promise<void> {
  await press("Redact text");
  // the dialog's own button stands after the one that opened it
  await React.act(async () => getControls(/^Redact text$/).at(-1)!.click());
  await settle();
}

const isDrawn = (node: Element) => node.closest("[hidden], .hidden") === null;
const isRelayRead = (url: URL) => url.searchParams.get("kind") === "relay";

// the server's reads once every copy of a relay (named by its first one) was redacted: the open list no longer holds it
function getRedactedFixture(firstId: number = RELAY_ROW_IDS.one): QueueFixture {
  const { items, relays, ...rest } = getRelayRowFixture();
  const text = "[relay text redacted by the owner]";
  const { sendId } = relays.items.find((copy) => copy.id === firstId)!;
  const redactCopy = (copy: (typeof items)[number]) => ({ ...copy, title: text, body: text, relay: { ...copy.relay!, redaction: { at: new Date(FIXTURE_NOW).toISOString(), length: 64 } } });
  const isRedacted = (copy: (typeof items)[number]) => copy.sendId === sendId;
  return { ...rest, items: items.filter((copy) => !isRedacted(copy)), relays: { ...relays, items: relays.items.map((copy) => (isRedacted(copy) ? redactCopy(copy) : copy)) } };
}

// what a relay (named by its first copy) says, line by line
const getRelayLines = (firstId: number) => getRelayRowFixture().relays.items.find((copy) => copy.id === firstId)!.body.split("\n");

// the numbers of the listed reports (buildReports)
const getListed = () => Array.from(document.querySelectorAll("[role=option]")).map((row) => Number(/Report (\d+)\./.exec(getName(row))?.[1]));

// every open report loaded by Show more, past the rows a re-read of the list brings (LIST_Q.MAX)
const ALL_OPEN = 250;
async function openWholeList(): Promise<void> {
  page.fixture.items = buildReports(ALL_OPEN);
  await openPage();
  for (let pages = 0; pages < 2; pages += 1) await press("Show more");
  assert.equal(getListed().length, ALL_OPEN);
}

function getBox(label: RegExp): HTMLTextAreaElement {
  const box = Array.from(document.querySelectorAll("textarea")).find((one) => label.test(one.labels?.[0]?.textContent ?? ""));
  assert.ok(box, `no box labelled ${String(label)} on the page`);
  return box;
}

// every text drawn since the call, one that a later render took away again included
function watchText(): () => string {
  const drawn: Array<string | null> = [];
  const observer = new window.MutationObserver((records) => {
    for (const { oldValue, addedNodes, removedNodes } of records) drawn.push(oldValue, ...[...addedNodes, ...removedNodes].map((node) => node.textContent));
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
  return () => {
    observer.disconnect();
    return [...drawn, document.body.textContent].join("\n");
  };
}

const setNativeValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;

async function type(label: RegExp, text: string): Promise<void> {
  const box = getBox(label);
  // a browser gives a read-only box no key
  if (box.readOnly) return;
  await React.act(async () => {
    setNativeValue.call(box, text);
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

const getOptions = () => Array.from(document.querySelectorAll<HTMLInputElement>("input[type=radio]"));
const getCode = (option: HTMLInputElement) => (option.labels?.[0]?.textContent ?? "").slice(0, 2);
const pick = (code: string) => React.act(async () => getOptions().find((option) => getCode(option) === code)?.click());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const buildImage = (name: string) => ({ name, size: 48_211, slice: () => ({ arrayBuffer: async () => PNG.buffer }) });

async function addImage(label: RegExp, name: string): Promise<void> {
  const picker = getBox(label).parentElement!.querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(picker, "files", { value: [buildImage(name)], configurable: true });
  await React.act(async () => { picker.dispatchEvent(new window.Event("change", { bubbles: true })); });
  await settle();
}

// an image dropped on the box, or pasted into it
async function transferImage(label: RegExp, name: string, by: "drop" | "paste"): Promise<void> {
  const event = new window.Event(by, { bubbles: true, cancelable: true });
  Object.defineProperty(event, by === "drop" ? "dataTransfer" : "clipboardData", { value: { types: ["Files"], files: [buildImage(name)] } });
  await React.act(async () => { getBox(label).dispatchEvent(event); });
  await settle();
}

const getAttached = () => Array.from(document.querySelectorAll('[aria-label="Attached images"] img')).map((image) => image.getAttribute("alt"));

describe("what the owner wrote on an item put off for later", () => {
  const NOTE = "hold this until the Friday release";
  const rows = [
    { name: "a decision's note and picked option", item: decision, picks: ["R2"], box: /your own answer or a note/i, later: /^Answer later$/ },
    { name: "a report's order", item: report, picks: [], box: /on this report/i, later: /^Read later$/ },
  ];
  const getPicks = () => getOptions().filter((option) => option.checked).map(getCode);

  for (const row of rows) {
    test(`opened again, the item still holds ${row.name}`, async () => {
      const { item } = row;
      // the server moves the item behind every other one
      page.reply = () => {
        page.fixture.items = [...restItems.filter((one) => one !== item), { ...item, queuePosition: 900, deferCount: 1 }];
        return answer({ ok: true });
      };
      await openPage(`#queue?item=${item.id}`);
      for (const code of row.picks) await pick(code);
      await type(row.box, NOTE);

      await press(row.later);
      await press(item.title);

      assert.deepEqual(page.posts.map((post) => post.path), [`/items/${item.id}/later`]);
      assert.deepEqual({ text: getBox(row.box).value, picks: getPicks() }, { text: NOTE, picks: row.picks });
    });
  }
});

// a notification's click opens a new tab at the one new item, or at the list
describe("the page a notification leads to", () => {
  const CLOSED = "This item is already closed.";
  const openItems = restItems.filter((item) => item.status === "open");
  const isSaidClosed = () => document.body.textContent!.includes(CLOSED);
  const getSheet = () => document.querySelector(".queue-sheet");
  // an ended item: out of the list, still answered by its own number
  const endItem = (id: number, status: string) => {
    page.fixture.items = restItems.filter((item) => item.id !== id);
    page.read = (url) => (getPath(url) === `/items/${id}` ? { ...decision, id, status } : getRead(url));
  };

  for (const item of openItems) {
    test(`the open ${item.kind} "${item.title}" is shown with nothing picked, no focus moved and no key that answers it`, async () => {
      await openPage(`#queue?item=${item.id}`);
      assert.ok(getSheet()?.textContent?.includes(item.title));
      assert.ok(getSheet()?.textContent?.includes(item.session.name), "the asking session stands on it");

      for (const key of ["Enter", " ", "Escape", "1", "2", "y", "a", "r"]) {
        for (const metaKey of [false, true]) {
          await React.act(async () => { document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true })); });
        }
      }
      await settle();

      // plain values: a failed comparison of nodes prints the whole document and never ends
      assert.equal(document.activeElement?.tagName, "BODY");
      assert.equal(getOptions().filter((option) => option.checked).length, 0);
      assert.deepEqual(Array.from(document.querySelectorAll("textarea")).map((box) => box.value).filter(Boolean), []);
      assert.deepEqual(page.posts, []);
    });
  }

  test("each opening shows the item as the server has it at that moment", async () => {
    await openPage(`#queue?item=${decision.id}`);
    await React.act(async () => page.root?.unmount());
    page.fixture.items = restItems.map((item) => (item === decision ? { ...decision, body: "The lock now takes nine minutes." } : item));

    await openPage(`#queue?item=${decision.id}`);

    assert.ok(getSheet()?.textContent?.includes("The lock now takes nine minutes."));
  });

  test("several new items lead to the list, with no item opened", async () => {
    await openPage("#queue");
    assert.deepEqual([getSheet() === null, isSaidClosed()], [true, false]);
  });

  test("an item closed by then is said to be closed, above the list, until the owner opens another", async () => {
    endItem(decision.id, "delivered");
    await openPage(`#queue?item=${decision.id}`);
    const line = Array.from(document.querySelectorAll("p")).find((one) => one.textContent === CLOSED);
    assert.ok(line && line.compareDocumentPosition(document.querySelector("[role=listbox]")!) & window.Node.DOCUMENT_POSITION_FOLLOWING);

    await press(report.title);
    await press(/^Back to the list/);
    assert.equal(isSaidClosed(), false);
  });

  test("a closed item among the loaded done ones shows its sheet, which says how it ended", async () => {
    const done = getDoneFixture().done!.find((one) => one.kind === "decision")!;
    page.read = (url) => {
      if (getPath(url) === `/items/${done.id}`) return done;
      return getPath(url) === "/orders" && url.searchParams.get("kind") === "item" ? { items: [done], nextCursor: null, refusals: [] } : getRead(url);
    };
    await openPage(`#queue?item=${done.id}`);
    assert.deepEqual([getSheet()?.textContent?.includes(done.title), isSaidClosed()], [true, false]);
  });

  test("an open item behind the loaded rows is opened, never called closed", async () => {
    page.fixture.items = buildReports(120);
    await openPage("#queue?item=1120");
    assert.ok(getSheet()?.textContent?.includes("Report 120."));
    assert.equal(isSaidClosed(), false);
  });

  describe("an open item behind the loaded rows", () => {
    const LOADED = 100;
    // the server's part of an item's end: out of the open list, still answered by its own number
    const endReport = (number: number) => {
      const ended = page.fixture.items.find((item) => item.queuePosition === number)!;
      page.fixture.items = page.fixture.items.filter((item) => item !== ended);
      page.read = (url) => (getPath(url) === `/items/${ended.id}` ? { ...ended, status: "seen" } : getRead(url));
    };
    const ends = [
      { name: "stays while it is open", end: async () => undefined, isKept: true },
      { name: "leaves it once the owner marked it as read", end: () => press(/^Mark as read$/), isKept: false },
      { name: "leaves it once it was handled elsewhere", end: async (number: number) => endReport(number), isKept: false },
    ];
    // 250: more than one read of the list brings, so no re-read ever reaches the item
    for (const open of [120, 250]) {
      for (const { name, end, isKept } of ends) {
        test(`with ${open} open, ${name}, and the checks make the list no longer`, async () => {
          page.fixture.items = buildReports(open);
          page.reply = () => {
            endReport(open);
            return answer({ ok: true });
          };
          await openPage(`#queue?item=${1000 + open}`);
          await end(open);
          for (let checks = 0; checks < 3; checks += 1) await checkPage();

          const loaded = Array.from({ length: LOADED }, (_, index) => index + 1);
          assert.deepEqual(getListed(), isKept ? [...loaded, open] : loaded);
        });
      }
    }

    test("is no arrival when the list's own read reaches it", async () => {
      page.fixture.items = buildReports(LOADED + 1);
      await openPage(`#queue?item=${1000 + LOADED + 1}`);
      page.fixture.items = page.fixture.items.slice(1);
      await checkPage();

      assert.deepEqual(getListed(), page.fixture.items.map((item) => item.queuePosition));
      assert.doesNotMatch(document.body.textContent!, /New report from/);
    });

    test("does not come back once it was handled after the list's own read had reached it", async () => {
      page.fixture.items = buildReports(LOADED + 1);
      await openPage(`#queue?item=${1000 + LOADED + 1}`);
      page.fixture.items = page.fixture.items.slice(1);
      await checkPage();
      page.fixture.items = page.fixture.items.slice(0, -1);
      page.read = (url) => (getPath(url).startsWith("/items/") ? neverAnswer() : getRead(url));
      await checkPage();

      assert.deepEqual(getListed(), page.fixture.items.map((item) => item.queuePosition));
    });

    // the device's gate refuses the read of one item, and each refusal leaves an audit row
    test("is not asked for on a registered device's page", async () => {
      const asked: string[] = [];
      page.fixture.items = buildReports(120);
      page.read = (url) => {
        asked.push(getPath(url));
        return getRead(url);
      };
      dom.reconfigure({ url: "https://owner-mac.local/#queue" });
      await openPage("#queue?item=1120");
      await checkPage();

      assert.deepEqual([asked.filter((path) => path.startsWith("/items/")), getListed().length, isSaidClosed()], [[], LOADED, false]);
    });
  });

  describe("on a registered device, whose page may not read a single item", () => {
    const done = { ...getDoneFixture().done!.find((one) => one.kind === "decision")!, title: "Which day the archive runs" };
    const getSaidCount = () => Array.from(document.querySelectorAll("p")).filter((one) => one.textContent === CLOSED).length;
    let asked: string[] = [];
    /** Opens the item's address with `done` among the Done rows. */
    const openOnDevice = async (id: number) => {
      asked = [];
      page.read = (url) => {
        asked.push(getPath(url));
        return getPath(url) === "/orders" && url.searchParams.get("kind") === "item" ? { items: [done], nextCursor: null, refusals: [] } : getRead(url);
      };
      dom.reconfigure({ url: "https://owner-mac.local/#queue" });
      await openPage(`#queue?item=${id}`);
      await checkPage();
    };
    const getLanding = () => ({
      sheet: [decision, done].find((item) => getSheet()?.textContent?.includes(item.title))?.id ?? null, said: getSaidCount(),
      focus: document.activeElement?.tagName, picked: getOptions().filter((option) => option.checked).length, posts: page.posts,
      reads: asked.filter((path) => path.startsWith("/items/")),
    });
    const untouched = { focus: "BODY", picked: 0, posts: [], reads: [] };

    test("an open item in the list is opened, with nothing chosen and no focus moved", async () => {
      await openOnDevice(decision.id);
      assert.deepEqual(getLanding(), { sheet: decision.id, said: 0, ...untouched });
    });

    test("a closed one among the Done rows is opened and said to be closed, until the owner leaves it", async () => {
      await openOnDevice(done.id);
      assert.deepEqual(getLanding(), { sheet: done.id, said: 1, ...untouched });

      // the sheet's own way back: the Sessions view has one of the same name, earlier in the document
      await React.act(async () => getSheet()!.querySelector<HTMLElement>(".queue-back button")!.click());
      await settle();
      assert.deepEqual([getSheet(), getSaidCount()], [null, 0]);

      await press(done.title);
      assert.deepEqual([getSheet()?.textContent?.includes(done.title), getSaidCount()], [true, 0]);
    });

    test("one in neither leaves the list alone", async () => {
      await openOnDevice(424_242);
      assert.deepEqual(getLanding(), { sheet: null, said: 0, ...untouched });
      assert.ok(document.querySelectorAll("[role=option]").length > 0);
    });
  });

  const unsaid = [
    { name: "a number no item has", hash: "#queue?item=424242", read: getRead },
    { name: "an item whose own read fails", hash: "#queue?item=424242", read: (url: URL) => { if (getPath(url) === "/items/424242") throw new Error("no connection"); return getRead(url); } },
    { name: "an open item the account filter hides", hash: `#queue?profile=another-account&item=${decision.id}`, read: getRead },
  ];
  for (const { name, hash, read } of unsaid) {
    test(`${name} is not called closed`, async () => {
      page.read = read;
      await openPage(hash);
      assert.deepEqual([getSheet() === null, isSaidClosed()], [true, false]);
    });
  }
});

const ORDER_BOX = /^New order to /;
const SEND = /^Send to /;
const getSent = () => page.posts.filter((post) => post.path === "/messages/send").map(({ body }) => body);

// the first order is answered when the test says so, every later one at once
function holdFirstSend(): () => Promise<void> {
  const { held, land } = hold<Response>();
  let images = 0;
  page.reply = ({ path }) => {
    if (path === "/images") return answer({ id: `image-${++images}` }, 201);
    return getSent().length === 1 ? held : answer({ items: [{ id: 92 }] }, 201);
  };
  return () => land(answer({ items: [{ id: 91 }] }, 201));
}

describe("recipients ticked after an Account filter was left", () => {
  test("stay ticked when that account's session list lands late, and the order goes to all of them", async () => {
    const personal = <T extends { profileLabel: string }>(session: T): T => ({ ...session, profileLabel: "personal" });
    const { items, sessions } = page.fixture;
    page.fixture.sessions = sessions.map((row) => (row.name === "harbor" ? personal(row) : row));
    page.fixture.items = items.map((item) => (item.session.name === "harbor" ? { ...item, session: personal(item.session) } : item));
    const land = holdReads((url) => url.searchParams.get("profile") === "personal" && getPath(url) === "/sessions");
    await openPage();
    await press(/^Account/);
    await press(/^personal$/);
    await press("Reset filters");
    for (const name of ["harbor", "quartz"]) await press(`Select ${name}`);

    await land();

    await type(ORDER_BOX, "continue");
    await press(SEND);
    assert.deepEqual(getSent().map((order) => order.sessionIds), [[FIXTURE_SESSION_IDS.harbor, FIXTURE_SESSION_IDS.quartz]]);
  });
});

describe("Show more on a slow link, with the page's own check answered first", () => {
  const SHOW_MORE = /^(Show more|Loading…)$/;
  const all = buildReports(120);
  // `ended` = the first rows that leave the queue before the check reads it, so its page reaches that far into the next one
  const rows = [
    { name: "with Show more pressed again", ended: 0, act: () => press(SHOW_MORE) },
    { name: "with rows of the next page already brought by the check", ended: 5, act: async () => undefined },
  ];
  for (const row of rows) {
    test(`${row.name}, each item is listed once and the button says it is loading until its page lands`, async () => {
      page.fixture.items = all;
      const land = holdReads((url) => url.searchParams.has("after"));
      await openPage();
      await press("Show more");
      page.fixture.items = all.slice(row.ended);
      await checkPage();
      const label = getName(getControl(SHOW_MORE));
      await row.act();

      await land();

      assert.deepEqual(getListed(), page.fixture.items.map((item) => item.queuePosition));
      assert.equal(label, "Loading…");
    });
  }

  test("in Done, with Show more pressed again, each refused relay is listed once", async () => {
    // the relay history in two pages, one refusal in the time span of each
    const [firstOfPage] = FORWARDED_RELAY;
    const isEarlier = (copy: { id: number }) => copy.id < firstOfPage!.id;
    const { items, refusals } = getRelayThreadFixture();
    const newest = { items: items.filter((copy) => !isEarlier(copy)), nextCursor: `${Date.parse(firstOfPage!.askedAt) * 1000}:${firstOfPage!.id}`, refusals };
    const earlier = { items: items.filter(isEarlier), nextCursor: null, refusals: [{ ...PAIR_CAP_REFUSAL, at: "2026-11-13T01:00:00.000Z" }] };
    const getHistory = (url: URL) => (url.searchParams.get("kind") !== "relay" ? getRead(url) : url.searchParams.has("before") ? earlier : newest);
    const getRefused = () => getControls("Refused relay");
    const land = holdReads((url) => url.searchParams.has("before"), getHistory);
    await openPage();
    assert.equal(getRefused().length, 1);
    await press("Show more");
    await checkPage();
    await press(SHOW_MORE);

    await land();

    assert.equal(getRefused().length, 2);
  });
});

describe("a relay to three sessions, received by some of them", () => {
  const RELAY = /Relay from harbor/;
  const firstId = RELAY_ROW_IDS.several;
  const ALL_THREE = (["meadow", "atrium", "quartz"] as const).map((name, index) => `${FIXTURE_SESSION_IDS[name].slice(0, 8)} #${firstId + index}`);
  // each To line of the open sheet: the session's id and its copy's number
  const getRecipients = () => document.body.textContent!.match(/[0-9a-f]{8} #\d+/g);

  test("its row counts every session it went to and how many received it, and its sheet has a To line for each, one received, one lapsed and one still on its way", async () => {
    page.fixture = getRelayRowFixture(["received", "lapsed"]);
    await openPage();
    const row = getName(getControl(RELAY));

    await press(RELAY);

    assert.match(row, /to 3 sessions: .*, 1 of 3, /);
    assert.deepEqual(getRecipients(), ALL_THREE);
  });

  type Ends = Parameters<typeof getRelayRowFixture>[0];
  const isListRead = (url: URL) => getPath(url) === "/items";
  const checks: Array<{ name: string; from: Ends; to: Ends; isLate: (url: URL) => boolean }> = [
    { name: "its first session has received it, the list read landing first", from: [], to: ["received"], isLate: isRelayRead },
    { name: "its first session has received it, the relay read landing first", from: [], to: ["received"], isLate: isListRead },
    { name: "its last two sessions have received it, the relay read landing first", from: ["received"], to: ["received", "received", "received"], isLate: isListRead },
    { name: "its last two sessions have received it, the list read landing first", from: ["received"], to: ["received", "received", "received"], isLate: isRelayRead },
  ];
  for (const check of checks) {
    test(`its row and its open sheet stay and the sheet names all three throughout a check that finds ${check.name}`, async () => {
      const getShown = () => ({ rows: getControls(RELAY).length, to: getRecipients() });
      page.fixture = getRelayRowFixture(check.from);
      await openPage(`#queue?item=${firstId}`);
      const getDrawn = watchText();
      page.fixture = getRelayRowFixture(check.to);
      const land = holdReads(check.isLate);
      await checkPage();
      const whileLate = getShown();

      await land();

      const whole = { rows: 1, to: ALL_THREE };
      assert.deepEqual({ whileLate, landed: getShown() }, { whileLate: whole, landed: whole });
      assert.doesNotMatch(getDrawn(), /This relay left the list|to 2 sessions/);
    });
  }

  // the first page of a relay history whose newer sends push this one behind it → the open list's copies are all the page holds
  const getReadShort: Read = (url) => {
    const { items, refusals } = page.fixture.relays;
    const newer = items.filter((copy) => copy.id < firstId);
    return isRelayRead(url) ? { items: newer, refusals, nextCursor: `${Date.parse(newer[0]!.askedAt) * 1000}:${newer[0]!.id}` } : getRead(url);
  };
  // each opens the sheet and hands back what then changes the copies the page holds, and with them the first one it knows
  const moves = [
    {
      name: "a tick reads a relay page that does not reach it", shown: ALL_THREE.slice(1),
      open: async () => {
        await openPage();
        await press(RELAY);
        page.read = getReadShort;
        return () => press("Select harbor");
      },
    },
    {
      name: "a tick reads a relay page that does not reach it, the sheet opened by the address of its first copy", shown: ALL_THREE.slice(1),
      open: async () => {
        await openPage(`#queue?item=${firstId}`);
        page.read = getReadShort;
        return () => press("Select harbor");
      },
    },
    {
      name: "a tick reads a relay page that reaches it, the page it was opened under having missed it", shown: ALL_THREE,
      open: async () => {
        page.read = getReadShort;
        await openPage();
        await press(RELAY);
        page.read = getRead;
        return () => press("Select harbor");
      },
    },
  ];
  for (const move of moves) {
    test(`its open sheet stays, with its focus and as the list's current row, when ${move.name}`, async () => {
      page.fixture = getRelayRowFixture();
      const change = await move.open();
      const focused = document.activeElement;
      const getDrawn = watchText();

      await change();

      assert.deepEqual(getRecipients(), move.shown);
      assert.doesNotMatch(getDrawn(), /This relay left the list/);
      assert.equal(document.activeElement, focused);
      assert.equal(getControl(RELAY).getAttribute("aria-selected"), "true");
    });

    test(`with its sheet closed again it stays the list's current row when ${move.name}`, async () => {
      page.fixture = getRelayRowFixture();
      const change = await move.open();
      await React.act(async () => getControls(/^Back to/).find((one) => one.title.includes("Esc"))!.click());

      await change();

      assert.equal(getControl(RELAY).getAttribute("aria-selected"), "true");
    });
  }

  test("its open sheet says that it left the list once the list no longer holds it and the relay page does not reach it", async () => {
    page.fixture = getRelayRowFixture();
    page.read = getReadShort;
    await openPage();
    await press(RELAY);
    page.fixture = getRelayRowFixture(["received", "received", "received"]);

    await checkPage();

    assert.match(document.body.textContent!, /This relay left the list\./);
  });

  test("a reload opens its sheet again when the relay page read then does not reach it", async () => {
    page.fixture = getRelayRowFixture();
    await openPage();
    await press(RELAY);
    const { hash } = window.location;
    await React.act(async () => page.root?.unmount());
    page.read = getReadShort;

    await openPage(hash);

    assert.deepEqual(getRecipients(), ALL_THREE.slice(1));
  });

  test("the number of its last copy in the address opens its sheet", async () => {
    page.fixture = getRelayRowFixture();
    const land = holdReads(isListRead);
    await openPage(`#queue?item=${firstId + 2}`);

    await land();

    assert.deepEqual(getRecipients(), ALL_THREE);
  });
});

describe("the words of a relay that the list was read without", () => {
  const { one, several } = RELAY_ROW_IDS;
  const ROWS: Record<number, RegExp> = { [one]: /Relay from .* to meadow/, [several]: /Relay from harbor/ };
  // tooltips and spoken names count too
  const getShown = (id: number) => ({ rows: getControls(ROWS[id]!).length, lines: getRelayLines(id).filter((line) => document.body.innerHTML.includes(line)) });
  const failRelayReads: Read = (url) => (isRelayRead(url) ? answer({ error: "database_unavailable" }, 503) : getRead(url));

  const ends = [
    { name: "redacted from another tab", id: one, fixture: getRedactedFixture(one), landed: [] },
    { name: "to three sessions, one of which had received it, redacted from another tab", id: several, fixture: getRedactedFixture(several), landed: [] },
    { name: "received by the last of its sessions", id: several, fixture: getRelayRowFixture(["received", "received", "received"]), landed: getRelayLines(several) },
  ];
  for (const end of ends) {
    test(`are off the page while the relay reads fail, its row and its open sheet staying, and stand as the next good one has them: a relay ${end.name}`, async () => {
      page.fixture = getRelayRowFixture();
      await openPage(`#queue?item=${end.id}`);
      const before = getShown(end.id);
      page.fixture = end.fixture;
      page.read = failRelayReads;
      await checkPage();
      const whileFailing = getShown(end.id);
      page.read = getRead;

      await checkPage();

      assert.deepEqual({ before, whileFailing, landed: getShown(end.id) }, { before: { rows: 1, lines: getRelayLines(end.id) }, whileFailing: { rows: 1, lines: [] }, landed: { rows: 1, lines: end.landed } });
      assert.doesNotMatch(document.body.textContent!, /This relay left the list/);
    });
  }

  test("stay off its open sheet once newer relays push it past the relay read's end", async () => {
    page.fixture = getRelayRowFixture();
    await openPage(`#queue?item=${one}`);
    page.fixture = getRedactedFixture(one);
    page.read = failRelayReads;
    await checkPage();
    page.read = (url) => (isRelayRead(url) ? { items: [], nextCursor: null, refusals: [] } : getRead(url));

    await checkPage();

    assert.match(document.body.textContent!, /This relay left the list\./);
    assert.deepEqual(getShown(one), { rows: 0, lines: [] });
  });

  test("leave its open sheet when no relay read has brought the relay yet", async () => {
    page.fixture = getRelayRowFixture();
    page.read = failRelayReads;
    await openPage(`#queue?item=${one}`);
    const before = getShown(one);
    page.fixture = getRedactedFixture(one);

    await checkPage();

    assert.match(document.body.textContent!, /This relay left the list\./);
    assert.deepEqual([before, getShown(one)], [{ rows: 1, lines: getRelayLines(one) }, { rows: 0, lines: [] }]);
  });

  test("stay on the open sheet of a relay that had ended, once a tick reads a relay page that does not reach it", async () => {
    page.fixture = getRelayRowFixture(["received", "received", "received"]);
    await openPage(`#queue?item=${several}`);
    page.read = (url) => (isRelayRead(url) ? { items: [], nextCursor: null, refusals: [] } : getRead(url));

    await press("Select harbor");

    assert.match(document.body.textContent!, /This relay left the list\./);
    assert.deepEqual(getShown(several), { rows: 0, lines: getRelayLines(several) });
  });

  test("stay while the list still holds the copy for another of its sessions", async () => {
    page.fixture = getRelayRowFixture([]);
    await openPage(`#queue?item=${several}`);
    page.fixture = getRelayRowFixture(["received", "received"]);
    page.read = failRelayReads;

    await checkPage();

    assert.deepEqual(getShown(several), { rows: 1, lines: getRelayLines(several) });
    // the row's title is the relay's first line
    assert.ok(getName(getControl(ROWS[several]!)).includes(getRelayLines(several)[0]!));
  });
});

describe("a list of more open items than one read brings, every one of them loaded", () => {
  const PUT_OFF = 5;
  const reordered = [...buildReports(ALL_OPEN).map((item) => item.queuePosition).filter((number) => number !== PUT_OFF), PUT_OFF];
  const links = [
    { name: "put off for later", hold: async () => async () => undefined },
    {
      name: "put off for later while a check asked before it is on its way",
      hold: async () => {
        const land = holdReads(() => true);
        await checkPage();
        return land;
      },
    },
  ];
  for (const link of links) {
    test(`an item ${link.name} stands at the list's end and stays there`, async () => {
      // the server moves the item behind every other one
      page.reply = () => {
        page.fixture.items = page.fixture.items.map((item) => (item.queuePosition === PUT_OFF ? { ...item, queuePosition: ALL_OPEN + 1, deferCount: 1 } : item));
        return answer({ ok: true });
      };
      await openWholeList();
      await press(`Report ${PUT_OFF}.`);
      const land = await link.hold();

      await press(/^Read later$/);
      await land();
      const listed = getListed();
      await checkPage();

      assert.deepEqual(page.posts.map((post) => post.path), [`/items/${1000 + PUT_OFF}/later`]);
      assert.deepEqual({ afterAct: listed, afterCheck: getListed() }, { afterAct: reordered, afterCheck: reordered });
    });
  }

  test("an item posted since stands at the list's end once a check has read it, and the page says it is new", async () => {
    await openWholeList();
    page.fixture.items = buildReports(ALL_OPEN + 1);

    await checkPage();

    assert.deepEqual(getListed(), page.fixture.items.map((item) => item.queuePosition));
    assert.match(document.body.textContent!, new RegExp(`New report from .+: Report ${ALL_OPEN + 1}\\.`));
  });
});

describe("the Orders thread of ticks whose orders are not read yet", () => {
  const isOrderRead = (url: URL) => getPath(url) === "/orders" && !url.searchParams.has("kind");
  const LOADING = "Loading orders…";
  const getEmptyLines = (text: string) => text.match(/No orders to .+? yet/g) ?? [];
  const getShownLines = () => getEmptyLines(document.body.textContent!);

  // quartz and atrium have no order, harbor has one
  async function openQuartz(): Promise<void> {
    page.fixture.orders = page.fixture.orders.filter((copy) => copy.session.name === "harbor");
    await openPage(`#queue?to=${FIXTURE_SESSION_IDS.quartz}`);
    assert.deepEqual(getShownLines(), ["No orders to quartz yet"]);
  }

  const rows = [
    { name: "a session with no order", ticked: "atrium", lines: ["No orders to atrium and quartz yet"] },
    { name: "a session with an order", ticked: "harbor", lines: [] },
  ];
  for (const row of rows) {
    test(`ticking ${row.name} beside an empty thread draws no line for both before their answer`, async () => {
      await openQuartz();
      const land = holdReads(isOrderRead);
      const getDrawn = watchText();
      await press(`Select ${row.ticked}`);

      assert.deepEqual(getEmptyLines(getDrawn()).filter((line) => line.includes(row.ticked)), []);
      assert.ok(document.body.textContent!.includes(LOADING));

      await land();
      assert.deepEqual(getShownLines(), row.lines);
    });
  }

  test("the page's own check leaves an empty thread's line standing", async () => {
    await openQuartz();
    holdReads(isOrderRead);
    const getDrawn = watchText();
    await checkPage();

    assert.equal(getDrawn().includes(LOADING), false);
    assert.deepEqual(getShownLines(), ["No orders to quartz yet"]);
  });

  test("an order taken after the ticks changed leaves the thread of the new ticks as it stands", async () => {
    await openQuartz();
    const land = holdFirstSend();
    await type(ORDER_BOX, "continue");
    await press(SEND);
    await press("Select atrium");

    await land();

    assert.deepEqual(getShownLines(), ["No orders to atrium and quartz yet"]);
  });
});

describe("what joins the order box while an order is being sent", () => {
  const SENT = "continue";

  // the box's text after each change the owner makes · `left` = the words no order has carried yet
  const rows = [
    { name: "nothing typed leaves the box empty", typed: [], left: "" },
    { name: "a new order typed over the sent one stays whole", typed: ["then run the tests"], left: "then run the tests" },
    { name: "words added after the sent order stay without it", typed: ["continue\nthen run the tests"], left: "then run the tests" },
    { name: "a new order that opens with the sent words stays whole", typed: ["", "continue on the other branch"], left: "continue on the other branch" },
    { name: "the sent order typed back as it was is no new order", typed: ["continu", "continue"], left: "" },
  ];
  for (const row of rows) {
    test(`${row.name}, and the next order carries that alone`, async () => {
      const land = holdFirstSend();
      await openPage(`#queue?to=${FIXTURE_SESSION_IDS.harbor}`);
      await type(ORDER_BOX, SENT);
      await press(SEND);
      for (const text of row.typed) await type(ORDER_BOX, text);

      await land();

      assert.equal(getBox(ORDER_BOX).value, row.left);
      await press(SEND);
      assert.deepEqual(getSent().map((order) => order.text), [SENT, row.left].filter(Boolean));
    });
  }

  test("an image added meanwhile stays, the sent one goes, and the next order carries the new one alone", async () => {
    const land = holdFirstSend();
    await openPage(`#queue?to=${FIXTURE_SESSION_IDS.harbor}`);
    await type(ORDER_BOX, SENT);
    await addImage(ORDER_BOX, "before.png");
    await press(SEND);
    await addImage(ORDER_BOX, "after.png");

    await land();

    assert.deepEqual(getAttached(), ["after.png"]);
    await type(ORDER_BOX, "see the red box");
    await press(SEND);
    assert.deepEqual(getSent().map((order) => order.attachmentIds), [["image-1"], ["image-2"]]);
  });
});

describe("an item's box while its act is on the way", () => {
  const REPORT_BOX = /on this report/i;
  const DECISION_BOX = /your own answer or a note/i;
  const getWritten = (label: RegExp) => ({ text: getBox(label).value, images: getAttached() });
  async function sendOrder(image?: string): Promise<void> {
    await type(REPORT_BOX, "merge it");
    if (image !== undefined) await addImage(REPORT_BOX, image);
    await press(/^Send order$/);
  }

  // the box goes with the item once one of these is taken → nothing it took meanwhile could be sent
  const rows = [
    { name: "a report's order", item: report, box: REPORT_BOX, act: () => sendOrder() },
    { name: "a report's order that waits for an upload", item: report, box: REPORT_BOX, act: () => sendOrder("before.png") },
    { name: "a report marked as read", item: report, box: REPORT_BOX, act: () => press(/^Mark as read$/) },
    { name: "a decision's answer", item: decision, box: DECISION_BOX, act: async () => { await pick("R1"); await press(/^Send answer$/); } },
  ];
  for (const row of rows) {
    test(`${row.name}: the box takes no words and no image that would be lost with it`, async () => {
      page.reply = neverAnswer;
      await openPage(`#queue?item=${row.item.id}`);
      await row.act();
      const written = getWritten(row.box);

      await type(row.box, "then run the tests");
      await addImage(row.box, "picked.png");
      await transferImage(row.box, "dropped.png", "drop");
      await transferImage(row.box, "pasted.png", "paste");

      assert.deepEqual(getWritten(row.box), written);
    });
  }

  // put off, the item stays open and its draft waits with it
  const laters = [
    { name: "Read later", item: report, box: REPORT_BOX },
    { name: "Answer later", item: decision, box: DECISION_BOX },
  ];
  const links = [
    { name: "is on its way", reply: neverAnswer },
    { name: "was taken and the read after it failed", reply: () => { page.read = () => { throw new Error("no connection"); }; return answer({ ok: true }); } },
  ];
  for (const { name, item, box } of laters) {
    for (const link of links) {
      test(`${name} ${link.name}: the box takes words, a picked image and a dropped one`, async () => {
        // with no other open item the sheet stays on this one
        page.fixture.items = [item];
        page.reply = ({ path }) => (path === "/images" ? answer({ id: "image-1" }, 201) : link.reply());
        await openPage(`#queue?item=${item.id}`);
        await press(new RegExp(`^${name}$`));

        await type(box, "then run the tests");
        await addImage(box, "picked.png");
        await transferImage(box, "dropped.png", "drop");

        assert.deepEqual(getWritten(box), { text: "then run the tests", images: ["picked.png", "dropped.png"] });
      });
    }
  }

  test("a report's order the monitor refused leaves its words in the box, and the box takes more", async () => {
    page.reply = () => answer({ error: "refused", reason: "the session has ended" }, 422);
    await openPage(`#queue?item=${report.id}`);
    await sendOrder();
    const { text } = getWritten(REPORT_BOX);

    await type(REPORT_BOX, `${text} on Friday`);

    assert.equal(getWritten(REPORT_BOX).text, "merge it on Friday");
  });
});

describe("an image removed while its order waits for an upload", () => {
  const orderBox = { hash: `#queue?to=${FIXTURE_SESSION_IDS.harbor}`, box: ORDER_BOX, send: SEND, path: "/messages/send" };
  const reportBox = { hash: `#queue?item=${report.id}`, box: /on this report/i, send: /^Send order$/, path: `/items/${report.id}/reply` };
  const stored = () => answer({ id: "image-slow" }, 201);
  // quick.png is stored before the press, slow.png is answered with `upload` after the removal
  const rows = [
    { name: "from the order box, the image still uploading", ...orderBox, removed: "slow.png", upload: stored, left: ["image-quick"] },
    { name: "from the order box, an image whose upload then fails", ...orderBox, removed: "slow.png", upload: () => answer({ error: "server" }, 500), left: ["image-quick"] },
    { name: "from a report, an image already uploaded", ...reportBox, removed: "quick.png", upload: stored, left: ["image-slow"] },
  ];
  for (const row of rows) {
    test(`${row.name}: the order goes out without it`, async () => {
      const slow = hold<Response>();
      const uploads = [answer({ id: "image-quick" }, 201), slow.held];
      page.reply = ({ path }) => (path === "/images" ? uploads.shift()! : answer({ items: [{ id: 91 }] }, 201));
      await openPage(row.hash);
      await type(row.box, "see the red box");
      await addImage(row.box, "quick.png");
      await addImage(row.box, "slow.png");
      await press(row.send);

      await press(`Remove ${row.removed}`);
      await slow.land(row.upload());

      const sent = page.posts.filter((post) => post.path !== "/images");
      assert.deepEqual(sent.map((post) => [post.path, post.body.attachmentIds]), [[row.path, row.left]]);
    });
  }
});

describe("where the owner writes once an order was taken", () => {
  const ANSWER_BOX = /your own answer or a note/i;
  // what the owner does while the order is on its way, after pressing Send
  const rows = [
    { name: "a decision's answer box the owner went to keeps the caret", move: async () => { await press(decision.title); getBox(ANSWER_BOX).focus(); }, at: ANSWER_BOX },
    { name: "from the pressed Send the caret returns to the order box", move: async () => undefined, at: ORDER_BOX },
    { name: "with nothing focused the caret returns to the order box", move: async () => getControl("Sending…").blur(), at: ORDER_BOX },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const land = holdFirstSend();
      await openPage(`#queue?to=${FIXTURE_SESSION_IDS.harbor}`);
      await type(ORDER_BOX, "continue");
      getControl(SEND).focus();
      await press(SEND);
      await row.move();

      await land();

      assert.equal(document.activeElement?.id, getBox(row.at).id);
    });
  }
});

describe("where the keyboard is once a report's order was taken and its sheet has closed", () => {
  const next = restItems.find((one) => one.kind === "report" && one.status === "open" && one !== report)!;
  const rows = [
    { name: "on the sheet of the next open item", items: restItems, at: next.title },
    { name: "with nothing open left, on the report's row in the list", items: [report, ...restItems.filter((one) => one.status !== "open")], at: `#${report.id}` },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      page.fixture.items = row.items;
      page.reply = () => {
        page.fixture.items = row.items.map((one) => (one === report ? { ...one, status: "answered" as const, answeredAt: one.askedAt } : one));
        return answer({ ok: true });
      };
      await openPage(`#queue?item=${report.id}`);
      await type(/on this report/i, "merge it");
      getControl(/^Send order$/).focus();

      await press(/^Send order$/);

      const focused = document.activeElement!;
      assert.deepEqual({ isLost: focused === document.body, isThere: getName(focused).includes(row.at) }, { isLost: false, isThere: true }, getName(focused).slice(0, 80));
    });
  }
});

describe("an act on one item beside an act on another", () => {
  const refuse = (reason: string) => answer({ error: "refused", reason }, 422);
  const getRefusal = (text: string | null) => /Refused: [^.]+\./.exec(text ?? "")?.[0] ?? null;

  // one order to three sessions, on its way · the same order received by none
  const names = ["harbor", "quartz", "meadow"] as const;
  const copies = buildSentCopies(11, { sendId: "9e8d7c6b-5a49-4382-a716-1f0e2d3c4b11", sessionIds: names.map((name) => FIXTURE_SESSION_IDS[name]), text: "rebase on main", images: [] });
  const notReceived = copies.map((copy) => ({ ...copy, status: "unacked" as const, deviation: "unacked" as const, canResend: true }));
  const getRecipients = () => document.querySelector('[aria-label="Recipients"]')!.textContent!.split(new RegExp(`(?=${names.join("|")})`));

  test("Resend to several says under each refused recipient why, and nothing under the taken one", async () => {
    page.fixture.orders = notReceived;
    page.reply = ({ path }) => {
      if (path === "/items/11/resend") return refuse("the session has ended");
      if (path === "/items/12/resend") return refuse("its folder is gone");
      page.fixture.orders = page.fixture.orders.map((copy) => (copy.id === 13 ? copies[2]! : copy));
      return answer({ ok: true });
    };
    await openPage();

    await press("Resend to 3");

    assert.deepEqual(getRecipients().map(getRefusal), ["Refused: the session has ended.", "Refused: its folder is gone.", null]);
  });

  test("while Resend to several is on its way, pressing Resend on its last recipient sends no copy twice", async () => {
    const { held, land } = hold<Response>();
    page.fixture.orders = notReceived;
    page.reply = ({ path }) => (path === "/items/11/resend" ? held : answer({ ok: true }));
    await openPage();
    await press("Resend to 3");

    const resends = getControls(/^Resend(ing…)?$/).filter((one) => one.closest('[aria-label="Recipients"]'));
    await React.act(async () => resends.at(-1)!.click());
    await land(answer({ ok: true }));

    assert.deepEqual(page.posts.map(({ path }) => path).sort(), copies.map(({ id }) => `/items/${id}/resend`));
  });

  test("a Resend that failed says nothing more under a recipient whose session received the order after all", async () => {
    page.fixture.orders = notReceived;
    page.reply = ({ path }) => {
      if (path === "/items/11/resend") throw new Error("connection lost");
      return refuse("the session has ended");
    };
    await openPage();
    await press("Resend to 3");

    page.fixture.orders = [...copies.slice(0, 2).map((copy) => ({ ...copy, status: "delivered" as const, deliveredAt: "2026-11-13T05:59:00.000Z" })), notReceived[2]!];
    await checkPage();

    const shown = getRecipients().map((text) => ({ isReceiptLast: /Received · 05:59$/.test(text), refusal: getRefusal(text) }));
    assert.deepEqual(shown, [{ isReceiptLast: true, refusal: null }, { isReceiptLast: true, refusal: null }, { isReceiptLast: false, refusal: "Refused: the session has ended." }]);
  });

  describe("a Resend cut off on its way", () => {
    const NO_ANSWER = /did not answer/;
    const fixture = getAnswerNotReceivedFixture();
    const listed = fixture.items.find((one) => one.canResend)!;
    const notReceivedAnswer = { ...listed, closedAt: listed.answeredAt };
    const landed = { ...notReceivedAnswer, status: "answered", deviation: null, canResend: false, nextAttempt: notReceivedAnswer.nextAttempt + 1 };
    // where the page's next check finds the answer
    const reads = [
      { name: "still says so while that Resend is to be made again", item: notReceivedAnswer, isSaid: true },
      { name: "says nothing more once the answer is on its way again", item: landed, isSaid: false },
      { name: "says nothing more once the session received the answer from before the Resend", item: { ...notReceivedAnswer, status: "delivered", deviation: null, canResend: false, deliveredAt: "2026-11-13T05:59:00.000Z" }, isSaid: false },
      { name: "says nothing more once the answer went out again and was missed again", item: { ...landed, status: "unacked", deviation: "unacked" as const, canResend: true }, isSaid: false },
    ];
    for (const row of reads) {
      test(row.name, async () => {
        page.fixture = fixture;
        page.reply = () => { throw new Error("connection lost"); };
        await openPage(`#queue?item=${notReceivedAnswer.id}`);
        await press(/^Resend answer$/);
        assert.match(document.body.textContent!, NO_ANSWER);

        const isDone = row.item.status === "delivered";
        page.fixture = { ...fixture, items: fixture.items.flatMap((one) => (one !== listed ? [one] : isDone ? [] : [row.item])) };
        page.read = (url) => (isDone && url.searchParams.get("kind") === "item" ? { items: [row.item], nextCursor: null } : getRead(url));
        await checkPage();

        // the picked option's words show on the item's sheet alone → the item is still the one on screen
        const shown = document.body.textContent!;
        assert.deepEqual({ isOpen: shown.includes("API 명세 위쪽 안내로"), isSaid: NO_ANSWER.test(shown) }, { isOpen: true, isSaid: row.isSaid });
      });
    }

    test("says nothing more under a recipient once its order is on its way again", async () => {
      page.fixture.orders = notReceived;
      page.reply = () => { throw new Error("connection lost"); };
      await openPage();
      await press("Resend to 3");

      page.fixture.orders = [{ ...copies[0]!, nextAttempt: 2 }, ...notReceived.slice(1)];
      await checkPage();

      assert.deepEqual(getRecipients().map((text) => NO_ANSWER.test(text)), [false, true, true]);
    });
  });

  // the decision's answer goes out, then the report is marked as read, then the decision is opened again
  async function actOnBoth(getAnswer: () => Response | Promise<Response>): Promise<void> {
    page.reply = ({ path }) => {
      if (path === `/items/${decision.id}/answer`) return getAnswer();
      page.fixture.items = restItems.filter((one) => one !== report);
      return answer({ ok: true });
    };
    await openPage(`#queue?item=${decision.id}`);
    await pick("R1");
    await press(/^Send answer$/);
    await press(report.title);
    await press(/^Mark as read$/);
    await press(decision.title);
  }

  test("a refused answer still says why once another item was acted on", async () => {
    await actOnBoth(() => refuse("the code is not one of this item's options"));

    assert.equal(getRefusal(document.body.textContent), "Refused: the code is not one of this item's options.");
  });

  test("an answer still on its way cannot be sent again after another item was acted on", async () => {
    await actOnBoth(neverAnswer);

    await press(/^(Send answer|Sending…)$/);

    assert.deepEqual(page.posts.map(({ path }) => path), [`/items/${decision.id}/answer`, `/items/${report.id}/seen`]);
  });
});

describe("an item's confirm while its act is on its way", () => {
  test("its close button is marked unavailable, and live again once a refusal is told", async () => {
    const getClose = () => document.querySelector('[role="dialog"] [aria-label="Close details"]');
    const { held, land } = hold<Response>();
    page.fixture.items = page.fixture.items.map((item) => (item.id === decision.id ? { ...item, canRemove: true } : item));
    page.reply = () => held;
    await openPage();
    await press(decision.title);
    await press(/^Remove$/);
    const asked = getClose()?.getAttribute("aria-disabled");

    const commit = getControls(/^Remove$/).find((one) => one.closest('[role="dialog"]'));
    await React.act(async () => commit?.click());
    await settle();
    const sending = getClose()?.getAttribute("aria-disabled");
    await land(answer({ error: "refused", reason: "it was answered" }, 422));

    assert.deepEqual([asked, sending, getClose()?.getAttribute("aria-disabled")], [null, "true", null]);
  });
});

describe("the day an order's band names", () => {
  // each order by its send time, with the band it stands under
  const rows = [
    {
      name: "early on the day after the 23-hour day", zone: "America/New_York", now: "2026-03-09T04:30:00.000Z",
      orders: [["2026-03-07T20:00:00.000Z", "2026-03-07"], ["2026-03-08T20:00:00.000Z", "Yesterday"], ["2026-03-09T04:10:00.000Z", "Today"]],
    },
    {
      name: "late on the 25-hour day", zone: "America/New_York", now: "2026-11-02T04:30:00.000Z",
      orders: [["2026-10-30T19:00:00.000Z", "2026-10-30"], ["2026-10-31T19:00:00.000Z", "Yesterday"], ["2026-11-01T19:00:00.000Z", "Today"]],
    },
    {
      name: "on the first day of a year in the default zone", zone: DEFAULT_ZONE, now: "2027-01-01T00:30:00.000Z",
      orders: [["2026-12-30T23:59:59.999Z", "2026-12-30"], ["2026-12-31T00:00:00.000Z", "Yesterday"], ["2027-01-01T00:00:00.000Z", "Today"]],
    },
    {
      name: "on the first day of a month in Asia/Seoul", zone: "Asia/Seoul", now: "2027-02-28T15:30:00.000Z",
      orders: [["2027-02-27T14:59:59.999Z", "2027-02-27"], ["2027-02-27T15:00:00.000Z", "Yesterday"], ["2027-02-28T15:00:00.000Z", "Today"]],
    },
  ];
  const getText = (at: string) => `order of ${at}`;

  function getBand(at: string): string | undefined {
    const [above] = document.querySelector("[role=log]")!.textContent!.split(getText(at));
    return above!.match(/Today|Yesterday|(?<!order of )\d{4}-\d{2}-\d{2}/g)?.at(-1);
  }

  for (const row of rows) {
    test(row.name, async () => {
      const sent = { sessionIds: [FIXTURE_SESSION_IDS.harbor], images: [] };
      page.fixture.orders = row.orders.map(([at], index) => ({ ...buildSentCopies(index + 1, { ...sent, sendId: `send-${index}`, text: getText(at!) })[0]!, askedAt: at!, answeredAt: at! })).reverse();
      page.now = row.now;
      setDisplayTimezone(row.zone);

      await openPage();

      assert.deepEqual(row.orders.map(([at]) => [at, getBand(at!)]), row.orders);
    });
  }
});

describe("the zone a dated time is labelled with", () => {
  // read half a year later, when a daylight-saving zone goes by its other name
  const rows = [
    { name: "a summer time in a daylight-saving zone", zone: "America/New_York", now: "2027-01-12T12:20:00.000Z", at: "2026-07-12T12:20:00.000Z", text: "2026-07-12 08:20 EDT" },
    { name: "a winter time in a daylight-saving zone", zone: "America/New_York", now: "2027-05-12T12:20:00.000Z", at: "2026-11-12T12:20:00.000Z", text: "2026-11-12 07:20 EST" },
    { name: "a summer time in the default zone", zone: DEFAULT_ZONE, now: "2027-01-12T12:20:00.000Z", at: "2026-07-12T12:20:00.000Z", text: "2026-07-12 12:20 UTC" },
    { name: "a summer time in Asia/Seoul", zone: "Asia/Seoul", now: "2027-01-12T12:20:00.000Z", at: "2026-07-12T12:20:00.000Z", text: "2026-07-12 21:20 KST" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      page.fixture.items = [{ ...report, askedAt: row.at }];
      page.now = row.now;
      setDisplayTimezone(row.zone);

      await openPage(`#queue?item=${report.id}`);

      assert.deepEqual(document.body.textContent!.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z]{2,4}/g), [row.text]);
    });
  }
});

describe("an act the server took, pressed again before the page has read the item since", () => {
  const [order] = NOT_RECEIVED_ORDER;

  async function sendAnswer(): Promise<void> {
    await press(decision.title);
    await pick("R1");
    await press(/^(Send answer|Sending…)$/);
  }

  async function markRead(title: string): Promise<void> {
    await press(title);
    await press(/^(Mark as read|Sending…)$/);
  }

  // a report of the whole list (openWholeList) that no re-read of the list brings
  const pastCap = { title: "Report 230.", path: "/items/1230" };

  const acts = [
    { name: "an answer", path: `/items/${decision.id}/answer`, run: sendAnswer },
    { name: "a report marked as read", path: `/items/${report.id}/seen`, run: () => markRead(report.title) },
    { name: "a resent order", path: `/items/${order!.id}/resend`, run: () => press(/^(Resend|Resending…)$/) },
  ];
  const reads: Array<{ name: string; read: Read }> = [
    { name: "that read is on its way", read: neverAnswer },
    { name: "that read failed", read: () => { throw new Error("no connection"); } },
  ];
  for (const act of acts) {
    for (const { name, read } of reads) {
      test(`${act.name} is sent once while ${name}`, async () => {
        page.fixture = getNotReceivedFixture();
        page.reply = () => {
          page.read = read;
          return answer({ ok: true });
        };
        await openPage();

        await act.run();
        await act.run();

        assert.deepEqual(page.posts.map((post) => post.path), [act.path]);
      });
    }
  }

  // what the relay's sheet offers, says and still shows of the relay's words once the owner opened it again
  async function redactAndReopen(): Promise<{ isOffered: boolean; isSaid: boolean; lines: string[] }> {
    page.fixture = getRelayRowFixture();
    await openPage(`#queue?item=${RELAY_ROW_IDS.one}`);
    await redact();
    if (document.querySelector("[role=dialog]") !== null) await press("Cancel");
    await press(report.title);

    await press(/Relay from .* to meadow/);

    assert.match(document.body.textContent!, /Message from quartz to meadow/);
    const read = Array.from(document.querySelectorAll("p")).filter(isDrawn).map((one) => one.textContent).join("\n");
    return { isOffered: getControls(/^Redact text$/).length > 0, isSaid: document.body.textContent!.includes("Text redacted."), lines: getRelayLines(RELAY_ROW_IDS.one).filter((line) => read.includes(line)) };
  }

  for (const { name, read } of reads) {
    test(`a redacted relay opened again says so, shows none of its words and offers no second Redact text while ${name}`, async () => {
      page.reply = () => {
        page.read = read;
        return answer({ ok: true });
      };

      assert.deepEqual(await redactAndReopen(), { isOffered: false, isSaid: true, lines: [] });
    });
  }

  test("a relay whose redaction was refused shows its words and offers Redact text again when opened again", async () => {
    page.reply = () => answer({ error: "database_unavailable" }, 503);

    assert.deepEqual(await redactAndReopen(), { isOffered: true, isSaid: false, lines: getRelayLines(RELAY_ROW_IDS.one) });
  });

  const early = [
    { name: "an answer", open: () => openPage(), path: `/items/${decision.id}/answer`, run: sendAnswer },
    { name: "a report past the end of the list's re-read, marked as read,", open: openWholeList, path: `${pastCap.path}/seen`, run: () => markRead(pastCap.title) },
  ];
  for (const act of early) {
    test(`${act.name} is sent once when a check asked before it lands after it`, async () => {
      page.reply = () => {
        page.read = neverAnswer;
        return answer({ ok: true });
      };
      await act.open();
      const land = holdReads(() => true);
      await checkPage();
      await act.run();

      await land();
      await act.run();

      assert.deepEqual(page.posts.map((post) => post.path), [act.path]);
    });
  }

  test("a report the address names, past the loaded rows, marked as read, is sent once until its own read has landed", async () => {
    page.fixture.items = buildReports(120);
    page.reply = () => {
      page.read = (url) => (getPath(url) === "/items/1120" ? neverAnswer() : getRead(url));
      return answer({ ok: true });
    };
    await openPage("#queue?item=1120");
    await press(/^Mark as read$/);
    await checkPage();

    await markRead("Report 120.");

    assert.deepEqual(page.posts.map((post) => post.path), ["/items/1120/seen"]);
  });

  test("an item put off for later takes an answer once a check has read it, the read after the act having failed", async () => {
    page.reply = ({ path }) => {
      if (path.endsWith("/later")) page.read = () => { throw new Error("no connection"); };
      return answer({ ok: true });
    };
    await openPage(`#queue?item=${decision.id}`);
    await press(/^Answer later$/);
    page.read = getRead;

    await checkPage();
    await sendAnswer();

    assert.deepEqual(page.posts.map((post) => post.path), [`/items/${decision.id}/later`, `/items/${decision.id}/answer`]);
  });

  test("a report past the end of the list's re-read, put off for later, can be marked as read once the list was read again", async () => {
    await openWholeList();
    await press(pastCap.title);
    await press(/^Read later$/);

    await markRead(pastCap.title);

    assert.deepEqual(page.posts.map((post) => post.path), [`${pastCap.path}/later`, `${pastCap.path}/seen`]);
  });
});

describe("the machine's waiting line above the desk", () => {
  const SINCE = "2026-11-13T05:02:11Z";
  const LINE_WORDS = /this machine|the waiting line/;
  const BUSY_WORDS = "1 running · 3 waiting for this machine";
  const [running] = BUSY_LINE.holders;
  const getFold = () => getControls(/ this machine$/).find(isDrawn);
  const getRows = () => Array.from(document.querySelectorAll('ol[aria-label^="Running"] > li')).filter(isDrawn).map((row) => row.textContent);
  const isShown = (text: string) => document.body.textContent?.includes(text) === true;

  async function openLine(line: QueueFixture["line"]): Promise<void> {
    page.now = new Date(FIXTURE_NOW).toISOString();
    page.fixture.line = line;
    await openPage();
  }

  test("draws nothing while nobody runs and nobody waits", async () => {
    await openLine(EMPTY_LINE);

    assert.doesNotMatch(document.body.textContent ?? "", LINE_WORDS);
  });

  const lines = [
    {
      name: "one running", line: { holders: [running!], waiting: [] }, fold: "1 running on this machine",
      rows: ["atrium · heavy command · running since 05:02"],
    },
    {
      name: "one running and three waiting", line: BUSY_LINE, fold: BUSY_WORDS,
      rows: [
        "atrium · heavy command · running since 05:02",
        "harbor · heavy command · waiting 4m · place 1",
        "atrium · heavy command · waiting 1h · place 2 Move to front",
        "meadow · heavy command · waiting now · place 3 Move to front",
      ],
    },
    {
      name: "calls that wait for two locks while nothing runs", fold: "2 waiting for this machine",
      line: { holders: [], waiting: [{ lock: "release-notes", place: 1, project: null, since: SINCE }, { lock: "heavy", place: 1, project: "quartz", since: SINCE }] },
      rows: ["Unknown project · lock release-notes · waiting 58m · place 1", "quartz · heavy command · waiting 58m · place 1"],
    },
    {
      name: "a holder of another day and one whose process cannot be told", fold: "2 running on this machine",
      line: { holders: [{ ...running!, since: "2026-11-12T23:10:00Z" }, { ...running!, state: "uncertain" as const, since: SINCE }], waiting: [] },
      rows: ["atrium · heavy command · running since 11-12 23:10", "atrium · heavy command · since 05:02 ⚠ May have ended"],
    },
  ];
  for (const row of lines) {
    test(`folded it counts them, opened it lists them in the server's order: ${row.name}`, async () => {
      await openLine(row.line);
      const folded = { words: getFold()?.textContent, isOpen: getFold()?.getAttribute("aria-expanded"), rows: getRows() };

      await press(row.fold);

      assert.deepEqual(folded, { words: row.fold, isOpen: "false", rows: [] });
      assert.deepEqual(getRows(), row.rows);
    });
  }

  test("opens by itself on a record that cannot be read", async () => {
    await openLine({ holders: [{ state: "damaged", lock: "release-notes", project: null, since: null }], waiting: [] });

    assert.deepEqual(getRows(), ["Unknown project · lock release-notes ⚠ Record unreadable"]);
  });

  const failures = [
    { name: "the server's error", read: () => answer({ error: "queue_environment_failure" }, 500) },
    { name: "an answer of another shape", read: () => ({}) },
    { name: "a holder in a state the page has no words for", read: () => ({ ...BUSY_LINE, holders: [{ ...running!, state: "paused" }] }) },
    { name: "no answer at all", read: () => { throw new TypeError("Failed to fetch"); } },
  ];
  for (const failure of failures) {
    test(`a failed read says so in place of the counts, slows no check down, and Retry brings the line back: ${failure.name}`, async () => {
      await openLine(BUSY_LINE);
      page.read = (url) => (getPath(url) === "/line" ? failure.read() : getRead(url));

      for (let checks = 0; checks < 4; checks += 1) await checkPage();
      const failed = { isSaid: isShown("Couldn't load the waiting line."), isFoldShown: getFold() !== undefined, cadence: page.cadence };
      page.read = getRead;
      await press("Retry");

      assert.deepEqual(failed, { isSaid: true, isFoldShown: false, cadence: CHECK_MS });
      assert.equal(getFold()?.textContent, BUSY_WORDS);
    });
  }

  test("a list the owner opened gives way to a failed read and is open again with the next good one", async () => {
    await openLine(BUSY_LINE);
    await press(BUSY_WORDS);
    const opened = getRows();
    page.read = (url) => (getPath(url) === "/line" ? answer({ error: "queue_environment_failure" }, 500) : getRead(url));
    await checkPage();
    const whileFailed = getRows();
    page.read = getRead;

    await checkPage();

    assert.equal(opened.length, 4);
    assert.deepEqual({ whileFailed, after: getRows() }, { whileFailed: [], after: opened });
  });

  test("counted or failed, it is one card that the stylesheet's rules for the line and for the desk beside it reach", async () => {
    // base.css: the card's own form on a phone · its title's one line there · the desk's lower floor
    const places = [".card.queue-line", ".queue-line > h2", ".queue-line + .queue-desk"];
    const getReached = () => places.map((selector) => Array.from(document.querySelectorAll(selector)).filter(isDrawn).length);
    await openLine(BUSY_LINE);
    const counted = getReached();
    page.read = (url) => (getPath(url) === "/line" ? answer({ error: "queue_environment_failure" }, 500) : getRead(url));

    await checkPage();

    assert.deepEqual({ counted, failed: getReached() }, { counted: [1, 1, 1], failed: [1, 0, 1] });
  });

  test("each check brings the line as it stands then", async () => {
    await openLine(BUSY_LINE);
    page.fixture.line = { holders: BUSY_LINE.holders, waiting: BUSY_LINE.waiting.slice(1) };

    await checkPage();

    assert.equal(getFold()?.textContent, "1 running · 2 waiting for this machine");
  });

  test("a line slow to answer holds up neither a check's other news nor the next check, and is asked for once", async () => {
    await openLine(EMPTY_LINE);
    const land = holdReads((url) => getPath(url) === "/line");
    const held = page.read;
    const asked: string[] = [];
    page.read = (url) => { asked.push(getPath(url)); return held(url); };
    const getAsked = (path: string) => asked.filter((one) => one === path).length;

    page.fixture.items = [...restItems, { ...report, id: 1001, queuePosition: 900, title: "Report 1." }];
    await checkPage();
    const isNewsSaid = isShown("Report 1.");
    await checkPage();
    const reads = { items: getAsked("/items"), line: getAsked("/line") };
    await land();

    assert.deepEqual({ isNewsSaid, ...reads }, { isNewsSaid: true, items: 2, line: 1 });
  });

  describe("moving a waiting call to the front", () => {
    const [harbor, atrium, meadow] = BUSY_LINE.waiting as [LineEntry, LineEntry, LineEntry];
    const MEADOW = /^(Move to front|Moving…): meadow$/;
    const GONE = "This entry is no longer waiting.";
    const getLine = (...waiting: LineEntry[]) => ({ ...BUSY_LINE, waiting: waiting.map((entry, index) => ({ ...entry, place: index + 1 })) });
    const getProjects = () => getRows().slice(BUSY_LINE.holders.length).map((words) => words?.split(" · ")[0]);
    // the server's answer to a press, and the line it lists from then on
    const setReply = (line: QueueFixture["line"], body: unknown = { ok: true }, status = 200) => {
      page.reply = () => {
        page.fixture.line = line;
        return answer(body, status);
      };
    };

    async function openRows(line: QueueFixture["line"] = BUSY_LINE): Promise<void> {
      await openLine(line);
      await press(/ this machine$/);
    }

    test("a press sends the three values the row shows of the call, and the next read lists it first and says so", async () => {
      setReply(getLine(meadow, harbor, atrium));
      await openRows();

      await press(MEADOW);

      assert.deepEqual(page.posts, [{ path: "/line/raise", body: { lock: "heavy", project: "meadow", since: meadow.since } }]);
      assert.deepEqual(getProjects(), ["meadow", "harbor", "atrium"]);
      assert.deepEqual({ isSaid: isShown("✓ Moved to front"), front: getControls(MEADOW).length }, { isSaid: true, front: 0 });
    });

    const refusals = [
      { name: "the call no longer waits", reply: () => answer({ error: "not_waiting", reason: "this entry is no longer waiting" }, 409), says: GONE },
      { name: "no audit row could be written", reply: () => answer({ error: "audit_unavailable" }, 503), says: "The server hit an error. Retry in a moment." },
      { name: "the server takes no such act from here", reply: () => answer({ error: "forbidden" }, 403), says: "The monitor refused this action. Try again." },
      { name: "no answer at all", reply: () => { throw new TypeError("Failed to fetch"); }, says: "The monitor server did not answer. Check that it is running, then retry." },
    ];
    for (const refusal of refusals) {
      test(`a refused press says why, and the call can be pressed again: ${refusal.name}`, async () => {
        page.reply = refusal.reply;
        await openRows();

        await press(MEADOW);

        assert.deepEqual({ isSaid: isShown(`✕ ${refusal.says}`), isMoved: isShown("Moved to front") }, { isSaid: true, isMoved: false });
        assert.equal(getName(getControl(MEADOW)), "Move to front: meadow");
      });
    }

    test("pressed twice, it is sent once, and says that it is under way until the new order shows", async () => {
      const { held, land } = hold<Response>();
      page.reply = () => held;
      await openRows();

      await press(MEADOW);
      await press(MEADOW);
      const during = { name: getName(getControl(MEADOW)), isSaid: isShown("Moved to front") };
      page.fixture.line = getLine(meadow, harbor, atrium);
      await land(answer({ ok: true }));

      assert.deepEqual(during, { name: "Moving…: meadow", isSaid: false });
      assert.deepEqual({ posts: page.posts.length, projects: getProjects() }, { posts: 1, projects: ["meadow", "harbor", "atrium"] });
    });

    test("a read asked before the press brings the old order; the line is read again behind it", async () => {
      await openRows();
      const land = holdReads((url) => getPath(url) === "/line");
      await checkPage();
      setReply(getLine(meadow, harbor, atrium));

      await press(MEADOW);
      const isSaidEarly = isShown("Moved to front");
      await land();

      assert.deepEqual({ isSaidEarly, projects: getProjects() }, { isSaidEarly: false, projects: ["meadow", "harbor", "atrium"] });
    });

    test("the answer still shows when the refused call was the last one there, and leaves with a later check", async () => {
      setReply(EMPTY_LINE, { error: "not_waiting" }, 409);
      await openRows();

      await press(MEADOW);
      const isSaid = isShown(GONE);
      page.now = new Date(FIXTURE_NOW + CHECK_MS).toISOString();
      await checkPage();

      assert.equal(isSaid, true);
      assert.doesNotMatch(document.body.textContent ?? "", new RegExp(`${LINE_WORDS.source}|${GONE}`));
    });

    test("the focus stays on the pressed call when one before it leaves, and goes to the list once the call is first", async () => {
      setReply(getLine(harbor, meadow), { error: "forbidden" }, 403);
      await openRows();
      getControl(MEADOW).focus();

      await press(MEADOW);
      const refused = getName(document.activeElement!);
      setReply(getLine(meadow, harbor));
      await press(MEADOW);

      assert.deepEqual([refused, getName(document.activeElement!)], ["Move to front: meadow", "Running, then waiting in the order they start"]);
    });

    test("of two calls that show the same values one moves, and each stays listed once", async () => {
      setReply(getLine(meadow, harbor, meadow));
      await openRows(getLine(harbor, meadow, meadow));
      const acts = getControls(MEADOW).length;

      await press(MEADOW);

      assert.deepEqual({ acts, projects: getProjects() }, { acts: 2, projects: ["meadow", "harbor", "meadow"] });
    });
  });
});

test("on a device whose clock runs five seconds behind the monitor's, a report just posted and a call that just began to wait read as now", async () => {
  const at = new Date(FIXTURE_NOW).toISOString();
  page.now = new Date(FIXTURE_NOW - 5_000).toISOString();
  Object.assign(page.fixture, {
    items: buildReports(1).map((item) => ({ ...item, askedAt: at })),
    line: { holders: [], waiting: [{ lock: "heavy", place: 1, project: "quartz", since: at }] },
  });
  await openPage();
  await press(/ this machine$/);
  const row = getControl("Report 1.");

  assert.match(row.textContent!, /now/);
  assert.match(getName(row), /, posted 0s ago$/);
  assert.match(document.body.textContent!, /quartz · heavy command · waiting now · place 1/);
});

describe("how the page hears of a change", () => {
  const RELAY = /Relay from .* to meadow/;
  const OPEN_WORDS = "Shows changes at once";
  const TIMER_WORDS = "Checks every 15s";
  // the read an opened stream causes, and the rest behind it
  const REST_MS = 3_000;
  const MINUTE_MS = 60_000;
  const encoder = new TextEncoder();
  const getLine = () => document.querySelector(".queue-cadence")?.textContent;
  const isListed = (number: number) => getListed().includes(number);
  const addReport = (number: number) => { page.fixture.items = [...page.fixture.items, { ...report, id: 1000 + number, queuePosition: 900 + number, title: `Report ${number}.` }]; };

  afterEach(() => { Reflect.deleteProperty(document, "visibilityState"); });

  // the monitor's side: the asks it met, the streams it holds open, and its answer while it gives none
  function createServer(refuse: (() => Response) | null = null) {
    const open = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const server = {
      asks: 0, open, refuse,
      send: (mark: string) => { for (const stream of open) stream.enqueue(encoder.encode(mark)); },
      end: () => { for (const stream of open) stream.close(); open.clear(); },
      answer: (signal: AbortSignal): Response => {
        server.asks += 1;
        if (server.refuse !== null) return server.refuse();
        const body = new ReadableStream<Uint8Array>({
          start: (stream) => {
            open.add(stream);
            stream.enqueue(encoder.encode(STREAM_MARK.HEARTBEAT));
            signal.addEventListener("abort", () => { if (open.delete(stream)) stream.error(signal.reason); });
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      },
    };
    return server;
  }
  type StreamServer = ReturnType<typeof createServer>;

  async function setTab(state: "visible" | "hidden"): Promise<void> {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    await React.act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await settle();
  }

  // the page's timers in their order on its own clock; an open stream's heartbeat comes with them unless it is silent
  async function passTime(ms: number, server?: StreamServer): Promise<void> {
    const until = PageDate.now() + ms;
    for (;;) {
      const [next] = [...page.timers].filter(([, timer]) => timer.at <= until).sort(([, left], [, right]) => left.at - right.at);
      if (next === undefined) break;
      const [id, { run, at }] = next;
      page.timers.delete(id);
      page.now = new Date(Math.max(at, PageDate.now())).toISOString();
      server?.send(STREAM_MARK.HEARTBEAT);
      await React.act(async () => { void run(); });
      await settle();
    }
    page.now = new Date(until).toISOString();
  }

  async function openLive(server: StreamServer, Screen = ScreenQueue): Promise<void> {
    page.now = new Date(FIXTURE_NOW).toISOString();
    page.stream = server.answer;
    await setTab("visible");
    await openPage("#queue", Screen);
    await passTime(REST_MS, server);
  }

  function countReads(path: string): () => number {
    let count = 0;
    const { read } = page;
    page.read = (url) => { if (getPath(url) === path) count += 1; return read(url); };
    return () => count;
  }

  test("a change shows within a second, long before the next check is due", async () => {
    const server = createServer();
    await openLive(server);
    addReport(1);

    server.send(STREAM_MARK.CHANGE);
    await settle();
    await passTime(1_000, server);

    assert.deepEqual([isListed(1), server.asks], [true, 1]);
  });

  test("a mark cut in two by the network still counts as one change", async () => {
    const server = createServer();
    await openLive(server);
    const getReads = countReads("/items");

    for (const part of [STREAM_MARK.CHANGE.slice(0, 7), STREAM_MARK.CHANGE.slice(7)]) {
      server.send(part);
      await settle();
    }
    await passTime(REST_MS);

    assert.equal(getReads(), 1);
  });

  test("a heartbeat asks for no read", async () => {
    const server = createServer();
    await openLive(server);
    const getReads = countReads("/items");

    server.send(STREAM_MARK.HEARTBEAT);
    await settle();
    await passTime(1_000);

    assert.equal(getReads(), 0);
  });

  test("a change that lands during a check causes one more read after it, which brings it", async () => {
    const server = createServer();
    await openLive(server);
    const land = holdReads((url) => getPath(url) === "/items");
    const getReads = countReads("/items");
    await checkPage();

    addReport(1);
    server.send(STREAM_MARK.CHANGE);
    await settle();
    await passTime(1_000, server);
    const during = { reads: getReads(), isShown: isListed(1) };
    await land();
    await passTime(1_000, server);

    assert.deepEqual([during, { reads: getReads(), isShown: isListed(1) }], [{ reads: 1, isShown: false }, { reads: 2, isShown: true }]);
  });

  test("a change while the list is read behind an owner's act is not taken for part of that read", async () => {
    const server = createServer();
    page.fixture.items = buildReports(1);
    await openLive(server);
    await press("Report 1.");
    const land = holdReads((url) => getPath(url) === "/items");
    await press("Mark as read");

    addReport(2);
    server.send(STREAM_MARK.CHANGE);
    await settle();
    await passTime(1_000, server);
    page.read = getRead;
    await land();

    assert.equal(isListed(2), true);
  });

  // the relay read of a check started between the ask and its answer; each hands back what brings the relays as they stand
  const relayReads = [
    { name: "is late", start: () => holdReads(isRelayRead) },
    {
      name: "still shows the copy as it was",
      start: () => {
        const { relays } = getRelayRowFixture();
        page.read = (url) => (isRelayRead(url) ? { ...relays, nextCursor: null } : getRead(url));
        return async () => { page.read = getRead; };
      },
    },
  ];
  for (const relayRead of relayReads) {
    test(`a relay being redacted keeps its row and its open sheet when the change is read before the act is answered and the relay read ${relayRead.name}`, async () => {
      const server = createServer();
      page.fixture = getRelayRowFixture();
      await openLive(server);
      await press(RELAY);
      const getShown = () => ({ rows: getControls(RELAY).length, isRedacted: document.body.textContent!.includes("Text redacted") });
      const posted = hold<Response>();
      let landRelays = async (): Promise<void> => undefined;
      page.reply = () => {
        page.fixture = getRedactedFixture();
        landRelays = relayRead.start();
        server.send(STREAM_MARK.CHANGE);
        return posted.held;
      };
      const getDrawn = watchText();

      await redact();
      await passTime(1_000, server);
      const whileAsked = getShown();
      await posted.land(answer({ ok: true }));
      await landRelays();
      await checkPage();

      assert.deepEqual([whileAsked, getShown()], [{ rows: 1, isRedacted: false }, { rows: 1, isRedacted: true }]);
      assert.doesNotMatch(getDrawn(), /This relay left the list/);
    });
  }

  test("with the relay read never answered, a redaction still brings the open list, its relay keeps its row, and the sheet takes the focus back", async () => {
    page.fixture = getRelayRowFixture();
    await openPage();
    await press(RELAY);
    page.reply = () => {
      page.fixture = getRedactedFixture();
      addReport(1);
      page.read = (url) => (isRelayRead(url) ? neverAnswer() : getRead(url));
      return answer({ ok: true });
    };

    await redact();

    assert.deepEqual({ isNewsListed: isListed(1), rows: getControls(RELAY).length, focused: document.activeElement?.id }, { isNewsListed: true, rows: 1, focused: "queue-sheet-title" });
  });

  const unanswered = [
    { name: "the Done read", kind: "item" },
    { name: "the relay read", kind: "relay" },
  ];
  for (const late of unanswered) {
    test(`with ${late.name} never answered, a check still brings the open list, and a report marked as read still leaves it`, async () => {
      const server = createServer();
      page.fixture.items = buildReports(2);
      await openLive(server);
      page.read = (url) => (url.searchParams.get("kind") === late.kind ? neverAnswer() : getRead(url));
      page.reply = () => {
        page.fixture.items = page.fixture.items.filter((item) => item.id !== 1001);
        return answer({ ok: true });
      };

      addReport(3);
      server.send(STREAM_MARK.CHANGE);
      await settle();
      await passTime(1_000, server);
      const checked = getListed();
      await press("Report 1.");
      await press("Mark as read");

      assert.deepEqual({ checked, acted: getListed() }, { checked: [1, 2, 3], acted: [2, 3] });
    });
  }

  test("fifty changes in five seconds cost at most four reads of the list, and the last one shows", async () => {
    const server = createServer();
    await openLive(server);
    const getReads = countReads("/items");

    for (let number = 1; number <= 50; number += 1) {
      addReport(number);
      server.send(STREAM_MARK.CHANGE);
      await settle();
      await passTime(100, server);
    }
    await passTime(REST_MS, server);

    assert.equal(isListed(50), true);
    assert.ok(getReads() >= 2 && getReads() <= 4, `reads of the list: ${getReads()}`);
  });

  test("a change shows within a minute after the machine's clock was set back by an hour, and the page goes on checking", async () => {
    const server = createServer();
    await openLive(server);
    server.send(STREAM_MARK.CHANGE);
    await settle();
    await passTime(REST_MS, server);
    page.now = new Date(PageDate.now() - 60 * MINUTE_MS).toISOString();

    addReport(1);
    server.send(STREAM_MARK.CHANGE);
    await settle();
    await passTime(MINUTE_MS, server);
    const changed = isListed(1);
    addReport(2);
    await passTime(MINUTE_MS, server);

    assert.deepEqual({ changed, checked: isListed(2) }, { changed: true, checked: true });
  });

  test("beside an open stream the page still checks every 15 seconds, for what no change is sent for", async () => {
    const server = createServer();
    await openLive(server);
    const getReads = countReads("/sessions");

    await passTime(MINUTE_MS, server);

    assert.equal(getReads(), 4);
  });

  const refuse = (status: number, error: string) => () => answer({ error }, status);
  const failures = [
    { name: "a monitor with no place left", setUp: (server: StreamServer) => { server.refuse = refuse(429, "too_many_streams"); } },
    { name: "a stopping monitor", setUp: (server: StreamServer) => { server.refuse = refuse(503, "monitor_stopping"); } },
    { name: "a page session not renewed yet", setUp: (server: StreamServer) => { server.refuse = refuse(403, "owner_session"); } },
    { name: "no answer at all", setUp: (server: StreamServer) => { server.refuse = () => { throw new TypeError("Failed to fetch"); }; } },
    { name: "a stream cut at once each time", setUp: (server: StreamServer) => { const { answer: open } = server; page.stream = (signal) => { const response = open(signal); server.end(); return response; }; } },
  ];
  for (const failure of failures) {
    test(`with ${failure.name} the page reads on its timer, says so, and asks for a stream at growing pauses`, async () => {
      const server = createServer();
      await openLive(server);
      failure.setUp(server);
      server.end();
      await settle();
      const asked = server.asks;

      addReport(1);
      await passTime(CHECK_MS + REST_MS);
      const shown = { isShown: isListed(1), line: getLine() };
      await passTime(10 * MINUTE_MS);
      const asks = server.asks - asked;

      assert.deepEqual(shown, { isShown: true, line: TIMER_WORDS });
      assert.ok(asks >= 3 && asks <= 7, `asks in ten minutes: ${asks}`);
    });
  }

  test("a silent stream is given up after two missed heartbeats, and the page reads on its timer meanwhile", async () => {
    const server = createServer();
    await openLive(server);
    addReport(1);

    await passTime(CHECK_MS);
    const shown = { isShown: isListed(1), streams: server.open.size, asks: server.asks };
    server.refuse = refuse(503, "monitor_stopping");
    await passTime(3 * CHANGE_STREAM.HEARTBEAT_MS);

    assert.deepEqual(shown, { isShown: true, streams: 1, asks: 1 });
    assert.deepEqual({ streams: server.open.size, line: getLine() }, { streams: 0, line: TIMER_WORDS });
  });

  test("a monitor that stops and starts again meets the timer's reads alone, then gets its stream back with the first good one", async () => {
    const server = createServer();
    await openLive(server);
    await passTime(2 * MINUTE_MS, server);
    server.refuse = () => { throw new TypeError("Failed to fetch"); };
    page.read = () => { throw new TypeError("Failed to fetch"); };
    server.end();
    await settle();

    await passTime(10 * MINUTE_MS);
    const down = { asks: server.asks, cadence: page.cadence };
    server.refuse = null;
    page.read = getRead;
    await passTime(MINUTE_MS + REST_MS, server);

    assert.deepEqual(down, { asks: 2, cadence: SLOW_CHECK_MS });
    assert.deepEqual({ asks: server.asks, line: getLine(), cadence: page.cadence }, { asks: 3, line: OPEN_WORDS, cadence: CHECK_MS });
  });

  test("a hidden tab holds no stream; shown again it opens one and reads what changed meanwhile", async () => {
    const server = createServer();
    await openLive(server);

    await setTab("hidden");
    const hidden = { streams: server.open.size, asks: server.asks };
    addReport(1);
    await setTab("visible");
    await passTime(1_000, server);

    assert.deepEqual(hidden, { streams: 0, asks: 1 });
    assert.deepEqual({ streams: server.open.size, asks: server.asks, isShown: isListed(1) }, { streams: 1, asks: 2, isShown: true });
  });

  test("a page left for another screen closes its stream", async () => {
    const server = createServer();
    await openLive(server);

    await React.act(async () => page.root?.unmount());
    // read before any time passes → the bound on a silent stream has closed nothing yet
    const openOnceLeft = server.open.size;
    await passTime(MINUTE_MS);

    assert.deepEqual([openOnceLeft, server.asks], [0, 1]);
  });

  const standing = [
    { name: "a device whose route is closed", refuse: refuse(403, "route_not_available") },
    { name: "a device removed on the Mac", refuse: refuse(401, "not_registered") },
    { name: "a monitor without the route", refuse: refuse(404, "not_found") },
    { name: "a browser that hands out no readable body", refuse: () => Object.defineProperty(new Response("", { headers: { "content-type": "text/event-stream" } }), "body", { value: null }) },
  ];
  for (const row of standing) {
    test(`${row.name} asks for a stream once for each page load, through hiding, showing, leaving and coming back`, async () => {
      const server = createServer(row.refuse);
      const Screen = await loadScreen();
      await openLive(server, Screen);
      const getReads = countReads("/items");

      await passTime(10 * MINUTE_MS);
      const reads = getReads();
      await setTab("hidden");
      await setTab("visible");
      await React.act(async () => page.root?.unmount());
      await openPage("#queue", Screen);
      const line = getLine();
      await React.act(async () => page.root?.unmount());
      const { asks } = server;
      await openPage("#queue", await loadScreen());

      assert.deepEqual({ reads, asks, line, asksAfterLoad: server.asks }, { reads: 40, asks: 1, line: TIMER_WORDS, asksAfterLoad: 2 });
    });
  }

  test("a stream that misses every other heartbeat is kept to the end of its life, then renewed at once, and the line never leaves its words", async () => {
    const server = createServer();
    await openLive(server);
    for (let ms = 0; ms < CHANGE_STREAM.LIFE_MS; ms += 2 * CHANGE_STREAM.HEARTBEAT_MS) {
      await passTime(2 * CHANGE_STREAM.HEARTBEAT_MS);
      server.send(STREAM_MARK.HEARTBEAT);
      await settle();
    }
    const opened = { line: getLine(), asks: server.asks };
    const getDrawn = watchText();
    const { held, land } = hold<void>();
    page.stream = async (signal) => { await held; return server.answer(signal); };

    server.end();
    await settle();
    await land();
    await passTime(REST_MS, server);

    assert.deepEqual([opened, { line: getLine(), asks: server.asks }], [{ line: OPEN_WORDS, asks: 1 }, { line: OPEN_WORDS, asks: 2 }]);
    assert.doesNotMatch(getDrawn(), new RegExp(TIMER_WORDS));
  });

  // the page's timers alone from here on: a monitor with no place for a stream
  const openTimed = (Screen = ScreenQueue) => openLive(createServer(refuse(429, "too_many_streams")), Screen);

  async function tellWindow(...events: Array<string | Event>): Promise<void> {
    await React.act(async () => { for (const event of events) window.dispatchEvent(typeof event === "string" ? new window.Event(event) : event); });
    await settle();
  }
  // persisted → the browser shows a page it had put aside, else one it has just loaded
  const buildPageShow = (persisted: boolean) => new window.PageTransitionEvent("pageshow", { persisted });

  describe("a read that never answers", () => {
    const reads = [
      { name: "the list", isIt: (url: URL) => getPath(url) === "/items" },
      { name: "the sessions", isIt: (url: URL) => getPath(url) === "/sessions" },
      { name: "the Orders thread", isIt: (url: URL) => getPath(url) === "/orders" && !url.searchParams.has("kind") },
      { name: "the Done part", isIt: (url: URL) => url.searchParams.get("kind") === "item" },
      { name: "the relays", isIt: isRelayRead },
    ];
    // the shell's count read, which each check waits for, hangs from the start; its limit is the shell's own (app.shell-layout.client.test.ts)
    const HungCount = () => React.createElement(ScreenQueue as React.FunctionComponent<{ onReadQueueCount: () => Promise<unknown> }>, { onReadQueueCount: neverAnswer });
    const shellCount = { name: "the shell's count", isIt: () => false, Screen: HungCount };
    // the check that runs now asks for `isIt` and hears nothing; every later read is answered again
    async function hangCheck({ isIt, Screen }: { isIt: (url: URL) => boolean; Screen?: () => React.ReactElement }): Promise<Array<AbortSignal | undefined>> {
      const hung: Array<AbortSignal | undefined> = [];
      await openTimed(Screen);
      page.read = (url, signal) => {
        if (!isIt(url)) return getRead(url);
        hung.push(signal);
        return neverAnswer();
      };
      await passTime(CHECK_MS);
      page.read = getRead;
      addReport(1);
      return hung;
    }

    for (const read of reads) {
      test(`for ${read.name} is ended, and a check brings a new item within a minute`, async () => {
        const hung = await hangCheck(read);

        await passTime(MINUTE_MS);

        assert.deepEqual({ isShown: isListed(1), isEnded: hung.map((signal) => signal?.aborted === true) }, { isShown: true, isEnded: [true] });
      });
    }

    for (const read of [...reads, shellCount]) {
      test(`for ${read.name} holds nothing back on a return to the tab: it brings a new item at once`, async () => {
        await hangCheck(read);
        await setTab("hidden");

        await setTab("visible");

        assert.equal(isListed(1), true);
      });
    }

    test("for a session's text file ends in the line that offers the download", async () => {
      const notes = { id: "9b2f4c1e-7a10-4d3b-8e5f-2c6a1d0b9e47", name: "notes.txt", type: "text", bytes: 1_204, width: 0, height: 0, uploader: "session" } as const;
      page.fixture.items = buildReports(1).map((item) => ({ ...item, attachments: [notes] }));
      page.read = (url) => (getPath(url).startsWith("/images/") ? neverAnswer() : getRead(url));
      await openTimed();
      await press("Report 1.");

      await passTime(MINUTE_MS);

      assert.match(document.body.textContent ?? "", /This file's text could not be loaded; download it instead\./);
    });

    describe("for the machine's waiting line", () => {
      const LIMIT_MS = 20_000;
      const COUNTS = / this machine$/;
      const isLineRead = (url: URL) => getPath(url) === "/line";
      const getDrawnLine = () => ({
        isFailed: document.body.textContent!.includes("Couldn't load the waiting line."),
        counts: getControls(COUNTS).filter(isDrawn).map(getName),
      });
      const FAILED = { isFailed: true, counts: [] };
      const NOW_READ = { isFailed: false, counts: ["1 running · 2 waiting for this machine"] };

      // the line a later read brings differs from the one the page opened with
      async function hangLine(): Promise<Array<AbortSignal | undefined>> {
        page.fixture.line = BUSY_LINE;
        const hung = await hangCheck({ isIt: isLineRead });
        page.fixture.line = { ...BUSY_LINE, waiting: BUSY_LINE.waiting.slice(1) };
        return hung;
      }

      test("is ended as failed, and the next check reads the line again", async () => {
        const hung = await hangLine();

        await passTime(LIMIT_MS);
        const ended = { ...getDrawnLine(), isEnded: hung.map((signal) => signal?.aborted === true) };
        await passTime(CHECK_MS);

        assert.deepEqual({ ended, checked: getDrawnLine() }, { ended: { ...FAILED, isEnded: [true] }, checked: NOW_READ });
      });

      test("is ended as failed, and a return to the tab reads the line at once", async () => {
        await hangLine();
        await setTab("hidden");
        await passTime(LIMIT_MS);
        const ended = getDrawnLine();

        await setTab("visible");

        assert.deepEqual({ ended, returned: getDrawnLine() }, { ended: FAILED, returned: NOW_READ });
      });

      test("holds the word of a press beside it no longer than that", async () => {
        const meadow = BUSY_LINE.waiting.find((entry) => entry.project === "meadow")!;
        const getPress = () => getControls(/: meadow$/).map(getName);
        await hangLine();
        page.reply = () => {
          page.fixture.line = { ...BUSY_LINE, waiting: [{ ...meadow, place: 1 }] };
          return answer({ ok: true });
        };
        await press(COUNTS);
        await press("Move to front: meadow");
        const during = getPress();

        await passTime(LIMIT_MS);

        assert.deepEqual({ during, after: getPress(), isSaid: document.body.textContent!.includes("✓ Moved to front") }, { during: ["Moving…: meadow"], after: [], isSaid: true });
      });
    });
  });

  describe("reads of one part asked beside each other", () => {
    const OLDER = "Words of the older answer";
    const NEWER = "Words of the newer answer";
    const getShown = () => [OLDER, NEWER].filter((words) => document.body.textContent!.includes(words));
    const isOrdersRead = (url: URL) => getPath(url) === "/orders" && !url.searchParams.has("kind");
    const putOrderWords = (words: string) => { page.fixture.orders = page.fixture.orders.map((copy) => ({ ...copy, title: words, body: words })); };
    // `put` changes what the monitor answers for the part from then on
    const parts = [
      { name: "the list", isIt: (url: URL) => getPath(url) === "/items", put: (words: string) => { page.fixture.items = [{ ...report, title: words }]; } },
      { name: "the sessions", isIt: (url: URL) => getPath(url) === "/sessions", put: (words: string) => { page.fixture.sessions = page.fixture.sessions.map((row) => ({ ...row, name: words })); } },
      // one read behind the Orders thread, the Done part and the relays
      { name: "the Orders thread", isIt: isOrdersRead, put: putOrderWords },
    ];
    async function comeBack(): Promise<void> {
      page.now = new Date(PageDate.now() + 1_500).toISOString();
      await tellWindow("focus");
    }

    for (const part of parts) {
      test(`an answer for ${part.name} shows although a later return has asked again and hears nothing`, async () => {
        await openTimed();
        part.put(OLDER);
        const land = holdReads(part.isIt);
        await comeBack();
        page.read = (url) => (part.isIt(url) ? neverAnswer() : getRead(url));
        await comeBack();

        await land();

        assert.deepEqual(getShown(), [OLDER]);
      });

      test(`an answer for ${part.name} never takes the place of a later return's, however late it comes`, async () => {
        await openTimed();
        part.put(OLDER);
        const land = holdReads(part.isIt);
        await passTime(CHECK_MS);
        page.read = getRead;
        part.put(NEWER);
        await comeBack();

        await land();

        assert.deepEqual(getShown(), [NEWER]);
      });
    }

    test("an answer for a thread whose ticks changed since shows nothing, not even once the same ticks are back", async () => {
      await openTimed();
      putOrderWords(OLDER);
      const land = holdReads(isOrdersRead);
      await passTime(CHECK_MS);
      page.read = getRead;
      putOrderWords(NEWER);
      const [{ name }] = page.fixture.sessions;
      const tick = () => press(new RegExp(name));
      await tick();
      await tick();

      await land();

      assert.deepEqual(getShown(), [NEWER]);
    });

    test("a session just ticked shows its own orders alone, also when a return's read of them lands before the tick's", async () => {
      const [OWN, OTHERS] = ["Words to harbor", "Words to the others"];
      const getDrawn = () => [OWN, OTHERS].filter((words) => document.body.textContent!.includes(words));
      page.fixture.orders = page.fixture.orders.map((copy) => ({ ...copy, body: copy.session.name === "harbor" ? OWN : OTHERS, title: copy.session.name === "harbor" ? OWN : OTHERS }));
      await openTimed();
      const unticked = getDrawn();
      const land = holdReads(isOrdersRead);
      await press("Select harbor");
      page.read = getRead;

      await comeBack();
      const returned = getDrawn();
      await land();

      assert.deepEqual({ unticked, returned, landed: getDrawn() }, { unticked: [OWN, OTHERS], returned: [OWN], landed: [OWN] });
    });

    test("orders that Show earlier brought stay through the page's own check", async () => {
      const [newest, earlier] = page.fixture.orders.slice(0, 2).map((copy, index) => ({ ...copy, id: 9002 - index, sendId: `send-${index}`, title: [NEWER, OLDER][index]!, body: [NEWER, OLDER][index]! }));
      page.read = (url) => {
        if (!isOrdersRead(url)) return getRead(url);
        return url.searchParams.has("before") ? { items: [earlier], nextCursor: null, refusals: [] } : { items: [newest], nextCursor: "1762950364118000:9002", refusals: [] };
      };
      await openTimed();
      const opened = getShown();
      await press("Show earlier");

      await passTime(CHECK_MS);

      assert.deepEqual({ opened, checked: getShown() }, { opened: [NEWER], checked: [OLDER, NEWER] });
    });

    test("the line on refusals not listed stands, also when a return's read of the relays lands before the page's first one", async () => {
      const CUT_LINE = /Refusals before .+ not listed\./;
      page.fixture.relays = { ...getRelayThreadFixture(), isRefusalListCut: true };
      const land = holdReads(isRelayRead);
      await openTimed();
      page.read = getRead;

      await comeBack();
      await land();
      const landed = CUT_LINE.test(document.body.textContent!);
      await passTime(CHECK_MS);

      assert.deepEqual({ landed, checked: CUT_LINE.test(document.body.textContent!) }, { landed: true, checked: true });
    });

    test("the browser's word that the page has loaded, however late, starts no second read of the list", async () => {
      addReport(1);
      const land = holdReads(parts[0]!.isIt);
      const getReads = countReads("/items");
      await openTimed();

      await tellWindow(buildPageShow(false));
      await land();

      assert.deepEqual({ isShown: isListed(1), reads: getReads() }, { isShown: true, reads: 1 });
    });
  });

  test("a send that is not answered is never cut off: ten minutes later it is still on its way, sent once", async () => {
    page.fixture.items = buildReports(1);
    await openTimed();
    await press("Report 1.");
    page.reply = neverAnswer;
    await press("Mark as read");

    await passTime(10 * MINUTE_MS);

    assert.deepEqual({ posts: page.posts.length, isOnItsWay: getControl(/^(Mark as read|Sending…)$/).getAttribute("aria-disabled") }, { posts: 1, isOnItsWay: "true" });
  });

  test("a press of Move to front that is not answered is never cut off: ten minutes later it is still on its way, sent once", async () => {
    page.fixture.line = BUSY_LINE;
    await openTimed();
    await press(/ this machine$/);
    page.reply = neverAnswer;
    await press("Move to front: meadow");

    await passTime(10 * MINUTE_MS);

    assert.deepEqual({ posts: page.posts.length, press: getControls(/: meadow$/).map(getName) }, { posts: 1, press: ["Moving…: meadow"] });
  });

  describe("a new item while the page is not in front", () => {
    // a page left alone long enough may run its timers once a minute → every timer due by then runs at that wake
    async function passSlowTime(minutes: number): Promise<void> {
      for (let wake = 1; wake <= minutes; wake += 1) {
        page.now = new Date(PageDate.now() + MINUTE_MS).toISOString();
        await passTime(0);
      }
    }

    const awake = [
      { name: "a hidden tab that is awake", leave: () => setTab("hidden"), pass: () => passTime(CHECK_MS + REST_MS) },
      { name: "a minimised window whose timers run once a minute", leave: async () => { await tellWindow("blur"); await setTab("hidden"); }, pass: () => passSlowTime(2) },
      { name: "a window behind another one", leave: () => tellWindow("blur"), pass: () => passTime(CHECK_MS + REST_MS) },
    ];
    for (const row of awake) {
      test(`shows by the page's own check in ${row.name}`, async () => {
        await openLive(createServer());
        await row.leave();
        // the check already due when the page was left says nothing about the ones after it
        await row.pass();
        addReport(1);

        await row.pass();

        assert.equal(isListed(1), true);
      });
    }

    test("shows at once at each return after the machine's clock was set back by an hour", async () => {
      await openTimed();
      page.now = new Date(PageDate.now() - 60 * MINUTE_MS).toISOString();
      const shown: boolean[] = [];

      for (const number of [1, 2]) {
        await tellWindow("blur");
        addReport(number);
        page.now = new Date(PageDate.now() + 2_000).toISOString();
        await tellWindow("focus");
        shown.push(isListed(number));
      }

      assert.deepEqual(shown, [true, true]);
    });

    const returns = [
      { name: "the tab is shown again", leave: () => setTab("hidden"), come: () => setTab("visible") },
      { name: "its window is in front again", leave: () => tellWindow("blur"), come: () => tellWindow("focus") },
      { name: "the browser shows the page it had put aside", leave: () => tellWindow("pagehide"), come: () => tellWindow(buildPageShow(true)) },
      { name: "all of these come together", leave: async () => { await tellWindow("blur"); await setTab("hidden"); }, come: async () => { await setTab("visible"); await tellWindow(buildPageShow(true), "focus"); } },
    ];
    const absences = [
      { name: "seconds after the last read", ms: 2_000 },
      { name: "after an hour with no timer run", ms: 60 * MINUTE_MS },
    ];
    for (const row of returns) {
      for (const absence of absences) {
        test(`shows at once, by one read of the list, when ${row.name} ${absence.name}`, async () => {
          await openTimed();
          await row.leave();
          addReport(1);
          page.now = new Date(PageDate.now() + absence.ms).toISOString();
          const getReads = countReads("/items");

          await row.come();

          assert.deepEqual({ isShown: isListed(1), reads: getReads() }, { isShown: true, reads: 1 });
        });
      }
    }
  });
});
