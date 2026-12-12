// Unit tests for the client-side cron-node live-badge fold in
// public/src/screens/architecture.jsx (F39): two daemons can bind ONE node id —
// the served node_ids are payload data, never a guaranteed one-to-one map.
// buildLiveDaemonsByNodeId must keep a LIST per node id so no status is dropped.
// Pre-fix, the Map was `set(nid, d)` (last-writer-wins) — one daemon silently
// vanished and the drawer showed a single pill.
//
// Runner: npx tsx --test test/architecture.live-badge.client.unit.test.ts
//
// architecture.jsx is a browser global module (top-level `const { useState } = React`,
// JSX, `window.ScreenArchitecture =` export) with NO import/export — so esbuild emits
// it as a plain script whose top-level `function` declarations land on the vm context
// global. The test evaluates the ACTUAL shipped source in a node:vm sandbox with
// minimal React/window.UI stubs, then exercises the real helpers — not a drift-prone
// copy. No DB / no network is touched (the tested helpers are pure).

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import esbuild from "esbuild";

import { CANONICAL_MAP } from "../src/server/architecture/diagrams-source.js";
import { getRootBlock, getTripletOrFail } from "./lib/css-source.js";
import { contrastRatio, type Rgba } from "./lib/wcag-contrast.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ARCH_SRC = resolve(__dirname, "../public/src/screens/architecture.jsx");
// SoT of the KPI denominator — the pure model index.html:106 loads before architecture.js(:116).
// Loaded in the same order in the sandbox so the window.HealthModel the map actually reads is the real module.
const HEALTH_MODEL_SRC = resolve(__dirname, "../public/src/data/health-model.js");

interface DaemonLiveStatus {
  daemon_name: string;
  status: string;
  // The verdict the server produced after applying thresholds — /api/architecture/live and /api/health/daemons report it under the same name.
  effective_status?: string;
  node_ids: string[];
  last_run_at?: string | null;
  // Raw data the screen doesn't read. That tone doesn't move even when both values are present is what the assertions below target.
  expected_cadence_minutes?: number;
  staleness_minutes?: number;
}
// One line of the expanded region — one run's date and the reasons that run produced.
interface DaemonRunRow {
  runDate: string;
  verdict: string;
  reasons: { message: string; count: number }[];
}
// State bundle of the five health responses the map absorbed — the same shape as health.jsx's fetch state.
interface FetchState {
  status: string;
  data: unknown;
  error: string | null;
}
interface MapHealthStates {
  daemonState: FetchState;
  pgState: FetchState;
  hookState: FetchState;
  hookFailState: FetchState;
}
interface HealthCardDef {
  id: string;
  kind: string;
}
// T11: one line of hook configuration — one event and the matchers attached to it.
interface HookChainRow {
  event: string;
  hookCount: number;
  groups: { matcher: string; hooks: { command: string; type: string | null; timeout: number | null }[] }[];
}
// Body renderers for table row expansion — one per kind. The hook row shows configuration and failure history together (AC-B2-5a).
interface RowDetailRenderers {
  hook: (row: unknown, states: MapHealthStates) => unknown;
}
interface HealthModelGlobal {
  HEALTH_CARD_DEFS: HealthCardDef[];
}

interface ArchHelpers {
  // The map's health fetch table — the set is owned by architecture.jsx's getMapHealthEndpoints.
  getMapHealthEndpoints: (payloadDaemon: string) => string[];
  // T11: pure fold turning the hook-chain response into event → matcher → hook lines.
  getHookChainRows: (state: FetchState | null | undefined) => HookChainRow[] | null;
  buildLiveDaemonsByNodeId: (
    daemons: DaemonLiveStatus[] | null | undefined,
  ) => Map<string, DaemonLiveStatus[]>;
  // Ring tone table — pure fold collapsing /live's daemon verdicts and the health card verdicts into one node id table.
  buildRingToneByNodeId: (
    daemonsByNodeId: Map<string, DaemonLiveStatus[]>,
    partBindings: Record<string, string[]> | null | undefined,
    cardStates: unknown,
  ) => Map<string, string>;
  // T9c: pure fold turning the selected daemon's payload response into date + reason lines.
  getDaemonRunRows: (
    payloadState: FetchState | null | undefined,
    daemonName: string,
  ) => DaemonRunRow[] | null;
  getDefaultViewScaleAR: (
    paneW: number,
    paneH: number,
    graphW: number,
    graphH: number,
  ) => number;
}

// window.UI.daemonStatusTone/Label mirror (ui.jsx DAEMON_STATUS_TONE, A2 SoT).
const DAEMON_STATUS_TONE: Record<string, { tone: string; label: string }> = {
  ok: { tone: "ok", label: "Healthy" },
  partial: { tone: "warn", label: "Warning" },
  error: { tone: "crit", label: "Down" },
  missing: { tone: "info", label: "No data" },
  stale: { tone: "crit", label: "Overdue" },
  quota_exceeded: { tone: "warn", label: "Usage limit" },
};

// Sandbox globals — an empty context with only React/window.UI stubs. What to load is up to the caller:
// health-model.js's absence is one of the facts this file measures, so the load order must not be fixed.
function createArchContext(): Record<string, unknown> {
  // React stub — every hook returns a benign default; the (uninvoked) component
  // bodies touch React, so the stubs never actually drive a render.
  const reactStub = new Proxy(
    {
      // Actually build the elements — 'what was drawn' can only be measured by reading the tree the renderer produced.
      createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        type,
        props: { ...(props || {}), children },
        children,
      }),
      Fragment: "frag",
      useState: () => [undefined, () => {}],
      useEffect: () => {},
      useRef: () => ({ current: null }),
      useMemo: (fn: () => unknown) => fn(),
      useCallback: (fn: unknown) => fn,
    },
    { get: (t: Record<string, unknown>, p: string) => (p in t ? t[p] : () => ({})) },
  );
  const uiStub = {
    // The display sentence is not this test's subject — it only needs to show the value passed through the renderer.
    formatRelativeTime: (v: string) => `rel:${v}`,
    formatKstFull: (v: string) => `kst:${v}`,
    resolveBadge: (tone: string) => ({ label: tone }),
    daemonStatusTone: (s: string) =>
      (DAEMON_STATUS_TONE[s] || { tone: "info" }).tone,
    daemonStatusLabel: (s: string) =>
      (DAEMON_STATUS_TONE[s] || { label: s || "—" }).label,
    // a settled read — the freshness wording has its own tests
    getFreshnessVerdict: (input: { tone: string; label: string }) => ({ tone: input.tone, label: input.label }),
  };
  const ctx: Record<string, unknown> = {
    window: { UI: uiStub },
    React: reactStub,
    document: { documentElement: {} },
    Intl,
    console,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return ctx;
}

// Context without health-model.js loaded — the state with index.html:103's single <script> missing.
// The screen script uses the same already-built source: the only difference between the two contexts must be that absence.
function loadArchWithoutHealthModel(code: string): Record<string, unknown> {
  const ctx = createArchContext();
  vm.runInContext(code, ctx);
  assert.strictEqual(
    (ctx.window as { HealthModel?: unknown }).HealthModel,
    undefined,
    "fixture precondition: the health model must be absent from this context",
  );
  return ctx;
}

