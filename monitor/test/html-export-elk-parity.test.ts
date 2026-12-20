// P1-2 — what the HTML export actually draws, measured on its own output.
// Runner: npx tsx --test test/html-export-elk-parity.test.ts
//
// A layout claim is empty without a control: an unregistered layout still renders, on
// dagre, so "it exported" proves nothing. Four claims here, none covering another — the
// exported edges are orthogonal where the dagre control's are diagonal, the viewer draws
// the same graph from the same config, the vendored loader leaves no trace in the output,
// and a diagram whose layout is not registered fails loudly instead of shipping a silent
// dagre fallback.
//
// Prerequisite: an installed chromium, for the export path and for the viewer harness. No
// network: index.html loads mermaid from its repository copy. An unmet prerequisite fails RED
// in before().

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { type HTMLElement, parse as parseHtml } from "node-html-parser";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import { resetBrowserForTests } from "../src/server/clauded-docs/browser-pool.js";
import {
  ELK_LOADER_PATH,
  EXPORT_SCREEN,
  HtmlExportError,
  loadExportAsset,
  MERMAID_CONFIG_PATH,
  renderSelfContainedHtml,
} from "../src/server/clauded-docs/html-export.js";
import { getMermaidThemeValue } from "./lib/mermaid-config-source.js";
import {
  assertOrthogonalLinks,
  findDiagonalSegments,
  getRenderProbe,
  type RenderProbe,
} from "./lib/mermaid-elk-probe.js";
import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR_ROOT = resolve(HERE, "..");
const PUBLIC_ROOT = resolve(MONITOR_ROOT, "public");
const INDEX_PATH = resolve(PUBLIC_ROOT, "index.html");

// The document language the viewer stands on — read from the shipped index.html. Writing it by hand would leave
// only this harness on the old language after index.html switched to another, and the width comparison below would
// quietly stay green over a tree where the two surfaces diverged (the very divergence follow-up 5 turns red at the source, unseen by this file alone).
const VIEWER_DOCUMENT_LANG = ((): string => {
  const lang = parseHtml(readFileSync(INDEX_PATH, "utf8"))
    .querySelector("html")
    ?.getAttribute("lang");
  assert.ok(
    lang,
    `${INDEX_PATH} declares no <html lang> — the viewer inherits whatever the browser guesses, so this harness has nothing to follow`,
  );
  return lang;
})();

// Branches are needed so the placement differences between the two layouts remain in the coordinates.
const FLOWCHART_SRC = "flowchart TD\n  A[Start] --> B{Choice}\n  B -->|yes| C[Done]\n  B -->|no| A";

// One of the seven adopted types that is not a flowchart — the point is whether the global layout breaks other types.
const STATE_SRC = "stateDiagram-v2\n  Queued --> Running\n  Running --> Done";

// Only C4 reads width from the screen — mermaid 11's C4 renderer takes its row-wrap limit
// from `screen.availWidth` (c4Diagram-*.mjs), so two paths with different screen baselines
// lay the same source out with different row counts. The other types don't read this constant.
const C4_SRC =
  "C4Context\n" +
  "  title System map document export boundary\n" +
  '  Person(operator, "Monitor operator", "Reads exported documents offline")\n' +
  '  System(monitor, "Monitor service", "Serves stored documents and diagrams")\n' +
  '  Rel(operator, monitor, "reads exported documents")';

// The comparison target of P1-F1 AC2 — a minimal ER with two relations. It doesn't read the screen like C4, but whether viewer and export
// lay out at the same width on the same config and screen baseline is confirmed only by measuring each type separately.
const ER_SRC =
  "erDiagram\n" +
  '  OUTCOME_RECORD ||--o{ CORRECTION_SIGNAL : "produces on revision"\n' +
  '  OUTCOME_RECORD }o--|| AGENT_REGISTRY_ENTRY : "emitted by agent"';

// The class the renderer attaches to edges differs per type — a union to run one judge over two types.
const EDGE_SELECTOR = "path.flowchart-link, path.transition";

/** ADR-2 one-line directive — physically 1 line · JSON-quoted keys. */
function getDirectedSource(layout: string, source: string): string {
  return `%%{init: {"layout": "${layout}"}}%%\n${source}`;
}

/**
 * Exactly the stored document shape — one `<pre class="mermaid">`, no working init script.
 * The export stands this body up as is (setContent) and draws it, so `lang` here is the export side's
 * document language. It must carry the same value as the viewer side so language doesn't enter the width comparison below as a variable.
 */
