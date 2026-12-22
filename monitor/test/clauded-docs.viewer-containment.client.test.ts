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

test("the screen's own rule holds the container's containment over a plain rescoped body rule", async () => {
  const screen = await loadScreenModule(DOCS_SRC, getScreenGlobals());
  const tree = renderScreen((screen.ScreenClaudedDocs as (p: unknown) => unknown)({}));
  assert.ok(tree && typeof tree !== "string");
  const css = findNodes(tree, (n) => n.type === "style").map((n) => collectText(n)).join("\n");
  // (0,2,0) !important beats a plain rescoped `body {}` → `.doc-body-isolation {}` (0,1,0), !important or not; the overlays hold the heavier ones
  assert.match(css, /\.doc-fs-body-inner > \.doc-body-isolation \{[^}]*contain: layout !important/);
});

// The scoper's reading of a document's own CSS, as text: every rule it passes on starts under the container's class.
const scope = async (css: string): Promise<string> => {
  const screen = await loadScreenModule(DOCS_SRC, getScreenGlobals());
  return (screen.scopeCssRulesCD as (source: string, scopeClass: string) => string)(css, "S");
};
// one space for each run of CSS blanks, and no ';' after a block's last declaration
const flat = (css: string): string => css.replace(/[ \t\n]+/g, " ").replace(/ ?; }/g, " }").trim();

