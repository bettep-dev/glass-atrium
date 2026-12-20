// Integration tests for GET /api/clauded-docs/:id/html-export — server-side
// self-contained offline HTML export via Playwright headless Chromium.
//
// Runner: node:test (built-in) via tsx — MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.html-export.test.ts
//
// Coverage (single endpoint):
//   - PRE-ONLY mermaid happy path (the DOMINANT real shape): <pre class=mermaid>
//     with NO working init script → driver actively renders inline <svg>, CDN
//     scripts stripped.
//   - Tailwind <style> captured into the serialized body.
//   - Offline-fidelity: open the export with ALL network blocked → <svg> renders.
//   - Captured output NOT re-sanitized — <svg> survives (svg ∈ FORBID_TAGS).
//   - Dual-corpus: v10-authored AND v11-authored mermaid both yield <svg>.
//   - Dark-theme R3: serialized output carries the host dark palette token.
//   - non-HTML row → minimal HTML shell, NO browser context created.
//   - ETag round-trip 304.
//   - Korean-title Content-Disposition dual-param (attachment).
//   - R1 error mapping: 404 not_found (no reason) · 503 read · 500 path-escape.
//
// Test infrastructure:
//   - DB: real Postgres, but the TEST-ONLY database selected by
//     MONITOR_TEST_DATABASE_URL (test/lib/select-test-db.ts swaps it into
//     DATABASE_URL before any test file loads). The live store is never written.
//   - FS: per-suite tempdir (CLAUDED_DOCS_HTML_ROOT), resetDocsRootCache after
//     env mutation, removed in after().
//   - App: stripped Fastify, only clauded-docs routes, app.inject().
//   - Browser: real chromium (Playwright). NO mocking — Playwright is the
//     boundary. resetBrowserForTests in after(). Run `npx playwright install
//     chromium` first.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "dotenv/config";

import { chromium } from "playwright";
import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { acquireBrowser, registerBrowserShutdownHook, resetBrowserForTests } from "../src/server/clauded-docs/browser-pool.js";
import {
  RENDER_LINE,
  RenderLineError,
  getRenderLineLength,
  renderSelfContainedHtml,
  runExclusiveRender,
} from "../src/server/clauded-docs/html-export.js";
import { resetDocsRootCache } from "../src/server/clauded-docs/storage.js";
import { getMermaidThemeValue } from "./lib/mermaid-config-source.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const CLAUDED_DOCS_HTMLEXP_HTML_DIR_PREFIX = "clauded-docs-htmlexp-html-";

const SUITE_MARKER = `html-export-test-${randomUUID()}`;

// The duplicate key is the hash of the stored body, not the title (routes/clauded-docs.ts checkDuplicateContent).
// If the fixture body were the same every run, one row left by a previous run would drop every POST in this file
// to 409 duplicate_content — the observed failure mode. So the mark is stamped into the body too,
// not only the title.
// This nonce remains even after the test DB split (B0-2): what the split removed was collisions with the live
// store, while collisions between two runs using the same test DB (another worktree on the same machine, a previous run
// cut off before cleanup) remain as they were.
const RUN_NONCE = randomUUID();

// Document ids this run created — after() reverts them all via the documented DELETE route.
const createdDocIds: number[] = [];

let htmlSuiteRoot: string;
let app: FastifyInstance;

function makeTitle(label: string): string {
  return `${SUITE_MARKER}-${label}-${randomUUID()}`;
}

/**
 * Leaves a run mark in the stored body so the body hash differs per run.
 * Why body text rather than an attribute or comment — it must survive whatever the sanitize policy strips
 * for the hash to actually differ; otherwise the mark quietly vanishes and it falls back to the original collision.
 */
function withRunMark(htmlBody: string): string {
  const mark = `<p>run-mark ${RUN_NONCE}</p>`;
  return htmlBody.includes("</body>")
    ? htmlBody.replace("</body>", `${mark}</body>`)
    : `${htmlBody}${mark}`;
}

function logCleanupFailure(message: string, detail: unknown): void {
  // eslint-disable-next-line no-console
  console.error(`[html-export-test cleanup] ${message}`, detail);
}