function getStoredBody(salt: string, source: string): string {
  return (
    "<!doctype html>" +
    `<html lang="${VIEWER_DOCUMENT_LANG}">` +
    `<head><meta charset="utf-8"><title>${salt}</title></head>` +
    `<body><main><pre class="mermaid">${source}</pre></main></body>` +
    "</html>"
  );
}

/** With default options the inside of `<pre>` stays raw text and the rendered SVG is not caught in the DOM. */
function getExportedRoot(html: string): HTMLElement {
  return parseHtml(html, { blockTextElements: { script: true, style: true } });
}

function getExportedLinks(html: string, selector: string): string[] {
  return getExportedRoot(html)
    .querySelectorAll(selector)
    .map((node) => node.getAttribute("d") ?? "");
}

interface ViewerHarness {
  app: FastifyInstance;
  browser: Browser;
  page: Page;
}

/** Serves index.html exactly as shipped — the comparison target must be the viewer's real wiring. */
async function openViewerHarness(): Promise<ViewerHarness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  await app.ready();
  const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });

  const browser = await chromium.launch({ headless: true });
  // Declare the screen baseline — it isn't the comparison target of AC-5 below, but if the harness didn't declare one,
  // the value would be Playwright's default, and a number written in no document would decide the layout.
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    screen: { ...EXPORT_SCREEN },
  });
  await openPage(page, `${serverUrl}/`);
  const runtimeReady = await page
    .waitForFunction(() => Boolean((window as never as { mermaid?: unknown }).mermaid), null, {
      timeout: 30_000,
    })
    .then(
      () => true,
      () => false,
    );
  assert.equal(
    runtimeReady,
    true,
    "page-level prerequisite unmet — the mermaid runtime did not load from its repository copy",
  );

  // The vendored bundle now arrives on the first window.ensureElkLayout() call, and the viewer's
  // render paths await that promise before mermaid.render. This harness calls mermaid.render
  // directly rather than through those components, so it has to reproduce their precondition —
  // without it the comparison below measures a dagre render against an ELK export and calls the
  // difference a parity failure. That the components DO await is pinned on their source in
  // test/mermaid-elk.vendor-pin.unit.test.ts, and that awaiting is what removes the fallback
  // warning is measured in test/mermaid-elk.loader.test.ts.
  const prepReady = await page.evaluate(async () => {
    const w = window as never as { ensureElkLayout?: () => Promise<void> };
    if (typeof w.ensureElkLayout !== "function") return false;
    await w.ensureElkLayout();
    return true;
  });
  assert.equal(
    prepReady,
    true,
    "the shipped page assigned no window.ensureElkLayout — index.html must load mermaid-elk-loader.js",
  );
  return { app, browser, page };
}

