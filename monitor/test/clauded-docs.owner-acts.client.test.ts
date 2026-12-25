// What the Documents screen shows, and what its next act works on, after the owner acts on it. The shipped screen runs on
// real React + react-dom over a jsdom document; the documents service is an in-memory one that keeps what an act changed.
// Every row and control is found by its accessible name, so the suite holds for any markup that keeps those names.
//
// Runner: npx tsx --test test/clauded-docs.owner-acts.client.test.ts

import test, { after, afterEach, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import DOMPurify from "isomorphic-dompurify";
import { marked } from "marked";
import React from "react";
import { getAttachmentDisposition } from "../src/server/response-headers.js";
import { loadScreenModule } from "./lib/render-screen.js";

type PageWindow = Window & typeof globalThis;
interface Root { render: (node: unknown) => void; unmount: () => void }

// jsdom and react-dom ship no types → the one constructor and the one call used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: PageWindow } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const PAGE_SIZE = 50;

// react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
const { window } = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/#clauded-docs", pretendToBeVisual: true });
const { document } = window;
const host = globalThis as Record<string, unknown>;
host.window = window;
host.document = document;
host.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = require("react-dom/client") as { createRoot: (container: Element) => Root };
after(() => {
  delete host.window;
  delete host.document;
  delete host.IS_REACT_ACT_ENVIRONMENT;
});

interface Doc { id: number; title: string; stage: string; audience: "exposed" | "hidden"; folderId: number | null; format: "txt" | "md" | "html"; body: string }

const doc = (id: number, title: string, extra: Partial<Doc> = {}): Doc => ({ id, title, stage: "implementing", audience: "exposed", folderId: null, format: "txt", body: `Text of ${title}`, ...extra });

const EXPORT_BYTES = "the exported file";

interface Gated { gate: Promise<void> | null }

/** Keeps the answers of that part of the service back until the returned function is called. */
function hold(part: Gated): () => void {
  let release = () => undefined as void;
  part.gate = new Promise((open) => { release = open; });
  return () => release();
}

/** The documents service as the screen sees it: newest first, one group per folder, a page per read. */
function createDocService(seed: Doc[]) {
  const docs = seed.map((entry) => ({ ...entry }));
  const sent: Array<{ act: string; ids: number[] }> = [];
  const memberRead: Gated & { isFailing: boolean } = { gate: null, isFailing: false };
  const change: Gated = { gate: null };
  // the name an export answer carries in its header; null → the answer names no file
  const exported: { name: string | null } = { name: null };
  const created_at = new Date().toISOString();

  const toRow = (entry: Doc) => ({
    id: entry.id, title: entry.title, doc_status: entry.stage, audience: entry.audience, folder_id: entry.folderId,
    author: "writer", format: entry.format, created_at, last_status_model: null, supersedes_id: null, superseded_by_id: null,
  });
  const isShown = (entry: Doc, status: string | null) => status === null || (status === "done") === (entry.stage === "done");

  const readGroups = (params: URLSearchParams) => {
    const groups = new Map<number, Doc[]>();
    for (const entry of docs.filter((candidate) => isShown(candidate, params.get("doc_status"))).sort((a, b) => b.id - a.id)) {
      const key = entry.folderId ?? -entry.id;
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    const offset = Number(params.get("offset") ?? 0);
    const page = [...groups.values()].slice(offset, offset + Number(params.get("limit") ?? PAGE_SIZE));
    return {
      total: groups.size, doc_total: docs.length, hidden_doc_total: 0, fetched_at: created_at,
      groups: page.map((members) => ({
        ...Object.fromEntries(Object.entries(toRow(members[0])).map(([key, value]) => [`representative_${key}`, value])),
        group_doc_status: members[0].stage, group_stage_uniform: true, folder_id: members[0].folderId, member_count: members.length,
      })),
    };
  };

  const readMembers = async (folderId: number) => {
    await memberRead.gate;
    if (memberRead.isFailing) return new Response(JSON.stringify({ error: "db_unavailable" }), { status: 503 });
    const rows = docs.filter((entry) => entry.folderId === folderId).sort((a, b) => b.id - a.id).map(toRow);
    return Response.json({ rows, total: rows.length });
  };

  const putBulk = (act: string, ids: number[]) => {
    sent.push({ act, ids });
    const folderId = act === "group" ? Math.min(...ids) : null;
    for (const entry of docs) if (ids.includes(entry.id)) entry.folderId = folderId;
    return { member_count: ids.length, ungrouped_count: ids.length, auto_ungrouped_ids: [] };
  };

  const fetch = async (address: string, init: { method?: string; body?: string } = {}): Promise<Response> => {
    const url = new URL(address, "http://localhost");
    const tail = url.pathname.replace("/api/clauded-docs", "").slice(1);
    if (tail.endsWith("html-export")) {
      return new Response(EXPORT_BYTES, { headers: exported.name === null ? {} : { "content-disposition": getAttachmentDisposition(exported.name, "export") } });
    }
    if (init.method === "POST") return Response.json(putBulk(tail, (JSON.parse(init.body ?? "{}") as { member_ids: number[] }).member_ids));
    if (tail === "groups") return Response.json(readGroups(url.searchParams));
    if (tail === "search") {
      const rows = docs.filter((entry) => entry.title.includes(url.searchParams.get("q") ?? "")).map(toRow);
      return Response.json({ rows, total: rows.length });
    }
    if (tail === "") return readMembers(Number(url.searchParams.get("folder_id")));

    const entry = docs.find((candidate) => candidate.id === Number(tail));
    if (entry === undefined) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    if (init.method === "PUT" || init.method === "DELETE") await change.gate;
    if (init.method === "PUT") entry.stage = (JSON.parse(init.body ?? "{}") as { doc_status: string }).doc_status;
    if (init.method === "DELETE") docs.splice(docs.indexOf(entry), 1);
    return Response.json({ ...toRow(entry), body: entry.body, content_hash: `hash-${entry.id}` });
  };

  return { docs, sent, memberRead, change, exported, fetch };
}
type DocService = ReturnType<typeof createDocService>;

let root: Root | null = null;
afterEach(async () => {
  await React.act(async () => root?.unmount());
  root = null;
});

async function openDocuments(service: DocService, hash = "#clauded-docs", sanitizer: typeof DOMPurify | null = DOMPurify): Promise<void> {
  window.localStorage.clear();
  window.location.hash = hash;
  document.body.innerHTML = '<div id="root"></div>';
  Object.assign(window, { fetch: service.fetch, marked, DOMPurify: sanitizer });
  const globals = {
    React, window, document, fetch: service.fetch, location: window.location, history: window.history, localStorage: window.localStorage,
    DOMParser: window.DOMParser, Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), AbortController, Date, URL, URLSearchParams,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => undefined,
  };
  await loadScreenModule(resolve(SRC, "ui.jsx"), globals);
  const { ScreenClaudedDocs } = (await loadScreenModule(resolve(SRC, "screens/clauded-docs.jsx"), globals)) as { ScreenClaudedDocs: React.FC };
  root = createRoot(document.getElementById("root") as Element); // the line above put it there
  await React.act(async () => root?.render(React.createElement(ScreenClaudedDocs)));
}

/** Lets everything already under way finish: the service answers in microtasks and jsdom follows a link in its next task. */
const settle = () => React.act(async () => { await new Promise((next) => setTimeout(next, 5)); });

/** Waits until the page reaches the state; the message names the state it never reached. */
async function waitUntil(state: string, isReached: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (isReached()) return;
    await settle();
  }
  assert.fail(`never reached: ${state} — the page reads: ${document.body.textContent?.replace(/\s+/g, " ").slice(-600)}`);
}

