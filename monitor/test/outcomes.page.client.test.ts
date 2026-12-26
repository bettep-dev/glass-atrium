// What the owner reads and can do on the mounted Task results page: real React + react-dom on a jsdom document over the
// shipped client files. Assertions read page text and press named controls, never the markup behind them.
//
// Runner: npx tsx --test test/outcomes.page.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import DOMPurify from "isomorphic-dompurify";
import { marked } from "marked";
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
Object.assign(window, { marked, DOMPurify });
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

const refuse = () => answer({ error: "internal" }, 500);
const neverAnswer = () => new Promise<Answer>(() => undefined);

// every stubbed answer settles in microtasks → one macrotask lets a whole read, and the reads it starts, land
const settle = () => React.act(async () => { await new Promise((done) => setTimeout(done, 0)); });

async function openPage(server: Server): Promise<void> {
  page.server = server;
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenOutcomes)));
  await settle();
}

const getPageText = () => document.body.textContent ?? "";
const getStatusText = () => document.getElementById("outcomes-status-band")?.textContent ?? "";
const getButtonName = (button: Element) => button.getAttribute("aria-label") ?? button.textContent ?? "";
const findButtons = (name: RegExp) => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
  .filter((button) => name.test(getButtonName(button).trim()));

// the innermost element that holds the words → where a pointer lands when the owner presses them
const findWords = (words: string) => Array.from(document.body.querySelectorAll<HTMLElement>("*"))
  .filter((node) => node.textContent?.includes(words)).at(-1);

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
  const getAlertText = () => Array.from(document.querySelectorAll('[role="alert"], [role="status"]'), (region) => region.textContent).join(" ");
  const FAILED_CLOSE = /(couldn.t|could not|not|failed to) close/i;

  const rows = [
    { name: "an error answer", close: refuse, reason: /server hit an error/i },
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
    await openPage(buildServer([refuse]));

    await press(findButtons(/^Close caveat$/)[0], "Close caveat");

    const text = getPageText();
    const refusedAt = text.search(FAILED_CLOSE);
    assert.ok(text.indexOf("first caveat") < refusedAt && refusedAt < text.indexOf("second caveat"), text);
  });

  test("the words outlast a refresh of the page", async () => {
    await openPage(buildServer([refuse]));
    await press(findButtons(/^Close caveat$/)[0], "Close caveat");

    await press(findButtons(/^Refresh task results$/)[0], "Refresh");

    assert.match(getAlertText(), FAILED_CLOSE);
  });

  test("a second attempt that closes the caveat takes the words away", async () => {
    await openPage(buildServer([refuse, closeIt]));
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

  const acts = [
    { name: "ordering by time", act: () => press(findButtons(/^Time$/)[0], "Time") },
    { name: "turning the page", act: () => press(findButtons(/^Next page$/)[0], "Next page") },
    { name: "refreshing", act: () => press(findButtons(/^Refresh task results$/)[0], "Refresh") },
  ];
  const lates = [
    { name: "while the reads are in flight", late: neverAnswer },
    { name: "when the reads fail", late: refuse },
  ];
  for (const { name, act } of acts) {
    for (const { name: when, late } of lates) {
      test(`${name} matches the same records, so ${when} they stay on the page under their full count`, async () => {
        let isLate = false;
        await openPage((url, method) => (isLate ? late() : server(url, method)));
        const drawn = readRecords();
        assert.ok(drawn.length > 0, "the page draws records");

        isLate = true;
        await act();

        assert.deepEqual(readRecords(), drawn);
        assert.equal(findWords("Needs you · ")?.textContent, `Needs you · 10 of ${FAILED.length}`);
      });
    }
  }
});

