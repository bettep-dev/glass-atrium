// Unit tests for public/src/app.jsx nav-badge routing: the architecture (System map)
// nav numeral and the Dashboard lane read ONE harness fold, so the two surfaces cannot disagree
// about a harness fact — including when a store fails to answer.
// The map owns the health readings, so no Health entry point exists.
//
// Runner: npx tsx --test test/app.nav-badge.client.unit.test.ts
//
// app.jsx is a browser global module (top-level `const { useState } = React`, JSX, no
// import/export) — esbuild emits a plain script whose top-level fn decls land on the vm
// context global. The test evaluates the ACTUAL shipped source in a node:vm sandbox with
// minimal React/window/fetch stubs (the trailing bootstrap fetch is left pending so the
// synchronous eval completes and never mounts). No DB / no network is touched.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import esbuild from "esbuild";
import { readFile } from "node:fs/promises";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_SRC = resolve(__dirname, "../public/src/app.jsx");
// The REAL health model and the REAL ui.jsx are evaluated into the same context: the fold
// derives every part verdict from the map's own tone table (window.UI.daemonStatusTone), so a
// stub here would assert an echo of itself instead of the shipped classification.
const HEALTH_MODEL_SRC = resolve(__dirname, "../public/src/data/health-model.js");
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");

interface Badge {
  badge: string;
  badgeTone: string;
  glyph?: string;
  source?: string;
  title?: string;
}
interface HarnessFold {
  status: string;
  partsOk: number;
  partsChecked: number;
  partsTotal: number;
  downNames: string[];
  uncheckedNames: string[];
  cautionNames: string[];
  failCount1h: number | null;
  version: string | null;
}
interface AppHelpers {
  harnessToNavBadges: (harness: HarnessFold | null) => { architecture?: { badges: Badge[] } | null };
  agentsToNavBadges: (agentsState: unknown) => { agents?: Badge | null };
  getHarness: (stores: Record<string, unknown>) => HarnessFold & { unreadSources: string[]; error: string | null };
  parseHashScreen: () => string;
  toStoreState: (settled: PromiseSettledResult<unknown>, prev?: unknown) => { status: string; data: unknown };
  readHarnessSources: (read: (url: string) => Promise<unknown>) => Promise<Record<string, PromiseSettledResult<unknown>>>;
}
interface UiSurface {
  TONE_GLYPH: Record<string, string>;
}
interface AppSurface extends AppHelpers {
  setHash: (hash: string) => void;
  foldHarness: (states: unknown) => HarnessFold;
  ui: UiSurface;
}

async function transform(srcPath: string): Promise<string> {
  const built = await esbuild.build({
    entryPoints: [srcPath],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2022",
    format: "esm",
  });
  return built.outputFiles[0].text;
}

