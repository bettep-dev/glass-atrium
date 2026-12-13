// Unit tests for clauded-docs/sanitize (DOMPurify wrapper).
// Runner: node:test (built-in, zero-dep) — invoked via tsx so TS sources load
// without a compile step. Run with: npx tsx --test test/clauded-docs.*.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { sanitizeHtmlBody } from "../src/server/clauded-docs/sanitize.js";

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

test("sanitizeHtmlBody: empty input → empty output, no throw", () => {
  assert.equal(sanitizeHtmlBody(""), "");
});

test("sanitizeHtmlBody: inline <script> is removed", () => {
  const out = sanitizeHtmlBody("<div>hi<script>alert(1)</script>!</div>");
  assert.ok(!out.includes("alert(1)"), "alert(1) payload must be stripped");
  assert.ok(!/<script\b/i.test(out), "script tag must not appear in output");
});

test("sanitizeHtmlBody: CDN allowlist <script src> passes (tailwindcss)", () => {
  const out = sanitizeHtmlBody(
    '<head><script src="https://cdn.tailwindcss.com"></script></head>',
  );
  assert.ok(
    /<script[^>]+src=["']https:\/\/cdn\.tailwindcss\.com["']/i.test(out),
    `tailwindcss cdn script preserved — actual: ${out.slice(0, 200)}`,
  );
});

test("sanitizeHtmlBody: jsdelivr pinned path (mermaid bundle) <script src> passes", () => {
  // The only legitimate jsdelivr script an OWN-BUNDLE document carries: the mermaid bundle.
  const out = sanitizeHtmlBody(
    '<head><script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script></head>',
  );
  assert.ok(
    /https:\/\/cdn\.jsdelivr\.net\/npm\/mermaid@11\/dist\/mermaid\.min\.js/i.test(out),
    "pinned jsdelivr mermaid bundle preserved",
  );
});

test("sanitizeHtmlBody: jsdelivr non-mermaid path (lodash) → removed (path pin)", () => {
  // The jsdelivr allowance is pinned to the mermaid bundle path, not the whole origin — any other /npm/<pkg> is rejected.
  const out = sanitizeHtmlBody(
    '<head><script src="https://cdn.jsdelivr.net/npm/lodash@4.17.21"></script></head>',
  );
  assert.ok(
    !/cdn\.jsdelivr\.net/i.test(out),
    `non-mermaid jsdelivr script must be removed — actual: ${out.slice(0, 200)}`,
  );
});

test("sanitizeHtmlBody: jsdelivr path leaving the pin (dist/../../evil) → removed", () => {
  // URL normalization resolves `..` first → the path folds to /npm/evil@1/dist/x.js → no pin match → rejected.
  const out = sanitizeHtmlBody(
    '<head><script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/../../evil@1/dist/x.js"></script></head>',
  );
  assert.ok(!/evil@1/i.test(out), "path-traversal escape past the mermaid pin must be rejected");
});

// The second layer, the sandbox CSP on the viewer response, belongs to routes/clauded-docs.ts — outside this module's scope.
test("sanitizeHtmlBody: non-allowlist <script src> is removed", () => {
  const out = sanitizeHtmlBody(
    '<head><script src="https://evil.example.com/x.js"></script></head>',
  );
  assert.ok(
    !/evil\.example\.com/i.test(out),
    "non-allowlist script src must be removed entirely",
  );
});

test("sanitizeHtmlBody: <iframe> is removed", () => {
  const out = sanitizeHtmlBody('<div><iframe src="http://attacker"></iframe></div>');
  assert.ok(!/<iframe/i.test(out), "iframe tag must be stripped");
});

test("sanitizeHtmlBody: <form> and its controls are removed", () => {
  const out = sanitizeHtmlBody(
    '<form action="/x"><input name="csrf" value="1"><button>go</button></form>',
  );
  assert.ok(!/<form/i.test(out));
  assert.ok(!/<input/i.test(out));
  assert.ok(!/<button/i.test(out));
});

test("sanitizeHtmlBody: <object> / <embed> / <applet> are removed", () => {
  const out = sanitizeHtmlBody(
    '<div><object data="x"></object><embed src="y"><applet code="z"></applet></div>',
  );
  assert.ok(!/<object/i.test(out));
  assert.ok(!/<embed/i.test(out));
  assert.ok(!/<applet/i.test(out));
});

test("sanitizeHtmlBody: onclick / onerror / onload and other handlers are removed", () => {
  const html = `
    <img src="/a.png" onerror="alert(1)" alt="x">
    <div onclick="alert(2)" onmouseover="alert(3)">click</div>
    <body onload="alert(4)">b</body>
  `;
  const out = sanitizeHtmlBody(html);
  assert.ok(!/onerror=/i.test(out), `onerror must be stripped — got: ${out}`);
  assert.ok(!/onclick=/i.test(out), "onclick must be stripped");
  assert.ok(!/onmouseover=/i.test(out), "onmouseover must be stripped");
  assert.ok(!/onload=/i.test(out), "onload must be stripped");
  // The img / div elements themselves stay — only the attributes go
  assert.ok(/<img\b[^>]*src=/i.test(out), "img tag itself preserved");
});

test("sanitizeHtmlBody: <a href=\"javascript:…\"> is neutralized", () => {
  const out = sanitizeHtmlBody('<a href="javascript:alert(1)">x</a>');
  // DOMPurify default — the javascript: scheme is dropped from href or replaced with about:blank
  // Either way, no javascript: string survives in the output
  assert.ok(!/javascript:/i.test(out), `javascript: scheme must be neutralized — got: ${out}`);
});

test("sanitizeHtmlBody: roundtrip — sanitizing the sanitized output again changes nothing", () => {
  const html = `<!doctype html><html><body>
    <script>evil()</script>
    <script src="https://cdn.tailwindcss.com"></script>
    <div onclick="x()" class="a"><img onerror="y()" src="/a.png" alt="b"></div>
    <iframe src="http://attacker"></iframe>
    <form><input name="csrf"></form>
  </body></html>`;
  const once = sanitizeHtmlBody(html);
  const twice = sanitizeHtmlBody(once);
  assert.equal(twice, once, "second pass must be no-op (idempotent fixpoint)");
  assert.equal(sha256(twice), sha256(once), "sha256 of double-sanitize matches single");
});

test("sanitizeHtmlBody: WHOLE_DOCUMENT — <!doctype> / <html> / <head> / <body> are preserved", () => {
  const html = "<!doctype html><html lang=\"ko\"><head><title>t</title></head><body>x</body></html>";
  const out = sanitizeHtmlBody(html);
  // DOMPurify WHOLE_DOCUMENT mode — html/head/body are emitted
  assert.ok(/<html\b/i.test(out), `<html> preserved — got: ${out}`);
  assert.ok(/<head\b/i.test(out), "<head> preserved");
  assert.ok(/<body\b/i.test(out), "<body> preserved");
});

test("sanitizeHtmlBody: data-* attributes are preserved", () => {
  const out = sanitizeHtmlBody('<div data-doc-id="42" data-section="intro">x</div>');
  assert.ok(/data-doc-id=["']42["']/.test(out), "data-doc-id preserved");
  assert.ok(/data-section=["']intro["']/.test(out), "data-section preserved");
});

test("sanitizeHtmlBody: the style attribute is preserved (inline styles sit outside the allowlist)", () => {
  // DOMPurify keeps the style attribute, and its internal CSS parser blocks patterns such as url(javascript:…)
  // A plain background:red stays → the viewer keeps its visual presentation
  const out = sanitizeHtmlBody('<div style="background: red; padding: 4px">x</div>');
  assert.ok(/style=/.test(out), "style attribute preserved for benign CSS");
});

// ----- <details>/<summary> disclosure UI is preserved ----------------------
//
// Both tags are kept for the CSS-only toggle interaction, while handlers, scripts and
// nested form controls are still blocked (the same idiom as the img onerror case).

test("sanitizeHtmlBody: <details>/<summary> are preserved", () => {
  const out = sanitizeHtmlBody("<details><summary>x</summary>y</details>");
  assert.ok(/<details/i.test(out), `<details> preserved — got: ${out}`);
  assert.ok(/<summary/i.test(out), `<summary> preserved — got: ${out}`);
});

test("sanitizeHtmlBody: <details ontoggle> + nested <script> — the tags are kept, the handler and script removed", () => {
  const out = sanitizeHtmlBody(
    '<details ontoggle="x()"><summary>s</summary><script>alert(1)</script></details>',
  );
  // The details/summary tags themselves pass (same as the img onerror case — tag kept, handler removed).
  assert.ok(/<details/i.test(out), `<details> tag preserved — got: ${out}`);
  assert.ok(/<summary/i.test(out), "<summary> tag preserved");
  // The ontoggle handler, the inline script and its payload are all removed.
  assert.ok(!/ontoggle/i.test(out), `ontoggle handler must be stripped — got: ${out}`);
  assert.ok(!/<script\b/i.test(out), "inline script tag must be stripped");
  assert.ok(!/alert\(1\)/.test(out), "alert(1) payload must be stripped");
});