describe("html export under the shared config", () => {
  let elkHtml: string;
  let dagreHtml: string;
  let stateHtml: string;
  let elkLinks: string[];
  let viewer: ViewerHarness;
  let viewerProbe: RenderProbe;

  before(async () => {
    elkHtml = await renderSelfContainedHtml(getStoredBody("elk", FLOWCHART_SRC), "html");
    dagreHtml = await renderSelfContainedHtml(
      getStoredBody("dagre", getDirectedSource("dagre", FLOWCHART_SRC)),
      "html",
    );
    stateHtml = await renderSelfContainedHtml(getStoredBody("state", STATE_SRC), "html");
    elkLinks = getExportedLinks(elkHtml, EDGE_SELECTOR);

    viewer = await openViewerHarness();
    viewerProbe = await getRenderProbe(viewer.page, "parity-flowchart", FLOWCHART_SRC);
  });

  after(async () => {
    await viewer?.browser?.close();
    await viewer?.app?.close();
    await resetBrowserForTests();
  });

  test("AC-1 the exported flowchart edges carry no cubic command", () => {
    assert.ok(elkLinks.length > 0, "the export produced no edge path — the verdict would be vacuous");
    assert.deepStrictEqual(
      elkLinks.filter((d) => d.includes("C")),
      [],
      "exported edges are cubic — the render fell back to a curve-drawing layout",
    );
  });

  test("AC-1 the exported flowchart edges are orthogonal under the ADR-3 verdict", () => {
    assertOrthogonalLinks(elkLinks, "flowchart export under the shared config");
  });

  test("AC-1 the dagre control draws the same source diagonally", () => {
    const control = getExportedLinks(dagreHtml, EDGE_SELECTOR);
    assert.notDeepStrictEqual(control, elkLinks, "the control matched the ELK export — the layout request never reached ELK");
    assert.ok(
      findDiagonalSegments(control, "dagre control export").length > 0,
      "the control has no diagonal segment — it cannot certify that the ELK verdict means anything",
    );
  });

  test("AC-1 a non-flowchart adopted type exports under the same verdict", () => {
    assert.ok(stateHtml.includes("<svg"), "the state diagram produced no <svg>");
    const links = getExportedLinks(stateHtml, EDGE_SELECTOR);
    assert.ok(links.length > 0, "the state diagram produced no edge path — the verdict would be vacuous");
    assert.deepStrictEqual(links.filter((d) => d.includes("C")), [], "state-diagram edges are cubic");
    assertOrthogonalLinks(links, "stateDiagram-v2 export under the shared config");
  });

  test("AC-2 the exported document carries no script, vendored or otherwise", () => {
    for (const [label, html] of [["flowchart", elkHtml], ["state", stateHtml]] as const) {
      assert.equal(getExportedRoot(html).querySelectorAll("script").length, 0, `${label}: <script> survived the strip pass`);
      assert.equal(html.includes("mermaidLayoutElk"), false, `${label}: the vendored loader survived the strip pass`);
    }
  });

  test("AC-3 the viewer draws the same graph from the same config", async () => {
    assert.equal(
      getExportedRoot(elkHtml).querySelectorAll("g.node").length,
      Object.keys(viewerProbe.nodes).length,
      "export and viewer disagree on node count",
    );
    assert.equal(elkLinks.length, viewerProbe.links.length, "export and viewer disagree on edge count");
    assertOrthogonalLinks(viewerProbe.links, "flowchart in the viewer");

    // Value read directly from the config SoT — writing colors into the test makes that copy drift.
    const nodeFill = getMermaidThemeValue("mainBkg");
    const viewerSvg = await viewer.page.evaluate(
      (id: string) => document.querySelector(id)?.innerHTML ?? "",
      "#probe-host-parity-flowchart",
    );
    assert.ok(elkHtml.includes(nodeFill), `export lost the shared node fill ${nodeFill}`);
    assert.ok(viewerSvg.includes(nodeFill), `viewer lost the shared node fill ${nodeFill}`);
  });
});

// ── When the AC-6 driver version is read ─────────────────────────────────────
// This module is imported on the server boot path (routes/clauded-docs.ts → registerRoutes → main.ts).
// So reading the disk at module top level would make a missing mermaid package kill boot rather than the first export,
// and launchd would repay that with a restart loop — the opposite of main.ts's design, which keeps unmet export
// prerequisites non-fatal. So the verdict must measure both legs at once: the import survives,
// and the export still fails loudly.
//
// Why a child process: resolution must be broken before the module is loaded, and `import.meta.resolve` is
// answered by registered resolve hooks (confirmed on node 24). That order can't be built within one process.
const EXPORT_MODULE_URL = pathToFileURL(
  resolve(MONITOR_ROOT, "src/server/clauded-docs/html-export.ts"),
).href;

/** Script the child runs — registers the hook and leaves markers for the import and the export each. */
const UNRESOLVABLE_MERMAID_PROBE = [
  'import { register } from "node:module";',
  'const hook =',
  '  "export function resolve(specifier, context, nextResolve) {" +',
  `  "  if (specifier === 'mermaid/package.json') {" +`,
  `  "    throw new Error('stubbed: mermaid package is unresolvable');" +`,
  '  "  }" +',
  '  "  return nextResolve(specifier, context);" +',
  '  "}";',
  'register("data:text/javascript," + encodeURIComponent(hook));',
  'let mod;',
  'try {',
  '  mod = await import(process.env.EXPORT_MODULE_URL);',
  '} catch (error) {',
  '  console.log(`IMPORT_THREW ${error?.message}`);',
  '  process.exit(0);',
  '}',
  'console.log("IMPORT_OK");',
  'try {',
  '  mod.stripCdnScriptsAndFonts("<!doctype html><html><head></head><body></body></html>");',
  '  console.log("EXPORT_RETURNED");',
  '} catch (error) {',
  '  console.log(`EXPORT_THREW ${error?.name} stage=${error?.stage}`);',
  '}',
].join("\n");

/** Returns only the markers — the child's stderr can carry tsx noise and is not judged. */
async function runUnresolvableMermaidProbe(): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", UNRESOLVABLE_MERMAID_PROBE],
    { cwd: MONITOR_ROOT, env: { ...process.env, EXPORT_MODULE_URL } },
  );
  return stdout;
}