const getNamed = (selector: string, name: string | RegExp): HTMLElement | undefined =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).find((node) => {
    const label = (node.getAttribute("aria-label") ?? node.textContent ?? "").trim();
    return typeof name === "string" ? label === name : name.test(label);
  });

async function press(selector: string, name: string | RegExp): Promise<void> {
  await waitUntil(`a control named ${String(name)}`, () => getNamed(selector, name) !== undefined);
  await React.act(async () => { getNamed(selector, name)?.click(); });
}

const tick = (title: string) => press("input", `Select ${title}`);
const pressButton = (name: string | RegExp) => press("button", name);
async function pickStage(title: string, stage: string): Promise<void> {
  await pressButton(`Change stage of ${title}`);
  await press('[role="menuitem"]', `Move to ${stage}`);
}

const getViewerDetails = () => getNamed("aside", "Document metadata");
async function pickStageInViewer(stage: string): Promise<void> {
  await React.act(async () => { getViewerDetails()?.querySelector<HTMLElement>('button[aria-label^="Change stage of "]')?.click(); });
  await press('[role="menuitem"]', `Move to ${stage}`);
}

// one entry per listed document, by the control that ticks it
const getTickBoxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[aria-label^="Select "]')).filter((box) => box.getAttribute("aria-label") !== "Select all");
const getTitle = (box: HTMLInputElement) => String(box.getAttribute("aria-label")).replace("Select ", "");
const getListed = () => getTickBoxes().map(getTitle);
const getRowText = (title: string) => getNamed("input", `Select ${title}`)?.closest('tr, li, [role="row"]')?.textContent ?? "";
const isOnPage = (words: string) => document.body.textContent?.includes(words) ?? false;