// Build once, evaluate in a sandbox — the real top-level helper declarations.
// The returned code is the subject of the AC-12 assertions (compiled output source) — absence assertions look at this text,
// not the sandbox globals (removed abbreviators/purpose maps can come back by declaration alone even when uncalled).
async function loadArch(): Promise<{
  helpers: ArchHelpers;
  code: string;
  rowDetails: RowDetailRenderers;
}> {
  const built = await esbuild.build({
    entryPoints: [ARCH_SRC],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2022",
    // No import/export → top-level fn decls become vm-context-global properties.
    format: "esm",
  });
  const code = built.outputFiles[0].text;

  const ctx = createArchContext();
  // Reproduce index.html's load order as is — model first, screen after.
  // The shipped original, not a copy, must be loaded so the definition lists are shared as real references.
  vm.runInContext(readFileSync(HEALTH_MODEL_SRC, "utf8"), ctx);
  vm.runInContext(code, ctx);

  const h = ctx as unknown as ArchHelpers;
  assert.strictEqual(
    typeof h.buildLiveDaemonsByNodeId,
    "function",
    "buildLiveDaemonsByNodeId must be reachable",
  );
  assert.strictEqual(
    typeof h.buildRingToneByNodeId,
    "function",
    "buildRingToneByNodeId must be reachable (AC-T2 live-verdict instrument)",
  );
  assert.strictEqual(
    typeof h.getDefaultViewScaleAR,
    "function",
    "getDefaultViewScaleAR must be reachable (default-view instrument)",
  );
  assert.strictEqual(
    typeof h.getMapHealthEndpoints,
    "function",
    "getMapHealthEndpoints must be reachable (T7 fetch-table instrument)",
  );
  assert.strictEqual(
    typeof h.getDaemonRunRows,
    "function",
    "getDaemonRunRows must be reachable (T9c date+reason fold instrument)",
  );
  assert.strictEqual(
    typeof h.getHookChainRows,
    "function",
    "getHookChainRows must be reachable (T11 hook-configuration fold instrument)",
  );

  const rowDetails = vm.runInContext("HEALTH_ROW_DETAILS", ctx) as RowDetailRenderers;
  assert.strictEqual(
    typeof rowDetails.hook,
    "function",
    "HEALTH_ROW_DETAILS.hook must be reachable (AC-B2-5e hook row renderer instrument)",
  );

  const healthModel = (ctx.window as { HealthModel?: HealthModelGlobal }).HealthModel;
  assert.ok(
    healthModel && Array.isArray(healthModel.HEALTH_CARD_DEFS),
    "window.HealthModel must carry the card definitions the map's KPI denominator reads",
  );
  return { helpers: h, code, rowDetails };
}

const { helpers: arch, code: archCode, rowDetails } = await loadArch();

// The default is the shape the server produces below threshold — the verdict equals the last status.
// The over-threshold range overrides by specifying `effective_status`.
const daemon = (
  name: string,
  status: string,
  extra: Partial<DaemonLiveStatus> = {},
): DaemonLiveStatus => ({
  daemon_name: name,
  status,
  effective_status: status,
  node_ids: ["cron"],
  last_run_at: null,
  ...extra,
});

// --- buildLiveDaemonsByNodeId: the F39 collision fix (both daemons kept) ---

test("two daemons on one node id are BOTH kept as a list (no last-writer-wins drop)", () => {
  const map = arch.buildLiveDaemonsByNodeId([
    daemon("autoagent", "ok"),
    daemon("wiki", "error"),
  ]);
  const bound = map.get("cron");
  assert.ok(bound, "node 'cron' must have a bound list");
  assert.strictEqual(bound.length, 2, "both daemons must survive the collision");
  // The drawer maps 1:1 over this list → 2 entries == 2 pills rendered.
  // join to a primitive string: the list is a vm-realm array, so a structural
  // deepStrictEqual would trip on the cross-realm Array.prototype mismatch.
  assert.strictEqual(
    bound.map((d) => d.daemon_name).sort().join(","),
    "autoagent,wiki",
  );
});

test("collision keeps both regardless of input order (order-independent)", () => {
  const map = arch.buildLiveDaemonsByNodeId([
    daemon("wiki", "error"),
    daemon("autoagent", "ok"),
  ]);
  assert.strictEqual(map.get("cron")?.length, 2);
});

test("one daemon bound to many node ids appears under each id as a length-1 list", () => {
  const map = arch.buildLiveDaemonsByNodeId([
    daemon("autoagent", "ok", { node_ids: ["autoagent_d", "cron"] }),
  ]);
  assert.strictEqual(map.get("autoagent_d")?.length, 1);
  assert.strictEqual(map.get("cron")?.length, 1);
  assert.strictEqual(map.get("autoagent_d")?.[0].daemon_name, "autoagent");
});

test("empty / null daemon input yields an empty map (no throw)", () => {
  assert.strictEqual(arch.buildLiveDaemonsByNodeId([]).size, 0);
  assert.strictEqual(arch.buildLiveDaemonsByNodeId(null).size, 0);
  assert.strictEqual(arch.buildLiveDaemonsByNodeId(undefined).size, 0);
});

// --- AC-T2: verdicts come only from the server field (screen recomputation removed) ---
//
// The gauge changed (ADR-20): when the live status table was removed its row builder died with it, so
// the same fact is measured on the ring tone table instead of the table — that is now the screen path reading /live's
// daemon verdicts. The narrowed scope is stated: of the facts the table measured only tone remains here; the status sentence (label)
// is drawn directly inside JSX by the node detail panel's pill, so there is no place in this file to measure it.

// daemons store answered (C1: /live tones need it) + no part bindings passed → no part tone lands,
// so the table holds the daemon verdict alone (a part tone would rank-max fold into it).
const NO_CARD_STATES = {
  pgState: { status: "loading", data: null, error: null },
  daemonState: { status: "ready", data: { daemons: [] }, error: null },
  hookState: { status: "loading", data: null, error: null },
  hookFailState: { status: "loading", data: null, error: null },
};

// Fold one daemon into its node id table to produce one ring tone.
function ringToneOf(daemon: DaemonLiveStatus): string | undefined {
  return arch
    .buildRingToneByNodeId(arch.buildLiveDaemonsByNodeId([daemon]), null, NO_CARD_STATES)
    .get("cron");
}

test("an over-threshold verdict comes straight from the server field as the tone", () => {
  assert.strictEqual(ringToneOf(daemon("autoagent", "ok", { effective_status: "stale" })), "crit");
});

test("staleness past the cadence doesn't make the screen raise the verdict", () => {
  // If the removed recomputation came back, the tone would be pushed to warn and this assertion would turn red.
  assert.strictEqual(
    ringToneOf(
      daemon("autoagent", "ok", {
        expected_cadence_minutes: 1440,
        staleness_minutes: 2160,
      }),
    ),
    "ok",
  );
});

test("without a verdict field the state stays unknown rather than being made up", () => {
  // no verdict → info ('No data'), which rings dashed like an unread part — never ok, never blank.
  assert.strictEqual(
    ringToneOf({ daemon_name: "autoagent", status: "ok", node_ids: ["cron"] }),
    "info",
  );
});

// default-view scale — 90% of the contain fit, under the label ceiling

// the default view's share of the contain fit — paired with the screen's overview rule
const DEFAULT_VIEW_SHARE = 0.9;

// largest default-view scale: the 16px label ceiling over the map's 30-unit declared label — owned here, never read from the screen
const LABEL_CEILING_SCALE = 16 / 30;

// pane/graph grid spanning fits far under the ceiling, either side of it, and above the natural-size cap
const FIT_GRID: Array<{ name: string; dims: [number, number, number, number]; containFit: number }> = [
  { name: "a very wide graph (width fit 0.1)", dims: [400, 400, 4000, 200], containFit: 0.1 },
  { name: "a square graph larger than the pane (fit 1/3)", dims: [400, 400, 1200, 1200], containFit: 1 / 3 },
  { name: "a graph whose 90% share lands just under the ceiling (fit 0.55)", dims: [550, 550, 1000, 1000], containFit: 0.55 },
  { name: "a graph slightly larger than the pane (fit 0.8)", dims: [1200, 800, 1500, 1000], containFit: 0.8 },
  { name: "a graph exactly the pane size (fit 1)", dims: [400, 400, 400, 400], containFit: 1 },
  { name: "a small graph capped at natural size (fit 4)", dims: [800, 800, 200, 200], containFit: 4 },
];

describe("the default view scale is 90% of the contain fit, capped at natural size and at the label ceiling", () => {
  for (const row of FIT_GRID) {
    test(row.name, () => {
      const s = arch.getDefaultViewScaleAR(...row.dims);
      const expected = Math.min(DEFAULT_VIEW_SHARE * Math.min(row.containFit, 1), LABEL_CEILING_SCALE);
      assert.ok(Math.abs(s - expected) < 1e-9, `${row.dims.join("x")} -> ${s}, expected ${expected}`);
    });
  }
});

