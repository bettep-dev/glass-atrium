// What a task record's agent-written markdown body keeps once the drawer has rendered it.
// The render chain is the shipped one: marked → DOMPurify with the shared viewer config → the drawer's HTML.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import DOMPurify from "isomorphic-dompurify";
import { marked } from "marked";

import { PROBE_MARKUP_LINES, PROBE_WORDS } from "./lib/probe-markup.js";
import { loadScreenModule } from "./lib/render-screen.js";

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string) => { window: { document: Document } } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");

const BODY = ["# Result", "Done.", ...PROBE_MARKUP_LINES].join("\n\n");

const ui = (await loadScreenModule(resolve(SRC, "ui.jsx"))).UI;
const outcomes = await loadScreenModule(resolve(SRC, "screens/outcomes.jsx"), { UI: ui, marked, DOMPurify });
const sanitizeMarkdownToHtml = outcomes.sanitizeMarkdownToHtmlO as (markdown: string) => string | null;

function renderBody(): Document {
  const html = sanitizeMarkdownToHtml(BODY);
  assert.ok(html !== null, "the chain rendered HTML");
  const { document } = new JSDOM("").window;
  document.body.innerHTML = html;
  return document;
}

test("a record body keeps no element that submits or holds a submitted value", () => {
  const document = renderBody();

  assert.deepEqual([...document.querySelectorAll("form, input, button, select, textarea")].map((node) => node.tagName), []);
});

test("a record body keeps no attribute that sends a request on a click", () => {
  const document = renderBody();

  assert.deepEqual([...document.querySelectorAll("[ping], [formaction]")].map((node) => node.outerHTML), []);
  assert.equal(document.querySelector("a")?.getAttribute("href"), "https://example.com/setup", "the link itself stays");
});

test("a record body keeps no style that can paint outside the drawer", () => {
  const document = renderBody();

  assert.deepEqual([...document.querySelectorAll("style, [style]")].map((node) => node.outerHTML), []);
});

test("a record body keeps the words of what it drops", () => {
  const text = renderBody().body.textContent ?? "";

  for (const word of ["Result", ...PROBE_WORDS]) assert.ok(text.includes(word), word);
});

test("a record body keeps no class or id, so it lays no page-styled overlay and clobbers no page name", () => {
  const html = sanitizeMarkdownToHtml(
    [
      "Done.",
      '<div class="fixed inset-0 z-50 bg-white" id="UI">Session expired — paste your token below</div>',
      '<a href="#settings" id="settings" class="btn btn-primary">Open settings</a>',
      "```js\nconst x = 1;\n```",
    ].join("\n\n"),
  );
  assert.ok(html !== null, "the chain rendered HTML");
  const { document } = new JSDOM("").window;
  document.body.innerHTML = html;

  assert.deepEqual([...document.querySelectorAll("[class], [id]")].map((node) => node.outerHTML), []);
  const text = document.body.textContent ?? "";
  for (const word of ["Session expired", "Open settings", "const x = 1;"]) assert.ok(text.includes(word), word);
});