describe("an open group shows what an act on one of its documents did", () => {
  const GUIDE = [doc(13, "Guide", { folderId: 11 }), doc(12, "Appendix", { folderId: 11 }), doc(11, "Glossary", { folderId: 11 })];
  async function openGroup(): Promise<DocService> {
    const service = createDocService(GUIDE);
    await openDocuments(service);
    await pressButton(/^Expand group/);
    await waitUntil("the group's documents are listed", () => getListed().includes("Appendix"));
    return service;
  }

  test("a document moved to another stage reads that stage", async () => {
    await openGroup();
    await pickStage("Appendix", "Impl review");
    await waitUntil("the act is confirmed", () => isOnPage("#12 → Impl review"));
    await waitUntil("the row reads its new stage", () => getRowText("Appendix").includes("Impl review"));
  });

  test("a document taken out of the group is listed once, on its own", async () => {
    await openGroup();
    await tick("Appendix");
    await pressButton("Ungroup");
    await waitUntil("the act is confirmed", () => isOnPage("Ungrouped 1"));
    await waitUntil("the document is listed once", () => getListed().filter((title) => title === "Appendix").length === 1);
  });

  test("its documents stay listed while they are read again", async () => {
    const service = await openGroup();
    const listed = getListed();
    hold(service.memberRead);
    await pickStage("Appendix", "Impl review");
    await waitUntil("the act is confirmed", () => isOnPage("#12 → Impl review"));

    assert.deepEqual(getListed(), listed);
  });

  test("a second read that fails keeps the documents and says so", async () => {
    const service = await openGroup();
    const listed = getListed();
    service.memberRead.isFailing = true;
    await pickStage("Appendix", "Impl review");
    await waitUntil("the failure is told", () => isOnPage("Couldn't load group members"));

    assert.deepEqual(getListed(), listed);
  });
});

async function pickFilter(axis: "Show" | "Audience", option: string): Promise<void> {
  await press('[role="group"][aria-label="Document filters"] button', new RegExp(`^${axis}`));
  await press('[role="menuitemradio"]', new RegExp(`^✓?${option}\\b`));
}
async function search(words: string): Promise<void> {
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Search documents"]');
  assert.ok(field, "the search field is on the page");
  // React tracks a field's value through its own setter → the prototype's setter is what a keystroke amounts to
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(field, words);
  await React.act(async () => { field.dispatchEvent(new window.Event("input", { bubbles: true })); });
}
const getTicked = () => getTickBoxes().filter((box) => box.checked).map(getTitle);