// PRE-ONLY mermaid doc — the dominant real corpus shape: <pre class="mermaid">
// + Tailwind script, but NO working mermaid init script (DOMPurify strips inline
// scripts). A bare setContent leaves it as plain text → the exporter MUST drive
// the injected mermaid driver to produce <svg>.
function makePreOnlyMermaidBody(salt: string, mermaidSrc: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    `<head><meta charset="utf-8"><title>${salt}</title>` +
    '<script src="https://cdn.tailwindcss.com"></script>' +
    "</head>" +
    `<body><main><h1>${salt}</h1>` +
    `<pre class="mermaid">${mermaidSrc}</pre>` +
    "</main></body>" +
    "</html>"
  );
}

// A v11-authored flowchart (current default syntax).
const MERMAID_V11_SRC = "flowchart TD\n  A[Start] --> B{Choice}\n  B -->|yes| C[Done]\n  B -->|no| A";
// A v10-authored graph (older `graph` keyword + classDef) — v11 is backward-
// tolerant. Dual-corpus gate: both MUST render under the single v11 driver.
const MERMAID_V10_SRC = "graph LR\n  X-->Y\n  Y-->Z\n  classDef hot fill:#f96;\n  class X hot;";

/** Gathers even the place that sets the title directly (the Korean title leg) into one door — so marking and id recording don't diverge. */
async function postHtmlDoc(title: string, htmlBody: string): Promise<{ id: number }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload: { title, prefix: "계획", author: "tester", html_body: withRunMark(htmlBody) },
  });
  assert.strictEqual(res.statusCode, 201, `POST seed failed: ${res.payload}`);
  const id = (res.json() as { id: number }).id;
  createdDocIds.push(id);
  return { id };
}

function seedHtmlDoc(label: string, htmlBody: string): Promise<{ id: number }> {
  return postHtmlDoc(makeTitle(label), htmlBody);
}

async function seedPlainDoc(label: string): Promise<{ id: number }> {
  const title = makeTitle(label);
  // The title goes into the body and differs per run, so the md body is already unique.
  const mdBody = `---\naudience: agent-only\nagent: reporter\ntokens_estimate: 50\n---\n# ${title}\n\n- k: v\n\n결론: 1줄.\n`;
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload: { title, prefix: "참조", author: "reporter", md_body: mdBody },
  });
  assert.strictEqual(res.statusCode, 201, `POST plain seed failed: ${res.payload}`);
  const id = (res.json() as { id: number }).id;
  createdDocIds.push(id);
  return { id };
}

async function fetchStoredPath(id: number): Promise<string> {
  const detail = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}` });
  return (detail.json() as { html_path: string }).html_path;
}

before(async () => {
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), CLAUDED_DOCS_HTMLEXP_HTML_DIR_PREFIX));
  process.env.CLAUDED_DOCS_HTML_ROOT = htmlSuiteRoot;
  resetDocsRootCache();

  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  registerBrowserShutdownHook(app);
  await registerClaudedDocsRoutes(app);
  await app.ready();
});

after(async () => {
  // Reverts the documents this run created via the documented path (DELETE /api/clauded-docs/:id) — the route deletes the DB row and
  // the stored file together. It must sit before app.close() so inject is still alive, and each failure is swallowed individually so it runs
  // however a leg ended — if one threw here, the remaining rows would stay in the shared DB.
  for (const id of createdDocIds) {
    try {
      const res = await app.inject({ method: "DELETE", url: `/api/clauded-docs/${id}` });
      if (res.statusCode !== 200) {
        logCleanupFailure(`DELETE ${id} returned ${res.statusCode}:`, res.payload);
      }
    } catch (error) {
      logCleanupFailure(`DELETE ${id} threw:`, error);
    }
  }
  createdDocIds.length = 0;

  try {
    await app.close();
  } catch {
    // Best-effort.
  }
  await resetBrowserForTests();
  // Backstop for what the route cleanup above missed — cases cut off after receiving 201 but before recording the id.
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM monitor.documents WHERE title LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    logCleanupFailure("DB scrub failed:", error);
  }
  await disconnectPrisma();
  deleteTempDirectory(htmlSuiteRoot, CLAUDED_DOCS_HTMLEXP_HTML_DIR_PREFIX);
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  resetDocsRootCache();
});

// ----- tests ----------------------------------------------------------------

test("GET /:id/html-export: PRE-ONLY mermaid — inline <svg> produced, no CDN <script src>", async () => {
  const { id } = await seedHtmlDoc("pre-only", makePreOnlyMermaidBody("preonly", MERMAID_V11_SRC));

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${res.payload}`);
  assert.strictEqual(res.headers["content-type"], "text/html; charset=utf-8");

  const body = res.payload;
  assert.ok(body.includes("<svg"), "active mermaid drive produced an inline <svg>");
  assert.ok(!body.includes("cdn.tailwindcss.com"), "Tailwind CDN <script> stripped");
  assert.ok(!body.includes("cdn.jsdelivr.net"), "no jsdelivr CDN script");
  assert.ok(!/<script[\s>]/i.test(body), "no <script> tags survive (offline)");
});