describe("choosing another time window", () => {
  // no figure of one window appears in the other's, so a figure tells which window it was read for
  const WINDOWS = {
    30: { runs: 4321, done: 4200, failed: 121, needsYou: 567 },
    7: { runs: 876, done: 765, failed: 111, needsYou: 234 },
  };
  type Days = keyof typeof WINDOWS;
  const getDays = (url: URL): Days => (url.searchParams.get("days") === "7" ? 7 : 30);
  const answerWindow: Server = (url) => {
    const { runs, done, failed, needsYou } = WINDOWS[getDays(url)];
    if (url.pathname.endsWith("/cross-analysis")) {
      return answer({ total: runs, by_result: [{ result: "done", count: done }, { result: "fail", count: failed }] });
    }
    return answer(url.pathname === "/api/outcomes/search" ? { rows: [], total: needsYou } : {});
  };
  const isRunCount = (url: URL) => url.pathname.endsWith("/cross-analysis");
  const chooseSevenDays = () => press(findButtons(/^7d$/)[0], "7d");

  const rows: Array<{ name: string; sevenDays: Server; says: RegExp }> = [
    { name: "every read for it fails", sevenDays: refuse, says: /couldn.t load/i },
    { name: "the run counts fail and the needs-you count lands", sevenDays: (url, method) => (isRunCount(url) ? refuse() : answerWindow(url, method)), says: /couldn.t load/i },
    { name: "the needs-you count fails and the run counts land", sevenDays: (url, method) => (isRunCount(url) ? answerWindow(url, method) : refuse()), says: /couldn.t load/i },
    { name: "its reads are still in flight", sevenDays: neverAnswer, says: /loading/i },
  ];
  for (const row of rows) {
    test(`${row.name}: Status shows no figure of a window it does not name, and says what is missing`, async () => {
      await openPage((url, method) => (getDays(url) === 7 ? row.sevenDays(url, method) : answerWindow(url, method)));
      assert.match(getStatusText(), /Last 30 days.*4,321/);

      await chooseSevenDays();

      const named = Number(/Last (\d+) days/.exec(getStatusText())?.[1] ?? 7);
      const others = Object.values(WINDOWS[named === 7 ? 30 : 7]).map((count) => count.toLocaleString("en-US"));
      assert.deepEqual(others.filter((figure) => getStatusText().includes(figure)), [], `under "Last ${named} days": ${getStatusText()}`);
      assert.match(getPageText(), row.says);
    });
  }
});

describe("one read that fails while the page's other reads land", () => {
  const FIGURES = { 30: { runs: 4321, needsYou: 567, attributed: 2468 }, 7: { runs: 876, needsYou: 234, attributed: 864 } };
  const getDays = (url: URL) => (url.searchParams.get("days") === "7" ? 7 : 30);
  const answerAll: Server = (url) => {
    const { runs, needsYou, attributed } = FIGURES[getDays(url)];
    if (url.pathname.endsWith("/cross-analysis")) return answer({ total: runs, by_result: [{ result: "done", count: runs }] });
    if (url.pathname.endsWith("/attribution-daily")) return answer({ days_series: [], window_summary: { total_attributed: attributed, healthy_rate: 0.5 } });
    if (!isSearch(url)) return answer({});
    return answer({ rows: url.searchParams.has("needs_attention") ? [] : [buildRow(1, "done", `a run of ${getDays(url)} days`)], total: needsYou });
  };
  const FAILURE = /couldn.t load/i;
  const chooseSevenDays = () => press(findButtons(/^7d$/)[0], "7d");
  const refresh = () => press(findButtons(/^Refresh task results$/)[0], "Refresh");

  const isSearch = (url: URL) => url.pathname === "/api/outcomes/search";
  // `shown` = what only this read brings to the page for the 30 days
  const reads = [
    { name: "the run counts", isRead: (url: URL) => url.pathname.endsWith("/cross-analysis"), shown: /Last 30 days.*4,321/ },
    { name: "the needs-you count", isRead: (url: URL) => isSearch(url) && url.searchParams.get("limit") === "1", shown: /Needs you\s*567/ },
    { name: "the record list", isRead: (url: URL) => isSearch(url) && !url.searchParams.has("needs_attention"), shown: /a run of 30 days/ },
    { name: "record attribution", isRead: (url: URL) => url.pathname.endsWith("/attribution-daily"), shown: /1,234 runs/ },
  ];
  const acts = [
    { name: "a refresh asks for the same window, so the failure is still told while it reads", act: refresh, isTold: true },
    { name: "another window drops the failure while its own reads are in flight", act: chooseSevenDays, isTold: false },
  ];
  for (const { name: read, isRead, shown } of reads) {
    for (const { name, act, isTold } of acts) {
      test(`${read}: ${name}`, async () => {
        let isHeld = false;
        await openPage((url, method) => (isHeld ? neverAnswer() : isRead(url) ? refuse() : answerAll(url, method)));
        assert.match(getPageText(), FAILURE);

        isHeld = true;
        await act();

        assert.equal(FAILURE.test(getPageText()), isTold);
      });
    }

    test(`${read}: a refresh that fails keeps what the page shows, and the page says it is partial`, async () => {
      let isDown = false;
      await openPage((url, method) => (isDown && isRead(url) ? refuse() : answerAll(url, method)));
      assert.match(getPageText(), shown);
      assert.doesNotMatch(getPageText(), /partial/i);

      isDown = true;
      await refresh();

      assert.match(getPageText(), shown);
      assert.match(getPageText(), /partial/i);
    });

    test(`${read}: a failure for the window left behind changes nothing once the chosen window has landed`, async () => {
      let land: (body: string) => void = () => undefined;
      const body = new Promise<string>((done) => { land = done; });
      // the refusal's status is in and its body is still on the way when the owner chooses
      await openPage((url, method) => (getDays(url) === 30 && isRead(url) ? { ...refuse(), text: () => body } : answerAll(url, method)));
      await chooseSevenDays();
      const landed = getPageText();
      assert.match(getStatusText(), /Last 7 days.*876/);

      land("internal");
      await settle();

      assert.equal(getPageText(), landed);
      assert.doesNotMatch(landed, FAILURE);
    });
  }
});

