// What the owner reads and can do on the mounted Task results page: real React + react-dom on a jsdom document over the
// shipped client files. Assertions read page text and press named controls, never the markup behind them.
//
// Runner: npx tsx --test test/outcomes.page.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";
import { loadScreenModule } from "./lib/render-screen.js";

type PageWindow = Window & typeof globalThis;
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}
interface Answer {
  ok: boolean;
  status: number;
  statusText: string;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}
type Server = (url: URL, method: string) => Answer | Promise<Answer>;

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => { window: PageWindow } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const ORIGIN = "http://localhost";

// react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `${ORIGIN}/#outcomes` });
const { document } = window;
const host = globalThis as Record<string, unknown>;
Object.assign(host, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require("react-dom/client") as { createRoot: (container: unknown) => Root };

const page: { server: Server; root: Root | null } = { server: () => answer({}), root: null };
const env = {
  React, window, document, location: window.location, history: window.history, setTimeout, clearTimeout, AbortController, URL, URLSearchParams,
  setInterval: () => 0,
  clearInterval: () => undefined,
  fetch: async (url: string, init?: { method?: string }) => page.server(new URL(url, ORIGIN), init?.method ?? "GET"),
};
await loadScreenModule(resolve(SRC, "ui.jsx"), env);
const ScreenOutcomes = (await loadScreenModule(resolve(SRC, "screens/outcomes.jsx"), env)).ScreenOutcomes as React.FunctionComponent;

afterEach(async () => {
  await React.act(async () => page.root?.unmount());
  page.root = null;
  window.history.replaceState(null, "", "#outcomes");
});
after(() => {
  for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
});

function answer(body: unknown, status = 200): Answer {
  return { ok: status < 400, status, statusText: "", json: async () => body, text: async () => JSON.stringify(body) };
}

// every stubbed answer settles in microtasks → one macrotask lets a whole read, and the reads it starts, land
const settle = () => React.act(async () => { await new Promise((done) => setTimeout(done, 0)); });

async function openPage(server: Server): Promise<void> {
  page.server = server;
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenOutcomes)));
  await settle();
}

const getPageText = () => document.body.textContent ?? "";
const getButtonName = (button: Element) => button.getAttribute("aria-label") ?? button.textContent ?? "";
const findButtons = (name: RegExp) => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
  .filter((button) => name.test(getButtonName(button).trim()));

async function press(button: HTMLElement | undefined, what: string): Promise<void> {
  assert.ok(button, `no ${what} control on the page`);
  await React.act(async () => button.click());
  await settle();
}

interface OutcomeRow {
  id: number;
  record_ts: string;
  agent: string;
  task_type: string;
  result: string;
  summary: string;
  closed_at: string | null;
}

function buildRow(id: number, result: string, summary: string): OutcomeRow {
  return { id, record_ts: "2026-06-01T10:00:00Z", agent: "glass-atrium-dev-react", task_type: "feature", result, summary, closed_at: null };
}