describe("unmeasured dimensions fall back to 90% of natural size", () => {
  const rows: Array<{ name: string; dims: [number, number, number, number] }> = [
    { name: "a zero pane width", dims: [0, 400, 400, 400] },
    { name: "a negative pane height", dims: [400, -1, 400, 400] },
    { name: "a zero graph width", dims: [400, 400, 0, 400] },
    { name: "a NaN pane width", dims: [NaN, 400, 400, 400] },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.strictEqual(arch.getDefaultViewScaleAR(...row.dims), DEFAULT_VIEW_SHARE);
    });
  }
});

// --- T7: the map absorbs the five health responses -------------------------

test("T7 the payload endpoint carries the selected daemon, not a frozen literal", () => {
  const urls = arch.getMapHealthEndpoints("wiki");
  assert.ok(
    urls.some((u) => u.includes("daemon=wiki")),
    "daemon-payload must follow the selected daemon (T9c drills down through it)",
  );
});

// The screen splits this table into two shares when requesting — only the payload goes out again following the drilldown;
// the other four are values the header (strip·KPI) stands on, so they must not go out again when a row expands.
// For that split to hold, exactly one URL may carry the daemon name — that premise is pinned here.
test("T7 exactly one endpoint follows the daemon, which is what lets the other four stay put", () => {
  const urls = arch.getMapHealthEndpoints("wiki");
  // Compare joined, per the file convention — the screen source is evaluated in a separate realm, so its Arrays
  // have a different prototype even with identical contents and deepEqual doesn't match.
  assert.strictEqual(
    urls.filter((u) => u.includes("wiki")).join("\n"),
    "/api/health/daemon-payload?daemon=wiki&limit=10",
    "a second daemon-bearing URL would silently rejoin the strip's responses to the drilldown",
  );
});

// An unencoded `&` in a name creates an extra query field — the server filters with an allowlist, but
// that is the server's defense; this place measures whether the side assembling the URL wrapped its own value.
// Return the assembled source as is: `new URL` encodes characters like spaces by itself while parsing,
// so looking only at the parsed value, an implementation that doesn't wrap also goes green (indistinguishable from one that does).
function getPayloadUrl(daemon: string): string {
  const raw = arch
    .getMapHealthEndpoints(daemon)
    .find((u) => u.startsWith("/api/health/daemon-payload"));
  assert.ok(raw, "the fetch table must carry a daemon-payload URL");
  return raw;
}

test("T7 a daemon name that would otherwise change the query is encoded into it", () => {
  const hostile = "auto&limit=1";
  const url = new URL(getPayloadUrl(hostile), "http://monitor.invalid");

  assert.strictEqual(
    url.searchParams.get("daemon"),
    hostile,
    "the daemon parameter must round-trip to the selected name, not to a truncated prefix",
  );
  assert.deepStrictEqual(
    [...url.searchParams.keys()].sort(),
    ["daemon", "limit"],
    "an unencoded name splits its own `&` into an extra parameter — the query must keep exactly two",
  );
  assert.strictEqual(
    url.searchParams.get("limit"),
    "10",
    "the row limit must survive a name carrying its own limit= text",
  );
});

test("T7 a daemon name carrying a space is encoded before the URL leaves the screen", () => {
  // Measure the source — this is the string passed to fetch, and after parsing the two implementations look the same.
  const raw = getPayloadUrl("daily restart");
  assert.ok(
    !raw.includes(" "),
    `a raw space must never reach the request URL, but it read: ${raw}`,
  );
  assert.strictEqual(
    new URL(raw, "http://monitor.invalid").searchParams.get("daemon"),
    "daily restart",
    "encoding must be reversible — the server still receives the name that was selected",
  );
});

// T7's three KPI clauses measured whether the map delegates the denominator to HEALTH_CARD_DEFS. As that delegation layer (the map's
// KPI proxy function and the model's aggregate fold) folded away together, the denominator became the table's row count, and that fact is
// measured directly on screen by AC-B2-4b (merged-surface e2e). Dead names are guarded separately by the removal ledger.
// The fixtures were used only by those three, so they were removed together.

// --- T11: the hook chain fold and the row renderer that consumes it -------

// Actually call function components and expand their results — measuring the text a renderer produced requires unwinding the tree fully.
function renderToText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderToText).join(" ");

  const el = node as { type?: unknown; props?: { children?: unknown }; children?: unknown };
  if (typeof el.type === "function")
    return renderToText((el.type as (props: unknown) => unknown)(el.props));

  return renderToText(el.children ?? null);
}

// Text of every element subtree in the rendered tree — function components are called and expanded into their results.
// An assertion that only checks inclusion would also pass a renderer that lays matchers flat in one list and commands in another
// (both are somewhere). Measuring 'inside which place' needs the text of each place.
function collectSubtreeTexts(node: unknown): string[] {
  return findElements(node, () => true).map((el) => renderToText(el));
}

// Hook configuration to feed the renderer — two matchers · two hooks. Same shape as the fold cases, but separate values:
// if two shared one fixture, the message couldn't tell which one let the value through.
const HOOK_RENDER_EVENTS = [
  {
    event: "PreToolUse",
    groups: [
      { matcher: "Write|Edit", hooks: [{ command: "render-a.sh", type: "command", timeout: 5 }] },
      { matcher: "Bash", hooks: [{ command: "render-b.sh", type: "command", timeout: null }] },
    ],
  },
];

test("T11 the hook chain fold names every hook under the matcher it fires on", () => {
  const rows = arch.getHookChainRows({
    status: "ready",
    error: null,
    data: {
      events: [
        {
          event: "PreToolUse",
          groups: [
            { matcher: "Write|Edit", hooks: [{ command: "a.sh", type: "command", timeout: 5 }] },
            { matcher: "Bash", hooks: [{ command: "b.sh", type: "command", timeout: null }] },
          ],
        },
        { event: "SubagentStop", groups: [] },
      ],
    },
  });
  assert.ok(rows, "a ready response must fold into rows");
  assert.strictEqual(rows.length, 2, "one row per event, empty events included — a missing event is a fact");
  assert.strictEqual(rows[0].event, "PreToolUse");
  assert.strictEqual(rows[0].hookCount, 2, "the count must span every matcher of the event");
  assert.strictEqual(rows[0].groups.map((g) => g.matcher).join(","), "Write|Edit,Bash");
  assert.strictEqual(rows[1].hookCount, 0, "an event with no hooks reads zero, not absent");

  // AC-B2-5e — measure the same fact again where the renderer moved. Call the hook row's body renderer directly without going through
  // the fold roster: even if the fold is right, if the renderer doesn't call the matcher, the relationship isn't on screen.
  const rendered = rowDetails.hook(null, {
    hookState: { status: "ready", error: null, data: { events: HOOK_RENDER_EVENTS, source_path: "/fixture/settings.json" } },
    hookFailState: { status: "ready", error: null, data: { days: 30, failures: [], last_failure_ts: null } },
  } as unknown as MapHealthStates);
  const text = renderToText(rendered);
  for (const group of HOOK_RENDER_EVENTS[0].groups) {
    assert.ok(text.includes(group.matcher), `the row renderer must name the ${group.matcher} matcher, but it read: ${text}`);
    for (const hook of group.hooks) {
      assert.ok(
        text.includes(hook.command),
        `the row renderer must name ${hook.command}, but it read: ${text}`,
      );
    }
  }

  // Up to here it's only 'both are somewhere' — the fact this test's name names is the relationship.
  // So measure by place: there must be at least one subtree holding its own matcher and its own hooks and not holding
  // others' matchers·hooks. In a renderer listing matchers in one list and commands in another, the only place holding both
  // together is the whole tree, and that place also holds others', so it turns red here.
  const subtrees = collectSubtreeTexts(rendered);
  for (const group of HOOK_RENDER_EVENTS[0].groups) {
    const own = [group.matcher, ...group.hooks.map((h) => h.command)];
    const foreign = HOOK_RENDER_EVENTS[0].groups
      .filter((other) => other.matcher !== group.matcher)
      .flatMap((other) => [other.matcher, ...other.hooks.map((h) => h.command)]);

    assert.ok(
      subtrees.some(
        (subtree) => own.every((s) => subtree.includes(s)) && foreign.every((s) => !subtree.includes(s)),
      ),
      `no place in the tree holds ${group.matcher} together with its own hooks and nothing of the other matcher — the renderer lists them flat, so the fold's grouping does not survive to the screen. It read: ${text}`,
    );
  }
});