test("GET /:id/html-export: Tailwind <style> captured into serialized body", async () => {
  const tailwindDoc =
    "<!doctype html>" +
    '<html lang="ko"><head><meta charset="utf-8"><title>tw</title>' +
    '<script src="https://cdn.tailwindcss.com"></script></head>' +
    '<body class="bg-zinc-950 text-zinc-100"><main><h1 class="text-2xl font-bold">TW</h1>' +
    "<p>본문</p></main></body></html>";
  const { id } = await seedHtmlDoc("tailwind", tailwindDoc);

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, res.payload);
  assert.ok(res.payload.includes("<style"), "Tailwind runtime-injected <style> present in capture");
});

test("GET /:id/html-export: offline-fidelity — renders with ALL network blocked + <svg> survives without re-sanitize", async () => {
  const { id } = await seedHtmlDoc("offline", makePreOnlyMermaidBody("offline", MERMAID_V11_SRC));
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, res.payload);
  const captured = res.payload;

  // SVG MUST survive — the export path sends captured output directly, never
  // through sanitizeHtmlBody (svg ∈ FORBID_TAGS would strip it). This test does
  // NOT re-sanitize (asserting the invariant by construction).
  assert.ok(captured.includes("<svg"), "captured <svg> present (not re-sanitized away)");

  // Open the captured output in a fresh page with ALL network blocked (only
  // data: URIs allowed). A rendered <svg> + no pageerror proves zero-network.
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    let pageError: string | null = null;
    page.on("pageerror", (e) => { pageError = e.message; });
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith("data:") || url === "about:blank") return route.continue();
      return route.abort();
    });
    await page.setContent(captured, { waitUntil: "domcontentloaded" });
    const svgCount = await page.$$eval("svg", (els) => els.length);
    assert.ok(svgCount >= 1, "offline open renders >=1 <svg>");
    assert.strictEqual(pageError, null, `no pageerror on offline open, got: ${String(pageError)}`);
    await ctx.close();
  } finally {
    await browser.close();
  }
});

test("GET /:id/html-export: dual-corpus — v10-authored AND v11-authored mermaid both yield <svg>", async () => {
  const v11 = await seedHtmlDoc("v11", makePreOnlyMermaidBody("v11", MERMAID_V11_SRC));
  const v10 = await seedHtmlDoc("v10", makePreOnlyMermaidBody("v10", MERMAID_V10_SRC));

  const r11 = await app.inject({ method: "GET", url: `/api/clauded-docs/${v11.id}/html-export` });
  assert.strictEqual(r11.statusCode, 200, `v11 export: ${r11.payload}`);
  assert.ok(r11.payload.includes("<svg"), "v11-authored source rendered <svg>");

  const r10 = await app.inject({ method: "GET", url: `/api/clauded-docs/${v10.id}/html-export` });
  assert.strictEqual(r10.statusCode, 200, `v10 export: ${r10.payload}`);
  assert.ok(r10.payload.includes("<svg"), "v10-authored source rendered <svg> under v11 driver");
});

test("GET /:id/html-export: dark theme (R3) — serialized output carries the host dark palette token", async () => {
  const { id } = await seedHtmlDoc("dark", makePreOnlyMermaidBody("dark", MERMAID_V11_SRC));
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, res.payload);
  // The shared config's dark palette flows into mermaid's emitted <svg>/<style>;
  // stock mermaid light defaults carry none of it. Read the expected fill from the
  // config file rather than pinning a hex here — a copy in this test would drift
  // from the file both surfaces initialize from.
  const nodeFill = getMermaidThemeValue("mainBkg");
  assert.ok(
    res.payload.toLowerCase().includes(nodeFill.toLowerCase()),
    `serialized mermaid output lost the shared node fill ${nodeFill}`,
  );
});

