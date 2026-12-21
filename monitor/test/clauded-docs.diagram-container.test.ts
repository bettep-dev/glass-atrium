// Width mechanism tests for diagrams in document bodies (horizontal scroll and inline max-width legs).
// Run: npx tsx --test test/clauded-docs.diagram-container.test.ts
//
// The primary decider of width is not the container CSS but mermaid's useMaxWidth — when true it
// stamps an inline max-width directly on the rendered <svg>, neutralizing the container rule. So
// both legs are measured on the actual render output:
//   (a) a diagram wider than its container gets horizontal scroll and isn't clipped
//   (b) no inline max-width that binds the width remains on the rendered <svg>
//
// The two paths don't share init, so each is measured — the viewer is rebuilt by extracting public/index.html's
// inline init + clauded-docs.jsx's inline <style> from source, and
// the export runs renderSelfContainedHtml as is (no DB needed).
//
// The fixture set is derived from diagram-types.json's adopted list — structurally prevents covering only flowchart
// while the other adopted types go green broken.
//
// For the same reason there is one more axis — the stored body's format. While the fixtures were all html bodies (already carrying
// pre.mermaid), no test passed through an md body's ``` mermaid fence, and this file was green while the viewer
// drew that fence as a code block. Running both formats through the same table closes that
// hole — a type breaking in only one format also turns red here.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { marked } from "marked";
import { chromium, type Browser } from "playwright";

import { EXPORT_SCREEN, renderSelfContainedHtml } from "../src/server/clauded-docs/html-export.js";
import { resetBrowserForTests } from "../src/server/clauded-docs/browser-pool.js";
// The config the viewer passes to initialize — collected by evaluating the shared SoT file as is (no copies).
// The wiring that index.html passes this global is owned by mermaid-config.contract.test.ts.
import { evaluateMermaidConfig } from "./lib/mermaid-config-source.js";
import { getRoleKeyCss } from "./lib/role-keys.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR_ROOT = resolve(HERE, "..");
const VENDOR_ELK_PATH = resolve(MONITOR_ROOT, "public/assets/vendor/mermaid-layout-elk-0.2.3.min.js");
const VIEWER_SCREEN_PATH = resolve(MONITOR_ROOT, "public/src/screens/clauded-docs.jsx");
const TOKENS_PATH = resolve(MONITOR_ROOT, "public/styles/tokens.css");
const MAP_SCREEN_PATH = resolve(MONITOR_ROOT, "public/src/screens/architecture.jsx");
const DECLARATION_PATH = resolve(MONITOR_ROOT, "src/server/clauded-docs/diagram-types.json");

// Narrow viewport — a width chosen so every fixture below becomes wider than the container.
const NARROW_VIEWPORT_WIDTH = 480;

interface DiagramTypesDeclaration {
  adopted: { type: string }[];
}