test("T11 a response that has not arrived folds to null, never to an empty configuration", () => {
  assert.strictEqual(arch.getHookChainRows({ status: "loading", data: null, error: null }), null);
  assert.strictEqual(arch.getHookChainRows({ status: "error", data: null, error: "boom" }), null);
  assert.strictEqual(arch.getHookChainRows(null), null);
  // When the response arrived with 0 events it's [] — 'unreadable' and 'configuration empty' are different sentences.
  assert.deepStrictEqual(
    [...(arch.getHookChainRows({ status: "ready", data: { events: [] }, error: null }) || [])],
    [],
  );
});

// --- the hook failure log and the pricing advisory beside it ----------------

interface RenderedElement {
  type?: unknown;
  props: Record<string, unknown> & { children?: unknown };
  children?: unknown;
}

// every element the renderer produced that matches — function components are called and walked through
function findElements(
  node: unknown,
  isMatch: (el: RenderedElement) => boolean,
  out: RenderedElement[] = [],
): RenderedElement[] {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, isMatch, out);
    return out;
  }
  const el = node as RenderedElement;
  if (typeof el.type === "function")
    return findElements((el.type as (props: unknown) => unknown)(el.props), isMatch, out);
  if (isMatch(el)) out.push(el);
  return findElements(el.children ?? null, isMatch, out);
}

const hasAttr = (name: string) => (el: RenderedElement) => el.props?.[name] !== undefined;

const READY_HOOK_CHAIN: FetchState = { status: "ready", error: null, data: { events: [], source_path: "/fixture/settings.json" } };

function getHookFailure(id: number, payloadRef: string | null, errorKind = "connection_refused") {
  return {
    id,
    failure_ts: `2026-11-13T0${id}:00:00.000Z`,
    hook_name: "cost-tracker",
    target_table: "core.cost_events",
    error_kind: errorKind,
    payload_ref: payloadRef,
    retry_attempted: false,
  };
}

function renderHookDetail(hookFailData: unknown, unpricedModelState?: FetchState): unknown {
  return rowDetails.hook(null, {
    hookState: READY_HOOK_CHAIN,
    hookFailState: { status: "ready", error: null, data: hookFailData },
    unpricedModelState: unpricedModelState ?? { status: "loading", error: null, data: null },
  } as unknown as MapHealthStates);
}

test("each failure row names the reason its own failure recorded, as escaped text", () => {
  const hostile = "<img src=x onerror=alert(1)>";
  const failures = [
    getHookFailure(1, "session:3f2a"),
    getHookFailure(2, "unknown_model:claude-haiku-5-5", "unknown"),
    getHookFailure(3, hostile),
  ];
  const rendered = renderHookDetail({
    days: 30,
    failures: [...failures, getHookFailure(4, null)],
    error_kind_breakdown: [],
    last_failure_ts: failures[0].failure_ts,
  });

  const rows = findElements(rendered, hasAttr("data-hook-fail-row"));
  assert.strictEqual(rows.length, failures.length + 1, "one row per failure");
  const rowTexts = rows.map((el) => renderToText(el));
  failures.forEach((failure, i) => {
    const reason = failure.payload_ref as string;
    assert.ok(rowTexts[i].includes(reason), `row ${i} must name its reason ${reason}, but it read: ${rowTexts[i]}`);
    for (const other of failures.filter((f) => f !== failure))
      assert.ok(!rowTexts[i].includes(other.payload_ref as string), `row ${i} names another failure's reason: ${rowTexts[i]}`);
  });
  // an absent payload_ref draws no reason cell — never an empty or invented reason
  assert.deepStrictEqual(
    rows.map((row) => findElements(row, hasAttr("data-hook-fail-reason")).length),
    [1, 1, 1, 0],
  );
  // a recorded reason is server text — it must reach the screen as a text child, never through a raw-HTML prop
  assert.deepStrictEqual(findElements(rendered, hasAttr("dangerouslySetInnerHTML")).length, 0);
});

// heading total = the uncapped breakdown sum; the capped list length only names what is shown
const HEADING_ROWS = [
  {
    name: "a capped list states the window total and how many it shows",
    listed: 2,
    breakdown: [
      { error_kind: "unknown", hook_name: "cost-tracker", target_table: "core.cost_events", count: 48 },
      { error_kind: "timeout", hook_name: "track-outcome", target_table: "core.outcomes", count: 2 },
    ],
    expected: { total: "50 failures", showing: "showing newest 2" },
  },
  {
    name: "an uncapped list states the total and makes no showing claim",
    listed: 2,
    breakdown: [{ error_kind: "timeout", hook_name: "cost-tracker", target_table: "core.cost_events", count: 2 }],
    expected: { total: "2 failures", showing: null },
  },
  {
    name: "a response without a breakdown falls back to the list it carries",
    listed: 1,
    breakdown: undefined,
    expected: { total: "1 failure", showing: null },
  },
] as const;

describe("the failure heading counts the whole window, not the capped list", () => {
  for (const row of HEADING_ROWS) {
    test(row.name, () => {
      const failures = Array.from({ length: row.listed }, (_, i) => getHookFailure(i + 1, `session:${i}`));
      const rendered = renderHookDetail({ days: 30, failures, error_kind_breakdown: row.breakdown, last_failure_ts: failures[0].failure_ts });
      const heads = findElements(rendered, hasAttr("data-hook-fail-total"));
      assert.strictEqual(heads.length, 1, "exactly one heading count");
      const text = renderToText(heads[0]).replace(/\s+/g, " ");
      assert.ok(text.includes(`${row.expected.total} in the last`), `heading must read ${row.expected.total}, but it read: ${text}`);
      const fullText = renderToText(rendered).replace(/\s+/g, " ");
      if (row.expected.showing === null) assert.ok(!fullText.includes("showing newest"), `no cap claim expected: ${fullText}`);
      else assert.ok(fullText.includes(row.expected.showing), `cap note ${row.expected.showing} missing: ${fullText}`);
    });
  }
});

const UNPRICED_READY = (models: unknown[], extra: Record<string, unknown> = {}): FetchState => ({
  status: "ready",
  error: null,
  data: { days: 30, limit: 50, roster_available: true, models, model_count: models.length, timezone: "UTC", ...extra },
});

const ADVISORY_ROWS = [
  {
    name: "models with no pricing row are each named with their event count",
    state: UNPRICED_READY([
      { model: "claude-haiku-5-5", event_count: 116, last_seen_at: "2026-11-13T07:00:00.000Z" },
      { model: "claude-fable-5-3", event_count: 1, last_seen_at: "2026-11-12T07:00:00.000Z" },
    ]),
    includes: ["claude-haiku-5-5", "116", "claude-fable-5-3"],
  },
  {
    name: "an unreadable pricing table is reported as such and lists no model",
    state: UNPRICED_READY([], { roster_available: false }),
    includes: ["pricing table"],
  },
  {
    name: "a listed model is counted in the advisory head even when the served count says none",
    state: UNPRICED_READY([{ model: "claude-haiku-5-5", event_count: 2, last_seen_at: "2026-11-13T07:00:00.000Z" }], { model_count: 0 }),
    includes: ["Pricing advisory", "claude-haiku-5-5"],
  },
  {
    name: "a window where every model has a row says so",
    state: UNPRICED_READY([]),
    includes: ["has a pricing row"],
  },
  {
    name: "a failed read names the failure",
    state: { status: "error", error: "HTTP 503", data: null },
    includes: ["Couldn't read the pricing advisory", "HTTP 503"],
  },
] as const;