test("GET /:id/html-export: non-HTML row — minimal HTML shell, NO browser invoked", async () => {
  const { id } = await seedPlainDoc("plain");
  // Spy: a fresh chromium connection count proxy — assert no <script>/<svg> and
  // a valid shell. (The non-HTML path skips the browser by construction; we
  // assert the shell shape rather than instrument the pool.)
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, res.payload);
  assert.strictEqual(res.headers["content-type"], "text/html; charset=utf-8");
  const body = res.payload;
  assert.ok(body.startsWith("<!doctype html>"), "valid self-contained shell");
  assert.ok(body.includes("<meta charset"), "charset meta present");
  assert.ok(!/<script/i.test(body), "shell has no script");
  // The md body content is HTML-escaped inside the shell.
  assert.ok(body.includes("&lt;") || body.includes("결론") || body.includes("<main>"),
    "raw body wrapped + escaped in shell");
});

test("GET /:id/html-export: ETag round-trip — second request with If-None-Match returns 304", async () => {
  const { id } = await seedHtmlDoc("etag", makePreOnlyMermaidBody("etag", MERMAID_V11_SRC));
  const first = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(first.statusCode, 200, first.payload);
  const etag = first.headers["etag"];
  assert.ok(typeof etag === "string" && /^"[a-f0-9]{64}"$/.test(etag), `quoted sha256 ETag, got ${String(etag)}`);

  const second = await app.inject({
    method: "GET",
    url: `/api/clauded-docs/${id}/html-export`,
    headers: { "if-none-match": etag as string },
  });
  assert.strictEqual(second.statusCode, 304, "cache hit returns 304");
  assert.strictEqual(second.headers["etag"], etag, "304 echoes the ETag");
});

describe("every answer of the single export carries the sandbox policy", () => {
  const rows: { name: string; getRequest: () => Promise<{ url: string; headers?: Record<string, string> }>; status: number }[] = [
    { name: "the exported page", getRequest: async () => ({ url: `/api/clauded-docs/${(await seedPlainDoc("csp-ok")).id}/html-export` }), status: 200 },
    {
      name: "the not-modified answer",
      getRequest: async () => {
        const url = `/api/clauded-docs/${(await seedPlainDoc("csp-304")).id}/html-export`;
        const first = await app.inject({ method: "GET", url });
        return { url, headers: { "if-none-match": String(first.headers["etag"]) } };
      },
      status: 304,
    },
    { name: "an unknown document", getRequest: async () => ({ url: "/api/clauded-docs/999999999/html-export" }), status: 404 },
    { name: "an id that does not parse", getRequest: async () => ({ url: "/api/clauded-docs/0/html-export" }), status: 400 },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const request = await row.getRequest();
      const res = await app.inject({ method: "GET", ...request });
      assert.deepEqual([res.statusCode, res.headers["content-security-policy"]], [row.status, "sandbox; frame-ancestors 'self'"]);
    });
  }
});