// Per-adopted-type fixtures — labels are made long so they surely exceed the narrow container.
const FIXTURES = new Map<string, string>([
  [
    "flowchart",
    "flowchart LR\n" +
      "  A[Orchestrator delegation gate decision] --> B[Reviewer verdict aggregation step]\n" +
      "  B --> C[Implementation entry with acceptance criteria]",
  ],
  [
    "sequenceDiagram",
    "sequenceDiagram\n" +
      "  participant Orchestrator as Orchestrator control plane\n" +
      "  participant Reviewer as Reviewer verdict producer\n" +
      "  Orchestrator->>Reviewer: request plan direction verification\n" +
      "  Reviewer-->>Orchestrator: pass with unmet item list",
  ],
  [
    "stateDiagram-v2",
    "stateDiagram-v2\n" +
      "  direction LR\n" +
      "  [*] --> AwaitingPlanDirectionVerification\n" +
      "  AwaitingPlanDirectionVerification --> ImplementationEntryGranted\n" +
      "  ImplementationEntryGranted --> ReconciliationBothDirections\n" +
      "  ReconciliationBothDirections --> [*]",
  ],
  [
    "erDiagram",
    // The two-relationship original fell to 455px under ELK, exceeding the viewer container (382px) but not the export
    // container (464px) — a width caught between the two references, so only one leg went silently green.
    // Raising the relationships to four makes it surely exceed both containers.
    "erDiagram\n" +
      '  OUTCOME_RECORD ||--o{ CORRECTION_SIGNAL : "produces on revision"\n' +
      '  OUTCOME_RECORD }o--|| AGENT_REGISTRY_ENTRY : "emitted by agent"\n' +
      '  AGENT_REGISTRY_ENTRY ||--o{ DELEGATION_SCOPE_DECLARATION : "declares files and deliverable"\n' +
      '  CORRECTION_SIGNAL }o--|| DIRECTIVE_HINT_DISTILLATION : "distilled to one English line"',
  ],
  [
    "classDiagram",
    "classDiagram\n" +
      "  direction LR\n" +
      "  class OutcomeRecordWriter {\n" +
      "    +setTranscript(payload: CompletionPayload)\n" +
      "    +getCompletionBlock(): CompletionBlock\n" +
      "  }\n" +
      "  class CorrectionSignalAggregator {\n" +
      "    +putDirectiveHint(hint: DistilledLesson)\n" +
      "  }\n" +
      "  OutcomeRecordWriter --> CorrectionSignalAggregator : emits distilled lesson",
  ],
  [
    "gitGraph",
    // 730px render — +266px over the export container (464px) · +348px over the viewer container (382px).
    "gitGraph\n" +
      '  commit id: "wave-one-integration-landed"\n' +
      "  branch feature/diagram-container-width\n" +
      '  commit id: "diagram-container-width-rules"\n' +
      '  commit id: "per-type-use-max-width-off"\n' +
      "  checkout main\n" +
      "  merge feature/diagram-container-width\n" +
      '  commit id: "integration-reconcile-both-directions"\n' +
      "  branch feature/gitgraph-fixture-margin\n" +
      '  commit id: "gitgraph-fixture-widened"\n' +
      '  commit id: "export-margin-measured"\n' +
      "  checkout main\n" +
      "  merge feature/gitgraph-fixture-margin\n" +
      '  commit id: "shared-config-read-through-one-helper"',
  ],
  [
    "C4",
    "C4Context\n" +
      "  title System map document export boundary\n" +
      '  Person(operator, "Monitor operator", "Reads exported documents offline")\n' +
      '  System(monitor, "Monitor service", "Serves stored documents and diagrams")\n' +
      '  Rel(operator, monitor, "reads exported documents")',
  ],
]);

const FIXTURE_TYPES = [...FIXTURES.keys()];

/** Values measured on one mermaid node — (b) is svgStyleAttr, (a) is the three scroll values, the preset ladder is boxWidth. */
interface NodeMeasurement {
  type: string;
  svgPresent: boolean;
  svgStyleAttr: string;
  overflowX: string;
  scrollWidth: number;
  clientWidth: number;
  boxWidth: number;
  boxLeft: number;
  // Computed corner radius of the first node rect. Without the rule, the presentation attribute mermaid stamped remains.
  nodeRectRx: string;
  // Left edge of the scroll container's padding box = scroll origin. scrollLeft can't go negative,
  // so content placed left of this point is unreachable by any scrolling.
  originLeft: number;
}

/** Labels and viewport differ per leg — the default is every adopted type × a narrow viewport. */
interface MeasureOptions {
  labels?: readonly string[];
  viewportWidth?: number;
  /** The element owning the scroll origin. If unspecified, the document's own origin (0). */
  originSelector?: string;
}

let browser: Browser;
let mermaidBundle: string;
let vendorElkBundle: string;

before(async () => {
  browser = await chromium.launch({ headless: true });
  // Same driver as the viewer — uses the local bundle via import.meta.resolve (no network needed).
  const pkgPath = fileURLToPath(import.meta.resolve("mermaid/package.json"));
  mermaidBundle = await readFile(resolve(dirname(pkgPath), "dist", "mermaid.min.js"), "utf8");
  // The shared config requires layout:'elk', so the loader must load just like in the viewer — without it the render throws.
  vendorElkBundle = await readFile(VENDOR_ELK_PATH, "utf8");
});

after(async () => {
  await browser.close();
  await resetBrowserForTests();
});