describe("the pricing advisory stands on its own line and never counts as a failure", () => {
  const breakdown = [{ error_kind: "timeout", hook_name: "cost-tracker", target_table: "core.cost_events", count: 3 }];
  const failures = [getHookFailure(1, "session:a")];

  for (const row of ADVISORY_ROWS) {
    test(row.name, () => {
      const rendered = renderHookDetail({ days: 30, failures, error_kind_breakdown: breakdown, last_failure_ts: null }, row.state);
      const lines = findElements(rendered, hasAttr("data-pricing-advisory"));
      assert.strictEqual(lines.length, 1, "the advisory is one line of its own");
      const text = renderToText(lines[0]);
      for (const fragment of row.includes) assert.ok(text.includes(fragment), `advisory must include ${fragment}, but it read: ${text}`);

      // outside the failure log: not inside any failure row, and the heading total is the breakdown's alone
      for (const failRow of findElements(rendered, hasAttr("data-hook-fail-row")))
        assert.strictEqual(findElements(failRow, hasAttr("data-pricing-advisory")).length, 0);
      const head = renderToText(findElements(rendered, hasAttr("data-hook-fail-total"))[0]).replace(/\s+/g, " ");
      assert.ok(head.includes("3 failures"), `the advisory must not move the failure total: ${head}`);
      // never the failure tone
      const tones = findElements(lines[0], (el) => el.props?.status !== undefined).map((dot) => dot.props.status);
      assert.ok(!tones.includes("crit"), `the advisory must never carry the failure tone: ${tones.join(",")}`);
    });
  }
});

test("the advisory endpoint is on the polled health table, outside the daemon drill-down", () => {
  const urls = arch.getMapHealthEndpoints("wiki");
  const advisory = urls.filter((u) => u.startsWith("/api/health/unpriced-models"));
  assert.strictEqual(advisory.length, 1, `the map must request the advisory once per poll, but the table read: ${urls.join(", ")}`);
  assert.ok(!advisory[0].includes("wiki"), "the advisory must not follow the drill-down daemon");
  assert.strictEqual(new URL(advisory[0], "http://monitor.invalid").searchParams.get("days"), "30",
    "the advisory must read the same 30-day window as the failure log beside it");
});

// T8's DOM-id clause disappeared with that id — the panel has nothing to collapse, so there's no need for aria-controls to point at a region,
// and the detail stands 'inside' its part entry, so its place is already decided. That containment is
// measured by merged-surface e2e's AC-T8 detail clause (the region is inside its part and carries its daemon by name).

// --- T9c: the date + reason fold -------------------------------------------

const RUN_FAIL_DATE = "2026-08-22";
const RUN_OK_DATE = "2026-08-19";
const RUN_QUOTA_MESSAGE = "haiku classify failed: quota exceeded";
const RUN_DOCTOR_MESSAGE = "doctor verdict: fail (rc=1)";

function getPayloadState(daemon: string): FetchState {
  return {
    status: "ready",
    data: {
      daemon,
      entries: [
        {
          run_date: RUN_FAIL_DATE,
          daemon_name: daemon,
          payload: {},
          payload_size_bytes: 512,
          summary: {
            verdict: "fail",
            error_signatures: [
              { message: RUN_QUOTA_MESSAGE, count: 4 },
              { message: RUN_DOCTOR_MESSAGE, count: 1 },
            ],
          },
        },
        {
          run_date: RUN_OK_DATE,
          daemon_name: daemon,
          payload: {},
          payload_size_bytes: 256,
          summary: { verdict: "ok", error_signatures: [] },
        },
      ],
    },
    error: null,
  };
}

test("T9c the fold carries each run's date and every signature behind it", () => {
  const rows = arch.getDaemonRunRows(getPayloadState("autoagent"), "autoagent");
  assert.ok(rows, "a ready response for the named daemon must fold into rows");
  assert.deepStrictEqual(
    rows.map((r) => r.runDate),
    [RUN_FAIL_DATE, RUN_OK_DATE],
    "run dates must come through in response order",
  );
  assert.deepStrictEqual(
    rows[0].reasons.map((r) => `${r.message}#${r.count}`),
    [`${RUN_QUOTA_MESSAGE}#4`, `${RUN_DOCTOR_MESSAGE}#1`],
    "both signatures must survive with their counts — a first-only fold hides the doctor verdict",
  );
  assert.strictEqual(rows[0].verdict, "fail");
  assert.deepStrictEqual(rows[1].reasons, [], "a clean run must fold to zero reasons, not to null");
});

// Falsifying case while a drilldown refetch is in flight — a fold that doesn't check the response's daemon
// would draw another job's failures under this row, so it turns red here.
test("T9c a response that names a different daemon folds to null, not to that daemon's failures", () => {
  assert.strictEqual(
    arch.getDaemonRunRows(getPayloadState("autoagent"), "wiki"),
    null,
    "the fold must refuse a response belonging to another daemon",
  );
});

test("T9c a response still in flight folds to null and an empty roster folds to an empty list", () => {
  assert.strictEqual(
    arch.getDaemonRunRows({ status: "loading", data: null, error: null }, "autoagent"),
    null,
    "loading is not 'no runs' — the two must stay distinguishable in the region",
  );
  assert.strictEqual(
    arch.getDaemonRunRows({ status: "error", data: null, error: "boom" }, "autoagent"),
    null,
  );
  const empty = arch.getDaemonRunRows(
    { status: "ready", data: { daemon: "autoagent", entries: [] }, error: null },
    "autoagent",
  );
  assert.deepStrictEqual(empty, [], "a ready response with no entries must fold to an empty list");
});

// --- AC-B2-6a: the surface naming 'unreadable' must not sit under the parts-roster guard -----------
// The parts roster comes from window.HealthModel — a <script> index.html:103 loads separately from architecture.js, so
// missing just that one tag empties the parts list entirely. If the alert sat under that guard,
// a screen where all five stores fail to read would look the same as 'nothing wrong'.
//
// With the table gone the alert moved up to the screen (ScreenArchitecture), so there's no longer a place to call and draw a component
// — instead the two pure functions that raise that alert are measured directly in the same context: without the roster
// the parts list is empty, but the store reasons still name names. Where the drawn alert sits (the page, not
// the panel) is measured by merged-surface e2e's AC-B2-6b.

// The five health responses the screen absorbed — cut only PG and let the rest answer.
// Cutting four together would only show that an alert appeared, not 'who was cut'.
function healthStoreStates(overrides: Record<string, unknown> = {}) {
  return {
    daemonState: { status: "ready", data: { daemons: [] }, error: null },
    pgState: { status: "error", data: null, error: "ECONNREFUSED" },
    hookState: { status: "ready", data: { events: [] }, error: null },
    hookFailState: {
      status: "ready",
      data: { count_24h: 0, unretried_count_24h: 0 },
      error: null,
    },
    payloadState: { status: "ready", data: null, error: null },
    ...overrides,
  };
}

function callInCtx<T>(ctx: Record<string, unknown>, name: string, ...args: unknown[]): T {
  const fn = vm.runInContext(name, ctx) as (...a: unknown[]) => T;
  return fn(...args);
}

test("AC-B2-6a a store that failed is still named when the health model never loaded", () => {
  const ctx = loadArchWithoutHealthModel(archCode);
  const states = healthStoreStates();

  // Without the roster the parts list must be empty — without this clause, it can't be told whether the reason list below came
  // from 'the roster being alive'.
  // Arrays produced by the vm context don't have this realm's prototype — spread them for comparison like the file's other clauses
  // (without spreading, deepStrictEqual splits on the prototype even when values match).
  assert.deepStrictEqual(
    [...callInCtx<unknown[]>(ctx, "getHealthPartRows", states, undefined)],
    [],
    "without the model no part can stand — the store reasons are then the only thing that can speak",
  );

  const reasons = callInCtx<string[]>(ctx, "getHealthStoreErrorsAR", states);
  assert.strictEqual(
    reasons.length,
    1,
    `exactly the cut store must be named — read: ${JSON.stringify(reasons)}`,
  );
  assert.ok(
    reasons[0].includes("PostgreSQL"),
    `the reason must still name the store that failed — read: "${reasons[0]}"`,
  );
});