const SCOPED_ROWS = [
  { name: "the body and a plain selector list", css: "body { margin: 0 } p, h1 > a { color: red }", out: ".S { margin: 0 } .S p, .S h1 > a { color: red }" },
  { name: "the root written as html and as :root", css: "html { a: b } :root { --x: 1 } body p { c: d }", out: ".S { a: b } .S { --x: 1 } .S p { c: d }" },
  { name: "the rules inside a media query", css: "@media (min-width: 600px) { p { color: red } }", out: "@media (min-width: 600px) { .S p { color: red } }" },
  { name: "keyframes, kept as written", css: "@keyframes spin { from { opacity: 0 } to { opacity: 1 } }", out: "@keyframes spin { from { opacity: 0 } to { opacity: 1 } }" },
  { name: "a comma inside a pseudo-class is not a list comma", css: "x:is(a, b), y { c: d }", out: ".S x:is(a, b), .S y { c: d }" },
  { name: "an escaped class name and a brace inside a string", css: '.md\\:flex { display: flex } a[x="}"] { color: red }', out: '.S .md\\:flex { display: flex } .S a[x="}"] { color: red }' },
  { name: "a comment that holds a brace", css: "/* c { */ b { c: d }", out: ".S b { c: d }" },
  { name: "a bare url() that holds a brace", css: "p { background: url(a{b); } q { r: s }", out: ".S p { background: url(a{b) } .S q { r: s }" },
  // the name spells url through an escape, so its ')' ends it and the rule after the block is a rule of its own
  { name: "a url() whose name is written with an escape", css: "p { background: u\\72l(a{b); } * { display: none } ) }", out: ".S p { background: u\\72l(a{b) } .S * { display: none }" },
  // a dimension and a bracket: the bracket holds the brace and all up to its ')', so this is one rule
  { name: "a number's unit that spells url is no url()", css: "p { width: 1url({ } q { r: s } ) }", out: ".S p { width: 1url({ } q { r: s } ) }" },
  // where a token ends: each source below holds a rule for every element inside a value, or beside one, as the browser reads it
  { name: "a comment between two names keeps them two", css: "p { a: ur/* c */l({) } * { b: c } ) }", out: ".S p { a: ur/**/l({) } * { b: c } ) }" },
  { name: "a dot with no digit after it is no part of the number", css: "p { a: 1.url({); } * { b: c }", out: ".S p { a: 1.url({) } .S * { b: c }" },
  { name: "a no-break space before the quote leaves a url() bare", css: 'p { a: url(\u00a0"{); } * { b: c }', out: '.S p { a: url(\u00a0"{) } .S * { b: c }' },
  { name: "a no-break space after an escape belongs to the name", css: 'p { a: \\75 r\\6c\u00a0(x " ) " ) } * { b: c }', out: '.S p { a: \\75 r\\6c\u00a0(x " ) " ) } .S * { b: c }' },
  { name: "a quote after a long run of blanks makes url() a function", css: `p { a: url(${" ".repeat(300)}" ) " ) } * { b: c }`, out: '.S p { a: url( " ) " ) } .S * { b: c }' },
  { name: "a url() right after an html comment opener", css: "p { a: <!--url({); } * { b: c }", out: ".S p { a: <!--url({) } .S * { b: c }" },
  { name: "the line feed that ends an unclosed string stays before the ';'", css: 'p { a: "\n; b: "} * { c: d } "; }', out: '.S p { a: " ; b: "} * { c: d } " }' },
  { name: "a line feed after a hexadecimal escape in a string belongs to the escape", css: 'p { content: "\\2014\n"; } * { color: red } "; }', out: '.S p { content: "\\2014 " } .S * { color: red }' },
  { name: "the blank an escape holds stays before the ';'", css: "p { :not(&), w\\ ; .x { a: b } }", out: ".S p { :not(&), w\\ ; .x { a: b } }" },
  // at-rules: a rule list is scoped, the listed declaration-only rules pass, a layer order statement passes
  { name: "the rules inside a layer, and a layer order statement", css: "@layer base, doc; @layer doc { p { a: b } }", out: "@layer base, doc; @layer doc { .S p { a: b } }" },
  { name: "a vendor-prefixed keyframes rule", css: "@-webkit-keyframes spin { to { opacity: 1 } }", out: "@-webkit-keyframes spin { to { opacity: 1 } }" },
  { name: "an import is not passed on", css: '@import "/a.css"; p { a: b }', out: ".S p { a: b }" },
  { name: "an at-rule on no list is not passed on", css: "@property --ink { syntax: '*'; inherits: false } @page { margin: 0 } p { a: b }", out: ".S p { a: b }" },
  { name: "a scope rule is not passed on", css: "@scope (#chrome) { :scope { display: none } } p { a: b }", out: ".S p { a: b }" },
  { name: "an at-rule whose keyword is written with an escape is not passed on", css: "@\\6d edia all { p { a: b } } q { c: d }", out: ".S q { c: d }" },
  // a rule's block: declarations, conditions on them, and nested rules that stay on the rule's own elements
  { name: "a nested rule on the rule's own elements", css: "a { c: d; &:hover { e: f } .x { g: h } }", out: ".S a { c: d; &:hover { e: f } .x { g: h } }" },
  { name: "a condition inside a rule", css: "a { @media print { c: d } }", out: ".S a { @media print { c: d } }" },
  { name: "a nested rule that uses the parent anywhere but at its start", css: "p { :not(&) { display: none } html:has(&) #chrome { e: f } c: d }", out: ".S p { c: d }" },
  { name: "a scope rule inside a rule", css: "p { @scope (#chrome) { :scope { display: none } } c: d }", out: ".S p { c: d }" },
  { name: "a custom property that holds a block", css: "p { --x: { a: b }; c: d }", out: ".S p { --x: { a: b }; c: d }" },
  { name: "a custom property spelled with an escape, a blank before its colon", css: "p { \\2d-x : { a: b }; c: d }", out: ".S p { \\2d-x : { a: b }; c: d }" },
  { name: "a nested rule on a dashed type name is cleaned like any other", css: "p { --x.y:hover { :not(&) { a: b } c: d } }", out: ".S p { --x.y:hover { c: d } }" },
  { name: "two dashes alone name no custom property", css: "p { --:hover, :not(&) { a: b } }", out: ".S p { --:hover { a: b } }" },
  { name: "a sibling of the container", css: "body + div { a: b } ~ p { c: d } body > p { e: f }", out: ".S > p { e: f }" },
  { name: "a sibling of the container behind a comment", css: "body /* c */ + div { a: b } p, /* c */ ~ q { c: d }", out: ".S p { c: d }" },
  { name: "a comment before a rule, a nested rule and a listed selector", css: "/* c */ body/* c */ { /* c */ &:hover, /* c */ &.x { a: b } }", out: ".S/**/ { &:hover, &.x { a: b } }" },
  // what the scanner cannot close, or cannot read as a rule, is dropped
  { name: "a rule whose block never closes", css: ".shell { display: none", out: "" },
  { name: "a media query whose block never closes", css: "@media all { .shell { display: none }", out: "" },
  { name: "a stray closing brace before a rule", css: "} p { color: red }", out: ".S p { color: red }" },
  { name: "text no block follows", css: "p { color: red } .shell", out: ".S p { color: red }" },
  { name: "a string a line feed cuts, which swallows the rest", css: 'p { content: "a\nb" } q { r: s }', out: "" },
];

for (const row of SCOPED_ROWS) {
  test(`document CSS is scoped: ${row.name}`, async () => {
    assert.equal(flat(await scope(row.css)), row.out);
  });
}

test("a stray closing brace does not stall the scanner", async () => {
  const css = `${"} ".repeat(2000)}p { color: red }`;
  assert.equal(flat(await scope(css)), ".S p { color: red }");
});