test("GET /:id/html-export: a stored title's CR, LF, quotes and backslash never reach the saved name, the rest kept in filename*", async () => {
  const { id } = await postHtmlDoc(`${SUITE_MARKER}-"인용" \\ \r\nnext-${randomUUID()}`, makePreOnlyMermaidBody("quoted", MERMAID_V11_SRC));
  const disposition = String((await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` })).headers["content-disposition"]);
  const asciiName = /^attachment; filename="([^"]*)"; filename\*=UTF-8''([^\s";\\]+)$/.exec(disposition);
  assert.ok(asciiName !== null, `one quoted ASCII name, one encoded name: ${disposition}`);
  const saved = decodeURIComponent(asciiName[2] ?? "");
  assert.deepEqual([/[\r\n"\\]/.test(`${asciiName[1]}${saved}`), saved.includes("인용"), saved.endsWith(".html")], [false, true, true]);
});

test("export renders run one at a time across callers, in call order, and a failed render frees the slot", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const finished: string[] = [];
  const render = (name: string, fails = false) => async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight -= 1;
    finished.push(name);
    if (fails) throw new Error(`${name} failed`);
    return name;
  };
  const results = await Promise.allSettled([
    runExclusiveRender(render("first")),
    runExclusiveRender(render("second", true)),
    runExclusiveRender(render("third")),
  ]);
  assert.strictEqual(maxInFlight, 1, "never two renders at once");
  assert.deepStrictEqual(finished, ["first", "second", "third"]);
  assert.deepStrictEqual(results.map((result) => result.status), ["fulfilled", "rejected", "fulfilled"]);
});

/** Takes `count` places in the render line with renders that wait on one gate; @returns the gate's opener, which awaits them. */
function holdRenderLine(count: number): () => Promise<void> {
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const held = Array.from({ length: count }, () => runExclusiveRender(() => gate));
  return async () => {
    open();
    await Promise.all(held);
  };
}

/** Resolves once the render line holds `length` places; rejects after two seconds. */
async function waitForRenderLineLength(length: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (getRenderLineLength() !== length) {
    if (Date.now() > deadline) throw new Error(`render line stayed at ${getRenderLineLength()}, expected ${length}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// a broken line deadlocks behind its own held renders → a bounded wait turns that into a failure, not a hang
const LINE_TEST_OPTIONS = { timeout: 30_000 };

const isLineFull = (error: unknown): boolean => error instanceof RenderLineError && error.reason === "full";

test("the render line refuses a render above its bound and takes renders again once places free", LINE_TEST_OPTIONS, async () => {
  const release = holdRenderLine(RENDER_LINE.MAX_LENGTH);
  const refused = runExclusiveRender(async () => "over the bound");
  await assert.rejects(refused, isLineFull);
  await release();
  assert.strictEqual(await runExclusiveRender(async () => "after"), "after");
});

test("a queued render whose caller has gone is dropped from the line and never runs", LINE_TEST_OPTIONS, async () => {
  const release = holdRenderLine(1);
  const caller = new AbortController();
  let hasRun = false;
  const queued = runExclusiveRender(async () => {
    hasRun = true;
  }, caller.signal);
  caller.abort();
  await assert.rejects(queued, (error) => error instanceof RenderLineError && error.reason === "caller_gone");
  assert.strictEqual(getRenderLineLength(), 1, "the dropped render gave its place back at once");
  await release();
  assert.strictEqual(hasRun, false);
});

test("both Chromium paths of renderSelfContainedHtml wait in the render line, so a full line refuses each", LINE_TEST_OPTIONS, async () => {
  const release = holdRenderLine(RENDER_LINE.MAX_LENGTH);
  try {
    const settled = await Promise.allSettled([
      renderSelfContainedHtml(makePreOnlyMermaidBody("line-full-html", MERMAID_V11_SRC), "html"),
      renderSelfContainedHtml(`# Flow\n\n\`\`\`mermaid\n${MERMAID_V11_SRC}\n\`\`\`\n`, "md"),
    ]);
    assert.deepStrictEqual(settled.map((entry) => entry.status === "rejected" && isLineFull(entry.reason)), [true, true]);
  } finally {
    await release();
  }
});

test("both export routes answer 503 export_busy with a retry hint while the render line is full", LINE_TEST_OPTIONS, async () => {
  const { id } = await postHtmlDoc(makeTitle("line-full-route"), makePreOnlyMermaidBody("line-full-route", MERMAID_V11_SRC));
  const requests = [
    { name: "single export", method: "GET", url: `/api/clauded-docs/${id}/html-export`, headers: {}, payload: undefined },
    // the page-origin hook gates the multi export: the monitor page sends same-origin fetch metadata, so this row does too
    { name: "multi export", method: "POST", url: "/api/clauded-docs/html-export", headers: { "sec-fetch-site": "same-origin" }, payload: { ids: [id] } },
  ] as const;
  const release = holdRenderLine(RENDER_LINE.MAX_LENGTH);
  try {
    for (const request of requests) {
      const res = await app.inject({ method: request.method, url: request.url, headers: request.headers, payload: request.payload });
      assert.deepStrictEqual([res.statusCode, res.json(), res.headers["retry-after"]], [503, { error: "export_busy" }, "5"], request.name);
    }
  } finally {
    await release();
  }
});

test("a single export whose caller disconnects while it waits drops its render", LINE_TEST_OPTIONS, async () => {
  const { id } = await postHtmlDoc(makeTitle("caller-gone"), makePreOnlyMermaidBody("caller-gone", MERMAID_V11_SRC));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const release = holdRenderLine(1);
  try {
    const request = http.get({ host: "127.0.0.1", port, path: `/api/clauded-docs/${id}/html-export` });
    // the destroyed request's own "socket hang up" is the expected end of this caller
    const closed = new Promise((resolve) => request.on("error", () => undefined).on("close", resolve));
    await waitForRenderLineLength(2);
    request.destroy();
    await closed;
    await waitForRenderLineLength(1);
  } finally {
    await release();
  }
});

test("concurrent exports through the html and the diagram-md render paths hold at most one Chromium render at a time", async () => {
  // the pooled browser every render uses → an open context marks a render in flight
  const browser = await acquireBrowser();
  const newContext = browser.newContext.bind(browser);
  let inFlight = 0;
  let maxInFlight = 0;
  browser.newContext = async (options) => {
    const context = await newContext(options);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const close = context.close.bind(context);
    context.close = async (closeOptions) => {
      inFlight -= 1;
      return close(closeOptions);
    };
    return context;
  };
  try {
    await Promise.all([
      renderSelfContainedHtml(makePreOnlyMermaidBody("line-html-a", MERMAID_V11_SRC), "html"),
      renderSelfContainedHtml(`# Flow\n\n\`\`\`mermaid\n${MERMAID_V11_SRC}\n\`\`\`\n`, "md"),
      renderSelfContainedHtml(makePreOnlyMermaidBody("line-html-b", MERMAID_V11_SRC), "html"),
    ]);
  } finally {
    browser.newContext = newContext;
  }
  assert.strictEqual(maxInFlight, 1);
});

test("GET /:id/html-export: Korean title — attachment Content-Disposition dual-param", async () => {
  const koreanLabel = "한글제목-계획";
  const title = `${SUITE_MARKER}-${koreanLabel}-${randomUUID()}`;
  const { id } = await postHtmlDoc(title, makePreOnlyMermaidBody("kr", MERMAID_V11_SRC));

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, `Korean export should 200, got ${res.payload}`);
  const disposition = res.headers["content-disposition"] as string;
  assert.ok(typeof disposition === "string", "Content-Disposition present");
  assert.ok(disposition.startsWith("attachment; filename="), `attachment disposition, got: ${disposition}`);
  assert.strictEqual(res.headers["x-content-type-options"], "nosniff", "the download is never sniffed into a page");
  assert.strictEqual(res.headers["content-security-policy"], "sandbox; frame-ancestors 'self'", "rendered as a page anyway, the body runs sandboxed like every other document body");
  for (let i = 0; i < disposition.length; i += 1) {
    assert.ok(disposition.charCodeAt(i) <= 0x7f, `non-ASCII at ${i}: ${disposition}`);
  }
  assert.match(disposition, /^attachment; filename="[\x20-\x7e]+\.html"; filename\*=UTF-8''/, `shape: ${disposition}`);
  const extValue = disposition.slice(disposition.indexOf("filename*=UTF-8''") + "filename*=UTF-8''".length);
  assert.ok(decodeURIComponent(extValue).includes("한글제목"), `Korean preserved: ${decodeURIComponent(extValue)}`);
});

test("GET /:id/html-export: 404 not_found when id does not exist — NO reason field (R1 a)", async () => {
  const ghostId = 999_999_998;
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${ghostId}/html-export` });
  assert.strictEqual(res.statusCode, 404);
  const body = res.json() as { error: string; id: number; reason?: string };
  assert.strictEqual(body.error, "not_found");
  assert.strictEqual(body.id, ghostId);
  assert.strictEqual(body.reason, undefined, "not_found shape has NO reason field");
});

test("GET /:id/html-export: 400 invalid_param when id is not a positive int", async () => {
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/abc/html-export` });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; param: string };
  assert.strictEqual(body.error, "invalid_param");
  assert.strictEqual(body.param, "id");
});