/** Template literal body of the inline <style> in clauded-docs.jsx. */
function getViewerDocBodyCss(): string {
  const jsx = readFileSync(VIEWER_SCREEN_PATH, "utf8");
  const open = jsx.indexOf("<style>{`");
  const close = jsx.indexOf("`}</style>", open);
  assert.ok(open !== -1 && close !== -1, "couldn't find the inline <style> block in clauded-docs.jsx");
  // the block and the role keys spell spacing with the tokens.css :root block, which the app always loads
  const [rootTokens] = readFileSync(TOKENS_PATH, "utf8").match(/:root\s*\{[^}]*\}/) ?? [];
  assert.ok(rootTokens, "couldn't find the :root token block in tokens.css");
  // the reading column centres on mx-auto and the wrap pads on p-page, utilities the app takes from its built stylesheet (styles/tailwind.css)
  const utilities = ".mx-auto{margin-left:auto;margin-right:auto}" + getRoleKeyCss();
  return rootTokens + utilities + jsx.slice(open + "<style>{`".length, close);
}

const TYPE_NODES = FIXTURE_TYPES.map(
  (type) => `<pre class="mermaid" data-type="${type}"></pre>`,
).join("");

/** The two primary formats documents carry diagrams in. */
const PRIMARY_FORMATS = ["html", "md"] as const;
type PrimaryFormat = (typeof PRIMARY_FORMATS)[number];

const FIXTURE_SOURCES = FIXTURE_TYPES.map((type) => FIXTURES.get(type) as string);

/** Per-format stored bodies derived from the one table above — both formats carry the same diagram. */
function buildStoredBody(format: PrimaryFormat): string {
  if (format === "md") {
    return `${FIXTURE_SOURCES.map((source) => `\`\`\`mermaid\n${source}\n\`\`\``).join("\n\n")}\n`;
  }
  const blocks = FIXTURE_SOURCES.map((source) => `<pre class="mermaid">${source}</pre>`).join("");
  return (
    '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>diagram width</title>' +
    `</head><body><main>${blocks}</main></body></html>`
  );
}

/**
 * The viewer's md→html class injector — cut from the clauded-docs.jsx source, not a copy
 * (same technique as getViewerDocBodyCss, which collects the inline <style> of the same file).
 * A copy would stay green while the deployed viewer is broken — exactly the failure this axis exists to prevent.
 */
function convertMdToViewerNodes(mdBody: string): string {
  const jsx = readFileSync(VIEWER_SCREEN_PATH, "utf8");
  const name = "injectMdTypographyClassesCD";
  const open = jsx.indexOf(`function ${name}(html) {`);
  assert.notEqual(open, -1, `couldn't find ${name} in clauded-docs.jsx`);
  const close = jsx.indexOf("\n}\n", open);
  assert.notEqual(close, -1, `couldn't find the column-0 closing brace of ${name}`);
  const inject = new Function(`${jsx.slice(open, close + 2)}\nreturn ${name};`)() as (
    html: string,
  ) => string;
  return inject(marked.parse(mdBody, { gfm: true, breaks: false }) as string);
}

/** Per-format node to plant in the viewer harness — md must go through the real conversion to get a container. */
function buildFormatNodes(format: PrimaryFormat): string {
  return format === "html" ? TYPE_NODES : convertMdToViewerNodes(buildStoredBody("md"));
}

/** Harness document shell — both layouts share the head and the outside of body. */
function buildHarnessDocument(css: string, body: string, headExtra = ""): string {
  return (
    '<!doctype html><html lang="ko"><head><meta charset="utf-8">' +
    headExtra +
    `<style>${css}</style>` +
    "</head><body>" +
    body +
    "</body></html>"
  );
}

/** Harness document that builds the viewer's actual DOM hierarchy (wrap > inner > isolation) as is. */
function buildViewerHarness(css: string, nodes: string = TYPE_NODES): string {
  return buildHarnessDocument(
    css,
    '<div class="detail-fullscreen"><div class="doc-fs-body-wrap p-page">' +
      '<div class="doc-fs-body-inner mx-auto"><div class="doc-body-isolation">' +
      nodes +
      "</div></div></div></div>",
  );
}

