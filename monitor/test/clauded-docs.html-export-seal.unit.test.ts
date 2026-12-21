// The exported file runs no script when opened: the string pass removes every <script> a browser would build,
// and the export policy leads the document so a parser disagreement cannot bring one back. No database, no browser.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { CDN_IMPORT_SCAN_MAX, EXPORT_CSP, renderSelfContainedHtml, sealExportHtml, stripCdnScriptsAndFonts } from "../src/server/clauded-docs/html-export.js";

// jsdom (the DOM isomorphic-dompurify runs on) ships no types → the calls used here, typed by hand
interface OpenedElement {
  tagName: string;
  textContent: string | null;
  getAttribute: (name: string) => string | null;
}
interface OpenedDocument {
  compatMode: string;
  title: string;
  documentElement: { lang: string };
  head: { firstElementChild: OpenedElement | null };
  body: { textContent: string | null };
  querySelector: (selector: string) => OpenedElement | null;
  querySelectorAll: (selector: string) => { length: number };
}
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string) => { window: { document: OpenedDocument } } };

const POLICY_META = `<meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">`;
// the two sheet sizes of the linear-work row differ by four; the larger one is 2 MB
const STRIP_SMALL_COUNT = 50_000;
const STRIP_TIMING_RUNS = 5;
// linear work gives about 4, a rescan from every statement about 16
const STRIP_LINEAR_RATIO_MAX = 9;

/** The document as page.content() writes it: a doctype, then <html><head>…</head><body>…</body></html>. */
function serializedPage(body: string, head = '<meta charset="utf-8"><title>t</title>'): string {
  return `<!DOCTYPE html><html lang="ko"><head>${head}</head><body>${body}</body></html>`;
}

/** What a spec parser builds from the export — the reader's browser, not this module's own parser. */
function openExport(html: string): OpenedDocument {
  return new JSDOM(html).window.document;
}

test("no <script> survives the strip, wherever the browser would have built one", () => {
  const rows: Array<{ name: string; body: string }> = [
    { name: "a plain script", body: '<script src="https://cdn.example/a.js"></script><p>x</p>' },
    { name: "an inline script", body: "<script>window.x = 1</script><p>x</p>" },
    { name: "a script nested in <pre>", body: '<pre><script src="https://cdn.example/a.js"></script>text</pre>' },
    { name: "a script nested in <code>", body: '<p><code><script src="https://cdn.example/a.js"></script></code></p>' },
    { name: "a script nested in <pre><code>", body: '<pre class="x"><code><script>window.x = 1</script>let a;</code></pre>' },
    { name: "an attribute-bearing <pre>", body: '<pre data-k="v"><script src="https://cdn.example/a.js"></script>{{1}}</pre>' },
    { name: "a script in <svg>", body: "<svg><script>window.x = 1</script><circle r=\"1\"></circle></svg>" },
    { name: "a script inside an <svg> <style>", body: "<svg><style><script>window.x = 1</script></style></svg>" },
    { name: "a script inside a <math> <style>", body: "<math><style><script>window.x = 1</script></style></math>" },
    { name: "a script in <template>", body: "<template><script>window.x = 1</script></template>" },
  ];
  for (const row of rows) {
    const exported = stripCdnScriptsAndFonts(serializedPage(row.body));
    assert.equal(openExport(exported).querySelectorAll("script").length, 0, `${row.name}: ${exported}`);
    assert.ok(!/<script/i.test(exported), `${row.name}: ${exported}`);
  }
});

test("reading <pre> and <code> as markup keeps their text byte for byte", () => {
  const blocks = [
    '<pre class="mermaid doc-diagram-body">flowchart LR\n  A --&gt; B\n\n\tC &amp; D\n</pre>',
    "<pre>\n\n  two leading newlines,   runs of spaces\t and a tab\n</pre>",
    "<p>inline <code>  if (a &lt; b &amp;&amp; c &gt; d) {}  </code> code</p>",
    '<pre><code class="language-ts">const a = "&lt;script&gt;";\n  <span class="k">return</span> a;\n</code></pre>',
  ];
  const exported = stripCdnScriptsAndFonts(serializedPage(blocks.join("")));
  for (const block of blocks) assert.ok(exported.includes(block), `${block}\n---\n${exported}`);
});

test("a mermaid <svg> with its own escaped <style> passes untouched", () => {
  const svg = '<svg id="m0" viewBox="0 0 10 10"><style>#m0 .node &gt; rect{fill:#111}#m0 a:hover{fill:red}</style><g class="node"><rect width="4" height="4"></rect></g></svg>';
  assert.ok(stripCdnScriptsAndFonts(serializedPage(svg)).includes(svg));
});

test("the export policy leads the document, ahead of <html>, and a spec parser puts it first in <head>", () => {
  const exported = stripCdnScriptsAndFonts(serializedPage("<main><h1>t</h1></main>", '<meta charset="utf-8"><title>kept</title><style>h1{color:red}</style>'));
  assert.ok(exported.startsWith(`<!DOCTYPE html>${POLICY_META}<html lang="ko">`), exported.slice(0, 200));
  const opened = openExport(exported);
  const first = opened.head.firstElementChild;
  assert.deepEqual([first?.tagName, first?.getAttribute("http-equiv"), first?.getAttribute("content")], ["META", "Content-Security-Policy", EXPORT_CSP]);
  // the rest of the document is where it was: <html>'s attribute, the head's own children, the body
  assert.deepEqual([opened.documentElement.lang, opened.title, opened.querySelectorAll("head style").length, opened.querySelector("main h1")?.textContent], ["ko", "kept", 2, "t"]);
  assert.equal(opened.querySelectorAll('meta[http-equiv="Content-Security-Policy"]').length, 1);
});