async function loadApp(): Promise<AppSurface> {
  const code = await transform(APP_SRC);
  // ui.jsx is wrapped in an IIFE — it exports only window.UI, and its top-level consts must
  // stay out of the shared vm global (client-sandbox.ts uses the same shape).
  const uiCode = `(function(){\n${await transform(UI_SRC)}\n})();`;

  const reactStub = new Proxy(
    {
      createElement: () => ({}),
      Fragment: "frag",
      // app.jsx's screen boundary extends it at load
      Component: class {},
      useState: () => [undefined, () => {}],
      useEffect: () => {},
      useRef: () => ({ current: null }),
      useMemo: (fn: () => unknown) => fn(),
      useCallback: (fn: unknown) => fn,
    },
    { get: (t: Record<string, unknown>, p: string) => (p in t ? t[p] : () => ({})) },
  );
  const location = { hash: "" };
  // Bootstrap fetch at module tail — leave pending so sync eval finishes, no mount.
  const fetch = () => new Promise(() => {});
  const ctx: Record<string, unknown> = {
    // a browser window carries fetch itself — the shell wraps it at load
    window: { location, fetch, useTweaks: () => [{}, () => {}] },
    React: reactStub,
    ReactDOM: { createRoot: () => ({ render: () => {} }) },
    document: { getElementById: () => ({}), querySelector: () => null, documentElement: { style: {} } },
    fetch,
    Intl,
    console,
    setInterval: () => 0,
    clearInterval: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // Script order mirrors index.html: ui.js → health-model.js → app.js.
  vm.runInContext(uiCode, ctx);
  vm.runInContext(await readFile(HEALTH_MODEL_SRC, "utf8"), ctx);
  vm.runInContext(code, ctx);

  const h = ctx as unknown as AppHelpers;
  assert.strictEqual(
    typeof h.harnessToNavBadges,
    "function",
    "harnessToNavBadges must be reachable",
  );
  const { HealthModel: healthModel, UI: ui } = ctx.window as {
    HealthModel: { foldHarness: AppSurface["foldHarness"] };
    UI: UiSurface;
  };
  return Object.assign(h as AppSurface, {
    setHash: (hash: string) => {
      location.hash = hash;
    },
    foldHarness: healthModel.foldHarness,
    ui,
  });
}

const app = await loadApp();

function ready(data: unknown): unknown {
  return { status: "ready", data };
}
function daemonPayload(down: number): { daemons: { daemon_name: string; effective_status: string }[] } {
  const names = ["autoagent", "wiki"];
  return {
    daemons: names.map((daemon_name, i) => ({
      daemon_name,
      effective_status: i < down ? "error" : "ok",
    })),
  };
}
// Every shell-polled store answering healthy — the 5-part denominator the tile reads.
function allHealthy(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    liveState: ready(daemonPayload(0)),
    healthState: ready({ status: "ok", db: "open", browser: "ok", version: "1.0.0" }),
    hookState: ready({ events: [{ event: "PreToolUse", groups: [] }] }),
    hookFailState: ready({ count_24h: 0, unretried_count_24h: 0 }),
    ...over,
  };
}

// --- T13a · AC-T13(a): the Health entry point is gone; '#architecture' still resolves ---

test("routing: '#health' gets no alias — the unknown-hash fallback takes it to dashboard", () => {
  app.setHash("#health");
  assert.strictEqual(app.parseHashScreen(), "dashboard");
  app.setHash("#architecture");
  assert.strictEqual(app.parseHashScreen(), "architecture");
  app.setHash("");
});

// --- The fold: the ONE reading the nav numeral and the Dashboard lane share ---
// The relationship asserted is agreement across an input class, not one hand-picked payload.

// The lane headline counts fold.downNames — every down part, not only daemons — so the numeral must too.
test("the nav down numeral equals the lane's down-part count for every mix of down parts", () => {
  const rows = [
    { name: "nothing down", over: {} },
    { name: "one daemon down", over: { liveState: ready(daemonPayload(1)) } },
    { name: "every daemon down", over: { liveState: ready(daemonPayload(2)) } },
    {
      name: "two daemons plus the hook chain",
      over: { liveState: ready(daemonPayload(2)), hookFailState: ready({ count_24h: 1, unretried_count_24h: 1 }) },
    },
    { name: "postgres down, daemons fine", over: { healthState: ready({ status: "ok", db: "closed", browser: "ok" }) } },
  ];
  for (const row of rows) {
    const fold = app.foldHarness(allHealthy(row.over));
    const badges = app.harnessToNavBadges(fold).architecture?.badges || [];
    const downBadge = badges.find((b) => b.source === "down");
    assert.equal(downBadge === undefined ? 0 : Number(downBadge.badge), fold.downNames.length, row.name);
  }
});

test("the nav down badge's tooltip names every down part it counts", () => {
  const fold = app.foldHarness(
    allHealthy({ liveState: ready(daemonPayload(2)), hookFailState: ready({ count_24h: 1, unretried_count_24h: 1 }) }),
  );
  const downBadge = (app.harnessToNavBadges(fold).architecture?.badges || []).find((b) => b.source === "down");
  assert.ok(downBadge?.title, "the badge explains what it counts");
  assert.match(downBadge.title, /3 harness parts down/);
  for (const name of fold.downNames) assert.ok(downBadge.title.includes(name), `${name} is named`);
});