/**
 * The fullscreen viewer's actual hierarchy — the body wrap is column 1 of .doc-fs-split with the meta
 * rail beside it. So the body column is centered within (viewport − rail), not the viewport.
 * buildViewerHarness has no rail, so the two centers coincide by accident, and a viewport-based breakout's
 * escape isn't visible in that harness.
 *
 * body margin 0 is the same premise as the app shell (Tailwind preflight) — removes the harness-specific noise of a 100vw container
 * pushed 8px creating a horizontal scrollbar.
 */
function buildFullscreenHarness(css: string, nodes: string): string {
  return buildHarnessDocument(
    css,
    '<div class="detail-fullscreen"><div class="doc-fs-container"><div class="doc-fs-body">' +
      '<div class="doc-fs-split">' +
      '<div class="doc-fs-body-wrap p-page"><div class="doc-fs-body-inner mx-auto"><div class="doc-body-isolation">' +
      nodes +
      "</div></div></div>" +
      '<aside class="doc-fs-meta-side"></aside>' +
      "</div></div></div></div>",
    "<style>body{margin:0}</style>",
  );
}

/** Render the page's pre.mermaid the same way ViewerBodyCD does, then measure. */
async function measureRenderedNodes(
  html: string,
  config: Record<string, unknown> | null,
  sources: string[] | null,
  options: MeasureOptions = {},
): Promise<NodeMeasurement[]> {
  const labels = options.labels ?? FIXTURE_TYPES;
  const originSelector = options.originSelector ?? null;

  const context = await browser.newContext({
    viewport: { width: options.viewportWidth ?? NARROW_VIEWPORT_WIDTH, height: 900 },
    // The screen is declared separately from the viewport — C4 reads its row-wrap limit from `screen.availWidth`
    // (mermaid 11 c4Diagram-*.mjs), so without declaring it this harness's narrow viewport would become the screen width
    // and lay out with a different row count from the export. Use the very constant the export uses — the narrow viewport is
    // what the overflow leg requires, so it stays; only the screen reference is aligned between the two paths.
    screen: { ...EXPORT_SCREEN },
  });
  const page = await context.newPage();
  await page.route("**/*", (route) => route.abort());
  try {
    await page.setContent(html, { waitUntil: "domcontentloaded" });

    if (config !== null && sources !== null) {
      await page.addScriptTag({ content: mermaidBundle });
      await page.addScriptTag({ content: vendorElkBundle });
      const renderError = await page.evaluate(async (args) => {
        const g = globalThis as unknown as {
          mermaid?: {
            initialize: (c: unknown) => void;
            registerLayoutLoaders: (loaders: unknown) => void;
            render: (id: string, src: string) => Promise<{ svg: string }>;
          };
          mermaidLayoutElk?: { default?: unknown };
          document: { querySelectorAll: (sel: string) => ArrayLike<{ innerHTML: string }> };
        };
        const mermaid = g.mermaid;
        if (mermaid === undefined) return "window.mermaid undefined";
        try {
          // Same order as index.html — registration before initialize.
          mermaid.registerLayoutLoaders(g.mermaidLayoutElk?.default ?? []);
          mermaid.initialize(args.config);
          const nodes = Array.from(g.document.querySelectorAll("pre.mermaid, .mermaid"));
          for (let i = 0; i < nodes.length; i += 1) {
            const { svg } = await mermaid.render(`cd-diagram-${i}`, args.sources[i] ?? "");
            nodes[i].innerHTML = svg;
          }
          return null;
        } catch (e) {
          return e instanceof Error ? e.message : "render threw";
        }
      }, { config, sources });
      assert.equal(renderError, null, `viewer harness render failed: ${renderError}`);
    }

    return await page.evaluate((args) => {
      // The callback runs in chromium — the tsconfig lib is ES2022 (no DOM), so browser types are declared locally.
      type DiagramChild = { getAttribute: (name: string) => string | null };
      type DiagramNode = {
        querySelector: (sel: string) => DiagramChild | null;
        getBoundingClientRect: () => { width: number; left: number };
        scrollWidth: number;
        clientWidth: number;
      };
      const g = globalThis as unknown as {
        document: {
          querySelectorAll: (sel: string) => ArrayLike<DiagramNode>;
          querySelector: (sel: string) => DiagramNode | null;
        };
        getComputedStyle: (el: DiagramNode | DiagramChild) => {
          overflowX: string;
          borderLeftWidth: string;
          rx: string;
        };
      };

      const originEl =
        args.originSelector === null ? null : g.document.querySelector(args.originSelector);
      const originLeft =
        originEl === null
          ? 0
          : originEl.getBoundingClientRect().left +
            (Number.parseFloat(g.getComputedStyle(originEl).borderLeftWidth) || 0);

      const nodes = Array.from(g.document.querySelectorAll("pre.mermaid, .mermaid"));
      return nodes.map((node, i) => {
        const svg = node.querySelector("svg");
        // Read the computed value — the geometry the browser actually applied, not the presence of a CSS string.
        // mermaid stamps rx as a presentation attribute, so without the rule that value comes out here as is.
        const nodeRect = node.querySelector("svg :is(.node, .cluster) rect");
        return {
          type: args.types[i] ?? `node-${i}`,
          svgPresent: svg !== null,
          svgStyleAttr: svg?.getAttribute("style") ?? "",
          overflowX: g.getComputedStyle(node).overflowX,
          scrollWidth: node.scrollWidth,
          clientWidth: node.clientWidth,
          boxWidth: node.getBoundingClientRect().width,
          boxLeft: node.getBoundingClientRect().left,
          nodeRectRx: nodeRect === null ? "" : g.getComputedStyle(nodeRect).rx,
          originLeft,
        };
      });
    }, { types: labels as readonly string[], originSelector });
  } finally {
    await page.close();
    await context.close();
  }
}