// The header's scope (39731 S2) — the drilldown response is a fact after opening one node, so it doesn't stand in the lane.
// If it did, the whole map would drop to 'health unreadable' just because one row was expanded.
test("39731-S2 the drill-down store's failure is not a headline health fact", () => {
  const ctx = loadArchWithoutHealthModel(archCode);
  const reasons = callInCtx<string[]>(
    ctx,
    "getHealthStoreErrorsAR",
    healthStoreStates({
      pgState: { status: "ready", data: { status: "ok" }, error: null },
      payloadState: { status: "error", data: null, error: "ECONNREFUSED" },
    }),
  );

  assert.deepStrictEqual(
    [...reasons],
    [],
    `the drill-down response is not a headline payload — read: ${JSON.stringify(reasons)}`,
  );

  // Control — cutting one header makes the same call name it. Without it, the empty read above could be
  // the product of 'a function that stays quiet whatever is cut'.
  const named = callInCtx<string[]>(ctx, "getHealthStoreErrorsAR", healthStoreStates());
  assert.deepStrictEqual([...named], ["PostgreSQL"], "a headline store that failed must still be named");
});

test("AC-B2-6a no model and no failure names nothing — the alert is not a permanent fixture", () => {
  const ctx = loadArchWithoutHealthModel(archCode);
  const quiet = callInCtx<string[]>(
    ctx,
    "getHealthStoreErrorsAR",
    healthStoreStates({ pgState: { status: "ready", data: { status: "ok" }, error: null } }),
  );

  assert.deepStrictEqual(
    [...quiet],
    [],
    "every headline store answered, so a reason here would call four live stores dead",
  );
});

// --- M1 (39731 S3·S4·S5): clauses for the three pure functions that changed behaviour --------------------
// The header sentence · lane ordering · the dashed-ring population are the screen's only harness health facts,
// yet none had a clause. All three are pure functions that don't read window/React, so they're measured directly in the context above.
const archCtx = arch as unknown as Record<string, unknown>;
// Reading values — callInCtx only calls. Tables (ALARM_TONE_RANK etc.) aren't functions.
const readInCtx = <T,>(name: string): T => vm.runInContext(name, archCtx) as T;

// --- Lane: severity ordering and the live-overlay row (the only replacement surface for the removed strip) ---------
const alarmRows = (over: Record<string, unknown> = {}) =>
  callInCtx<{ key: string; tone: string; note: string }[]>(archCtx, "getAlarmRows", {
    offWriters: [],
    healthStoreErrors: [],
    liveState: { status: "ready", data: null, error: null },
    governance: { absent: [], sourceMissing: false },
    ...over,
  });

test("M1 the lane stands the worse fact first whatever order it was assembled in", () => {
  // governance (warn) is assembled first, and dual-write·health-store·live-overlay (crit) come after.
  const rows = alarmRows({
    offWriters: [{ writer_name: "track-outcome" }],
    healthStoreErrors: ["PostgreSQL"],
    liveState: { status: "error", data: null, error: "ECONNREFUSED" },
    governance: { absent: ["scoped/scope-dev.md"], sourceMissing: false },
  });

  const tones = rows.map((r) => r.tone);
  assert.deepStrictEqual(
    [...tones].sort((a, b) => tones.indexOf(a) - tones.indexOf(b)),
    [...tones],
    "sort must be stable",
  );
  assert.ok(
    tones.lastIndexOf("crit") < tones.indexOf("warn"),
    `every crit must precede every warn — read: ${JSON.stringify(tones)}`,
  );
  assert.deepStrictEqual(
    [...rows.map((r) => r.key)],
    ["dual-write", "health-store", "live-overlay", "governance"],
    "same-tone rows keep assembly order",
  );
});

test("M1 a live-overlay failure is named in the lane and names its own reason", () => {
  const quiet = alarmRows();
  assert.deepStrictEqual([...quiet.map((r) => r.key)], [], "a healthy load must raise nothing");

  const failed = alarmRows({ liveState: { status: "error", data: null, error: "ECONNREFUSED" } });
  assert.deepStrictEqual([...failed.map((r) => r.key)], ["live-overlay"], "the failure must stand alone as a row");
  assert.strictEqual(failed[0].tone, "crit");
  const detail = (failed[0] as { detail?: string }).detail ?? "";
  assert.ok(detail.includes("ECONNREFUSED"), `the row must carry the endpoint's own reason behind Details — read: "${detail}"`);
  assert.ok(!failed[0].note.includes("ECONNREFUSED"), `the visible note must be a plain next step, not the raw reason — read: "${failed[0].note}"`);

  // A failure without a reason must not pass silently either — with the strip gone this row is the only surface.
  const bare = alarmRows({ liveState: { status: "error", data: null, error: null } });
  assert.ok(bare[0].note.length > 0, "a reasonless failure still needs a sentence");
});

test("every tone the lane can paint has a rank, so no row sorts to nowhere", () => {
  const ranks = readInCtx<Record<string, number>>("ALARM_TONE_RANK");
  const everyTrigger = { offWriters: [{ writer_name: "track-outcome" }], healthStoreErrors: ["PostgreSQL"], liveState: { status: "error", data: null, error: "x" } };
  const tones = [
    ...alarmRows({ ...everyTrigger, governance: { absent: ["scoped/scope-dev.md"], sourceMissing: false } }),
    ...alarmRows({ governance: { absent: [], sourceMissing: true } }),
  ].map((r) => r.tone);

  assert.ok(tones.length >= 5, "precondition: every lane trigger raises its row");
  for (const tone of new Set(tones))
    assert.ok(
      Number.isFinite(ranks[tone]),
      `tone "${tone}" can be painted but has no rank — it would sort as NaN`,
    );
});

// --- The dashed-ring population: nodes of parts that got no verdict ---------------------------------
test("M1 cutting a store can only add unverified nodes, never remove one", () => {
  const defs = (arch as unknown as { window: { HealthModel: { HEALTH_CARD_DEFS: { id: string }[] } } })
    .window.HealthModel.HEALTH_CARD_DEFS;
  const bindings = Object.fromEntries(defs.map((d) => [d.id, [`n-${d.id}`]]));

  const allAnswered = [
    ...callInCtx<Set<string>>(archCtx, "buildUnverifiedNodeIds", bindings, healthStoreStates({
      pgState: { status: "ready", data: { status: "ok" }, error: null },
    })),
  ];
  const pgCut = [...callInCtx<Set<string>>(archCtx, "buildUnverifiedNodeIds", bindings, healthStoreStates())];

  for (const id of allAnswered)
    assert.ok(pgCut.includes(id), `cutting a store must not clear "${id}"`);
  assert.ok(
    pgCut.length > allAnswered.length,
    `a store that did not answer must mark its parts unverified — read ${pgCut.length} vs ${allAnswered.length}`,
  );

  const unbound = [...callInCtx<Set<string>>(archCtx, "buildUnverifiedNodeIds", { "no-such-card": ["ghost"] }, healthStoreStates())];
  assert.ok(!unbound.includes("ghost"), "a node bound to no card def must never be ringed");
});

// --- 39731 V1–V4: unverified ring · drawer connections · dashed vocabulary -----------
const RING_BY_TONE = { ok: "ring-ok", warn: "ring-warn", crit: "ring-crit" };

test("V1 an unjudged part never paints as ok, while warn and crit always show", () => {
  for (const tone of [undefined, "ok", "info", "warn", "crit"])
    for (const isUnverified of [false, true]) {
      const cls = callInCtx<string | null>(archCtx, "getRingClassAR", tone, RING_BY_TONE, isUnverified, "unverified");
      const label = `tone=${tone} unverified=${isUnverified} → ${cls}`;

      if (tone === "warn" || tone === "crit") assert.strictEqual(cls, RING_BY_TONE[tone], label);
      else if (isUnverified || tone === "info") assert.strictEqual(cls, "unverified", label);
      else assert.strictEqual(cls, tone ? RING_BY_TONE[tone as "ok"] : null, label);
    }
});

test("V1 bindings that have not arrived report unknown, not an empty unverified set", () => {
  for (const bindings of [undefined, null])
    assert.strictEqual(
      callInCtx<Set<string> | null>(archCtx, "buildUnverifiedNodeIds", bindings, healthStoreStates()),
      null,
      "an empty set would read every node as judged while /live is loading or failed",
    );
});