test("an unpolled harness store leaves its parts unchecked rather than counted healthy", () => {
  const fold = app.foldHarness({});
  assert.equal(fold.status, "loading", "nothing answered yet = loading, never a healthy zero");
  assert.equal(fold.partsChecked, 0);
  assert.equal(fold.partsOk, 0);
  assert.equal(fold.uncheckedNames.length, fold.partsTotal);
  assert.equal(fold.failCount1h, null);
});

// First-poll wait and a lost harness are different facts — the tile skeleton belongs to the wait, 'unavailable' only once every part has answered without a reading.
test("a fold with nothing checked is loading while any part store is pending, unavailable once none is", () => {
  const rejected = { status: "error", data: null };
  const allRejected = { healthState: rejected, liveState: rejected, hookState: rejected, hookFailState: rejected };
  assert.equal(app.foldHarness(allRejected).status, "unavailable");
  for (const pending of ["healthState", "liveState", "hookState", "hookFailState"]) {
    const fold = app.foldHarness({ ...allRejected, [pending]: { status: "loading", data: null } });
    assert.equal(fold.status, "loading", `${pending} still pending`);
    assert.equal(fold.partsChecked, 0);
  }
  const partial = app.foldHarness(allHealthy({ hookState: { status: "loading", data: null } }));
  assert.equal(partial.status, "ready", "one answered part is a reading, whatever is still pending");
});

test("partsOk counts only observed-healthy parts and never exceeds partsChecked", () => {
  for (const down of [0, 1, 2]) {
    const fold = app.foldHarness(allHealthy({ liveState: ready(daemonPayload(down)) }));
    assert.equal(fold.partsChecked, 5, "2 daemons + pg + browser + hook chain are all shell-polled");
    assert.equal(fold.partsOk, 5 - down);
    assert.ok(fold.partsOk <= fold.partsChecked);
    assert.equal(fold.downNames.length, down);
    assert.equal(fold.version, "1.0.0");
    assert.equal(fold.uncheckedNames.length, 0, "every part in the set answered");
  }
});

// only a crit part is down; a warn part stays up and is listed as a caution — the System map's "needs attention"
describe("a part is down only on a critical verdict, a warning leaves it up as a caution", () => {
  const rows = [
    { name: "an unretried hook failure", over: { hookFailState: ready({ count_24h: 3, unretried_count_24h: 2 }) }, down: ["Hooks"], caution: [] as string[] },
    { name: "a hook write lost after its retry", over: { hookFailState: ready({ count_24h: 1, unretried_count_24h: 0 }) }, down: [] as string[], caution: ["Hooks"] },
    { name: "a daemon reporting a partial run", over: { liveState: ready({ daemons: [{ daemon_name: "autoagent", effective_status: "partial" }, { daemon_name: "wiki", effective_status: "ok" }] }) }, down: [] as string[], caution: ["autoagent"] },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const fold = app.foldHarness(allHealthy(row.over));
      assert.deepEqual([...fold.downNames], row.down, "down set");
      assert.deepEqual([...fold.cautionNames], row.caution, "caution set");
      assert.equal(fold.partsOk, fold.partsChecked - row.down.length, "a caution part counts as up");
      assert.equal(fold.partsChecked, 5);
    });
  }
});

test("a hook store that has not answered leaves the part unchecked, not down", () => {
  const fold = app.foldHarness(allHealthy({ hookState: { status: "loading", data: null } }));
  assert.deepEqual([...fold.downNames], [], "silence is not a fault");
  assert.deepEqual([...fold.uncheckedNames], ["Hooks"]);
  assert.equal(fold.partsChecked, 4, "the denominator is what answered");
});

// The map is the owner of the part set — a part it reads as 'no data' must not read as down here.
test("a part the System map calls 'no data' is unchecked in the fold, never down", () => {
  const noRows = app.foldHarness(allHealthy({ liveState: ready({ daemons: [] }) }));
  assert.deepEqual([...noRows.downNames], [], "an absent daemon row is unknown, not down");
  assert.equal(noRows.uncheckedNames.length, 2);

  const unprobed = app.foldHarness(
    allHealthy({ healthState: ready({ status: "ok", db: "open", browser: "unprobed" }) }),
  );
  assert.deepEqual([...unprobed.uncheckedNames], ["Export via Chromium"]);
  assert.deepEqual([...unprobed.downNames], []);
});