/**
 * Build the export output only once and reuse it — both legs must see the same output and
 * the chromium round trip is expensive. The body doesn't reference the Tailwind CDN (avoids the CDN wait path).
 */
const exportedHtmlCache = new Map<PrimaryFormat, Promise<string>>();

function getExportedHtml(format: PrimaryFormat): Promise<string> {
  const cached = exportedHtmlCache.get(format);
  if (cached !== undefined) return cached;

  const rendered = renderSelfContainedHtml(buildStoredBody(format), format);
  exportedHtmlCache.set(format, rendered);
  return rendered;
}

/**
 * Evaluate every adopted type, collect failures and assert once.
 *
 * Asserting per type would stop at the first failure, leaving later types unevaluated — while one type
 * is broken nobody knows whether the rest are green or red. The judge returns an array of failure-reason
 * strings (empty array = pass), and here they are all joined and asserted once.
 */
function assertEveryType(
  measurements: NodeMeasurement[],
  leg: string,
  check: (m: NodeMeasurement) => string[],
): void {
  const failures = measurements.flatMap(check);
  assert.deepEqual(
    failures,
    [],
    `${leg}: ${failures.length} of ${measurements.length} types failed\n  - ` +
      failures.join("\n  - "),
  );
}

test("the fixture set covers every adopted type in diagram-types.json", () => {
  const declaration = JSON.parse(
    readFileSync(DECLARATION_PATH, "utf8"),
  ) as DiagramTypesDeclaration;
  assert.deepEqual(
    [...FIXTURE_TYPES].sort(),
    declaration.adopted.map((entry) => entry.type).sort(),
  );
});