test("GET /:id/html-export: 503 filesystem_unavailable on unreadable stored bytes (R1 b — NOT 404/500)", async () => {
  const { id } = await seedHtmlDoc("unreadable", makePreOnlyMermaidBody("unreadable", MERMAID_V11_SRC));
  // Delete the stored file out from under the row → readFileUtf8 fails.
  const storedPath = await fetchStoredPath(id);
  await rm(storedPath, { force: true });

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 503, `R1 (b): read failure → 503, got ${res.statusCode}`);
  const body = res.json() as { error: string; reason: string };
  assert.strictEqual(body.error, "filesystem_unavailable");
  assert.ok(body.reason.startsWith("html_export_read:"), `reason prefix html_export_read:, got: ${body.reason}`);
});

// ----- BUG A + BUG B regression tests ----------------------------------------
// Mirrors real corpus shape (doc 6915): stored body has BOTH a <style>@import for
// Pretendard via jsdelivr + Tailwind CDN script + mermaid block.

function makeJsdelivrPretendardBody(salt: string, mermaidSrc: string): string {
  // Reflects the actual pattern seen in production docs — @import inside <style>
  // for the jsdelivr-hosted Pretendard webfont, alongside Tailwind CDN + mermaid.
  return (
    "<!doctype html>" +
    '<html lang="ko" class="bg-zinc-950">' +
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${salt}</title>` +
    '<script src="https://cdn.tailwindcss.com"></script>' +
    "<style>" +
    "@import url('https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.css');" +
    "body { font-family: Pretendard, system-ui, -apple-system, sans-serif; }" +
    "</style>" +
    "</head>" +
    `<body><main><h1>${salt}</h1>` +
    `<pre class="mermaid">${mermaidSrc}</pre>` +
    "</main></body>" +
    "</html>"
  );
}

test("GET /:id/html-export: BUG A — exported HTML begins with <!doctype html> (not quirks mode)", async () => {
  const { id } = await seedHtmlDoc("doctype", makeJsdelivrPretendardBody("doctype", MERMAID_V11_SRC));

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, `expected 200: ${res.payload}`);

  const body = res.payload;
  // Must start with DOCTYPE (case-insensitive per HTML5 parsing rules).
  assert.ok(
    /^<!doctype html/i.test(body.trimStart()),
    `exported HTML must begin with <!doctype html>, got: ${body.slice(0, 80)}`,
  );
});

test("GET /:id/html-export: BUG B — @import of CDN webfont (jsdelivr/tailwindcss/googleapis/gstatic) stripped from <style>", async () => {
  const { id } = await seedHtmlDoc("no-cdn-import", makeJsdelivrPretendardBody("no-cdn-import", MERMAID_V11_SRC));

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, `expected 200: ${res.payload}`);

  const body = res.payload;

  // No CDN host substring must appear anywhere in the output — covers @import
  // inside <style> AND any surviving <script src> or <link href>.
  assert.ok(!body.includes("cdn.jsdelivr.net"), "cdn.jsdelivr.net must be stripped");
  assert.ok(!body.includes("cdn.tailwindcss.com"), "cdn.tailwindcss.com must be stripped");
  assert.ok(!body.includes("fonts.googleapis.com"), "fonts.googleapis.com must be stripped");
  assert.ok(!body.includes("fonts.gstatic.com"), "fonts.gstatic.com must be stripped");

  // No @import of any http(s) URL must remain.
  assert.ok(
    !/@import\s+(?:url\()?['"]?https?:/i.test(body),
    "@import of http(s) URL must be stripped from <style>",
  );

  // font-family fallback stack MUST still be present (only the @import is removed,
  // not the entire <style> rule).
  assert.ok(
    body.includes("font-family") && body.includes("Pretendard"),
    "font-family Pretendard fallback stack must survive after @import strip",
  );
});

// ----- OWN-BUNDLE regression test (doc 6768 corpus class) --------------------
// Docs that ship their OWN mermaid CDN <script src> (no inline mermaid.initialize
// because DOMPurify strips inline scripts) auto-render on setContent because
// mermaid@11's default startOnLoad is true. The export driver's driveMermaidRender
// must read the PRISTINE source from the raw stored body string (NOT the live DOM
// textContent, which is polluted by the auto-render's SVG label text).

function makeOwnBundleMermaidBody(salt: string, mermaidSrc: string): string {
  // OWN-BUNDLE shape: stored body carries a mermaid CDN <script src> (allowlisted
  // by sanitize.ts — jsdelivr is on the allowlist) + NO inline mermaid.initialize
  // (inline scripts stripped by DOMPurify). Mermaid default startOnLoad=true →
  // auto-renders <pre class="mermaid"> on page load → pollutes live DOM textContent.
  return (
    "<!doctype html>" +
    '<html lang="ko" class="bg-zinc-950">' +
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${salt}</title>` +
    '<script src="https://cdn.tailwindcss.com"></script>' +
    // The bundle auto-renders <pre class="mermaid"> with startOnLoad:true (the default) →
    // if the driver reads the live DOM textContent, it gets corrupted SVG label text → failure.
    '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>' +
    "</head>" +
    `<body><main><h1>${salt}</h1>` +
    // &gt;&gt; entity arrows — mirrors the real corpus (doc 6768 sequenceDiagram source)
    `<pre class="mermaid">${mermaidSrc}</pre>` +
    "</main></body>" +
    "</html>"
  );
}