describe("html export loud-fail", () => {
  after(async () => {
    await resetBrowserForTests();
  });

  test("AC-4 a layout the page never registered fails the export instead of falling back", async () => {
    await assert.rejects(
      renderSelfContainedHtml(
        getStoredBody("unregistered", getDirectedSource("no-such-layout", FLOWCHART_SRC)),
        "html",
      ),
      (error: unknown) =>
        error instanceof HtmlExportError &&
        error.stage === "mermaid" &&
        /not registered/.test(error.message),
      "an unregistered layout exported silently on dagre",
    );
  });

  test("AC-4 a missing page asset fails the export instead of skipping the injection", async () => {
    await assert.rejects(
      loadExportAsset(resolve(PUBLIC_ROOT, "assets", "vendor", "absent.min.js"), "elk layout loader"),
      (error: unknown) => error instanceof HtmlExportError && error.stage === "mermaid",
    );
  });

  test("AC-6 an unresolvable mermaid package fails the export, not the module import", async () => {
    const output = await runUnresolvableMermaidProbe();
    assert.match(
      output,
      /^IMPORT_OK$/m,
      `importing the export module read the mermaid package off disk, so a missing package takes the ` +
        `whole server down at boot instead of failing the first export: ${output}`,
    );
    assert.match(
      output,
      /^EXPORT_THREW HtmlExportError stage=mermaid$/m,
      `the export did not fail loudly once the version was unreadable: ${output}`,
    );
  });
});

// ── AC-5 C4 row baseline ─────────────────────────────────────────────────────
// C4 is the only adopted type that reads its row-wrap limit from `screen.availWidth`. If nobody
// declares that value, the two paths lay the same source out with different row counts on different defaults, and the difference
// remains as one width value — at screen width 480 it is 2 rows 551px, at 1280 it is 1 row 873px (re-measured 2026-08-28).
//
// The document `lang` no longer separates the two surfaces: d3b90da changed index.html to `lang="ko"`, so
// viewer and export declare one language. The 899px vs 873px that used to be here were values from when index.html
// was `lang="en"` and don't describe the current tree. That `lang` moves width is itself
// still true (in the same re-measurement `en` · 1280 is still 899px), so whether that declaration diverges is guarded
// at the source, not by width — the follow-up 5 assertion in mermaid-config.parity.test.ts.
//
// Even after that divergence closed, the comparison target is the viewer render path below, not the index.html harness. That path
// matches four inputs, but they are not read from the same place — the pinned driver · vendored ELK loader · shared config
// are read from the very files the export injects (loadDriverAssets), while the document `lang`, unlike those three,
// is not in the files the export injects, so it is read from the shipped index.html's <html lang>
// (VIEWER_DOCUMENT_LANG). That value is planted in both shells (VIEWER_SHELL · getStoredBody), so
// the only variable left in the comparison is the declared screen baseline.
//
// When it was written by hand, that place was two `ko` literals. If index.html switched to `en`, while follow-up 5
// turned red at the source, only this comparison stood on the old language and stayed quietly green — the file that actually measures width
// could not see the divergence follow-up 5 aims to close.
//
// One out-of-scope item noted: planting the same language in both shells is a choice made to leave only the screen baseline.
// If a stored HTML document declares its own `lang`, the export draws inside that document and the viewer inside index.html,
// so in practice they can diverge. Follow-up 5 compares index.html with the export shell, so
// it doesn't cover that case, and it isn't measured here either.
//
// What the two assertions below guard: whether the declared screen width reached the page (`availWidth === EXPORT_SCREEN.width`
// — if the harness lost the screen option, the viewport would take its place and the comparison would quietly stand on another baseline),
// and whether both paths laid the same source out with the same row count (width difference ±1px). Neither absolute width nor document language
// is pinned here.

/** The same three assets the export injects — reading from the same files leaves only the screen baseline in the comparison. */
async function loadDriverAssets(): Promise<{ mermaid: string; elk: string; config: string }> {
  const pkgPath = fileURLToPath(import.meta.resolve("mermaid/package.json"));
  return {
    mermaid: await loadExportAsset(
      resolve(dirname(pkgPath), "dist", "mermaid.min.js"),
      "mermaid driver bundle",
    ),
    elk: await loadExportAsset(ELK_LOADER_PATH, "elk layout loader"),
    config: await loadExportAsset(MERMAID_CONFIG_PATH, "mermaid config"),
  };
}

/** The same document shell as the stored body — if lang diverged, font fallback would diverge and C4 text width would move. */
const VIEWER_SHELL =
  `<!doctype html><html lang="${VIEWER_DOCUMENT_LANG}"><head><meta charset="utf-8"><title>c4</title></head>` +
  "<body><main></main></body></html>";