describe("ticks and pages follow the documents on the screen", () => {
  const HANDOFF = doc(10, "Handoff record", { audience: "hidden" });
  const PLANS = [doc(20, "Plan north"), doc(21, "Plan south"), doc(22, "Plan west")];

  const views = [
    { name: "another Audience", change: () => pickFilter("Audience", "For people"), isReached: () => !getListed().includes("Handoff record") },
    { name: "another Show filter", change: () => pickFilter("Show", "All"), isReached: () => getListed().includes("Closed plan") },
    { name: "a search", change: () => search("Plan"), isReached: () => !getListed().includes("Handoff record") },
  ];
  for (const view of views) {
    test(`${view.name} starts with no ticks, so a bulk act takes only what is ticked in it`, async () => {
      const service = createDocService([HANDOFF, ...PLANS, doc(23, "Closed plan", { stage: "done" })]);
      await openDocuments(service);
      await tick("Handoff record");
      await tick("Plan west");
      await view.change();
      await waitUntil("the other view is listed", view.isReached);
      await waitUntil("no document is ticked", () => getTicked().length === 0);

      await tick("Plan north");
      await tick("Plan south");
      await pressButton("Group");
      await waitUntil("the group is sent", () => service.sent.length > 0);
      assert.deepEqual(service.sent.map(({ act, ids }) => ({ act, ids: [...ids].sort() })), [{ act: "group", ids: [20, 21] }]);
    });
  }

  test("an act on one document leaves the ticks on the others", async () => {
    await openDocuments(createDocService([HANDOFF, ...PLANS]));
    await tick("Plan north");
    await tick("Plan south");
    await pickStage("Plan west", "Impl review");
    await waitUntil("the row reads its new stage", () => getRowText("Plan west").includes("Impl review"));

    assert.deepEqual(getTicked().sort(), ["Plan north", "Plan south"]);
  });

  // what leaves the screen, and the ids a Group pressed afterwards may carry
  const NOTES_GROUP = [doc(32, "Annex", { folderId: 31 }), doc(31, "Notes", { folderId: 31 }), doc(30, "Index", { folderId: 31 })];
  const leavers = [
    {
      name: "a document moved out of the shown stage",
      seed: PLANS,
      ticked: ["Plan north", "Plan south", "Plan west"],
      leave: () => pickStage("Plan west", "Done"),
      gone: "Plan west",
    },
    {
      name: "a document of an open group that was removed elsewhere",
      seed: [...PLANS.slice(0, 2), ...NOTES_GROUP],
      ticked: ["Plan north", "Plan south", "Notes"],
      leave: async (service: DocService) => {
        service.docs.splice(service.docs.findIndex((entry) => entry.title === "Notes"), 1);
        await pressButton("Refresh documents");
      },
      gone: "Notes",
    },
    {
      name: "a document of a group that was folded",
      seed: [...PLANS.slice(0, 2), ...NOTES_GROUP],
      ticked: ["Plan north", "Plan south", "Notes"],
      leave: () => pressButton(/^Collapse group/),
      gone: "Notes",
    },
    {
      name: "a document of a group opened again and not read yet",
      seed: [...PLANS.slice(0, 2), ...NOTES_GROUP],
      ticked: ["Plan north", "Plan south", "Notes"],
      leave: async (service: DocService) => {
        await pressButton(/^Collapse group/);
        hold(service.memberRead);
        await pressButton(/^Expand group/);
      },
      gone: "Notes",
    },
  ];
  for (const row of leavers) {
    test(`${row.name} is no longer part of a bulk act`, async () => {
      const service = createDocService(row.seed);
      await openDocuments(service);
      await waitUntil("the list is read", () => getListed().length > 0);
      if (getNamed("button", /^Expand group/)) await pressButton(/^Expand group/);
      for (const title of row.ticked) await tick(title);
      await row.leave(service);
      await waitUntil(`${row.gone} left the list`, () => !getListed().includes(row.gone));

      await pressButton("Group");
      await waitUntil("the group is sent", () => service.sent.length > 0);
      assert.deepEqual([...service.sent[0].ids].sort(), [20, 21]);
    });
  }

  test("an act keeps every page read with Show more, and another Show filter starts at the first page", async () => {
    const many = Array.from({ length: 2 * PAGE_SIZE + 20 }, (_, i) => doc(100 + i, `Report ${i + 1}`));
    await openDocuments(createDocService(many));
    for (const count of [2 * PAGE_SIZE, many.length]) {
      await pressButton(/^Show \d+ more$/);
      await waitUntil(`${count} documents are listed`, () => getListed().length === count);
    }
    await pickStage("Report 120", "Impl review");
    await waitUntil("the row reads its new stage", () => getRowText("Report 120").includes("Impl review"));
    assert.equal(new Set(getListed()).size, many.length, "every document read so far is still listed once");

    await pickFilter("Show", "All");
    await waitUntil("the first page alone is listed", () => getListed().length === PAGE_SIZE);
  });
});