test("a rejected harness store is unavailable, not a zero reading", () => {
  const fold = app.foldHarness({
    liveState: { status: "error", data: null },
    healthState: ready({ status: "ok", db: "open", browser: "ok" }),
  });
  assert.equal(fold.partsChecked, 2, "only the parts that answered are in the denominator");
  assert.equal(fold.version, null);
});

test("a failed poll keeps the held reading; only a store that never answered becomes an error", () => {
  const held = { status: "ready", data: daemonPayload(1) };
  const rejected: PromiseSettledResult<unknown> = { status: "rejected", reason: new Error("HTTP 503") };
  const rows = [
    { name: "held reading survives the failure, marked failed", prev: held, expected: { ...held, error: "HTTP 503" } },
    { name: "no prior reading → error", prev: { status: "loading", data: null }, expected: { status: "error", data: null, error: "HTTP 503" } },
    { name: "a prior error stays an error", prev: { status: "error", data: null }, expected: { status: "error", data: null, error: "HTTP 503" } },
  ];
  for (const row of rows) {
    // spread → the vm realm's object prototype drops out of the strict comparison
    assert.deepEqual({ ...app.toStoreState(rejected, row.prev) }, row.expected, row.name);
  }
  assert.deepEqual(
    { ...app.toStoreState({ status: "fulfilled", value: { ok: 1 } }, held) },
    { status: "ready", data: { ok: 1 }, error: null },
    "a fresh answer replaces the held one and clears the failure",
  );
});

// An unread source is unknown, never healthy: a held reading whose re-poll failed is named unread too.
test("a failed harness read names its source unread, fresh or held", () => {
  assert.deepEqual([...app.getHarness(allHealthy()).unreadSources], []);

  const rows = [
    { name: "cold failure", liveState: { status: "error", data: null, error: "HTTP 500" } },
    { name: "held reading whose repoll failed", liveState: { status: "ready", data: daemonPayload(0), error: "HTTP 500" } },
  ];
  for (const row of rows) {
    const harness = app.getHarness(allHealthy({ liveState: row.liveState }));
    assert.deepEqual([...harness.unreadSources], ["daemon status"], row.name);
    assert.strictEqual(harness.error, "HTTP 500", row.name);
  }
});

// The harness tile's Retry and the page Refresh run this one read → a source it skipped would stay unread after the Retry.
test("the harness re-read covers every source the harness can report unread, the failure count included", async () => {
  const requested: string[] = [];
  const settled = await app.readHarnessSources(async (url) => {
    requested.push(url);
    throw new Error("HTTP 500");
  });
  const stores = Object.fromEntries(Object.entries(settled).map(([key, result]) => [key, app.toStoreState(result)]));
  const unread = app.getHarness(stores).unreadSources;

  assert.strictEqual(requested.length, Object.keys(settled).length, "one request per source");
  assert.strictEqual(new Set(unread).size, requested.length, "each re-read source maps to its own unread label");
  assert.ok(unread.includes("the failure count"), "a failed failure-count read is re-read by the same Retry");
  assert.ok(requested.includes("/api/dashboard/kpi"));
});

test("harnessToNavBadges: the two contributors share the slot and cannot clobber each other", () => {
  const fold = app.foldHarness(
    allHealthy({ liveState: ready(daemonPayload(2)), kpiState: ready({ last_1h_fail_count: 4 }) }),
  );
  const badges = app.harnessToNavBadges(fold).architecture?.badges || [];
  const bySource = new Map(badges.map((b) => [b.source, b.badge]));
  assert.strictEqual(bySource.get("kpi"), "4");
  assert.strictEqual(bySource.get("down"), "2");
  const toneBySource = new Map(badges.map((b) => [b.source, b.badgeTone]));
  assert.strictEqual(toneBySource.get("down"), "crit", "a down part reads crit, as its Dashboard alarm does");
  assert.strictEqual(toneBySource.get("kpi"), "warn");
  assert.match(badges.find((b) => b.source === "kpi")?.title || "", /4 failed tasks in the last hour/);
});