describe("the record list after a choice that matches other records", () => {
  const buildFailures = (firstId: number, count: number, name: string) =>
    Array.from({ length: count }, (_, i) => buildRow(firstId + i, "fail", `${name} failure ${i + 1}`));
  const EARLIER = buildFailures(1, 20, "earlier");
  const CHOSEN = buildFailures(101, 3, "chosen");
  const isChosen = (url: URL) => url.searchParams.get("days") === "7" || url.searchParams.has("agent");
  const isNeedsYouRead = (url: URL) => url.searchParams.has("needs_attention");
  const isListRead = (url: URL) => !isNeedsYouRead(url);

  const choices = [
    { name: "another window", choose: () => press(findButtons(/^7d$/)[0], "7d") },
    {
      name: "an agent filter",
      choose: async () => {
        await press(findButtons(/^Agent\s*All$/)[0], "Agent filter");
        await press(findButtons(/^dev-shell$/)[0], "dev-shell");
      },
    },
  ];
  const reads = [
    { name: "its needs-you read fails", isLate: isNeedsYouRead, late: refuse, says: /Needs you · 3 of 3 on this page/ },
    { name: "its needs-you read is in flight", isLate: isNeedsYouRead, late: neverAnswer, says: /Needs you · 3 of 3 on this page/ },
    { name: "its list read fails", isLate: isListRead, late: refuse, says: /couldn.t load/i },
    { name: "its list read is in flight", isLate: isListRead, late: neverAnswer, says: /loading/i },
  ];
  for (const { name: choice, choose } of choices) {
    for (const { name, isLate, late, says } of reads) {
      test(`${choice}: when ${name}, no record from before the choice is left, and the page says what it has`, async () => {
        await openPage((url) => {
          if (url.pathname === "/api/agents/summary") return answer({ agents: [{ agent_id: "glass-atrium-dev-shell" }] });
          if (url.pathname !== "/api/outcomes/search") return answer({});
          if (isChosen(url) && isLate(url)) return late();
          const matched = isChosen(url) ? CHOSEN : EARLIER;
          return answer({ rows: matched, total: matched.length });
        });
        assert.match(getPageText(), /earlier failure/);

        await choose();

        assert.doesNotMatch(getPageText(), /earlier failure/);
        assert.match(getPageText(), says);
      });
    }
  }
});