for (const format of PRIMARY_FORMATS) {
  test(`viewer[${format}]: no rendered <svg> of any adopted type carries an inline max-width`, async () => {
    const measurements = await measureRenderedNodes(
      buildViewerHarness(getViewerDocBodyCss(), buildFormatNodes(format)),
      evaluateMermaidConfig(),
      FIXTURE_SOURCES,
    );

    assert.equal(measurements.length, FIXTURE_TYPES.length);
    assertEveryType(measurements, `viewer[${format}] inline max-width`, (m) => {
      if (!m.svgPresent) return [`${m.type}: <svg> was not rendered`];
      if (/max-width/i.test(m.svgStyleAttr)) {
        return [`${m.type}: an inline max-width remains — style="${m.svgStyleAttr}"`];
      }
      return [];
    });
  });

  test(`viewer[${format}]: a wide diagram gets horizontal scroll and isn't clipped`, async () => {
    const measurements = await measureRenderedNodes(
      buildViewerHarness(getViewerDocBodyCss(), buildFormatNodes(format)),
      evaluateMermaidConfig(),
      FIXTURE_SOURCES,
    );

    // A length assertion must be here too — with 0 containers the judge below has nothing to run and
    // goes silently green. When the md axis was first switched on, only this leg passed that way.
    assert.equal(measurements.length, FIXTURE_TYPES.length);
    assertEveryType(measurements, `viewer[${format}] horizontal scroll`, (m) => {
      const failures: string[] = [];
      if (m.overflowX !== "auto" && m.overflowX !== "scroll") {
        failures.push(
          `${m.type}: the diagram container's overflow-x is ${m.overflowX} — not a scroll container`,
        );
      }
      if (!(m.scrollWidth > m.clientWidth)) {
        failures.push(
          `${m.type}: scrollWidth(${m.scrollWidth}) doesn't exceed clientWidth(${m.clientWidth}) — shrunk, so no scroll`,
        );
      }
      return failures;
    });
  });

  test(`export[${format}]: no <svg> in the output HTML carries an inline max-width`, async () => {
    const measurements = await measureRenderedNodes(await getExportedHtml(format), null, null);

    assert.equal(measurements.length, FIXTURE_TYPES.length);
    assertEveryType(measurements, `export[${format}] inline max-width`, (m) => {
      if (!m.svgPresent) return [`${m.type}: no <svg> in the export output`];
      if (/max-width/i.test(m.svgStyleAttr)) {
        return [`${m.type}: an inline max-width remains on the export <svg> — style="${m.svgStyleAttr}"`];
      }
      return [];
    });
  });

  test(`export[${format}]: opening the output HTML gives horizontal scroll with no clipping`, async () => {
    const measurements = await measureRenderedNodes(await getExportedHtml(format), null, null);

    assert.equal(measurements.length, FIXTURE_TYPES.length);
    assertEveryType(measurements, `export[${format}] horizontal scroll`, (m) => {
      const failures: string[] = [];
      if (m.overflowX !== "auto" && m.overflowX !== "scroll") {
        failures.push(
          `${m.type}: the export container's overflow-x is ${m.overflowX} — not a scroll container`,
        );
      }
      if (!(m.scrollWidth > m.clientWidth)) {
        failures.push(
          `${m.type}: export scrollWidth(${m.scrollWidth}) doesn't exceed clientWidth(${m.clientWidth})`,
        );
      }
      return failures;
    });
  });
}

// ── Size presets ───────────────────────────────────────────────────────
// Measures that the three steps (body width · wide · full width) are distinct from each other and that the same step
// is reproduced at the same width in the export output. Matching only in the viewer and diverging in the output is a failure.
//
// Grounds for comparing widths directly in px: at the viewport below, the body column's 1280px cap
// wins on both sides — the viewer via .doc-fs-body-inner (max-width: min(90%, 1280px)), the export because
// the stored body carries its own column, so the fixture uses the same rule. If the two columns have the same value,
// both the column-based preset (body width) and the viewport-based presets (wide · full width) land on the same px.

// A width where the column (1280 cap) is clearly narrower than the viewport so the three steps separate. At 480 all three
// are squeezed by the viewport and the distinction itself disappears.
const PRESET_VIEWPORT_WIDTH = 1800;

// Same column rule as the viewer's .doc-fs-body-inner — the export fixture uses it as is.
const DOC_COLUMN_CSS = "width:min(90%,1280px);margin-inline:auto";

// Same reference box as the viewer's .doc-fs-body-wrap — the export has no meta rail, so body takes that place
// (html-export.ts declares body as the query container). Preset widths come from the reference box, so
// the same preset lands on the same px only when the content widths of the two paths' reference boxes match.
// the viewer wrap pads on p-page → --gap-page, 24 at this viewport (above the 640 step)
const DOC_CONTAINER_CSS = "padding:24px";

// The listing order is the ascending order of widths (body width < wide < full width).
const SIZE_PRESETS = ["doc-diagram-body", "doc-diagram-wide", "doc-diagram-full"] as const;

// Lower bound requiring a genuinely different step, not a rounding error.
const PRESET_MIN_DELTA = 8;

// Presets apply to the container, not the type, so one type is enough.
const PRESET_SOURCE = FIXTURES.get("flowchart") as string;