test("harnessToNavBadges: polled-and-clean emits the key with a null badge; unpolled emits no key", () => {
  const clean = app.harnessToNavBadges(app.foldHarness(allHealthy({ kpiState: ready({ last_1h_fail_count: 0 }) })));
  assert.ok("architecture" in clean, "the key-present contract blocks the static fallback badge");
  assert.strictEqual(clean.architecture, null);

  assert.ok(
    !("architecture" in app.harnessToNavBadges(app.foldHarness({}))),
    "an unobserved fold claims nothing about the slot",
  );
});

// --- The Agents nav numeral: agents unsafe to route, read from the circuit-breaker summary ---

function buildBreakerAlarm(agent: string, state: "suspended" | "streak"): Record<string, unknown> {
  const suspended = state === "suspended";
  return { agent, suspended, consecutive_fails: suspended ? 3 : 2, suspended_at: suspended ? "2026-10-01T09:00:00Z" : null };
}
function buildBreakerSummary(alarms: Record<string, unknown>[]): unknown {
  const suspended = alarms.filter((a) => a.suspended).length;
  return {
    data: [],
    meta: {
      circuit_breaker: {
        source: "loaded",
        registry_agents: 23,
        suspended_count: suspended,
        streak_count: alarms.length - suspended,
        alarms,
      },
    },
  };
}

test("the Agents nav numeral equals the unsafe-to-route count, crit once any agent is suspended", async (t) => {
  const rows = [
    { name: "one streak", alarms: [buildBreakerAlarm("glass-atrium-dev-react", "streak")], tone: "warn" },
    { name: "two streaks", alarms: [buildBreakerAlarm("glass-atrium-dev-react", "streak"), buildBreakerAlarm("glass-atrium-dev-node", "streak")], tone: "warn" },
    { name: "one suspended", alarms: [buildBreakerAlarm("glass-atrium-qa-debugger", "suspended")], tone: "crit" },
    {
      name: "suspended plus a streak",
      alarms: [buildBreakerAlarm("glass-atrium-qa-debugger", "suspended"), buildBreakerAlarm("glass-atrium-dev-node", "streak")],
      tone: "crit",
    },
  ];
  for (const row of rows) {
    await t.test(row.name, () => {
      const slot = app.agentsToNavBadges(ready(buildBreakerSummary(row.alarms))).agents;
      assert.strictEqual(slot?.badge, String(row.alarms.length));
      assert.strictEqual(slot?.badgeTone, row.tone);
      for (const alarm of row.alarms) assert.ok(slot?.title?.includes(String(alarm.agent)), `${alarm.agent} is named`);
    });
  }
});

test("the Agents nav numeral renders nothing at zero, while unread, or when the breaker is unavailable", async (t) => {
  const unavailable = { meta: { circuit_breaker: { source: "unavailable", registry_agents: 23, suspended_count: 0, streak_count: 0, alarms: [] } } };
  const rows = [
    { name: "loaded with no alarm", state: ready(buildBreakerSummary([])) },
    { name: "never answered", state: { status: "loading", data: null } },
    { name: "first read failed", state: { status: "error", data: null, error: "HTTP 500" } },
    { name: "breaker unavailable", state: ready(unavailable) },
    { name: "summary without a breaker", state: ready({ data: [], meta: {} }) },
  ];
  for (const row of rows) {
    await t.test(row.name, () => {
      assert.strictEqual(app.agentsToNavBadges(row.state).agents?.badge, undefined);
    });
  }
});