test("the policy stops every script form and leaves styles and images alone", () => {
  assert.match(EXPORT_CSP, /(^|;\s*)script-src 'none'(;|$)/);
  assert.match(EXPORT_CSP, /(^|;\s*)object-src 'none'(;|$)/);
  assert.match(EXPORT_CSP, /(^|;\s*)base-uri 'none'(;|$)/);
  for (const directive of ["default-src", "style-src", "img-src", "font-src"]) assert.ok(!EXPORT_CSP.includes(directive), directive);
});

test("markup in an <html> or <head> attribute cannot move the policy from the front", () => {
  const hostile = '<!DOCTYPE html><html data-x="><head><meta http-equiv=&quot;x&quot;>"><head data-y="</head><body>"><title>t</title></head><body><p>x</p></body></html>';
  const exported = stripCdnScriptsAndFonts(hostile);
  assert.ok(exported.startsWith(`<!DOCTYPE html>${POLICY_META}`), exported.slice(0, 200));
  const first = openExport(exported).head.firstElementChild;
  assert.equal(first?.getAttribute("content"), EXPORT_CSP);
});

test("sealExportHtml keeps a doctype that is there and writes one that is not", () => {
  assert.equal(sealExportHtml("<!doctype html><html><head></head><body></body></html>"), `<!doctype html>${POLICY_META}<html><head></head><body></body></html>`);
  assert.equal(sealExportHtml("<html><head></head><body></body></html>"), `<!DOCTYPE html>\n${POLICY_META}<html><head></head><body></body></html>`);
  // a doctype that is not the plain one is not trusted to be one → a fresh one, and the policy, go in front of it
  assert.ok(sealExportHtml('<!DOCTYPE html SYSTEM "about:legacy-compat"><html></html>').startsWith(`<!DOCTYPE html>\n${POLICY_META}`));
});

test("a plain export (no browser) carries the policy and still starts as a standards-mode document", async () => {
  for (const format of ["txt", "json", "yaml", "md"] as const) {
    const exported = await renderSelfContainedHtml('<script>window.x = 1</script> & "text"', format);
    assert.ok(exported.startsWith(`<!doctype html>${POLICY_META}<html lang="ko">`), `${format}: ${exported.slice(0, 160)}`);
    const opened = openExport(exported);
    assert.equal(opened.compatMode, "CSS1Compat", format);
    assert.equal(opened.querySelectorAll("script").length, 0, format);
    assert.ok(opened.body.textContent?.includes("<script>window.x = 1</script>"), format);
  }
});

// The @import strip reads a bounded stretch after each "@import", so its work grows with the sheet, not with the
// sheet squared (an open-ended scan re-reads the rest of the sheet from every "@import").
test("the @import strip reads no further than its bound from an @import to the host", () => {
  const strip = (padding: number): string =>
    stripCdnScriptsAndFonts(`<!doctype html><html><head><style>@import ${"x".repeat(padding)}fonts.googleapis.com;</style></head><body>x</body></html>`);
  assert.doesNotMatch(strip(CDN_IMPORT_SCAN_MAX), /fonts\.googleapis\.com/, "a host at the bound is this statement's own");
  assert.match(strip(CDN_IMPORT_SCAN_MAX + 1), /fonts\.googleapis\.com/, "a host past the bound is not reached");
});

// Measured as a ratio of the strip's own two runs, so the speed of the host cancels out: four times the statements
// cost about four times the time when the work is linear, and about sixteen times when every "@import" re-reads the rest.
test("four times the @import statements cost the strip far less than sixteen times the time", () => {
  const getFastestMs = (count: number): number => {
    const html = `<!doctype html><html><head><style>${"@import x ".repeat(count)}fonts.googleapis.com</style></head><body>x</body></html>`;
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < STRIP_TIMING_RUNS; run++) {
      const started = performance.now();
      stripCdnScriptsAndFonts(html);
      fastest = Math.min(fastest, performance.now() - started);
    }
    return fastest;
  };
  getFastestMs(1_000);
  const small = getFastestMs(STRIP_SMALL_COUNT);
  const large = getFastestMs(STRIP_SMALL_COUNT * 4);
  assert.ok(large < small * STRIP_LINEAR_RATIO_MAX, `${STRIP_SMALL_COUNT} statements: ${small.toFixed(1)} ms, four times as many: ${large.toFixed(1)} ms`);
});

test("the @import strip removes only the CDN statements and keeps the rules around them", () => {
  const out = stripCdnScriptsAndFonts(
    [
      "<!doctype html><html><head><style>",
      '@import "local.css"; .a{color:red} .b{background:url(https://fonts.gstatic.com/x.png)}',
      '@import url("https://fonts.googleapis.com/css2?family=Inter");',
      "@import 'https://cdn.jsdelivr.net/x.css';",
      '@import   url( "https://fonts.gstatic.com/a.css" ) screen;',
      ".c{color:blue}",
      "</style></head><body>x</body></html>",
    ].join("\n"),
  );
  assert.match(out, /@import "local\.css";/);
  assert.match(out, /\.a\{color:red\}/);
  assert.match(out, /\.b\{background:url\(https:\/\/fonts\.gstatic\.com\/x\.png\)\}/);
  assert.match(out, /\.c\{color:blue\}/);
  assert.doesNotMatch(out, /fonts\.googleapis\.com|cdn\.jsdelivr\.net|a\.css/);
});