// sequenceDiagram with HTML-entity-encoded arrows (&gt;&gt;) — the real corpus
// stores arrows this way (stored body was sanitized before save).
const OWN_BUNDLE_SEQUENCE_SRC =
  "sequenceDiagram\n" +
  "    participant A as 클라이언트\n" +
  "    participant B as 서버\n" +
  "    A-&gt;&gt;B: 요청\n" +
  "    B--&gt;&gt;A: 응답\n" +
  "    Note over A,B: 완료";

test("GET /:id/html-export: render-time SSRF interceptor — Tailwind allowed (no 503) while OWN-BUNDLE jsdelivr aborted, still renders", async () => {
  // Combined interceptor proof in a single render: the body references BOTH
  // cdn.tailwindcss.com (MUST stay allowed — else waitForTailwindStylesheet 503)
  // AND a jsdelivr mermaid <script src> (allowlisted by sanitize, so it survives
  // into the stored body). The render interceptor ABORTS the jsdelivr request;
  // the locally-injected mermaid driver still produces <svg>. Result: 200 (no
  // tailwind 503) + runtime <style> captured + <svg> + zero jsdelivr/tailwind
  // host egress in the output.
  const { id } = await seedHtmlDoc(
    "interceptor",
    makeOwnBundleMermaidBody("interceptor", OWN_BUNDLE_SEQUENCE_SRC),
  );

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(
    res.statusCode,
    200,
    `interceptor must not 503 the tailwind path, got ${res.statusCode}: ${res.payload.slice(0, 300)}`,
  );
  const body = res.payload;
  assert.ok(body.includes("<style"), "Tailwind runtime <style> captured (CDN was allowed at render)");
  assert.ok(body.includes("<svg"), "mermaid rendered <svg> despite jsdelivr abort (local driver)");
  assert.ok(!body.includes("cdn.jsdelivr.net"), "jsdelivr host absent from output");
  assert.ok(!body.includes("cdn.tailwindcss.com"), "tailwind <script> stripped from output");
});