/** Opens one document of that body in the viewer. */
const openBody = (format: Doc["format"], body: string, sanitizer: typeof DOMPurify | null = DOMPurify) =>
  openDocuments(createDocService([doc(7, "Operations guide", { format, body })]), "#clauded-docs?doc=7", sanitizer);
const waitForBody = () => waitUntil("the document is drawn", () => isOnPage("Closing words."));

describe("a link inside a document moves within that document", () => {
  const CONTENTS = `Opening words.

[Back to top](#)

- [Setup](#setup)
- [Setup, second part](#setup-1)
- [Build & run](#1-build--run)
- [설치 방법](#설치-방법)

## Setup

Install it.

## 1. Build & \`run\`

Start it.

## 설치 방법

Read it.

## Setup

Closing words.
`;
  const PAGE = '<body><p>Opening words.</p><p><a href="#">Back to top</a> <a href="#part-two">Part two</a></p><h2>Part one</h2><h2 id="part-two">Next steps</h2><p>Closing words.</p></body>';

  /** Opens the document, presses the link and returns what was brought into view, in order. */
  async function follow(format: Doc["format"], body: string, link: string): Promise<Element[]> {
    const shown: Element[] = [];
    window.Element.prototype.scrollIntoView = function record(this: Element) { shown.push(this); };
    await openBody(format, body);
    await waitForBody();
    shown.length = 0;
    await press("a", link);
    await settle();
    return shown;
  }

  const headings = [
    { name: "a contents link shows the heading it names", link: "Setup", heading: "Setup", nth: 0 },
    { name: "a numbered link shows the repeated heading", link: "Setup, second part", heading: "Setup", nth: 1 },
    { name: "a heading with a number, a sign and code is found", link: "Build & run", heading: "1. Build & run", nth: 0 },
    { name: "a heading outside ASCII is found", link: "설치 방법", heading: "설치 방법", nth: 0 },
  ];
  for (const row of headings) {
    test(`Markdown: ${row.name}`, async () => {
      const shown = await follow("md", CONTENTS, row.link);
      const named = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6")).filter((node) => node.textContent === row.heading);
      assert.equal(shown.length, 1, "one place is brought into view");
      assert.equal(shown[0], named[row.nth]);
      assert.equal(window.location.hash, "#clauded-docs?doc=7");
    });
  }

  test("HTML: a link to an element's own id shows that element", async () => {
    const shown = await follow("html", PAGE, "Part two");
    assert.deepEqual(shown.map((node) => node.textContent), ["Next steps"]);
    assert.equal(getNamed("a", "Part two")?.getAttribute("href"), "#part-two", "the link keeps its address for copying");
    assert.equal(window.location.hash, "#clauded-docs?doc=7");
  });

  for (const [format, body] of [["md", CONTENTS], ["html", PAGE]] as const) {
    test(`${format}: Back to top shows the document's start and stays on Documents`, async () => {
      const shown = await follow(format, body, "Back to top");
      assert.equal(window.location.hash, "#clauded-docs?doc=7");
      assert.equal(shown.length, 1, "one place is brought into view");
      assert.match(shown[0].textContent ?? "", /^\s*Opening words\.[\s\S]*Closing words\.\s*$/, "it starts where the document starts");
    });
  }
});