test("M1 a 'No data' part keeps its tone on the node, and it outranks an ok daemon there", () => {
  const defs = (arch as unknown as { window: { HealthModel: { HEALTH_CARD_DEFS: { id: string; kind: string }[] } } })
    .window.HealthModel.HEALTH_CARD_DEFS;
  const daemonDef = defs.find((d) => d.kind === "daemon");
  assert.ok(daemonDef, "fixture precondition: the health model must carry a daemon part");

  // daemons: [] → the daemon part is ready but reads 'No data' (info).
  const okDaemon = arch.buildLiveDaemonsByNodeId([
    { daemon_name: "autoagent", status: "ok", effective_status: "ok", node_ids: ["shared"] },
  ]);
  const tones = arch.buildRingToneByNodeId(okDaemon, { [daemonDef.id]: ["shared"] }, healthStoreStates());

  assert.strictEqual(tones.get("shared"), "info", "an ok daemon must not cover a part that has no data");
});

test("a daemon part carries the cadence /live serves for its daemon, and no other part carries one", () => {
  const defs = (arch as unknown as { window: { HealthModel: { HEALTH_CARD_DEFS: { id: string; kind: string; daemonName?: string }[] } } })
    .window.HealthModel.HEALTH_CARD_DEFS;
  const daemonDefs = defs.filter((d) => d.kind === "daemon");
  assert.ok(daemonDefs.length > 0, "fixture precondition: the health model must carry a daemon part");

  const liveDaemons = daemonDefs.map((d, index) => ({ daemon_name: d.daemonName, expected_cadence_minutes: 15 * (index + 1) }));
  const rows = [...callInCtx<{ id: string; cadenceMinutes: number | null }[]>(archCtx, "getHealthPartRows", healthStoreStates(), undefined, liveDaemons)];

  assert.strictEqual(rows.length, defs.length, "one row per card def");
  for (const row of rows) {
    const index = daemonDefs.findIndex((d) => d.id === row.id);
    assert.strictEqual(row.cadenceMinutes, index === -1 ? null : 15 * (index + 1), `cadence of part "${row.id}"`);
  }
});

test("M3 a health model that never loaded leaves every bound node unverified", () => {
  const ctx = loadArchWithoutHealthModel(archCode);
  const ids = callInCtx<Set<string>>(ctx, "buildUnverifiedNodeIds", { a: ["n1"], b: ["n2", "n3"] }, healthStoreStates());

  assert.deepStrictEqual([...ids].sort(), ["n1", "n2", "n3"]);
});

test("V2 a zone member's connections include the arrows drawn onto its zone", () => {
  const source = ["flowchart LR", "subgraph pipeline", "  hook_a[Hook A]", "  hook_b[Hook B]", "end", "pipeline --> store[Store]"].join("\n");
  const plan = callInCtx<{ zoneIdByMemberId: Map<string, string> }>(archCtx, "buildZoneRingPlanAR", source, {});
  const flows = [{ from: "sys.pipeline", to: "sys.store" }, { from: "sys.store", to: "sys.pipeline" }];

  for (const member of ["hook_a", "hook_b"]) {
    const ends = callInCtx<Set<string>>(archCtx, "getFlowEndpointIdsAR", `sys.${member}`, plan.zoneIdByMemberId);
    assert.strictEqual(flows.filter((f) => ends.has(f.from)).length, 1, `${member} outbound`);
    assert.strictEqual(flows.filter((f) => ends.has(f.to)).length, 1, `${member} inbound`);
  }

  const outside = callInCtx<Set<string>>(archCtx, "getFlowEndpointIdsAR", "sys.store", plan.zoneIdByMemberId);
  assert.deepStrictEqual([...outside], ["sys.store"], "a node outside every zone keeps only its own id");
});

