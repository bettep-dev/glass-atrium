// A managed document's <body> is lifted onto the viewer's own container: it may colour and type it, never move it
// or lift the containment that keeps the document's fixed and absolute elements inside the body cell.
// The browser rows (an overlay that tries it, measured in Chromium) live in clauded-docs.viewer-markup.client.test.ts.
//
// Runner: npx tsx --test test/clauded-docs.viewer-containment.client.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import DOMPurify from "isomorphic-dompurify";
import { marked } from "marked";
import { collectText, createReactStub, findNodes, loadScreenModule, renderScreen } from "./lib/render-screen.js";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string) => { window: { DOMParser: unknown } } };

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOCS_SRC = resolve(__dirname, "../public/src/screens/clauded-docs.jsx");
const SCOPE = "doc-body-isolation";

type Rendered = { className: string; style: unknown; children: unknown[] } | null;

const shippedUi = (await loadScreenModule(resolve(__dirname, "../public/src/ui.jsx"))).UI as Record<string, unknown>;
// shipped as they are: the sanitize rules, and the view-state helper the screen reads its filters through
const SHIPPED = new Set(["SANITIZE_CONFIG", "getViewState", "setViewState", "watchViewState"]);

function getScreenGlobals(): Record<string, unknown> {
  const atom = (name: string) => (props: Record<string, unknown>) => ({ __element: true, type: "ui-atom", props: { ...props, atom: name } });
  const UI = new Proxy({}, { get: (_t, name: string) => (SHIPPED.has(name) ? shippedUi[name] : atom(name)), has: () => true });
  const items = new Map<string, string>();
  const localStorage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) };
  return { UI, localStorage };
}

async function renderBody(html: string): Promise<Rendered> {
  const { window } = new JSDOM("");
  const screen = await loadScreenModule(DOCS_SRC, { ...getScreenGlobals(), React: createReactStub(), DOMPurify, DOMParser: window.DOMParser, marked });
  return (screen as unknown as { htmlToReactCD: (body: string, scope: string) => Rendered }).htmlToReactCD(html, SCOPE);
}

test("box-moving declarations and classes on the body are dropped, colour, type and width are kept", async () => {
  const rendered = await renderBody(
    '<body class="bg-zinc-950 text-zinc-300 fixed inset-0 z-50 contain-none md:static [contain:none] lg:[position:fixed] -translate-x-4 !relative max-w-3xl bg-[url(https://x.example/a.png)]" ' +
      'style="contain: none; position: fixed; inset: 0; z-index: 99999; transform: translateY(-100px); background: #111; color: #eee; font-size: 15px"><p>Body text.</p></body>',
  );
  assert.ok(rendered, "the body rendered");
  assert.deepEqual(rendered.className.split(" ").sort(), ["bg-[url(https://x.example/a.png)]", "bg-zinc-950", "max-w-3xl", "text-zinc-300"]);
  assert.deepEqual({ ...(rendered.style as object) }, { background: "#111", color: "#eee", fontSize: "15px" });
});

test("a body with only box-moving style lifts no style at all", async () => {
  const rendered = await renderBody('<body style="contain: none; position: absolute; top: -400px"><p>Body text.</p></body>');
  assert.ok(rendered, "the body rendered");
  assert.equal(rendered.style, null);
});

test("the screen's own rule holds the container's containment over any rescoped document body rule", async () => {
  const screen = await loadScreenModule(DOCS_SRC, getScreenGlobals());
  const tree = renderScreen((screen.ScreenClaudedDocs as (p: unknown) => unknown)({}));
  assert.ok(tree && typeof tree !== "string");
  const css = findNodes(tree, (n) => n.type === "style").map((n) => collectText(n)).join("\n");
  // (0,2,0) !important beats the rescoped `body {}` → `.doc-body-isolation {}` (0,1,0), !important or not
  assert.match(css, /\.doc-fs-body-inner > \.doc-body-isolation \{[^}]*contain: layout !important/);
});