describe("an opened document is read, never run", () => {
  const wrap = (format: "md" | "html", markup: string) =>
    format === "md" ? `Opening words.\n\n${markup}\n\nClosing words.\n` : `<body><p>Opening words.</p>${markup}<p>Closing words.</p></body>`;

  const live = [
    { name: "a script", markup: "<script>window.hasRun = true</script>", trace: "script" },
    { name: "an image's error handler", markup: '<p><img src="x" alt="Chart" onerror="window.hasRun = true"></p>', trace: "[onerror]" },
    { name: "a drawing's load handler", markup: '<svg width="10" height="10" onload="window.hasRun = true"></svg>', trace: "[onload]" },
    { name: "a link that holds a script", markup: '<p><a href="javascript:void(window.hasRun = true)">Open</a></p>', trace: '[href^="javascript:" i]' },
    { name: "an embedded page", markup: '<iframe srcdoc="&lt;p&gt;Inner page&lt;/p&gt;"></iframe>', trace: "iframe" },
  ];
  for (const format of ["md", "html"] as const) {
    for (const row of live) {
      test(`${format}: ${row.name} does not reach the page`, async () => {
        await openBody(format, wrap(format, row.markup));
        await waitForBody();
        assert.equal(document.querySelector(row.trace), null);
      });
    }

    test(`${format}: without the sanitizer the viewer says so and shows none of the document`, async () => {
      await openBody(format, wrap(format, ""), null);
      await waitUntil("the failure is told", () => isOnPage("Couldn't render the document body"));
      assert.equal(isOnPage("Closing words."), false);
    });
  }

  test("a paragraph keeps the classes it was written with", async () => {
    await openBody("html", wrap("html", '<p class="text-zinc-400">Quiet words.</p>'));
    await waitForBody();
    assert.equal(getNamed("p", "Quiet words.")?.className, "text-zinc-400");
  });

  test("a link with a full address goes where it points", async () => {
    await openBody("html", wrap("html", '<p><a href="http://localhost/#dashboard">Open the dashboard</a></p>'));
    await waitForBody();
    await press("a", "Open the dashboard");
    await waitUntil("the address is the link's", () => window.location.hash === "#dashboard");
  });

  test("a link that asks for a new tab gives no tab a hold on this page", async () => {
    await openBody("html", wrap("html", '<p><a href="https://example.com/guide" target="_blank">Read the guide</a></p>'));
    await waitForBody();
    const link = getNamed("a", "Read the guide") as HTMLAnchorElement | undefined; // the name was looked up among <a> only
    assert.equal(link?.href, "https://example.com/guide");
    assert.ok(link.target !== "_blank" || (link.relList.contains("noopener") && link.relList.contains("noreferrer")), link.outerHTML);
  });
});

test("a drawing written into a Markdown document reaches the page with every SVG name as written", async () => {
  const chart = `<svg width="200" height="100" viewBox="0 0 400 200" preserveAspectRatio="xMidYMid meet">
  <defs>
    <linearGradient id="rise" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#22c55e"/><stop offset="1" stop-color="#3b82f6"/></linearGradient>
    <clipPath id="frame" clipPathUnits="userSpaceOnUse"><rect width="400" height="200"/></clipPath>
    <path id="curve" d="M0 100 Q200 0 400 100"/>
  </defs>
  <rect width="400" height="200" fill="url(#rise)" clip-path="url(#frame)"/>
  <text><textPath href="#curve" startOffset="10">Throughput by week</textPath></text>
</svg>`;
  // SVG tells names apart by their case: "viewbox" and "lineargradient" mean nothing to it
  const getNames = (drawing: Element | null | undefined) =>
    drawing && [drawing, ...drawing.querySelectorAll("*")].map((node) => [node.localName, ...Array.from(node.attributes, (attr) => attr.name).sort()].join(" "));

  await openBody("md", `Opening words.\n\n${chart}\n\nClosing words.\n`);
  await waitForBody();

  const drawn = Array.from(document.querySelectorAll("svg")).find((node) => node.textContent?.includes("Throughput by week"));
  const written = new window.DOMParser().parseFromString(chart, "text/html").querySelector("svg");
  assert.deepEqual(getNames(drawn), getNames(written));
});