describe("a link in a record's body", () => {
  const RECORD = { ...buildRow(7, "done", "a run with notes"), has_body_md: true };
  const isRecordOpen = () => document.querySelector('[role="dialog"]') !== null;

  async function openRecord(bodyMd: string): Promise<void> {
    await openPage((url) => {
      if (url.pathname === `/api/outcomes/${RECORD.id}`) return answer({ ...RECORD, body_md: bodyMd });
      return answer(url.pathname === "/api/outcomes/search" ? { rows: [RECORD], total: 1 } : {});
    });
    await press(findWords(RECORD.summary), "record");
    assert.ok(isRecordOpen(), "the record is open");
  }

  // The link the browser follows for a press on the words, null for none; jsdom loads no other page → read off the click.
  async function getFollowedLink(words: string): Promise<HTMLAnchorElement | null> {
    const clicks: Event[] = [];
    // on the way down → a drawer that keeps its clicks to itself is still seen
    window.addEventListener("click", (event) => clicks.push(event), { capture: true, once: true });
    await press(findWords(words), words);
    const [click] = clicks;
    assert.ok(click, "the press reached the page");
    return click.defaultPrevented ? null : (click.target as Element).closest<HTMLAnchorElement>("a[href]");
  }

  const rows = [
    { name: "to a place in the body itself", target: "#notes" },
    { name: "to a file by its path in a repository", target: "src/server/app.ts" },
    { name: "to another site", target: "https://example.com/setup" },
  ];
  for (const row of rows) {
    test(`${row.name}: pressing it leaves the owner in the record on Task results`, async () => {
      await openRecord(`## Summary\n\nSee [the words of the link](${row.target}) for the detail.`);
      const address = window.location.href;

      const followed = await getFollowedLink("the words of the link");

      assert.ok(followed === null || followed.target === "_blank", `this tab would go to ${followed?.href}`);
      assert.equal(window.location.href, address);
      assert.ok(isRecordOpen(), "the record is still open");
    });
  }

  test("to another site: it opens that address, and the opened page gets no handle on the monitor", async () => {
    await openRecord("See [the setup guide](https://example.com/setup).");

    const followed = await getFollowedLink("the setup guide");

    assert.equal(followed?.href, "https://example.com/setup");
    assert.match(followed?.rel ?? "", /\bnoopener\b/);
  });
});

describe("the needs-you count after a caveat is closed on the page", () => {
  interface Caveat extends OutcomeRow {
    review_flag: boolean;
  }
  const buildCaveat = (id: number, summary: string, isFlagged = false): Caveat =>
    ({ ...buildRow(id, "done_with_concerns", summary), review_flag: isFlagged });
  // the server's own rule: a flag keeps a record with the owner, closed or not
  const needsOwner = (caveat: Caveat) => caveat.review_flag || caveat.closed_at === null;

  function buildServer(caveats: Caveat[]): Server {
    return (url, method) => {
      if (method === "PATCH") {
        const closed = caveats.find((caveat) => url.pathname === `/api/outcomes/${caveat.id}/close`);
        assert.ok(closed, url.pathname);
        closed.closed_at = "2026-06-02T10:00:00.000Z";
        return answer({ id: closed.id, closed: true, closed_at: closed.closed_at });
      }
      if (url.pathname !== "/api/outcomes/search") return answer({});
      const matched = url.searchParams.has("needs_attention") ? caveats.filter(needsOwner) : caveats;
      return answer({ rows: matched.map((caveat) => ({ ...caveat })), total: matched.length });
    };
  }
  const getNeedsYouCount = () => Number(/Needs you\s*(\d+)/.exec(getStatusText())?.[1]);

  const rows = [
    { name: "one of two open caveats", caveats: [buildCaveat(7, "first caveat"), buildCaveat(8, "second caveat")], before: 2, after: 1 },
    { name: "the only open caveat", caveats: [buildCaveat(7, "first caveat")], before: 1, after: 0 },
    { name: "a caveat on a record that is flagged for review as well", caveats: [buildCaveat(7, "flagged caveat", true)], before: 1, after: 1 },
  ];
  for (const row of rows) {
    test(`${row.name}: Status counts what still needs the owner, without a refresh`, async () => {
      await openPage(buildServer(row.caveats));
      assert.equal(getNeedsYouCount(), row.before);

      await press(findButtons(/^Close caveat$/)[0], "Close caveat");

      assert.equal(getNeedsYouCount(), row.after);
      assert.equal(findButtons(/^Needs you: .*show them/).length, row.after > 0 ? 1 : 0, "the way to the list stands only while the list has a record");
    });
  }
});
