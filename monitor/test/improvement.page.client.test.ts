// What the owner reads and can do on the mounted Learning page: real React + react-dom on a jsdom document over the
// shipped client files. Assertions read page text and press named controls, never the markup behind them.
//
// Runner: npx tsx --test test/improvement.page.client.test.ts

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
type Server = (path: string, method: string) => Response | Promise<Response>;

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => { window: PageWindow } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const ORIGIN = "http://localhost";

// react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `${ORIGIN}/#improvement` });
const { document } = window;
const host = globalThis as Record<string, unknown>;
Object.assign(host, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require("react-dom/client") as { createRoot: (container: unknown) => Root };

const page: { server: Server; root: Root | null; timers: Map<number, () => void> } = { server: () => answer({}), root: null, timers: new Map() };
let timerSeq = 0;
const env = {
  React, window, document, location: window.location, history: window.history, AbortController, URL, URLSearchParams,
  // the page's own timers wait for passTime → a toast leaves when the test says so, never on the clock
  setTimeout: (run: () => void) => { page.timers.set(++timerSeq, run); return timerSeq; },
  clearTimeout: (id: number) => { page.timers.delete(id); },
  setInterval: () => 0,
  clearInterval: () => undefined,
  fetch: async (url: string, init?: { method?: string }) => page.server(new URL(url, ORIGIN).pathname, init?.method ?? "GET"),
};
await loadScreenModule(resolve(SRC, "ui.jsx"), env);
const ScreenImprovement = (await loadScreenModule(resolve(SRC, "screens/improvement.jsx"), {
  ...env,
  // the page's second view, not under test here
  ImprovementInstrumentationView: () => null,
  ImprovementInstrumentationVerdicts: {},
}, [resolve(SRC, "screens/improvement-shared.jsx")])).ScreenImprovement as React.FunctionComponent;

afterEach(async () => {
  await React.act(async () => page.root?.unmount());
  page.root = null;
  page.timers.clear();
  window.history.replaceState(null, "", "#improvement");
});
after(() => {
  for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
});

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const neverAnswer = () => new Promise<Response>(() => undefined);

// every stubbed answer settles in microtasks → one macrotask lets a whole read, and the reads it starts, land
const settle = () => React.act(async () => { await new Promise((done) => setTimeout(done, 0)); });

const passTime = () => React.act(async () => {
  const due = [...page.timers.values()];
  page.timers.clear();
  for (const run of due) run();
});

async function openPage(server: Server): Promise<void> {
  page.server = server;
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenImprovement)));
  await settle();
}

const getPageText = () => document.body.textContent ?? "";
const findButton = (name: RegExp) => Array.from(document.querySelectorAll("button"))
  .find((button) => name.test((button.getAttribute("aria-label") ?? button.textContent ?? "").trim()));

async function press(name: RegExp): Promise<void> {
  const button = findButton(name);
  assert.ok(button, `no control named ${String(name)} on the page`);
  await React.act(async () => button.click());
  await settle();
}

type Act = "approve" | "reject";
// keyed by the act as the page sends it, e.g. "1/approve"
type Replies = Record<string, () => Response | Promise<Response>>;
const APPROVE = { first: /^Approve suggestion 1\b/, second: /^Approve suggestion 2\b/ };
const REJECT_FIRST = /^Reject suggestion 1\b/;

// two suggestions waiting for the owner · each act is answered by its own reply, and every act sent is on record
function buildActServer(replies: Replies): { server: Server; sent: string[] } {
  const sent: string[] = [];
  const waiting = [1, 2].map((id) => ({
    id, status: "pending", approval_tier: "user", pattern_label: `pattern ${id}`, rationale: `reasoning of suggestion ${id}`,
  }));
  const server: Server = (path, method) => {
    if (method !== "POST") return answer(path === "/api/improvement" ? { proposals: [], actionable_proposals: waiting } : {});
    const act = path.replace("/api/improvement/", "");
    sent.push(act);
    return (replies[act] ?? neverAnswer)();
  };
  return { server, sent };
}

