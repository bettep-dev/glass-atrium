// What the Documents screen shows, and what its next act works on, after the owner acts on it. The shipped screen runs on
// real React + react-dom over a jsdom document; the documents service is an in-memory one that keeps what an act changed.
// Every row and control is found by its accessible name, so the suite holds for any markup that keeps those names.
//
// Runner: npx tsx --test test/clauded-docs.owner-acts.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";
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

interface Doc { id: number; title: string; stage: string; audience: "exposed" | "hidden"; folderId: number | null }

const doc = (id: number, title: string, extra: Partial<Doc> = {}): Doc => ({ id, title, stage: "implementing", audience: "exposed", folderId: null, ...extra });

/** The documents service as the screen sees it: newest first, one group per folder, a page per read. */
function createDocService(seed: Doc[]) {
  const docs = seed.map((entry) => ({ ...entry }));
  const sent: Array<{ act: string; ids: number[] }> = [];
  const memberRead: { gate: Promise<void> | null; isFailing: boolean } = { gate: null, isFailing: false };
  const created_at = new Date().toISOString();

  const toRow = (entry: Doc) => ({
    id: entry.id, title: entry.title, doc_status: entry.stage, audience: entry.audience, folder_id: entry.folderId,
    author: "writer", format: "txt", created_at, last_status_model: null, supersedes_id: null, superseded_by_id: null,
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
    if (init.method === "POST") return Response.json(putBulk(tail, (JSON.parse(init.body ?? "{}") as { member_ids: number[] }).member_ids));
    if (tail === "groups") return Response.json(readGroups(url.searchParams));
    if (tail === "search") {
      const rows = docs.filter((entry) => entry.title.includes(url.searchParams.get("q") ?? "")).map(toRow);
      return Response.json({ rows, total: rows.length });
    }
    if (tail === "") return readMembers(Number(url.searchParams.get("folder_id")));

    const entry = docs.find((candidate) => candidate.id === Number(tail));
    if (entry === undefined) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    if (init.method === "PUT") entry.stage = (JSON.parse(init.body ?? "{}") as { doc_status: string }).doc_status;
    return Response.json({ ...toRow(entry), body: `Text of ${entry.title}`, content_hash: `hash-${entry.id}` });
  };

  return { docs, sent, memberRead, fetch };
}
type DocService = ReturnType<typeof createDocService>;

let root: Root | null = null;
afterEach(async () => {
  await React.act(async () => root?.unmount());
  root = null;
});

async function openDocuments(service: DocService, hash = "#clauded-docs"): Promise<void> {
  window.localStorage.clear();
  window.location.hash = hash;
  document.body.innerHTML = '<div id="root"></div>';
  Object.assign(window, { fetch: service.fetch });
  const globals = {
    React, window, document, fetch: service.fetch, location: window.location, history: window.history, localStorage: window.localStorage,
    DOMParser: window.DOMParser, Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), AbortController, URL, URLSearchParams,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => undefined,
  };
  await loadScreenModule(resolve(SRC, "ui.jsx"), globals);
  const { ScreenClaudedDocs } = (await loadScreenModule(resolve(SRC, "screens/clauded-docs.jsx"), globals)) as { ScreenClaudedDocs: React.FC };
  root = createRoot(document.getElementById("root") as Element); // the line above put it there
  await React.act(async () => root?.render(React.createElement(ScreenClaudedDocs)));
}

/** Waits until the page reaches the state; the message names the state it never reached. */
async function waitUntil(state: string, isReached: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (isReached()) return;
    await React.act(async () => { await new Promise((next) => setTimeout(next, 5)); });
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
    let release = () => undefined as void;
    service.memberRead.gate = new Promise((open) => { release = open; });
    await pickStage("Appendix", "Impl review");
    await waitUntil("the act is confirmed", () => isOnPage("#12 → Impl review"));

    assert.deepEqual(getListed(), listed);

    release();
    await waitUntil("the row reads its new stage", () => getRowText("Appendix").includes("Impl review"));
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