describe("an act answered late works on the document that is open by then", () => {
  const openRow = async (title: string) => {
    await press("tr *", title);
    await waitUntil(`${title} is open`, () => isOnPage(`Text of ${title}`));
  };
  const openPlans = async (): Promise<DocService> => {
    const service = createDocService([doc(1, "First plan"), doc(2, "Second plan")]);
    await openDocuments(service);
    return service;
  };

  const acts = [
    { name: "a delete", told: "Deleted #1", start: async () => { await pressButton("Delete document"); await pressButton("Confirm delete"); } },
    { name: "a stage change", told: "#1 → Impl review", start: () => pickStageInViewer("Impl review") },
  ];
  for (const act of acts) {
    test(`${act.name} leaves another document opened meanwhile on screen`, async () => {
      const service = await openPlans();
      await openRow("First plan");
      const release = hold(service.change);
      await act.start();
      await pressButton("Close viewer");
      await openRow("Second plan");

      release();
      await waitUntil("the act is confirmed", () => isOnPage(act.told));
      await settle();
      assert.deepEqual(["First plan", "Second plan"].filter((title) => isOnPage(`Text of ${title}`)), ["Second plan"]);
    });
  }

  test("a delete closes its own document when that was opened again meanwhile", async () => {
    const service = await openPlans();
    await openRow("First plan");
    const release = hold(service.change);
    await acts[0].start();
    await pressButton("Close viewer");
    await openRow("First plan");

    release();
    await waitUntil("the act is confirmed", () => isOnPage("Deleted #1"));
    await waitUntil("the deleted document is closed", () => !isOnPage("Text of First plan"));
  });

  test("a stage change picked in the list is read by its document opened meanwhile", async () => {
    const service = await openPlans();
    await waitUntil("the list is read", () => getListed().length === 2);
    const release = hold(service.change);
    await pickStage("First plan", "Impl review");
    await openRow("First plan");

    release();
    await waitUntil("the act is confirmed", () => isOnPage("#1 → Impl review"));
    await waitUntil("the open document reads its new stage", () => getViewerDetails()?.textContent?.includes("Impl review") ?? false);
  });
});

describe("a downloaded document file reaches the disk whole and under the right name", () => {
  // The browser's side of a download: it starts reading the address after the script that pressed the link has ended.
  function watchDownloads(t: TestContext) {
    const files: Array<{ name: string; text: string }> = [];
    const held = new Map<string, Blob>();
    t.mock.method(URL, "createObjectURL", (file: Blob) => { const address = `blob:http://localhost/${held.size}`; held.set(address, file); return address; });
    t.mock.method(URL, "revokeObjectURL", (address: string) => { held.delete(address); });
    t.mock.method(window.HTMLAnchorElement.prototype, "click", function (this: HTMLAnchorElement) {
      const { href, download: name } = this;
      queueMicrotask(async () => { files.push({ name, text: (await held.get(href)?.text()) ?? "nothing: the address was already released" }); });
    });
    return { files, held };
  }

  const openTwo = async (name: string | null): Promise<void> => {
    const service = createDocService([doc(1, "First plan"), doc(2, "Second plan")]);
    service.exported.name = name;
    await openDocuments(service);
  };
  const downloadTicked = async () => { await tick("First plan"); await tick("Second plan"); await pressButton("Download as zip"); };
  const downloadOpened = async () => { await press("tr *", "First plan"); await pressButton("Download as HTML"); };

  // 00:30 on the 26th in Seoul is still the 25th in UTC
  const rows = [
    { name: "the zip takes the name the server gives it", sent: "clauded-docs-2026-12-27.zip", download: downloadTicked, saved: "clauded-docs-2026-12-27.zip" },
    { name: "a zip the server gives no name carries the day the page shows", sent: null, download: downloadTicked, saved: "clauded-docs-2026-12-26.zip" },
    { name: "one document takes the name the server gives it", sent: "원격 접속 안내.html", download: downloadOpened, saved: "원격 접속 안내.html" },
    { name: "one document the server gives no name takes its title", sent: null, download: downloadOpened, saved: "First plan.html" },
  ];
  for (const row of rows) {
    test(row.name, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T15:30:00Z") });
      document.cookie = "ga_zone=Asia%2FSeoul";
      t.after(() => { document.cookie = "ga_zone=; max-age=0"; });
      const { files, held } = watchDownloads(t);
      await openTwo(row.sent);

      await row.download();
      await waitUntil("the file is saved", () => files.length > 0);
      await settle();

      assert.deepEqual(files, [{ name: row.saved, text: EXPORT_BYTES }]);
      assert.equal(held.size, 0, "the address is released once the download has begun");
    });
  }
});