test("V4 dashed strokes on the map mean unverified and nothing else", () => {
  const cssLines = readFileSync(ARCH_SRC, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"));

  const dashed = cssLines.filter((line) => /stroke-dasharray:\s*(?!none)[\d]/.test(line));
  assert.ok(dashed.length > 0, "the unverified ring must stay dashed");
  for (const line of dashed) assert.ok(line.includes("unverified"), `dashed stroke outside the unverified ring: ${line.trim()}`);

  assert.ok(
    cssLines.some((line) => line.includes(".node.security > ") && line.includes("stroke-dasharray: none")),
    "the security classDef's dashed stroke must be overridden",
  );
});

// --- 39731 conformance: C1–C4 ------------------------------------------------------------
test("C1 a daemons store that has not answered leaves no verdict ring from the live daemon statuses", () => {
  const critDaemon = arch.buildLiveDaemonsByNodeId([
    { daemon_name: "autoagent", status: "error", effective_status: "error", node_ids: ["cron"] },
  ]);

  for (const status of ["error", "loading", "ready"]) {
    const daemonState = { status, data: status === "ready" ? { daemons: [] } : null, error: status === "error" ? "HTTP 500" : null };
    const tones = callInCtx<Map<string, string>>(
      archCtx, "buildRingToneByNodeId", critDaemon, {}, healthStoreStates({ daemonState }),
    );

    assert.strictEqual(tones.has("cron"), status === "ready", `daemons store ${status} → cron ring tone ${tones.get("cron")}`);
  }
});

test("the per-node attention counts add up to the System parts head's count", () => {
  const rows = [
    { tone: "crit", nodeIds: ["cron"] },
    { tone: "crit", nodeIds: ["cron"] },
    { tone: "warn", nodeIds: ["autoagent_d"] },
    { tone: "ok", nodeIds: ["wiki_d"] },
    { tone: "info", nodeIds: ["pg_db"] },
    { tone: null, nodeIds: ["hook_pipeline"] },
  ];
  const counts = callInCtx<Map<string, number>>(archCtx, "buildAttentionCountByNodeIdAR", rows);
  const status = callInCtx<{ text: string }>(archCtx, "getPartHealthStatusAR", rows, { at: null, regions: [] });
  const headCount = [...status.text.matchAll(/\d+/g)].reduce((sum, m) => sum + Number(m[0]), 0);

  assert.strictEqual([...counts.values()].reduce((a, b) => a + b, 0), headCount, status.text);
  assert.strictEqual(counts.get("cron"), 2);
});

test("C2 a node carrying more than one attention part says how many on its glyph", () => {
  for (const tone of ["warn", "crit"]) {
    const single = callInCtx<string>(archCtx, "getCornerGlyphTextAR", tone, 1);
    const double = callInCtx<string>(archCtx, "getCornerGlyphTextAR", tone, 2);

    assert.ok(single && !/\d/.test(single), `one part → bare mark, read ${single}`);
    assert.ok(double.startsWith(single) && double.includes("2"), `two parts → mark plus count, read ${double}`);
  }
  assert.strictEqual(callInCtx(archCtx, "getCornerGlyphTextAR", "ok", 3), "", "no attention tone → no glyph");
});

test("C3 regression pin — the as-of stamp advances only on a successful headline read", () => {
  const src = readFileSync(ARCH_SRC, "utf8");
  const fetchBlock = /urls\.forEach\(\(url, i\) => \{[\s\S]*?\n\t\t\}\);/.exec(src)?.[0] || "";

  assert.ok(fetchBlock.includes("setHealthAsOf"), "fixture precondition: the headline fetch loop sets the stamp");
  assert.doesNotMatch(fetchBlock, /\.finally\([\s\S]*setHealthAsOf/, "a failed read must not advance the stamp");
});

test("C4 an unjudged part and a 'No data' part never share a drawer label", () => {
  const unjudged = callInCtx<string>(archCtx, "getPartStatusTextAR", { tone: null, statusLabel: null });
  const noData = callInCtx<string>(archCtx, "getPartStatusTextAR", { tone: "info", statusLabel: "No data" });

  assert.strictEqual(unjudged, "Not loaded");
  assert.notStrictEqual(unjudged, noData);
  assert.notStrictEqual(unjudged, "—");
});

// ring key, node accessible names, focus ring, security hue

interface LegendItem {
  key: string;
  kind: string;
  mark?: string;
  token?: string;
  label: string;
  text: string;
}

test("the legend names every mark the canvas can draw", () => {
  const items = callInCtx<LegendItem[]>(archCtx, "getMapLegendItemsAR");

  for (const tone of ["warn", "crit"]) {
    const mark = callInCtx<string>(archCtx, "getCornerGlyphTextAR", tone, 1);
    const word = callInCtx<string>(archCtx, "getNodeAccessibleNameAR", "", tone, false).replace(/^,\s*/, "");
    assert.ok(
      items.some((item) => item.mark === mark && item.label === word),
      `legend must pair ${mark} with "${word}" — read: ${JSON.stringify(items)}`,
    );
  }
  assert.ok(
    items.some((item) => item.kind === "dashed" && item.label === "not verified"),
    `legend must explain the dashed ring — read: ${JSON.stringify(items)}`,
  );
});

// the legend line says what a mark means — the swatch already shows the mark, so no line names a ring or a border
test("each legend line names the meaning in the words the canvas speaks, never the mark", () => {
  const items = callInCtx<LegendItem[]>(archCtx, "getMapLegendItemsAR");

  for (const item of items) {
    assert.doesNotMatch(item.text, /\b(ring|border)\b/i, `"${item.text}" names the mark`);
    assert.match(item.text, /^[A-Z]/, `"${item.text}" is not sentence case`);
    if (item.label) assert.strictEqual(item.text.toLowerCase(), item.label.toLowerCase(), `${item.key} reads other words than its node name`);
  }
});

const ROOT_TOKENS = getRootBlock(readFileSync(resolve(__dirname, "../public/styles/tokens.css"), "utf8"));

// opaque colour → "rrggbb", the form the drawn map's classDef strokes carry
function getHex(c: Rgba): string {
  return [c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, "0")).join("");
}

test("every coloured node border the drawn map assigns has a legend swatch whose token is that border's colour", () => {
  const source = CANONICAL_MAP.mermaid_drawn;
  const assigned = new Set([...source.matchAll(/^\s*class\s+\S+\s+(\w+)\s*$/gm)].map((m) => m[1]));
  const strokeByClass = new Map(
    [...source.matchAll(/^\s*classDef\s+(\w+)\s+.*?stroke:#([0-9a-fA-F]{6})/gm)].map((m) => [m[1], m[2].toLowerCase()]),
  );
  // the 'external' class draws the neutral line colour — it marks no role, so it takes no swatch
  const coloured = [...assigned].filter((name) => name !== "external");
  const swatches = callInCtx<LegendItem[]>(archCtx, "getMapLegendItemsAR").filter((item) => item.kind === "border");

  assert.ok(coloured.length > 0, "fixture precondition: the drawn map assigns a coloured border");
  for (const name of coloured) {
    const swatch = swatches.find((item) => item.key === name);
    assert.ok(swatch?.token, `class '${name}' has no legend swatch token — read: ${JSON.stringify(swatches)}`);
    const drawnHex = getHex(getTripletOrFail(ROOT_TOKENS, swatch.token));
    assert.strictEqual(drawnHex, strokeByClass.get(name), `class '${name}' draws a hue other than its swatch token ${swatch.token}`);
  }
  assert.strictEqual(swatches.length, coloured.length, "one swatch per coloured border, none for a colour the map never draws");
});

test("the drawn node border rule paints each role class with its own legend swatch token", () => {
  const swatches = callInCtx<LegendItem[]>(archCtx, "getMapLegendItemsAR").filter((item) => item.kind === "border");
  const rules = callInCtx<string>(archCtx, "getMapBorderRulesAR");

  for (const swatch of swatches) {
    const rule = rules.split("} ").find((line) => line.includes(`.node.${swatch.key} >`));
    assert.ok(rule, `no node border rule for class '${swatch.key}' — read: ${rules}`);
    assert.match(rule, new RegExp(`stroke: rgb\\(var\\(${swatch.token}\\)\\)`), `class '${swatch.key}' rule paints another colour`);
  }
});

describe("every role border swatch clears 3:1 on the page ground", () => {
  const swatches = callInCtx<LegendItem[]>(archCtx, "getMapLegendItemsAR").filter((item) => item.kind === "border");
  for (const swatch of swatches)
    test(swatch.label, () => {
      const ratio = contrastRatio(getTripletOrFail(ROOT_TOKENS, swatch.token!), getTripletOrFail(ROOT_TOKENS, "--surface"));
      assert.ok(ratio >= 3, `${swatch.label}: ${ratio.toFixed(2)} on --surface`);
    });
});

test("a group title is dropped only where its single member's label already says it", () => {
  const rows = [
    { name: "a lone member that repeats the title", source: 'subgraph a["Specialist agents"]\n  n1["Specialist agents <br/>(23)"]\nend', dropped: true },
    { name: "a lone member with its own wording", source: 'subgraph a["Orchestrator"]\n  n1["Plans the work"]\nend', dropped: false },
    { name: "a group holding two members", source: 'subgraph a["Wiki"]\n  n1[Wiki daemon]\n  n2[Wiki store]\nend', dropped: false },
    { name: "a line break inside the title", source: 'subgraph a["Document <br/>export"]\n  n1[("Document export (headless)")]\nend', dropped: true },
  ];

  for (const row of rows) {
    const ids = callInCtx<Set<string>>(archCtx, "buildRedundantZoneIdsAR", row.source);
    assert.strictEqual(ids.has("a"), row.dropped, row.name);
  }
});

test("a node's accessible name carries its label and a distinct health word per state", () => {
  const states: [string | undefined, boolean][] = [["crit", false], ["warn", false], ["ok", false], [undefined, true]];
  const names = states.map(([tone, isUnverified]) =>
    callInCtx<string>(archCtx, "getNodeAccessibleNameAR", "Autoagent daemon", tone, isUnverified),
  );

  for (const name of names) assert.ok(name.startsWith("Autoagent daemon, "), `label first — read: "${name}"`);
  assert.strictEqual(new Set(names).size, states.length, `each state reads differently — ${JSON.stringify(names)}`);
  assert.ok(names[3].endsWith("not verified"), names[3]);
});

test("the focus ring sits outside the health ring and never moves it", () => {
  const box = { x: 10, y: 20, width: 100, height: 40 };
  const state = callInCtx<Record<string, number>>(archCtx, "getRingGeometryAR", box, "arch-ring-state");
  const focus = callInCtx<Record<string, number>>(archCtx, "getRingGeometryAR", box, "arch-ring-focus");
  const strokeWidth = 2.5;

  assert.deepStrictEqual(
    { x: state.x, y: state.y, width: state.width, height: state.height, rx: state.rx },
    { x: 7, y: 17, width: 106, height: 46, rx: 11 },
    "the health ring keeps its 3px gap and 11px radius",
  );
  assert.ok(state.x - focus.x >= strokeWidth, `focus ring clears the health ring stroke — ${JSON.stringify({ state, focus })}`);
  assert.ok(focus.x + focus.width - (state.x + state.width) >= strokeWidth);

  const src = readFileSync(ARCH_SRC, "utf8");
  assert.ok(
    !/focus-visible\s*>\s*rect\.arch-ring-state/.test(src),
    "focus must never hide or restyle the health ring",
  );
});

test("the security category's node stroke uses no status hue", () => {
  const src = readFileSync(resolve(__dirname, "../src/server/architecture/diagrams-source.ts"), "utf8");
  const stroke = /classDef security [^\n]*stroke:(#[0-9a-fA-F]{6})/.exec(src)?.[1]?.toLowerCase();
  const statusHexes = ["--ok", "--warn", "--crit"].map((name) => `#${getHex(getTripletOrFail(ROOT_TOKENS, name))}`);

  assert.ok(stroke, "security classDef must declare a stroke");
  assert.ok(!statusHexes.includes(stroke), `${stroke} collides with a status hue ${statusHexes}`);
});

test("drawn labels are single-line whatever the stored breaks", () => {
  const drawn = CANONICAL_MAP.mermaid_drawn;
  const unbroken = drawn.replace(/\s*<br\s*\/?>\s*/gi, " ");

  const fromStored = callInCtx<string>(archCtx, "buildSingleLineMapSourceAR", drawn);
  const fromUnbroken = callInCtx<string>(archCtx, "buildSingleLineMapSourceAR", unbroken);

  assert.doesNotMatch(fromStored, /<br\s*\/?>/i, "a stored break reached the drawn source");
  assert.strictEqual(fromStored, fromUnbroken);
});