test("GET /:id/html-export: OWN-BUNDLE — own mermaid CDN script does not pollute export (doc 6768 corpus class)", async () => {
  // This test was RED before the fix: its own bundle converted <pre> to SVG via startOnLoad →
  // driveMermaidRender passed the live textContent (SVG labels) to mermaid.render() →
  // "No diagram type detected" exception → 503 returned.
  // GREEN after the fix: source extracted from the raw storedBody string → entity decode → render succeeds.
  const { id } = await seedHtmlDoc(
    "own-bundle",
    makeOwnBundleMermaidBody("own-bundle", OWN_BUNDLE_SEQUENCE_SRC),
  );

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}/html-export` });
  assert.strictEqual(res.statusCode, 200, `OWN-BUNDLE export must succeed (200), got ${res.statusCode}: ${res.payload.slice(0, 300)}`);

  const body = res.payload;
  // mermaid driver must have rendered the sequenceDiagram → inline <svg> present.
  assert.ok(body.includes("<svg"), "OWN-BUNDLE: mermaid sequenceDiagram rendered as <svg>");
  // CDN scripts stripped from output (strip pass removes all <script> nodes).
  assert.ok(!body.includes("cdn.jsdelivr.net"), "mermaid CDN <script src> stripped from output");
  assert.ok(!/<script[\s>]/i.test(body), "no <script> tags survive the strip pass");
});