/** The output <svg> width attribute. useMaxWidth is off, so this value is the intrinsic width. */
function getExportedSvgWidth(html: string, context: string): number {
  const svg = getExportedRoot(html).querySelector("svg");
  assert.ok(svg !== null, `${context}: no <svg>, so the width comparison is vacuous`);
  const raw = svg.getAttribute("width");
  const width = Number(raw);
  assert.ok(Number.isFinite(width) && width > 0, `${context}: no usable width attribute — ${String(raw)}`);
  return width;
}

/**
 * Width at which the viewer render path draws the same source. The viewport is deliberately narrow — the point is that width
 * comes from the declared screen, not the viewport, and it was measured that viewports 480/1280 yield the same value.
 * Why the type is an argument: even if only C4 reads the screen baseline, whether both paths yield the same width
 * must be measured per type (the ER leg of P1-F1 AC2).
 */
async function measureViewerDiagram(
  browser: Browser,
  id: string,
  source: string,
): Promise<{ width: number; availWidth: number }> {
  const assets = await loadDriverAssets();
  const context = await browser.newContext({
    viewport: { width: 480, height: 900 },
    screen: { ...EXPORT_SCREEN },
  });
  const page = await context.newPage();
  await page.route("**/*", (route) => route.abort());
  try {
    await page.setContent(VIEWER_SHELL, { waitUntil: "domcontentloaded" });
    await page.addScriptTag({ content: assets.mermaid });
    await page.addScriptTag({ content: assets.elk });
    await page.addScriptTag({ content: assets.config });

    const measured = await page.evaluate(async (args: { id: string; source: string }) => {
      const w = window as never as {
        mermaid: {
          initialize(config: unknown): void;
          registerLayoutLoaders(loaders: unknown): void;
          render(id: string, text: string): Promise<{ svg: string }>;
        };
        mermaidLayoutElk?: { default?: unknown };
        MERMAID_CONFIG: unknown;
      };
      // Same order as index.html — registration before initialize.
      w.mermaid.registerLayoutLoaders(w.mermaidLayoutElk?.default ?? []);
      w.mermaid.initialize(w.MERMAID_CONFIG);
      const { svg } = await w.mermaid.render(args.id, args.source);
      const host = document.createElement("div");
      host.innerHTML = svg;
      document.body.appendChild(host);
      return {
        width: Number(host.querySelector("svg")?.getAttribute("width") ?? Number.NaN),
        availWidth: window.screen.availWidth,
      };
    }, { id, source });

    assert.ok(
      Number.isFinite(measured.width) && measured.width > 0,
      `viewer harness could not draw ${id} — width ${String(measured.width)}`,
    );
    return measured;
  } finally {
    await page.close();
    await context.close();
  }
}

describe("the C4 row basis is declared, not inherited", () => {
  let browser: Browser;

  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser.close();
    await resetBrowserForTests();
  });

  test("AC-5 export and viewer draw the C4 fixture at the same width under one declared screen", async () => {
    const exported = await renderSelfContainedHtml(getStoredBody("c4", C4_SRC), "html");
    const exportWidth = getExportedSvgWidth(exported, "C4 export");
    const viewer = await measureViewerDiagram(browser, "parity-c4", C4_SRC);

    // If the harness lost the screen option, the viewport width would take its place and the comparison would quietly measure something else.
    assert.equal(
      viewer.availWidth,
      EXPORT_SCREEN.width,
      "the screen width declared in the viewer harness did not reach the page — the comparison stands on another baseline",
    );
    assert.ok(
      Math.abs(exportWidth - viewer.width) <= 1,
      `C4 width diverged — export ${exportWidth}px · viewer ${viewer.width}px ` +
        `(declared screen width ${EXPORT_SCREEN.width}). It means the two paths laid it out with different row counts.`,
    );
  });

  // P1-F1 AC2 — until now this width match survived only as a hand-written number (454.92) in a fixture comment.
  // A comment quietly goes wrong at the next version bump, but an assertion turns red.
  test("AC-5 export and viewer draw the erDiagram fixture at the same width", async () => {
    const exported = await renderSelfContainedHtml(getStoredBody("er", ER_SRC), "html");
    const exportWidth = getExportedSvgWidth(exported, "ER export");
    const viewer = await measureViewerDiagram(browser, "parity-er", ER_SRC);

    assert.ok(
      Math.abs(exportWidth - viewer.width) <= 1,
      `ER width diverged — export ${exportWidth}px · viewer ${viewer.width}px ` +
        `(declared screen width ${EXPORT_SCREEN.width}). It means the same source laid out differently on the two paths.`,
    );
  });
});
