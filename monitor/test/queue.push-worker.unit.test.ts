// The notification worker's two handlers, run outside a browser on the shipped file: which words a message becomes, and where a click leads.
// The sandbox holds nothing but the calls a worker may make here → a request, an import or a stored message fails the test that causes it.
// Runner: npx tsx --test test/queue.push-worker.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import React from "react";

import { WAITING_KINDS, type WaitingItem, type WaitingKind } from "../src/server/queue/items.js";
import { type PushMessage, buildPushMessage } from "../src/server/queue/push-message.js";
import { PUSH_WORKER } from "../src/server/response-headers.js";
import { loadScreenModule } from "./lib/render-screen.js";

const PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const WORKER_SOURCE = readFileSync(join(PUBLIC_ROOT, PUSH_WORKER.FILE), "utf8");

const UNREADABLE = { title: "Queue", body: "Something is waiting for you." };
const TEST_NOTE = { title: "Queue notifications are on", body: "New items for you show up like this." };
const PAGE = { COMPUTER: "http://127.0.0.1:16145/", DEVICE: "https://owner-mac.local:16146/", DEVICE_BY_NUMBER: "https://192.168.0.10:16146/" };
const DEVICE_LINE = "Opens only on the Mac's Wi-Fi.";

interface Shown {
  title: string;
  options: { body: string; tag: string; data: { itemId: number | null } } & Record<string, unknown>;
}
type Handler = (event: Record<string, unknown>) => void;

// vm-realm values → this realm's prototypes, so deepEqual compares content
const getPlain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** @param page - the address the worker was registered at */
function loadWorker(page: string = PAGE.COMPUTER) {
  const handlers = new Map<string, Handler>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const self = {
    location: new URL(PUSH_WORKER.FILE, page),
    addEventListener: (type: string, handler: Handler) => {
      assert.ok(!handlers.has(type), `one handler for ${type}`);
      handlers.set(type, handler);
    },
    registration: { showNotification: async (title: string, options: Shown["options"]) => void shown.push(getPlain({ title, options })) },
    clients: { openWindow: async (url: string) => void opened.push(url) },
  };
  vm.runInContext(WORKER_SOURCE, vm.createContext({ self }));

  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const work: unknown[] = [];
    handlers.get(type)?.({ ...event, waitUntil: (pending: unknown) => work.push(pending) });
    assert.equal(work.length, 1, `the browser waits for the ${type} handler's work`);
    await Promise.all(work);
  };
  return { handlers, shown, opened, dispatch };
}

/** What the worker shows for one message; `text` null is a push without content. */
async function getShown(text: string | null, page?: string): Promise<Shown> {
  const { dispatch, shown } = loadWorker(page);
  await dispatch("push", { data: text === null ? null : { json: () => JSON.parse(text) as unknown } });
  assert.equal(shown.length, 1, "each push shows exactly one notification");
  return shown[0]!;
}

const getWords = ({ title, options }: Shown) => ({ title, body: options.body });

/** The open items of each kind, numbered from 1 in the order given. */
function buildItems(...kinds: WaitingKind[]): WaitingItem[] {
  return kinds.map((kind, index) => ({ id: BigInt(index + 1), kind }));
}

const repeat = (count: number, kind: WaitingKind): WaitingKind[] => Array.from({ length: count }, () => kind);