interface SidebarSurface {
  Sidebar: (props: Record<string, unknown>) => unknown;
  NavList: (props: Record<string, unknown>) => unknown;
  React: { createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown };
}
const collectText = (node: unknown): string[] => {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(collectText);
  if (node === null || typeof node !== "object" || !("children" in node)) return [];
  return collectText((node as { children: unknown[] }).children);
};
interface RenderedNode {
  type: unknown;
  props: Record<string, unknown> | null;
  children: unknown[];
}
const isRenderedNode = (node: unknown): node is RenderedNode =>
  node !== null && typeof node === "object" && "children" in node && "props" in node;
const findNodes = (node: unknown, match: (n: RenderedNode) => boolean): RenderedNode[] => {
  if (Array.isArray(node)) return node.flatMap((child) => findNodes(child, match));
  if (!isRenderedNode(node)) return [];
  return [...(match(node) ? [node] : []), ...findNodes(node.children, match)];
};
// Sidebar's element tree, with agentsState reaching it beside the harness exactly as App passes them
const renderSidebar = (harness: unknown, agentsState: unknown): unknown => {
  const surface = app as unknown as SidebarSurface;
  const stubCreate = surface.React.createElement;
  // the badges live in the shell's NavList → drawn in place with the props Sidebar hands it; every other component stays an element
  surface.React.createElement = (type, props, ...children) =>
    type === surface.NavList ? surface.NavList(props ?? {}) : { type, props, children };
  try {
    return surface.Sidebar({ active: "dashboard", onNav: () => {}, harness, agentsState });
  } finally {
    surface.React.createElement = stubCreate;
  }
};
const getClassTokens = (n: RenderedNode): string[] => String(n.props?.className ?? "").split(/\s+/).filter(Boolean);
// a nav count's leading glyph → the tone whose shape it draws ("" for none)
const getCountTone = (count: RenderedNode): string => {
  const toneByGlyph = new Map(Object.entries(app.ui.TONE_GLYPH).map(([tone, glyph]) => [glyph, tone]));
  const [glyph] = count.children.filter(isRenderedNode);
  return toneByGlyph.get(collectText(glyph.children).join("").trim()) ?? "";
};
const TONE = { NAMES: ["ok", "warn", "crit", "info"], TEXT_CLASSES: ["text-ok", "text-warn", "text-crit", "text-info"] };
const renderSidebarText = (harness: unknown, agentsState: unknown): string[] =>
  collectText(renderSidebar(harness, agentsState));

test("a failed agent-store read leaves the System map numeral unchanged", () => {
  const harness = app.getHarness(allHealthy({ liveState: ready(daemonPayload(1)), kpiState: ready({ last_1h_fail_count: 2 }) }));
  const unread = renderSidebarText(harness, { status: "loading", data: null });
  const failed = renderSidebarText(harness, { status: "error", data: null, error: "HTTP 503" });
  const systemMapNumeral = app.harnessToNavBadges(harness).architecture?.badges[0]?.badge;
  assert.ok(systemMapNumeral && unread.includes(systemMapNumeral), "the render reaches the System map numeral");
  assert.deepStrictEqual(failed, unread);
});

// The numeral alone says how many; the rendered tooltip is where the operator reads which agents.
test("the rendered Agents nav badge's tooltip names every agent it counts", () => {
  const alarms = [buildBreakerAlarm("glass-atrium-qa-debugger", "suspended"), buildBreakerAlarm("glass-atrium-dev-node", "streak")];
  const tree = renderSidebar(app.getHarness(allHealthy()), ready(buildBreakerSummary(alarms)));
  const [agentsItem] = findNodes(tree, (n) => n.props?.key === "agents");
  const [agentsBadge] = findNodes(agentsItem, (n) => getClassTokens(n).includes("nav-count"));
  const title = String(agentsBadge?.props?.title ?? "");

  assert.ok(agentsBadge, "the Agents item renders its badge");
  for (const alarm of alarms) assert.ok(title.includes(String(alarm.agent)), `${alarm.agent} is named in the rendered tooltip`);
});

// assistive tech reads what is not aria-hidden; sighted users read what is not sr-only
const collectReadText = (node: unknown, isSkipped: (n: RenderedNode) => boolean): string[] => {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap((child) => collectReadText(child, isSkipped));
  if (!isRenderedNode(node) || isSkipped(node)) return [];
  return collectReadText(node.children, isSkipped);
};
const isAriaHidden = (n: RenderedNode): boolean => n.props?.["aria-hidden"] === "true";
const isSrOnly = (n: RenderedNode): boolean => String(n.props?.className ?? "").split(" ").includes("sr-only");