// the approve route's wording for a parked pattern, longer than a toast's cut
const REFUSAL = "all covering pattern rows are terminal, nothing applied — use Reject instead (rows 1204, 1377)";
const refuse = () => answer({ status: "parked_pattern", id: 1, reason: REFUSAL }, 409);

describe("a suggestion whose Approve is still running", () => {
  const rows: Array<{ name: string; replies: Replies }> = [
    { name: "another suggestion is approved", replies: {} },
    { name: "another suggestion's answer arrives", replies: { "2/approve": refuse } },
  ];
  for (const row of rows) {
    test(`cannot be sent again while ${row.name}`, async () => {
      const { server, sent } = buildActServer(row.replies);
      await openPage(server);
      await press(APPROVE.first);
      await press(APPROVE.second);

      await press(APPROVE.first);
      await press(REJECT_FIRST);

      assert.deepEqual(sent, ["1/approve", "2/approve"]);
    });
  }
});

describe("a suggestion in flight names the act that was pressed, and only that one", () => {
  const rows: Array<{ act: Act; press: RegExp; running: RegExp; other: RegExp }> = [
    { act: "approve", press: APPROVE.first, running: /approving/i, other: /rejecting/i },
    { act: "reject", press: REJECT_FIRST, running: /rejecting/i, other: /approving/i },
  ];
  for (const row of rows) {
    test(row.act, async () => {
      await openPage(buildActServer({}).server);

      await press(row.press);

      assert.match(getPageText(), row.running);
      assert.doesNotMatch(getPageText(), row.other);
    });
  }
});

describe("an Approve or Reject that did not go through", () => {
  const getFailure = (act: Act) => new RegExp(`(couldn.t|could not|not|failed to) ${act}`, "i");

  const rows: Array<{ name: string; act: Act; press: RegExp; reply: () => Response; reason: RegExp }> = [
    { name: "a refused approve", act: "approve", press: APPROVE.first, reply: refuse, reason: /use Reject instead \(rows 1204, 1377\)/ },
    { name: "a refused reject", act: "reject", press: REJECT_FIRST, reason: /proposal not found/,
      reply: () => answer({ status: "not_found", id: 1, reason: "proposal not found" }, 404) },
    { name: "a refusal that names its cause in another field", act: "approve", press: APPROVE.first,
      reply: () => answer({ error: "not_page_origin" }, 403), reason: /open details for its answer.*not_page_origin/i },
    { name: "an error that names no reason", act: "reject", press: REJECT_FIRST,
      reply: () => answer({ status: "internal", id: 1 }, 500), reason: /server hit an error.*internal/i },
    { name: "no answer at all", act: "approve", press: APPROVE.first, reason: /did not answer/i,
      reply: () => { throw new TypeError("Failed to fetch"); } },
  ];
  for (const row of rows) {
    test(`${row.name}: its own card keeps the act and the whole reason once the toast is gone`, async () => {
      await openPage(buildActServer({ [`1/${row.act}`]: row.reply }).server);

      await press(row.press);
      await passTime();

      const text = getPageText();
      const [start, end] = [1, 2].map((id) => text.indexOf(`reasoning of suggestion ${id}`));
      const card = text.slice(start, end);
      assert.match(card, getFailure(row.act));
      assert.match(card, row.reason);
      assert.equal(findButton(row.press)?.disabled, false, "the act is offered again");
    });
  }

  test("the words outlast a refresh of the page", async () => {
    await openPage(buildActServer({ "1/approve": refuse }).server);
    await press(APPROVE.first);
    await passTime();

    await press(/^Refresh learning data$/);

    assert.match(getPageText(), getFailure("approve"));
  });

  test("the next attempt takes the words away", async () => {
    const replies = [refuse];
    await openPage(buildActServer({ "1/approve": () => (replies.shift() ?? neverAnswer)() }).server);
    await press(APPROVE.first);
    await passTime();
    assert.match(getPageText(), getFailure("approve"));

    await press(APPROVE.first);

    assert.doesNotMatch(getPageText(), getFailure("approve"));
  });
});
