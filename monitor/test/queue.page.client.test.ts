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
  buildSentCopies, FIXTURE_SESSION_IDS, FORWARDED_RELAY, getAnswerNotReceivedFixture, getDoneFixture, getNotReceivedFixture, getRelayRowFixture, getRelayThreadFixture,
  getRestFixture, NOT_RECEIVED_ORDER, PAIR_CAP_REFUSAL, RELAY_ROW_IDS, type QueueFixture,
} from "./lib/queue-render-fixtures.js";
import { loadScreenModule } from "./lib/render-screen.js";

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
type Read = (url: URL) => unknown;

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
const DEFAULT_ZONE = "UTC";
const getRestPage = () => ({ check: async () => undefined, root: null, fixture: getRestFixture(), posts: [], reply: () => answer({ ok: true }), read: getRead, now: null });
const page: { check: () => Promise<void>; root: Root | null; fixture: QueueFixture; posts: Post[]; reply: Reply; read: Read; now: string | null } = getRestPage();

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
    if (delay === CHECK_MS) page.check = run;
    return 0;
  },
  clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined,
  fetch: async (url: string, init?: { method?: string; body?: unknown }) => {
    const target = new URL(url, ORIGIN);
    if (init?.method !== "POST") return answer(await page.read(target));
    const post = { path: getPath(target), body: typeof init.body === "string" ? JSON.parse(init.body) as Post["body"] : {} };
    page.posts.push(post);
    return page.reply(post);
  },
};
const { setDisplayTimezone } = (await loadScreenModule(resolve(SRC, "ui.jsx"), env)) as { setDisplayTimezone: (zone: string) => void };
const ScreenQueue = (await loadScreenModule(resolve(SRC, "screens/queue.jsx"), env)).ScreenQueue as React.FunctionComponent;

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
  const { items, sessions, orders, resumes } = page.fixture;
  const [path, kind, profile] = [getPath(url), url.searchParams.get("kind"), url.searchParams.get("profile")];
  if (path === "/items") return getItemPage(items, Number(url.searchParams.get("after") ?? 0), Number(url.searchParams.get("limit")));
  if (path.startsWith("/items/")) return items.find((item) => `/items/${item.id}` === path) ?? {};
  if (path === "/sessions") return { sessions: sessions.filter((row) => profile === null || row.profileLabel === profile), hasMore: false };
  if (path === "/orders") {
    const ids = url.searchParams.get("sessionIds")?.split(",");
    return { items: kind === null || kind === "order" ? orders.filter((copy) => ids?.includes(copy.session.id) ?? true) : [], nextCursor: null, refusals: [] };
  }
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

async function openPage(hash = "#queue"): Promise<void> {
  window.history.replaceState(null, "", hash);
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenQueue)));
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

  // what the relay's sheet offers and says once the owner opened it again
  async function redactAndReopen(): Promise<{ isOffered: boolean; isSaid: boolean }> {
    const getRedacts = () => getControls(/^Redact text$/);
    page.fixture = getRelayRowFixture();
    await openPage(`#queue?item=${RELAY_ROW_IDS.one}`);
    await press("Redact text");
    // the dialog's own button stands after the one that opened it
    await React.act(async () => getRedacts().at(-1)!.click());
    await settle();
    if (document.querySelector("[role=dialog]") !== null) await press("Cancel");
    await press(report.title);

    await press(/Relay from .* to meadow/);

    assert.match(document.body.textContent!, /Message from quartz to meadow/);
    return { isOffered: getRedacts().length > 0, isSaid: document.body.textContent!.includes("Text redacted.") };
  }

  for (const { name, read } of reads) {
    test(`a redacted relay opened again says so and offers no second Redact text while ${name}`, async () => {
      page.reply = () => {
        page.read = read;
        return answer({ ok: true });
      };

      assert.deepEqual(await redactAndReopen(), { isOffered: false, isSaid: true });
    });
  }

  test("a relay whose redaction was refused offers Redact text again when opened again", async () => {
    page.reply = () => answer({ error: "database_unavailable" }, 503);

    assert.deepEqual(await redactAndReopen(), { isOffered: true, isSaid: false });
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