// A title on a non-focusable span reaches neither keyboard nor screen-reader users, and tone alone is colour.
test("the rendered Agents badge describes itself to assistive tech and tells suspended from streak-only without colour", async (t) => {
  const rows = [
    {
      name: "streak only",
      alarms: [buildBreakerAlarm("glass-atrium-dev-react", "streak"), buildBreakerAlarm("glass-atrium-dev-node", "streak")],
      split: ["2 on a fail streak"],
    },
    {
      name: "one suspended",
      alarms: [buildBreakerAlarm("glass-atrium-qa-debugger", "suspended"), buildBreakerAlarm("glass-atrium-dev-node", "streak")],
      split: ["1 suspended", "1 on a fail streak"],
    },
  ];
  const visibleByRow = new Map<string, string>();
  for (const row of rows) {
    await t.test(row.name, () => {
      const tree = renderSidebar(app.getHarness(allHealthy()), ready(buildBreakerSummary(row.alarms)));
      const [agentsItem] = findNodes(tree, (n) => n.props?.key === "agents");
      const [agentsBadge] = findNodes(agentsItem, (n) => getClassTokens(n).includes("nav-count"));
      const spoken = collectReadText(agentsItem, isAriaHidden).join("");

      assert.match(spoken, /unsafe to route/);
      for (const part of row.split) assert.ok(spoken.includes(part), `assistive tech hears "${part}"`);
      for (const alarm of row.alarms) assert.ok(spoken.includes(String(alarm.agent)), `assistive tech hears ${alarm.agent}`);
      visibleByRow.set(row.name, collectReadText(agentsBadge, isSrOnly).join(""));
    });
  }
  assert.notStrictEqual(visibleByRow.get("streak only"), visibleByRow.get("one suspended"), "same count, different shape");
});

// The System map numerals say how many of what only through their description: the tone glyph is aria-hidden.
test("the rendered System map badges describe their failures and down parts to assistive tech", () => {
  const harness = app.getHarness(allHealthy({ liveState: ready(daemonPayload(2)), kpiState: ready({ last_1h_fail_count: 4 }) }));
  const tree = renderSidebar(harness, ready(buildBreakerSummary([])));
  const [mapItem] = findNodes(tree, (n) => n.props?.key === "architecture");
  const spoken = collectReadText(mapItem, isAriaHidden).join("");

  assert.strictEqual(harness.downNames.length, 2, "precondition: two parts are down");
  assert.match(spoken, /4 failed tasks in the last hour/);
  assert.match(spoken, /2 harness parts down/);
  for (const name of harness.downNames) assert.ok(spoken.includes(name), `assistive tech hears ${name}`);
});

// A daemon row may still carry the retired `stale` flag; the verdict is effective_status alone.
test("a legacy stale flag on a healthy daemon row adds no System map badge", () => {
  const legacy = {
    daemons: daemonPayload(0).daemons.map((row) => ({ ...row, stale: true })),
  };
  const fold = app.foldHarness(allHealthy({ liveState: ready(legacy), kpiState: ready({ last_1h_fail_count: 0 }) }));
  assert.strictEqual(app.harnessToNavBadges(fold).architecture, null);
});

// One fact, one place: the nav badge is the sidebar's only harness signal, so nothing below the nav repeats it.
test("outside its nav the sidebar shows only the brand, whatever the harness reads", async (t) => {
  const pending = { status: "loading", data: null };
  const rows = [
    { name: "first poll in flight", stores: { kpiState: pending, liveState: pending, healthState: pending, hookState: pending, hookFailState: pending } },
    { name: "every part healthy", stores: allHealthy({ kpiState: ready({ last_1h_fail_count: 0 }) }) },
    { name: "a down part with failures", stores: allHealthy({ liveState: ready(daemonPayload(1)), kpiState: ready({ last_1h_fail_count: 3 }) }) },
    { name: "a source unread", stores: allHealthy({ liveState: { status: "error", data: null, error: "HTTP 500" } }) },
  ];
  for (const row of rows) {
    await t.test(row.name, () => {
      const tree = renderSidebar(app.getHarness(row.stores), ready(buildBreakerSummary([])));

      assert.strictEqual(collectReadText(tree, (n) => n.type === "nav").join("").trim(), "Atrium Monitor");
    });
  }
});