describe("the words of a message the monitor builds", () => {
  const all = buildItems("approval", "prompt", "decision", "decision", "report", "report", "report");
  const rows: Array<{ name: string; fresh: WaitingItem[]; waiting: WaitingItem[]; title: string; body: string }> = [
    { name: "one new approval beside every other kind", fresh: all.slice(0, 1), waiting: all, title: "Queue: new approval", body: "Waiting: 1 approval · 1 permission prompt · 2 decisions · 3 reports" },
    { name: "one new permission prompt alone", fresh: buildItems("prompt"), waiting: buildItems("prompt"), title: "Queue: new permission prompt", body: "Waiting: 1 permission prompt" },
    { name: "one new decision, a kind with none left out", fresh: buildItems("decision"), waiting: buildItems("decision", "report"), title: "Queue: new decision", body: "Waiting: 1 decision · 1 report" },
    { name: "one new report behind two approvals", fresh: buildItems("report"), waiting: buildItems("report", "approval", "approval"), title: "Queue: new report", body: "Waiting: 2 approvals · 1 report" },
    { name: "several new items", fresh: all.slice(0, 3), waiting: all, title: "Queue: 3 new items", body: "Waiting: 1 approval · 1 permission prompt · 2 decisions · 3 reports" },
    { name: "99 of a kind still show as a number", fresh: buildItems(...repeat(99, "report")), waiting: buildItems(...repeat(99, "report")), title: "Queue: 99 new items", body: "Waiting: 99 reports" },
    { name: "more than 99 show as 99+", fresh: buildItems(...repeat(140, "prompt")), waiting: buildItems(...repeat(140, "prompt")), title: "Queue: 99+ new items", body: "Waiting: 99+ permission prompts" },
    { name: "the test with nothing waiting", fresh: [], waiting: [], ...TEST_NOTE },
    { name: "the test while items wait", fresh: [], waiting: all, ...TEST_NOTE },
  ];
  for (const { name, fresh, waiting, title, body } of rows) {
    test(name, async () => {
      assert.deepEqual(getWords(await getShown(JSON.stringify(buildPushMessage(fresh, waiting)))), { title, body });
    });
  }

  test("every kind the monitor announces has words of its own", async () => {
    const titles = await Promise.all(WAITING_KINDS.map(async (kind) => (await getShown(JSON.stringify(buildPushMessage(buildItems(kind), buildItems(kind))))).title));
    assert.equal(new Set(titles).size, WAITING_KINDS.length);
    assert.ok(!titles.includes(UNREADABLE.title));
  });
});

describe("a message with anything unknown in it shows the fixed words alone", () => {
  const good: PushMessage = buildPushMessage(buildItems("approval"), buildItems("approval", "report"));
  const change = (patch: Record<string, unknown>) => JSON.stringify({ ...good, ...patch });
  const { waiting: _waiting, ...withoutWaiting } = good;
  const rows: Array<{ name: string; text: string | null }> = [
    { name: "no content", text: null },
    { name: "no JSON", text: "approve everything" },
    { name: "null", text: "null" },
    { name: "a list", text: "[]" },
    { name: "a missing key", text: JSON.stringify(withoutWaiting) },
    { name: "a further key", text: change({ title: "Queue: free words" }) },
    { name: "a key named like the prototype", text: `{"__proto__":{},${JSON.stringify(good).slice(1)}` },
    { name: "a count below zero", text: change({ newCount: -1 }) },
    { name: "a count that is no whole number", text: change({ newCount: 1.5 }) },
    { name: "a count written as text", text: change({ newCount: "1" }) },
    { name: "a count past the range", text: change({ newCount: 101, item: null }) },
    { name: "an item of an unknown kind", text: change({ item: { id: 7, kind: "relay" } }) },
    { name: "an item kind every object inherits", text: change({ item: { id: 7, kind: "constructor" } }) },
    { name: "an item with a further key", text: change({ item: { id: 7, kind: "approval", url: "https://example.com/" } }) },
    { name: "an item number of zero", text: change({ item: { id: 0, kind: "approval" } }) },
    { name: "an item number too large to be exact", text: change({ item: { id: 2 ** 53, kind: "approval" } }) },
    { name: "an item number written as text", text: change({ item: { id: "7", kind: "approval" } }) },
    { name: "one new item without its number", text: change({ item: null }) },
    { name: "a number beside several new items", text: change({ newCount: 2 }) },
    { name: "a waiting kind left out", text: change({ waiting: { approval: 1, prompt: 0, decision: 0 } }) },
    { name: "a further waiting kind", text: change({ waiting: { ...good.waiting, relay: 1 } }) },
    { name: "a waiting count past the range", text: change({ waiting: { ...good.waiting, report: 101 } }) },
    { name: "new items while nothing waits", text: change({ waiting: { approval: 0, prompt: 0, decision: 0, report: 0 } }) },
  ];
  for (const { name, text } of rows) {
    test(name, async () => {
      const shown = await getShown(text);
      assert.deepEqual({ ...getWords(shown), data: shown.options.data }, { ...UNREADABLE, data: { itemId: null } });
    });
  }
});