const PRESET_NODES = SIZE_PRESETS.map(
  (preset) => `<pre class="mermaid ${preset}"></pre>`,
).join("");

// Preset measurement is a browser round trip, so it runs once per leg and several tests share it.
const presetCache = new Map<string, Promise<NodeMeasurement[]>>();

function getPresetMeasurements(
  key: string,
  measure: () => Promise<NodeMeasurement[]>,
): Promise<NodeMeasurement[]> {
  let cached = presetCache.get(key);
  if (cached === undefined) {
    cached = measure();
    presetCache.set(key, cached);
  }
  return cached;
}

/** The two viewer-side layouts — they differ only in the harness that builds them and the scroll origin; other measurement conditions are the same. */
function measurePresetsIn(
  key: string,
  buildHarness: (css: string, nodes: string) => string,
  originSelector?: string,
): Promise<NodeMeasurement[]> {
  return getPresetMeasurements(key, () =>
    measureRenderedNodes(
      buildHarness(getViewerDocBodyCss(), PRESET_NODES),
      evaluateMermaidConfig(),
      SIZE_PRESETS.map(() => PRESET_SOURCE),
      {
        labels: SIZE_PRESETS,
        viewportWidth: PRESET_VIEWPORT_WIDTH,
        originSelector,
      },
    ),
  );
}

function measureViewerPresets(): Promise<NodeMeasurement[]> {
  return measurePresetsIn("viewer", buildViewerHarness);
}

function measureExportPresets(): Promise<NodeMeasurement[]> {
  const nodes = SIZE_PRESETS.map(
    (preset) => `<pre class="mermaid ${preset}">${PRESET_SOURCE}</pre>`,
  ).join("");
  const body =
    '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>diagram size presets</title>' +
    `<style>body{${DOC_CONTAINER_CSS}}.doc-column{${DOC_COLUMN_CSS}}</style></head>` +
    `<body><main class="doc-column">${nodes}</main></body></html>`;

  return getPresetMeasurements("export", () =>
    renderSelfContainedHtml(body, "html").then((html) =>
      measureRenderedNodes(html, null, null, {
        labels: SIZE_PRESETS,
        viewportWidth: PRESET_VIEWPORT_WIDTH,
      }),
    ),
  );
}

/** Preset name → render width. For comparing by name, not node order. */
function getPresetWidths(measurements: NodeMeasurement[]): Map<string, number> {
  assert.equal(measurements.length, SIZE_PRESETS.length);
  for (const m of measurements) {
    assert.ok(m.svgPresent, `${m.type}: <svg> was not rendered`);
  }
  return new Map(measurements.map((m) => [m.type, m.boxWidth]));
}

function assertPresetLadder(widths: Map<string, number>, path: string): void {
  for (let i = 1; i < SIZE_PRESETS.length; i += 1) {
    const narrow = widths.get(SIZE_PRESETS[i - 1]) as number;
    const wide = widths.get(SIZE_PRESETS[i]) as number;
    assert.ok(
      wide - narrow >= PRESET_MIN_DELTA,
      `${path}: ${SIZE_PRESETS[i]}(${wide}px) is not wider than ${SIZE_PRESETS[i - 1]}(${narrow}px) by ` +
        `${PRESET_MIN_DELTA}px or more — the two steps aren't distinguishable`,
    );
  }
}

test("viewer: the three presets render at distinct widths", async () => {
  assertPresetLadder(getPresetWidths(await measureViewerPresets()), "viewer");
});

test("export: the three presets render at distinct widths", async () => {
  assertPresetLadder(getPresetWidths(await measureExportPresets()), "export");
});

test("the same preset reproduces at the same width in the export output", async () => {
  const viewer = getPresetWidths(await measureViewerPresets());
  const exported = getPresetWidths(await measureExportPresets());

  // The ladder is required once more here — if presets were missing and the three widths collapsed to one column, the comparison
  // would match by itself. An assertion asking only for width equality is green even in that collapsed state and measures nothing.
  assertPresetLadder(viewer, "viewer");
  assertPresetLadder(exported, "export");

  for (const preset of SIZE_PRESETS) {
    assert.equal(
      exported.get(preset),
      viewer.get(preset),
      `${preset}: export width (${exported.get(preset)}px) differs from viewer width (${viewer.get(preset)}px)`,
    );
  }
});