// Colour alone is no signal: every toned numeral in the nav carries its tone's shape.
test("every toned nav badge carries its tone's glyph, whichever store raised it", () => {
  const fold = app.foldHarness(allHealthy({ liveState: ready(daemonPayload(2)), kpiState: ready({ last_1h_fail_count: 4 }) }));
  const suspended = ready(buildBreakerSummary([buildBreakerAlarm("glass-atrium-qa-debugger", "suspended")]));
  const streak = ready(buildBreakerSummary([buildBreakerAlarm("glass-atrium-dev-node", "streak")]));
  const badges = [
    ...(app.harnessToNavBadges(fold).architecture?.badges ?? []),
    app.agentsToNavBadges(suspended).agents,
    app.agentsToNavBadges(streak).agents,
  ].filter((b): b is Badge => Boolean(b));

  assert.deepStrictEqual(new Set(badges.map((b) => b.badgeTone)), new Set(["warn", "crit"]), "precondition: both tones are raised");
  for (const b of badges) assert.strictEqual(b.glyph, app.ui.TONE_GLYPH[b.badgeTone], `${b.source} ${b.badgeTone} badge glyph`);
});

// One nav count atom (spec 44084 §5): severity rides on the glyph alone, so the shell never changes with the tone.
test("every nav count is the tag count atom whatever its tone, and its glyph alone carries the tone colour", () => {
  const harness = app.getHarness(allHealthy({ liveState: ready(daemonPayload(1)), kpiState: ready({ last_1h_fail_count: 3 }) }));
  const agents = ready(buildBreakerSummary([buildBreakerAlarm("glass-atrium-qa-debugger", "suspended")]));
  const counts = findNodes(renderSidebar(harness, agents), (n) => getClassTokens(n).includes("nav-count"));

  assert.deepStrictEqual(counts.map(getCountTone), ["crit", "crit", "warn"], "precondition: an Agents crit count, then a System map crit and warn count");
  for (const count of counts) {
    const [glyph, ...words] = count.children.filter(isRenderedNode);
    const tone = getCountTone(count);
    assert.deepStrictEqual([count.props?.role, count.props?.fill, count.props?.className], ["count", "tag", "nav-count"], `a ${tone} count is the tag count atom`);
    assert.deepStrictEqual(getClassTokens(glyph).filter((c) => TONE.TEXT_CLASSES.includes(c)), [`text-${tone}`], `a ${tone} count's glyph colour`);
    assert.strictEqual(count.props?.style, undefined, `a ${tone} count paints no inline tone fill`);
    for (const word of words) assert.deepStrictEqual(getClassTokens(word).filter((c) => TONE.TEXT_CLASSES.includes(c)), [], `a ${tone} count's numeral stays neutral`);
  }
});

// The icon rail keeps only an item's first count (base.css rail block) → the first count is the item's worst.
test("an item's counts run worst tone first, so the count the rail keeps is the worst one", () => {
  const harness = app.getHarness(allHealthy({ liveState: ready(daemonPayload(1)), kpiState: ready({ last_1h_fail_count: 3 }) }));
  const tree = renderSidebar(harness, ready(buildBreakerSummary([])));
  const [mapItem] = findNodes(tree, (n) => n.props?.key === "architecture");
  const tones = findNodes(mapItem, (n) => getClassTokens(n).includes("nav-count")).map(getCountTone);

  assert.deepStrictEqual(new Set(tones), new Set(["warn", "crit"]), "precondition: the item carries a warn and a crit count");
  assert.deepStrictEqual(tones, ["crit", "warn"]);
});