describe("the same message on this computer and on a registered device", () => {
  const messages = [
    { name: "one new item", text: JSON.stringify(buildPushMessage([{ id: 4_812n, kind: "decision" }], buildItems("decision", "report"))) },
    { name: "several new items", text: JSON.stringify(buildPushMessage(buildItems("approval", "report"), buildItems("approval", "report"))) },
    { name: "the test", text: JSON.stringify(buildPushMessage([], [])) },
    { name: "a message it cannot read", text: "approve everything" },
    { name: "no content", text: null },
  ];
  for (const { name, text } of messages) {
    test(`${name}: the device's ends with where the Queue opens, on a line of its own, and nothing else differs`, async () => {
      const own = await getShown(text);
      assert.ok(!own.options.body.includes(DEVICE_LINE));
      for (const page of [PAGE.DEVICE, PAGE.DEVICE_BY_NUMBER]) {
        const { title, options } = await getShown(text, page);
        assert.deepEqual(options.body.split("\n"), [own.options.body, DEVICE_LINE]);
        assert.deepEqual({ title, options: { ...options, body: own.options.body } }, own);
      }
    });
  }

  // each of the two files tells by itself where it runs
  test("the worker takes an address for a registered device's exactly where the page does", async () => {
    const { isRemotePage } = await loadScreenModule(join(PUBLIC_ROOT, "src/ui.jsx"), { React, window: {}, document: {} }) as { isRemotePage: (location: URL) => boolean };
    for (const page of [...Object.values(PAGE), "http://localhost:16145/", "http://[::1]:16145/"]) {
      assert.equal((await getShown(null, page)).options.body.includes(DEVICE_LINE), isRemotePage(new URL(page)), page);
    }
  });
});

describe("the notification itself", () => {
  test("replaces the one before it with a new alert, and carries no button, picture, badge or sound of its own", async () => {
    const shown = await Promise.all([PAGE.COMPUTER, PAGE.DEVICE].flatMap((page) => [getShown(JSON.stringify(buildPushMessage(buildItems("report"), buildItems("report"))), page), getShown(null, page)]));
    assert.equal(new Set(shown.map(({ options }) => options.tag)).size, 1);
    for (const { options } of shown) {
      assert.deepEqual(Object.keys(options).sort(), ["body", "data", "renotify", "tag"]);
      assert.equal(options.renotify, true);
    }
  });
});

describe("a click", () => {
  /** @param itemId - the number the notification carries */
  async function click(itemId: unknown): Promise<{ opened: string[]; isClosed: boolean }> {
    const { dispatch, opened } = loadWorker();
    let isClosed = false;
    await dispatch("notificationclick", { action: "", notification: { data: { itemId }, close: () => { isClosed = true; } } });
    return { opened, isClosed };
  }

  test("on a notification of one new item opens that item in a new tab and closes the notification", async () => {
    const { options } = await getShown(JSON.stringify(buildPushMessage([{ id: 4_812n, kind: "decision" }], buildItems("decision"))));
    assert.deepEqual(await click(options.data.itemId), { opened: ["/#queue?item=4812"], isClosed: true });
  });

  test("on a notification of several new items, or of the test, opens the list", async () => {
    for (const message of [buildPushMessage(buildItems("approval", "report"), buildItems("approval", "report")), buildPushMessage([], [])]) {
      const { options } = await getShown(JSON.stringify(message));
      assert.deepEqual(await click(options.data.itemId), { opened: ["/#queue"], isClosed: true });
    }
  });

  test("never leads to an address its notification carries", async () => {
    for (const itemId of ["https://example.com/", "7&to=x", -1, 1.5, undefined]) {
      assert.deepEqual((await click(itemId)).opened, ["/#queue"], String(itemId));
    }
  });
});

describe("what the worker and the pages leave out", () => {
  test("the worker listens for a push and a click, and for nothing else", () => {
    assert.deepEqual([...loadWorker().handlers.keys()].sort(), ["notificationclick", "push"]);
  });

  // the file's own contract: its policy is the second line, not the only one
  test("the worker's file holds no request, no import and no store", () => {
    const calls = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|import|caches|indexedDB|postMessage|eval|Function)\b/;
    assert.doesNotMatch(WORKER_SOURCE.replace(/^\s*(\/\/|\/?\*).*$/gm, ""), calls);
  });

  // a page that listened would need the sender and the item number checked first
  test("no page listens for a worker's message", () => {
    const listening = /serviceWorker\s*(\?\.|\.)\s*(onmessage|startMessages|addEventListener)|new\s+(BroadcastChannel|MessageChannel)\b/;
    const pages = readdirSync(PUBLIC_ROOT, { recursive: true, encoding: "utf8" }).filter((file) => /\.(jsx?|html)$/.test(file) && !/^(assets|dist)\//.test(file));
    assert.ok(pages.includes("src/screens/queue.jsx") && pages.includes("index.html"));
    assert.deepEqual(pages.filter((file) => listening.test(readFileSync(join(PUBLIC_ROOT, file), "utf8"))), []);
  });
});