// ── Follow-up 7: node corners ───────────────────────────────────────────────────────
// The map gives diagram nodes a corner radius (architecture.jsx's canvas CSS), but the document path
// lacked that rule, so the same mermaid node came out square only in the viewer and export. The rule is
// attached to both paths, and that it is attached is measured from the radius the browser computed, not the presence of a CSS string —
// a string comparison is green even if the rule is overridden by another rule or the selector misses.
//
// The expected value is read from the map source (drift watch): the requirement is that the three surfaces draw the same corner,
// and a number written by hand here would silently go wrong the day the map moves.

/** The radius the map canvas CSS declares on node/cluster rects. */
// Allows a `:not(...)` qualifier after `rect` — the map draws the status ring as a rect planted inside the node g,
// and that rect has its own radius (node corner + ring gap), so the node rect rule filters it out with
// `rect:not(.arch-ring)` to avoid overriding it. Only the qualifier is allowed and the declaration itself is read in the same place, so
// the comparison's strictness is unchanged: if the values diverge, the assertion below still turns red.
function getMapNodeRadius(): string {
  const source = readFileSync(MAP_SCREEN_PATH, "utf8");
  const match =
    /:is\(\.node,\s*\.cluster\)\s*rect(?::not\([^)]*\))*\s*\{[^}]*\brx:\s*([\d.]+px)/.exec(
      source,
    );
  assert.ok(
    match,
    "couldn't find the node rect rx declaration in architecture.jsx — the comparison below stands without a reference",
  );
  return match[1];
}

/** Extract only the node rect's computed radius from the preset measurements. */
function getMeasuredRadii(measurements: NodeMeasurement[]): Map<string, string> {
  assert.equal(measurements.length, SIZE_PRESETS.length);
  for (const m of measurements) {
    assert.ok(m.svgPresent, `${m.type}: <svg> was not rendered`);
    assert.notEqual(m.nodeRectRx, "", `${m.type}: couldn't find a node rect, so there is no corner to measure`);
  }
  return new Map(measurements.map((m) => [m.type, m.nodeRectRx]));
}

test("viewer: document diagram nodes compute the same corner radius as the map", async () => {
  const expected = getMapNodeRadius();
  for (const [preset, rx] of getMeasuredRadii(await measureViewerPresets())) {
    assert.equal(
      rx,
      expected,
      `${preset}: the viewer node rect's computed rx is ${rx} — differs from the map declaration ${expected}`,
    );
  }
});

test("export: nodes in the output compute the same corner radius as the map", async () => {
  const expected = getMapNodeRadius();
  for (const [preset, rx] of getMeasuredRadii(await measureExportPresets())) {
    assert.equal(
      rx,
      expected,
      `${preset}: the export node rect's computed rx is ${rx} — differs from the map declaration ${expected}`,
    );
  }
});

// Breakout escape in the fullscreen layout — a leg missed by measuring only the width ladder.
// A preset leaving the body column is itself intended, but the part that leaves to the left of the scroll container's
// origin is unreachable by any scrolling and is lost as is.
function measureFullscreenPresets(): Promise<NodeMeasurement[]> {
  return measurePresetsIn("fullscreen", buildFullscreenHarness, ".doc-fs-body-wrap");
}

test("viewer fullscreen: presets don't leak left of the scroll origin", async () => {
  const measurements = await measureFullscreenPresets();

  assert.equal(measurements.length, SIZE_PRESETS.length);
  for (const m of measurements) {
    assert.ok(m.svgPresent, `${m.type}: <svg> was not rendered`);
    assert.ok(
      m.boxLeft >= m.originLeft - 0.5,
      `${m.type}: left edge ${m.boxLeft}px is left of the scroll origin ${m.originLeft}px — ` +
        "an area scrolling can't reach, so that much is clipped away",
    );
  }
});

test("viewer fullscreen: the three presets render at distinct widths", async () => {
  // With only the assertion above, squashing all three presets to body width would be green — the ladder is required in the same layout too.
  assertPresetLadder(getPresetWidths(await measureFullscreenPresets()), "viewer fullscreen");
});