describe("a Close caveat that did not go through", () => {
  const CAVEATS = [buildRow(7, "done_with_concerns", "first caveat"), buildRow(8, "done_with_concerns", "second caveat")];
  const buildServer = (closes: Array<() => Answer>): Server => (url, method) => {
    if (method === "PATCH") return (closes.shift() ?? closeIt)();
    return answer(url.pathname === "/api/outcomes/search" ? { rows: CAVEATS, total: CAVEATS.length } : {});
  };
  const closeIt = () => answer({ id: 7, closed: true, closed_at: "2026-06-02T10:00:00.000Z" });
  const refuseIt = () => answer({ error: "internal" }, 500);
  const getAlertText = () => Array.from(document.querySelectorAll('[role="alert"], [role="status"]'), (region) => region.textContent).join(" ");
  const FAILED_CLOSE = /(couldn.t|could not|not|failed to) close/i;

  const rows = [
    { name: "an error answer", close: refuseIt, reason: /server hit an error/i },
    { name: "a refusal that names its cause", close: () => answer({ error: "invalid_result" }, 400), reason: /invalid_result/ },
    { name: "no answer at all", close: () => { throw new TypeError("Failed to fetch"); }, reason: /did not answer/i },
    { name: "an answer that names no closing time", close: () => answer({ id: 7 }), reason: /retry/i },
  ];
  for (const row of rows) {
    test(`${row.name}: the page announces it with the reason and offers the act again`, async () => {
      await openPage(buildServer([row.close]));

      await press(findButtons(/^Close caveat$/)[0], "Close caveat");

      assert.match(getAlertText(), FAILED_CLOSE);
      assert.match(getAlertText(), row.reason);
      assert.equal(findButtons(/^Close caveat$/).length, CAVEATS.length, "the caveat is still open, so its act is still offered");
    });
  }

  test("the words stand with their own record, not with another one", async () => {
    await openPage(buildServer([refuseIt]));

    await press(findButtons(/^Close caveat$/)[0], "Close caveat");

    const text = getPageText();
    const refusedAt = text.search(FAILED_CLOSE);
    assert.ok(text.indexOf("first caveat") < refusedAt && refusedAt < text.indexOf("second caveat"), text);
  });

  test("the words outlast a refresh of the page", async () => {
    await openPage(buildServer([refuseIt]));
    await press(findButtons(/^Close caveat$/)[0], "Close caveat");

    await press(findButtons(/^Refresh task results$/)[0], "Refresh");

    assert.match(getAlertText(), FAILED_CLOSE);
  });

  test("a second attempt that closes the caveat takes the words away", async () => {
    await openPage(buildServer([refuseIt, closeIt]));
    await press(findButtons(/^Close caveat$/)[0], "Close caveat");
    assert.match(getPageText(), FAILED_CLOSE);

    await press(findButtons(/^Close caveat$/)[0], "Close caveat");

    assert.doesNotMatch(getPageText(), FAILED_CLOSE);
    assert.equal(findButtons(/^Close caveat$/).length, CAVEATS.length - 1);
  });
});

describe("a window with more records that need the owner than one read returns", () => {
  const FAILED = Array.from({ length: 120 }, (_, i) => buildRow(i + 1, "fail", `failure-${String(i + 1).padStart(3, "0")}`));
  const DONE = Array.from({ length: 30 }, (_, i) => buildRow(i + 121, "done", `routine-${String(i + 121)}`));
  const server: Server = (url) => {
    if (url.pathname !== "/api/outcomes/search") return answer({});
    const matched = url.searchParams.get("needs_attention") === "true" ? FAILED : [...FAILED, ...DONE];
    const offset = Number(url.searchParams.get("offset") ?? 0);
    return answer({ rows: matched.slice(offset, offset + Number(url.searchParams.get("limit"))), total: matched.length });
  };
  const readRecords = () => getPageText().match(/(failure|routine)-\d{3}/g) ?? [];
  // presses `name` until the page no longer offers it, collecting what each state of the page draws
  async function readWhile(name: RegExp, read: () => Promise<string[]>): Promise<string[][]> {
    const states = [await read()];
    for (let button = findButtons(name).find(isOffered); button; button = findButtons(name).find(isOffered)) {
      assert.ok(states.length < 20, `${name} is offered without end`);
      await press(button, String(name));
      states.push(await read());
    }
    return states;
  }
  const isOffered = (button: HTMLButtonElement) => !button.disabled && button.getAttribute("aria-disabled") !== "true";
  const readOpenedPage = async () => (await readWhile(/^Show .*more$/, async () => readRecords())).at(-1) ?? [];

  test("the owner reaches every one of them by opening the lists and paging, none twice on one page", async () => {
    await openPage(server);

    const pages = await readWhile(/^Next page$/, readOpenedPage);

    const reached = new Set(pages.flat());
    const missing = [...FAILED, ...DONE].filter((row) => !reached.has(row.summary)).map((row) => row.summary);
    assert.deepEqual(missing, [], `${missing.length} records are drawn on no page`);
    for (const records of pages) assert.equal(new Set(records).size, records.length, "a record stands once on a page");
  });
});
