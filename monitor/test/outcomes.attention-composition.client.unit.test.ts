// Client unit tests for the attention-first composition of public/src/screens/outcomes.jsx —
// the status band, the ledger partition, the by-agent failure rows and the three
// disclosure summary lines that replaced the result cards, the stacked bar and the heatmap.
//
// Harness mirrors outcomes.closed-badge.client.unit.test.ts: ui.jsx evaluates in its own
// vm context (it exports window.UI), then outcomes.jsx evaluates with that real UI injected,
// so the tone thresholds under test are the shared SoT and not a test-local copy.
//
// Runner: npx tsx --test test/outcomes.attention-composition.client.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import esbuild from "esbuild";
import { transformClientScript } from "./lib/render-screen.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");
const OUTCOMES_SRC = resolve(__dirname, "../public/src/screens/outcomes.jsx");

type PayloadStatus = "loading" | "error" | "unavailable" | "blocked" | "ready";
interface PayloadState<T> {
  status: PayloadStatus;
  data?: T;
  error?: string | null;
}
interface BandTile {
  key: string;
  label: string;
  count: number | null;
  population: number;
  tone: "crit" | "warn" | "ok" | "neutral";
  hint: string;
  jumpTo?: string;
}
interface LedgerRow {
  id: number;
  result: string;
  review_flag?: boolean;
  closed_at?: string | null;
}
interface ClosureState {
  pendingIds: Set<number>;
  closedOverrides: Map<number, string>;
}
interface AnalyticsData {
  overall: { total: number; reconstructed_total?: number; excluded_poisoned_count?: number };
  byResultCount: Record<string, number>;
}
interface AgentStackEntry {
  agent: string;
  total: number;
  byResult: Record<string, number>;
}
interface OutcomesHelpers {
  buildAttentionParamsO: (days: number | string, part?: Record<string, string>) => URLSearchParams;
  AlarmLaneO: (props: { channelLivenessState: PayloadState<unknown>; searchState: PayloadState<unknown> }) => RenderNode | null;
  RegionErrorO: unknown;
  BlockedBannerO: unknown;
  SilentChannelRowO: (props: { channels: string[] }) => RenderNode;
  ResultTableBody: (props: Record<string, unknown>) => RenderNode;
  ResultTableCard: (props: Record<string, unknown>) => RenderNode;
  buildStatusBandTilesO: (data: unknown, attentionCount: number | null) => BandTile[];
  buildByResultCountMapO: (byResult: unknown) => Record<string, number>;
  StatusBandO: (props: {
    analyticsState: PayloadState<AnalyticsData>;
    attentionState: PayloadState<{ total: number }>;
    windowDays: number;
    onRetry?: () => void;
  }) => RenderNode;
  PayloadUnavailableO: unknown;
  buildAgentFailureRowsO: (
    agentStack: unknown,
    byAgentTop?: unknown,
  ) => { agent: string; failed: number; blocked: number; openCaveats: number | null; total: number; rate: number; isLowSample: boolean }[];
  getConfidentFailedO: (crosstab: { total: number; byCell: Record<string, { count: number }> } | null) => { count: number; share: number } | null;
  getCrosstabVisibleRowsO: (byCell: Record<string, { count: number }>) => string[];
  buildNeedsYouReasonsO: (data: unknown, attention: unknown) => { key: string; label: string; count: number | null; tone: string }[];
  buildAnalyticsDataO: (overall: unknown) => { overall: { by_agent_top_10?: unknown }; agentStack: unknown };
  isNeedsYouRowO: (row: LedgerRow, closedAt: string | null) => boolean;
  buildLedgerSectionsO: (
    rows: LedgerRow[],
    closure?: ClosureState,
    needsYou?: { rows: LedgerRow[]; total: number } | null,
  ) => { key: string; label: string; heading: string; rows: LedgerRow[]; anchorId?: string }[];
  ResultTable: (props: Record<string, unknown>) => RenderNode;
  ResultTableRow: (props: { row: LedgerRow & { agent: string; task_type: string }; onRowClick: () => void; closure?: ClosureState }) => RenderNode;
  focusLedgerSectionO: (id: string, doc: { getElementById: (id: string) => unknown }) => boolean;
  buildNeedsYouUrlO: (filter: Record<string, unknown>, sort: string, limit: number, includeAll: boolean) => string;
  reportingHealthSummaryO: (channelState: PayloadState<unknown>, attributionState: PayloadState<unknown>) => string | null;
  selfReportSummaryO: (state: PayloadState<AnalyticsData>) => string;
  loopEventsSummaryO: (state: PayloadState<{ events?: unknown[] }>) => string;
  getChannelLivenessBadgeO: (state: PayloadState<unknown>) => { tone: string | null; text: unknown } | null;
  AgentFailureBodyO: (props: { state: PayloadState<unknown>; onRetry: () => void; stickyStyle?: unknown }) => RenderNode;
  isFilterAppliedO: (filter: Record<string, unknown>, includeAll: boolean) => boolean;
  buildAgentOptionsO: (agents: string[], chosen: string) => { value: string; label: string }[];
  BandStatValueO: (props: { tile: BandTile; isLoading: boolean; unloadedText: string | null }) => RenderNode | string;
  BandRulesO: (props: { tiles: BandTile[]; reasons: { key: string; label: string; count: number | null; tone: string }[]; priorRange: string | null }) => RenderNode;
  getNeedsYouReasonO: (row: LedgerRow & { review_flag_reasons?: string[] }, closedAt: string | null) => { label: string; note: string } | null;
  AttributionSummaryRow: (props: { summary: Record<string, unknown> | null; totalAttributed: number }) => RenderNode;
  window: { UI: { getAgentDisplayName: (name: string) => string; Popover: unknown; Card: unknown; StatRow: unknown; StatNotes: unknown } };
}

interface RenderNode {
  type: unknown;
  props: Record<string, unknown> | null;
  children: unknown[];
}

async function transform(src: string, format: "iife" | "esm"): Promise<string> {
  const built = await esbuild.build({
    entryPoints: [src],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2022",
    format,
  });
  return built.outputFiles[0].text;
}

// Element trees stay inspectable — a render branch is asserted by the component it names.
function createElementStub(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): RenderNode {
  return { type, props, children };
}

function getReactStub(): unknown {
  return new Proxy(
    {
      createElement: createElementStub,
      Fragment: "frag",
      useState: () => [undefined, () => {}],
      useEffect: () => {},
      useRef: () => ({ current: null }),
      useCallback: (fn: unknown) => fn,
      useMemo: (fn: () => unknown) => fn(),
    },
    { get: (t: Record<string, unknown>, p: string) => (p in t ? t[p] : () => ({})) },
  );
}

async function loadHelpers(): Promise<OutcomesHelpers> {
  const uiWindow: Record<string, unknown> = {};
  const uiCtx: Record<string, unknown> = {
    window: uiWindow,
    React: getReactStub(),
    document: { documentElement: {} },
    Intl,
    console,
  };
  uiCtx.globalThis = uiCtx;
  vm.createContext(uiCtx);
  vm.runInContext(await transform(UI_SRC, "iife"), uiCtx);

  const outCtx: Record<string, unknown> = {
    window: { UI: uiWindow.UI },
    React: getReactStub(),
    document: { documentElement: {} },
    Intl,
    console,
    URLSearchParams,
    fetch: () => Promise.reject(new Error("no network in unit test")),
  };
  outCtx.globalThis = outCtx;
  vm.createContext(outCtx);
  // the screen imports from ui.js → the shared helper answers that import with window.UI and keeps top-level names
  vm.runInContext(await transformClientScript(OUTCOMES_SRC), outCtx);
  return outCtx as unknown as OutcomesHelpers;
}

const helpers = await loadHelpers();

// Arrays originate in the vm realm; re-materialize into this one before deep-equality
// (cross-realm prototype mismatch otherwise) — same seam as outcomes.client.unit.test.ts.
const sameRealm = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

// LOW_N_MIN = 30 · breakage crit at 5% · open-caveat warn at 10% (ui.jsx tone SoT).
const aboveFloor = (byResultCount: Record<string, number>, reconstructed = 0): AnalyticsData => ({
  overall: { total: 200, reconstructed_total: reconstructed },
  byResultCount,
});
const toneOf = (tiles: BandTile[], key: string): string => tiles.find((t) => t.key === key)!.tone;
const tileOf = (tiles: BandTile[], key: string): BandTile => tiles.find((t) => t.key === key)!;
const flattenNodes = (node: unknown): RenderNode[] => {
  if (Array.isArray(node)) return node.flatMap(flattenNodes);
  if (node === null || typeof node !== "object" || !("type" in node)) return [];
  const el = node as RenderNode;
  return [el, ...el.children.flatMap(flattenNodes)];
};

// --- status band: every tile welds a value to a population, and tone is the shared verdict ---

test("buildStatusBandTilesO: every tile carries a value welded to a population and a tone", () => {
  for (const data of [aboveFloor({ done: 150, fail: 4, blocked: 2 }), aboveFloor({}), null]) {
    const tiles = helpers.buildStatusBandTilesO(data, 3);
    assert.deepStrictEqual(
      sameRealm(tiles.map((t) => t.key)),
      ["attention", "broken", "recorded", "done"],
      "band composition is fixed at four facts",
    );
    for (const tile of tiles) {
      assert.ok(typeof tile.population === "number", `${tile.key} states its population`);
      assert.ok(["crit", "warn", "ok", "neutral"].includes(tile.tone), `${tile.key} carries a canonical tone`);
      assert.ok(tile.hint.length > 0, `${tile.key} states what its population is`);
    }
  }
});

test("buildStatusBandTilesO: a population below the low-N floor claims no risk tone", () => {
  const smallWindow = { overall: { total: 12, reconstructed_total: 0 }, byResultCount: { fail: 6, blocked: 3 } };
  const tiles = helpers.buildStatusBandTilesO(smallWindow, 9);
  // 9/12 and 6+3/12 both clear the shares — only the low-N guard can hold the tone back.
  assert.strictEqual(toneOf(tiles, "attention"), "neutral");
  assert.strictEqual(toneOf(tiles, "broken"), "neutral");
});

test("buildStatusBandTilesO: above the floor, the shared thresholds decide the tone", () => {
  const breached = helpers.buildStatusBandTilesO(aboveFloor({ done: 150, fail: 8, blocked: 4 }), 25);
  assert.strictEqual(toneOf(breached, "broken"), "crit", "12/200 = 6% ≥ the 5% breakage share");
  assert.strictEqual(toneOf(breached, "attention"), "warn", "25/200 = 12.5% ≥ the 10% open-caveat share");

  const steady = helpers.buildStatusBandTilesO(aboveFloor({ done: 190, fail: 2 }), 4);
  assert.strictEqual(toneOf(steady, "broken"), "ok", "2/200 = 1% stays below the breakage share");
  assert.strictEqual(toneOf(steady, "attention"), "ok", "4/200 = 2% stays below the caveat share");
});

test("buildStatusBandTilesO: an unloaded attention payload stays null, never a resolved zero", () => {
  const tiles = helpers.buildStatusBandTilesO(aboveFloor({ done: 190 }), null);
  const attention = tileOf(tiles, "attention");
  assert.strictEqual(attention.count, null, "null is what the em-dash render branch reads");
  assert.notStrictEqual(attention.count, 0);
  assert.strictEqual(attention.tone, "neutral", "an unloaded fact asserts nothing");
});

test("buildStatusBandTilesO: the recorded tile weds writer-emitted records to the whole window", () => {
  const clean = tileOf(helpers.buildStatusBandTilesO(aboveFloor({ done: 190 }), 0), "recorded");
  assert.deepStrictEqual([clean.count, clean.population, clean.tone], [200, 200, "ok"]);

  // 40/200 reconstructed = 20% of the window never reached the recorder as a writer emit.
  const lossy = tileOf(helpers.buildStatusBandTilesO(aboveFloor({ done: 190 }, 40), 0), "recorded");
  assert.deepStrictEqual([lossy.count, lossy.population, lossy.tone], [160, 200, "warn"]);
});

test("buildStatusBandTilesO: the attention tile weds its count to the whole window, not the writer-only subset", () => {
  // The server predicate counts reconstructed rows too, so a writer-only denominator would let the
  // share exceed 100% — 40 of these 200 records never reached the recorder as a writer emit.
  const attention = tileOf(helpers.buildStatusBandTilesO(aboveFloor({ done: 150 }, 40), 200), "attention");
  assert.deepStrictEqual([attention.count, attention.population], [200, 200]);
  assert.ok(attention.count! <= attention.population, "a value is never more than its stated population");
});

test("buildStatusBandTilesO: the attention population keeps the quarantined rows the /search predicate counts", () => {
  // /search never drops poisoned-window rows; the analytics total does — excluded_poisoned_count restores them.
  const data = { overall: { total: 200, reconstructed_total: 0, excluded_poisoned_count: 30 }, byResultCount: {} };
  const attention = tileOf(helpers.buildStatusBandTilesO(data, 230), "attention");
  assert.strictEqual(attention.population, 230);
  assert.ok(attention.count! <= attention.population, "every quarantined attention row stays inside the population");
});

test("status band: done and broken count writer-emitted rows only, never above their writer population", () => {
  // structuredoutput-derived syntheses are result=done yet reconstructed — the raw count would exceed writerTotal.
  const overall = {
    total: 200,
    reconstructed_total: 60,
    excluded_poisoned_count: 0,
    by_result: [
      { result: "done", count: 180, reconstructed_count: 50 },
      { result: "fail", count: 12, reconstructed_count: 6 },
      { result: "blocked", count: 8, reconstructed_count: 4 },
    ],
  };
  const byResultCount = helpers.buildByResultCountMapO(overall.by_result);
  const tiles = helpers.buildStatusBandTilesO({ overall, byResultCount }, 0);
  assert.deepStrictEqual([tileOf(tiles, "done").count, tileOf(tiles, "broken").count], [130, 10]);
  for (const key of ["done", "broken"]) {
    const tile = tileOf(tiles, key);
    assert.strictEqual(tile.population, 140);
    assert.ok(tile.count! <= tile.population, `${key} never exceeds its writer-emitted population`);
  }
});

const bannerTitles = (nodes: RenderNode[]): string[] =>
  nodes.filter((n) => n.type === helpers.RegionErrorO).map((n) => String(n.props?.source));

test("StatusBandO: an analytics failure draws its own banner in place, never the skeleton or a text panel", () => {
  const render = (status: PayloadStatus) => flattenNodes(helpers.StatusBandO({
    // a failed region always carries its error (putRegionFailure)
    analyticsState: { status, error: status === "loading" ? null : "boom" },
    attentionState: { status: "loading" },
    windowDays: 30,
  }));
  const loading = render("loading");
  assert.ok(loading.some((n) => n.props?.["aria-busy"] === "true"), "loading marks the stat row busy");
  assert.deepStrictEqual(bannerTitles(loading), [], "loading raises no banner");
  for (const status of ["error", "unavailable"] as PayloadStatus[]) {
    const nodes = render(status);
    assert.ok(!nodes.some((n) => n.type === helpers.PayloadUnavailableO), `${status} is not a text panel`);
    assert.strictEqual(bannerTitles(nodes).length, 1, `${status}: one banner for the band's payload`);
    assert.ok(!nodes.some((n) => n.props?.["aria-busy"] === true || n.props?.["aria-busy"] === "true"), `${status} is not busy`);
  }
});

test("StatusBandO: a needs-you failure sits at the band as its own banner, beside tiles that still load", () => {
  const nodes = flattenNodes(helpers.StatusBandO({
    analyticsState: { status: "ready", data: aboveFloor({ done: 190 }) },
    attentionState: { status: "error", error: "boom" },
    windowDays: 30,
  }));
  assert.strictEqual(bannerTitles(nodes).length, 1, "exactly one banner — the attention group's");
  assert.match(bannerTitles(nodes)[0], /needs-you/i, "the banner names the group it belongs to");
  assert.deepStrictEqual(
    bannerTitles(flattenNodes(helpers.StatusBandO({
      analyticsState: { status: "ready", data: aboveFloor({ done: 190 }) },
      attentionState: { status: "ready", data: { total: 3 } },
      windowDays: 30,
    }))),
    [],
    "a healthy band raises nothing",
  );
});

test("AlarmLaneO: payload failures stay at their groups — the lane holds only silence and outages", () => {
  const liveChannels = { status: "ready" as const, data: { alerting: [] } };
  assert.strictEqual(
    helpers.AlarmLaneO({ channelLivenessState: liveChannels, searchState: { status: "error", error: "boom" } }),
    null,
    "a ledger failure raises no lane row — the ledger shows it",
  );
  const outage = flattenNodes(helpers.AlarmLaneO({ channelLivenessState: liveChannels, searchState: { status: "blocked" } }));
  assert.ok(outage.some((n) => n.type === helpers.BlockedBannerO), "a sustained outage still owns the lane");
  assert.deepStrictEqual(bannerTitles(outage), [], "the lane never re-draws a group banner");
});

test("AlarmLaneO: a stopped channel keeps its lane row, which names the channel without repeating the verdict", () => {
  const silent = { status: "ready" as const, data: { alerting: ["subagent-stop"] } };
  const lane = flattenNodes(helpers.AlarmLaneO({ channelLivenessState: silent, searchState: { status: "ready" } }));
  assert.ok(lane.some((n) => n.type === helpers.SilentChannelRowO), "the per-channel row stays in the lane");

  const { title, body } = helpers.SilentChannelRowO({ channels: ["subagent-stop"] }).props ?? {};
  const rowText = [title, body].filter((slot) => typeof slot === "string").join(" ");
  assert.match(rowText, /subagent-stop/);
  assert.doesNotMatch(rowText, /Recording stopped|understated/, "the verdict above already states the stop and its effect");
});

describe("a lane alarm is the shared page-level alert card, its tone never painted on a local tinted shell", () => {
  const alertCard = (helpers.window.UI as unknown as Record<string, unknown>).AlertCard;
  const rows = [
    { name: "a silent channel is critical", tone: "crit", details: undefined, node: () => helpers.SilentChannelRowO({ channels: ["subagent-stop"] }) },
    { name: "a sustained outage warns, its raw answer behind Details", tone: "warn", details: "HTTP 503", node: () => (helpers.BlockedBannerO as (p: unknown) => RenderNode)({ detail: "HTTP 503" }) },
  ];

  for (const row of rows) {
    test(row.name, () => {
      const node = row.node();
      assert.strictEqual(node.type, alertCard, "the row renders the shared AlertCard");
      assert.strictEqual(node.props?.tone, row.tone);
      assert.ok(node.props?.surface === undefined || node.props.surface === "raised", "a page-level lane row is a raised card");
      assert.strictEqual(node.props?.style, undefined, "no local tint or tone border");
      assert.strictEqual(node.props?.details, row.details, "a raw answer rides only the card's Details");
    });
  }
});

test("ledger: a failed read draws one banner at the ledger and its header follows the failed state", () => {
  const body = flattenNodes(helpers.ResultTableBody({ state: { status: "error", error: "boom" }, rows: [] }));
  assert.strictEqual(bannerTitles(body).length, 1, "the ledger owns its failure banner");

  const card = flattenNodes(helpers.ResultTableCard({
    state: { status: "error", error: "boom" }, rows: [], totalMatched: 0, page: 0, limit: 50, sort: "record_ts:desc", filter: { days: 30 },
  }));
  const head = card.find((n) => n.props?.title === "Results")!;
  assert.doesNotMatch(String(head.props?.sub), /loading/i, "a failed ledger never reads as loading");
  assert.match(String(head.props?.sub), /unavailable/i);
});

test("buildStatusBandTilesO: the missing-report level honours the same low-N floor as its sibling tiles", () => {
  const smallWindow = { overall: { total: 12, reconstructed_total: 4 }, byResultCount: { done: 8 } };
  assert.strictEqual(
    toneOf(helpers.buildStatusBandTilesO(smallWindow, 0), "recorded"),
    "neutral",
    "4 reconstructed rows in a 12-record window is too small a sample to grade",
  );
});

test("StatusBandO: the loading stat row names the same stats, in the same order, as the loaded one", () => {
  const statKeysOf = (node: RenderNode): string[] => {
    const row = flattenNodes(node).find((n) => n.type === helpers.window.UI.StatRow)!;
    return (row.props!.stats as { key: string }[]).map((stat) => stat.key);
  };
  const loading = statKeysOf(helpers.StatusBandO({ analyticsState: { status: "loading" }, attentionState: { status: "loading" }, windowDays: 30 }));
  const loaded = statKeysOf(helpers.StatusBandO({
    analyticsState: { status: "ready", data: aboveFloor({ done: 150, fail: 4 }) },
    attentionState: { status: "ready", data: { total: 5 } },
    windowDays: 30,
  }));

  assert.deepStrictEqual(sameRealm(loading), sameRealm(loaded), "nothing shifts when the band arrives");
});

// --- wiring: the request literal the route parses, and the lane row that covers its failure ---

test("buildAttentionParamsO: emits a needs_attention literal the route's parser accepts", () => {
  // routes/outcomes.ts parseFilters: 'true' applies the filter, 'false'/absent applies none,
  // anything else is a 400 — which lands the tile in error with no banner behind it.
  const routeAccepted = ["true", "false"];
  for (const days of [7, 30, 90]) {
    const params = helpers.buildAttentionParamsO(days);
    assert.ok(routeAccepted.includes(params.get("needs_attention")!), "a value outside the vocabulary is a 400");
    assert.strictEqual(params.get("needs_attention"), "true", "the tile asks for the filtered population");
    assert.strictEqual(params.get("days"), String(days), "the query carries the band's own window");
    assert.strictEqual(params.get("limit"), "1", "only the total is consumed");
  }
});

// --- by-agent failures: the table exists to name who broke, so silent rows never render ---

test("buildAgentFailureRowsO: sampled agents lead by failure rate, low-sample agents sink below them", () => {
  const stack: AgentStackEntry[] = [
    { agent: "dev-react", total: 40, byResult: { done: 40 } },
    { agent: "dev-node", total: 30, byResult: { done: 27, fail: 3 } },
    { agent: "dev-shell", total: 100, byResult: { done: 80, fail: 20 } },
    { agent: "dev-python", total: 60, byResult: { done: 54, fail: 3, blocked: 3 } },
    { agent: "qa-code-reviewer", total: 20, byResult: { done: 12, fail: 5, blocked: 3 } },
    { agent: "intel-planner", total: 10, byResult: { done: 9, blocked: 1 } },
  ];
  const rows = sameRealm(helpers.buildAgentFailureRowsO(stack));

  assert.deepStrictEqual(
    rows.map((r) => r.agent),
    ["dev-shell", "dev-python", "dev-node", "qa-code-reviewer", "intel-planner"],
    "clean agents drop out; rate descending, an equal rate breaks on the larger count, a 40% rate over 20 runs never outranks a sampled agent",
  );
  for (const row of rows) {
    assert.strictEqual(row.rate, (row.failed + row.blocked) / row.total, `${row.agent}: rate is failed+blocked over its own runs`);
    assert.strictEqual(row.isLowSample, row.total < 30, `${row.agent}: low-sample follows the shared LOW_N_MIN floor`);
  }
});

// the needs-you headline and its parts come from one /search wave, split so no record is counted twice
const attentionRead = (total: number, parts: Record<string, number>) => ({ total, parts });

describe("buildNeedsYouReasonsO: the reasons are disjoint parts that add up to the needs-you headline", () => {
  const analytics = aboveFloor({ done: 180, fail: 8, blocked: 4 });
  const rows = [
    { name: "a flag-dominated window adds up with no remainder", read: attentionRead(1836, { flagged: 1430, fail: 3, blocked: 91, open: 312 }), remainder: 0 },
    { name: "a window with no flags adds up from failures and caveats alone", read: attentionRead(40, { flagged: 0, fail: 10, blocked: 5, open: 25 }), remainder: 0 },
    { name: "records that moved between reads are a named remainder, so the sum still holds", read: attentionRead(50, { flagged: 30, fail: 2, blocked: 1, open: 10 }), remainder: 7 },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const reasons = sameRealm(helpers.buildNeedsYouReasonsO(analytics, row.read));
      const sum = reasons.reduce((acc, reason) => acc + (reason.count ?? 0), 0);
      assert.strictEqual(sum, row.read.total, "the parts add up to the headline");
      assert.strictEqual(reasons[0].key, "flagged", "flagged for review leads, as the part that claims a record first");
      assert.strictEqual(reasons.find((r) => r.key === "other")?.count ?? 0, row.remainder);
    });
  }

  test("parts that outgrew the headline between reads never surface as a negative remainder", () => {
    const reasons = sameRealm(helpers.buildNeedsYouReasonsO(analytics, attentionRead(40, { flagged: 30, fail: 6, blocked: 4, open: 10 })));
    assert.ok(reasons.every((r) => (r.count ?? 0) >= 0), "no part is a negative count");
    assert.strictEqual(reasons.find((r) => r.key === "other"), undefined, "no remainder row when the parts already cover the headline");
  });

  test("an unread needs-you wave leaves every part unknown, never a resolved zero", () => {
    const reasons = sameRealm(helpers.buildNeedsYouReasonsO(analytics, null));
    assert.ok(reasons.length > 0 && reasons.every((r) => r.count === null));
  });

  test("the failed-or-blocked part keeps the band's breakage tone", () => {
    const reasons = sameRealm(helpers.buildNeedsYouReasonsO(analytics, attentionRead(40, { flagged: 20, fail: 6, blocked: 4, open: 10 })));
    const broken = reasons.find((r) => r.key === "broken")!;
    assert.deepStrictEqual([broken.count, broken.tone], [10, "crit"], "12 of 200 breaches the 5% breakage threshold");
  });
});

test("buildAttentionParamsO: each part narrows the needs-you query without dropping it", () => {
  const params = helpers.buildAttentionParamsO(30, { review_flag: "false", result: "blocked" });
  assert.deepStrictEqual(
    [params.get("needs_attention"), params.get("review_flag"), params.get("result"), params.get("limit"), params.get("days")],
    ["true", "false", "blocked", "1", "30"],
  );
});

test("buildAnalyticsDataO → buildAgentFailureRowsO: every failing registry agent gets a row, however low its volume", () => {
  const busy = Array.from({ length: 12 }, (_, i) => ({ agent: `busy-${i}`, result: "done", count: 100 + i }));
  const quiet = [
    { agent: "quiet-fail", result: "done", count: 1 },
    { agent: "quiet-fail", result: "fail", count: 1 },
    { agent: "quiet-blocked", result: "blocked", count: 1 },
  ];
  const data = helpers.buildAnalyticsDataO({ by_agent_result: [...busy, ...quiet], by_agent_top_10: [] });
  const rows = sameRealm(helpers.buildAgentFailureRowsO(data.agentStack, data.overall.by_agent_top_10));

  assert.deepStrictEqual(
    rows.map((r) => r.agent).sort(),
    ["quiet-blocked", "quiet-fail"],
    "a volume cap must not hide a failing agent from a table headed 'non-zero rows'",
  );
});

test("buildAgentFailureRowsO: open caveats are known only for agents the top-10 rollup loaded", () => {
  const stack: AgentStackEntry[] = [
    { agent: "in-rollup-open", total: 10, byResult: { fail: 2 } },
    { agent: "in-rollup-clear", total: 10, byResult: { fail: 1 } },
    { agent: "off-rollup", total: 3, byResult: { blocked: 1 } },
  ];
  const byAgentTop = [
    { agent: "in-rollup-open", count: 10, writer_open_count: 4 },
    { agent: "in-rollup-clear", count: 10, writer_open_count: 0 },
  ];
  const openOf = (top: unknown) =>
    Object.fromEntries(sameRealm(helpers.buildAgentFailureRowsO(stack, top)).map((r) => [r.agent, r.openCaveats]));

  assert.deepStrictEqual(openOf(byAgentTop), { "in-rollup-open": 4, "in-rollup-clear": 0, "off-rollup": null });
  assert.deepStrictEqual(
    openOf(undefined),
    { "in-rollup-open": null, "in-rollup-clear": null, "off-rollup": null },
    "no rollup loaded → no agent reads as a zero",
  );
});

test("buildAgentFailureRowsO: an absent or malformed stack yields no rows", () => {
  for (const input of [null, undefined, "nope", {}, []]) {
    assert.deepStrictEqual(sameRealm(helpers.buildAgentFailureRowsO(input)), [], `${JSON.stringify(input)} → no rows`);
  }
});

// --- ledger partition: Needs you before Routine, every row in exactly one section ---

test("buildLedgerSectionsO: partitions the page — every row lands in exactly one section", () => {
  const rows: LedgerRow[] = [
    { id: 1, result: "done" },
    { id: 2, result: "fail" },
    { id: 3, result: "done_with_concerns", closed_at: null },
    { id: 4, result: "done_with_concerns", closed_at: "2026-08-10T10:00:00.000Z" },
    { id: 5, result: "done", review_flag: true },
    { id: 6, result: "blocked" },
  ];
  const sections = sameRealm(helpers.buildLedgerSectionsO(rows));

  assert.deepStrictEqual(
    sameRealm(sections.map((s) => s.key)),
    ["needs-you", "routine"],
    "the attention section leads the routine one",
  );
  const seen = sameRealm(sections.flatMap((s) => s.rows.map((r) => r.id)).sort((a, b) => a - b));
  assert.deepStrictEqual(seen, [1, 2, 3, 4, 5, 6], "no row is dropped or duplicated");
  assert.deepStrictEqual(sameRealm(sections[0].rows.map((r) => r.id)), [2, 3, 5, 6]);
  assert.deepStrictEqual(sameRealm(sections[1].rows.map((r) => r.id)), [1, 4]);
});

test("buildLedgerSectionsO: Needs you reads the whole window, not the page it happens to share", () => {
  const pageRows: LedgerRow[] = [{ id: 1, result: "done" }, { id: 2, result: "fail" }, { id: 4, result: "done" }];
  const windowRows: LedgerRow[] = [{ id: 2, result: "fail" }, { id: 9, result: "blocked" }, { id: 10, result: "fail" }];
  const [needsYou, routine] = sameRealm(helpers.buildLedgerSectionsO(pageRows, undefined, {
    rows: windowRows, total: 1717,
  }));

  assert.deepStrictEqual(sameRealm(needsYou.rows.map((r) => r.id)), [2, 9, 10], "rows off this page still need you");
  assert.deepStrictEqual(sameRealm(routine.rows.map((r) => r.id)), [1, 4], "routine never repeats a needs-you row");
  assert.strictEqual(needsYou.heading, "Needs you · 3 of 1,717", "the header carries the window count, not the page count");
  assert.strictEqual(routine.heading, "Routine · 2 of 3 on this page");
});

test("buildNeedsYouUrlO: the ledger's own filter plus the attention predicate, always from the first row", () => {
  const url = new URL(helpers.buildNeedsYouUrlO({ days: 30, agent: "glass-atrium-dev-react" }, "record_ts:desc", 50, false), "http://x");
  assert.strictEqual(url.searchParams.get("needs_attention"), "true");
  assert.strictEqual(url.searchParams.get("offset"), "0");
  assert.strictEqual(url.searchParams.get("days"), "30");
  assert.strictEqual(url.searchParams.get("agent"), "glass-atrium-dev-react", "a ledger filter narrows needs-you too");
});

test("isNeedsYouRowO: the predicate is flagged, broken, or an unclosed caveat — nothing else", () => {
  assert.strictEqual(helpers.isNeedsYouRowO({ id: 1, result: "done", review_flag: true }, null), true);
  assert.strictEqual(helpers.isNeedsYouRowO({ id: 2, result: "fail" }, null), true);
  assert.strictEqual(helpers.isNeedsYouRowO({ id: 3, result: "blocked" }, null), true);
  assert.strictEqual(helpers.isNeedsYouRowO({ id: 4, result: "done_with_concerns" }, null), true);
  assert.strictEqual(
    helpers.isNeedsYouRowO({ id: 5, result: "done_with_concerns" }, "2026-08-10T10:00:00.000Z"),
    false,
    "a closed caveat is settled work",
  );
  assert.strictEqual(helpers.isNeedsYouRowO({ id: 6, result: "done" }, null), false);
  assert.strictEqual(helpers.isNeedsYouRowO({ id: 7, result: "needs_context" }, null), false);
});

test("buildLedgerSectionsO: an optimistic closure moves the row to Routine before the refetch", () => {
  const rows: LedgerRow[] = [{ id: 7, result: "done_with_concerns", closed_at: null }];
  const closure: ClosureState = {
    pendingIds: new Set(),
    closedOverrides: new Map([[7, "2026-08-10T10:00:00.000Z"]]),
  };
  assert.deepStrictEqual(sameRealm(helpers.buildLedgerSectionsO(rows)[0].rows.map((r) => r.id)), [7]);

  const sections = sameRealm(helpers.buildLedgerSectionsO(rows, closure));
  assert.deepStrictEqual(sections[0].rows, [], "the attention section empties");
  assert.deepStrictEqual(sameRealm(sections[1].rows.map((r) => r.id)), [7]);
});

test("buildLedgerSectionsO: a closure settled this session leaves the window Needs-you and its total", () => {
  // 7 is shown in the window list · 8 is on the page but past the window's first N · 5 stays flagged.
  const pageRows: LedgerRow[] = [
    { id: 7, result: "done_with_concerns", closed_at: null },
    { id: 8, result: "done_with_concerns", closed_at: null },
    { id: 5, result: "done_with_concerns", review_flag: true, closed_at: null },
    { id: 1, result: "done" },
  ];
  const windowRows: LedgerRow[] = [
    { id: 7, result: "done_with_concerns", closed_at: null },
    { id: 5, result: "done_with_concerns", review_flag: true, closed_at: null },
    { id: 2, result: "fail" },
  ];
  const closure: ClosureState = {
    pendingIds: new Set(),
    closedOverrides: new Map([[7, "2026-08-10T10:00:00.000Z"], [8, "2026-08-10T10:00:00.000Z"], [5, "2026-08-10T10:00:00.000Z"]]),
  };
  const [needsYou, routine] = sameRealm(helpers.buildLedgerSectionsO(pageRows, closure, {
    rows: windowRows, total: 40,
  }));

  const needsIds = needsYou.rows.map((r) => r.id);
  const routineIds = routine.rows.map((r) => r.id);
  assert.deepStrictEqual(needsIds.filter((id) => routineIds.includes(id)), [], "no row shows in both sections");
  assert.deepStrictEqual(sameRealm(needsIds), [5, 2], "a flagged row stays needs-you after its caveat closes");
  assert.deepStrictEqual(sameRealm(routineIds), [7, 8, 1]);
  assert.strictEqual(needsYou.heading, "Needs you · 2 of 38", "the total drops by the two rows the closure settled");
});

// --- disclosure summaries: a closed section answers without opening, and never fakes calm ---

test("disclosure summaries: loading and failure read as distinct tokens, never as 'all clear'", () => {
  const reportingHealth = (state: PayloadState<unknown>) => helpers.reportingHealthSummaryO(state, state);
  const summaries = [reportingHealth, helpers.selfReportSummaryO, helpers.loopEventsSummaryO];
  for (const summarize of summaries) {
    const loading = summarize({ status: "loading" });
    for (const status of ["error", "unavailable"] as const) {
      const failed = summarize({ status });
      assert.notStrictEqual(failed, loading, `${summarize.name}: ${status} is not drawn as loading`);
      assert.match(String(failed), /unavailable/i, `${summarize.name}: ${status} says the payload is unavailable`);
    }
    assert.match(String(loading), /loading/i, `${summarize.name}: loading says so`);
  }
});

test("getChannelLivenessBadgeO: only a read with channels may carry a tone, and an empty list never claims 'All recording'", () => {
  assert.strictEqual(helpers.getChannelLivenessBadgeO({ status: "loading" }), null, "loading leaves the head to the body's loading look");
  const failed = helpers.getChannelLivenessBadgeO({ status: "error", error: "HTTP 500" });
  assert.strictEqual(failed?.tone, null, "a failed read carries no tone");
  const empty = helpers.getChannelLivenessBadgeO({ status: "ready", data: { channels: [], alerting: [], days: 7 } });
  assert.strictEqual(empty?.tone, null, "no channel read carries no tone");
  const channel = { attribution_source: "stop" };
  const live = helpers.getChannelLivenessBadgeO({ status: "ready", data: { channels: [channel], alerting: [], days: 7 } });
  assert.deepStrictEqual(sameRealm(live), { tone: "ok", text: "All recording" });
  const silent = helpers.getChannelLivenessBadgeO({ status: "ready", data: { channels: [channel], alerting: ["stop"] } });
  assert.deepStrictEqual(sameRealm(silent), { tone: "crit", text: "Silent: stop" });
});

test("AgentFailureBodyO: loading and loaded tables size every column alike, the agent column alone taking the slack", () => {
  const ready = helpers.AgentFailureBodyO({
    state: {
      status: "ready",
      data: helpers.buildAnalyticsDataO({ by_agent_result: [{ agent: LEDGER_AGENT, result: "fail", count: 1 }], by_agent_top_10: [] }),
    } as unknown as PayloadState<unknown>,
    onRetry: () => {},
  });
  const loading = helpers.AgentFailureBodyO({ state: { status: "loading" }, onRetry: () => {} });
  const widths = [ready, loading].map((body) => Array.from((body.props?.widths ?? []) as unknown[]));

  assert.deepStrictEqual(widths[0], widths[1], "one set of widths in both states");
  assert.strictEqual(widths[0].length, 6, "a width slot per column");
  assert.deepStrictEqual(widths[0].map((width) => width === undefined), [true, false, false, false, false, false], "only Agent is unsized");
});

test("AgentFailureBodyO: loading draws the table's own skeleton rows, not a blank body", () => {
  const body = helpers.AgentFailureBodyO({ state: { status: "loading" }, onRetry: () => {} });
  // the body returns its skeleton element — render that one level to read the markup it draws
  const skeleton = typeof body.type === "function" ? (body.type as (p: unknown) => RenderNode)(body.props) : body;
  const nodes = expandNodes(skeleton);
  const table = nodes.find((n) => n.type === "table");
  assert.ok(table, "the loading body keeps the table shape");
  assert.ok(nodes.some((n) => n.props?.["aria-busy"] === "true"), "the loading body is marked busy");
  const text = nodes.flatMap((n) => n.children.filter((c) => typeof c === "string")).join(" ");
  assert.match(text, /Failed/, "the column headers render while loading");
  assert.ok(nodes.filter((n) => n.type === "tr").length > 1, "skeleton rows sit under the header");
});

// R-d: the by-agent table sits off .tbl, so its body rows (and the skeleton rows standing in for them) reach the 32 compact
// step through the shared tbody.tbl-compact atom; a cell carrying its own block padding would move the row off that step
test("AgentFailureBodyO: body and skeleton rows ride the shared compact atom, no cell padding its own block", () => {
  // a row's cell components render one level, so their own td is read too
  const renderCells = (nodes: RenderNode[]): RenderNode[] => nodes.flatMap((n) =>
    typeof n.type === "function" ? expandNodes((n.type as (p: unknown) => unknown)({ ...n.props, children: n.children })) : [n]);
  const ready = helpers.AgentFailureBodyO({
    state: {
      status: "ok",
      data: helpers.buildAnalyticsDataO({ by_agent_result: [{ agent: LEDGER_AGENT, result: "fail", count: 1 }], by_agent_top_10: [] }),
    } as unknown as PayloadState<unknown>,
    onRetry: () => {},
  });
  const loading = helpers.AgentFailureBodyO({ state: { status: "loading" }, onRetry: () => {} });
  const skeleton = typeof loading.type === "function" ? (loading.type as (p: unknown) => RenderNode)(loading.props) : loading;
  for (const [name, tree] of [["ready", ready], ["loading", skeleton]] as const) {
    const nodes = renderCells(expandNodes(tree));
    const bodies = nodes.filter((n) => n.type === "tbody");
    assert.strictEqual(bodies.length, 1, `${name}: one body`);
    assert.strictEqual(bodies[0].props?.className, "tbl-compact", `${name}: the body takes the compact atom`);
    const cells = renderCells(expandNodes(bodies[0])).filter((n) => n.type === "td");
    assert.ok(cells.length > 0, `${name}: the body carries cells`);
    for (const cell of cells) assert.doesNotMatch(String(cell.props?.className ?? ""), /\b(py|pt|pb)-/, `${name}: a cell keeps its block padding off`);
  }
});

describe("reportingHealthSummaryO: the closed line names only the fold's worst state, in one phrase", () => {
  const ready = (data: unknown): PayloadState<unknown> => ({ status: "ready", data });
  const channels = [{ attribution_source: "stop" }, { attribution_source: "subagent_stop" }];
  const attribution = (rate: number | null) => ready({ window_summary: { literal_omission_rate: rate, total_attributed: 80 } });
  const rows = [
    { name: "a silent channel outranks a high missing share, and is counted, not named", channel: ready({ channels, alerting: ["stop"] }), attribution: attribution(0.05), text: "1 channel silent" },
    { name: "two silent channels are counted in the plural", channel: ready({ channels, alerting: ["stop", "subagent_stop"] }), attribution: attribution(0.01), text: "2 channels silent" },
    { name: "a critical missing share with every channel recording", channel: ready({ channels, alerting: [] }), attribution: attribution(0.2), text: "Missing reports critical" },
    { name: "a high missing share with every channel recording", channel: ready({ channels, alerting: [] }), attribution: attribution(0.05), text: "Missing reports high" },
    { name: "a failed attribution read with every channel recording", channel: ready({ channels, alerting: [] }), attribution: { status: "error" } as PayloadState<unknown>, text: "Unavailable" },
    { name: "nothing wrong and everything read claims nothing", channel: ready({ channels, alerting: [] }), attribution: attribution(0.01), text: null },
    { name: "no channel and no attributed run claims nothing", channel: ready({ channels: [], alerting: [] }), attribution: attribution(null), text: null },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.strictEqual(helpers.reportingHealthSummaryO(row.channel, row.attribution), row.text);
    });
  }
});

test("selfReportSummaryO / loopEventsSummaryO: the summary counts what the section holds", () => {
  assert.strictEqual(
    helpers.selfReportSummaryO({ status: "ready", data: aboveFloor({ done: 190 }, 40) }),
    "160 of 200 self-reported",
    "the closed line names both populations, so the card's all-records counts reconcile with it",
  );
  // header meta cap → a six-digit window still fits one header line
  const wide = helpers.selfReportSummaryO({ status: "ready", data: aboveFloor({ done: 120000 }, 4000) });
  assert.ok(wide.length <= 32, `"${wide}" is ${wide.length} chars`);
  assert.strictEqual(helpers.loopEventsSummaryO({ status: "ready", data: { events: [{}, {}, {}] } }), "3 recent cycle events");
  assert.strictEqual(helpers.loopEventsSummaryO({ status: "ready", data: {} }), "0 recent cycle events");
});

// --- P5: the band's Needs-you count reaches the ledger rows it counts ---

test("Needs-you tile: jumps to the ledger's whole-window Needs-you heading, and only when there is something to reach", () => {
  const tiles = helpers.buildStatusBandTilesO(aboveFloor({ done: 150, fail: 50 }), 12);
  const attention = tileOf(tiles, "attention");
  const [needsYou] = helpers.buildLedgerSectionsO([{ id: 1, result: "fail" }], undefined, null);
  assert.ok(attention.jumpTo, "the attention tile names a jump target");
  assert.strictEqual(attention.jumpTo, needsYou.anchorId, "the target is the ledger's Needs-you section");

  const table = expandNodes(helpers.ResultTable({
    rows: [{ id: 1, result: "fail" }], sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {},
  }));
  const target = table.find((n) => n.props?.id === attention.jumpTo);
  assert.ok(target, "the ledger renders the jump target");
  // the target is the cell atom's group header → render it to read the cell it draws
  const heading = (typeof target!.type === "function" ? (target!.type as (props: unknown) => typeof target)(target!.props) : target)!;
  assert.strictEqual(heading.props!.role, "heading", "the target is a heading");
  assert.strictEqual(heading.props!.tabIndex, -1, "the heading can take focus without joining the tab order");

  const asRendered = (tile: BandTile) => helpers.BandStatValueO({ tile, isLoading: false, unloadedText: "—" });
  const live = asRendered(attention) as RenderNode;
  assert.strictEqual(live.type, "button", "a reachable count is an operable control");
  assert.strictEqual(live.props!.className, "link", "styled as a link, never a button tile");
  assert.strictEqual(typeof live.props!.onClick, "function");
  for (const count of [0, null]) {
    assert.notStrictEqual((asRendered({ ...attention, count }) as RenderNode).type, "button", `count ${count} offers no jump`);
  }
  const broken = tileOf(tiles, "broken");
  assert.strictEqual(asRendered(broken), String(broken.count), "a stat without a target is its plain count");
});

// spec 44084 §2.2: an unread count says it was not read in a look of its own, never a dash that reads as data
describe("BandStatValueO: an unread count names its state", () => {
  const tiles = helpers.buildStatusBandTilesO(aboveFloor({ done: 150, fail: 50 }), null);

  test("a count with no wait word of its own reads Not loaded in faint ink at the stat's own size", () => {
    const value = helpers.BandStatValueO({ tile: { ...tileOf(tiles, "broken"), count: null }, isLoading: false, unloadedText: null });
    const [mark] = expandNodes(value);
    assert.deepStrictEqual({ className: mark.props?.className, text: renderText(mark) }, { className: "text-faint", text: "Not loaded" });
  });

  const rows = [
    { name: "a needs-you read in flight reads Loading… in dim ink at body size", attentionState: { status: "loading" as const }, word: "Loading…" },
    { name: "a failed needs-you read reads Unavailable in dim ink at body size", attentionState: { status: "error" as const, error: "boom" }, word: "Unavailable" },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const band = helpers.StatusBandO({ analyticsState: { status: "ready", data: aboveFloor({ done: 190 }) }, attentionState: row.attentionState, windowDays: 30 });
      const stats = flattenNodes(band).find((n) => n.type === helpers.window.UI.StatRow)!.props!.stats as { key: string; value: unknown }[];
      const [word] = expandNodes(stats.find((stat) => stat.key === "attention")!.value);
      assert.deepStrictEqual({ className: word.props?.className, text: renderText(word) }, { className: "fs-body text-dim", text: row.word });
    });
  }
});

// design.md copy rule: a definition over a cap opens from a focusable ⓘ, never a hover-only title
describe("StatusBandO: the stat rules and the needs-you reasons open from the card's one ⓘ", () => {
  const data = aboveFloor({ done: 150, fail: 8, blocked: 4 });
  const tiles = helpers.buildStatusBandTilesO(data, 25);
  const band = helpers.StatusBandO({ analyticsState: { status: "ready", data }, attentionState: { status: "ready", data: { total: 25, parts: { flagged: 20, fail: 3, blocked: 0, open: 2 } } as { total: number } }, windowDays: 30 });
  const card = flattenNodes(band).find((n) => n.type === helpers.window.UI.Card)!;
  const info = card.props!.info as RenderNode;

  test("no stat carries a hover-only title", () => {
    const stats = flattenNodes(card).find((n) => n.type === helpers.window.UI.StatRow)!.props!.stats as { label: unknown; value: unknown }[];
    const titled = expandNodes(stats.flatMap((stat) => [stat.label, stat.value])).filter((n) => n.props?.title != null);
    assert.strictEqual(titled.length, 0);
  });

  test("the window is stated once, in the card sub-line", () => {
    assert.strictEqual(card.props!.sub, "Last 30 days");
  });

  test("the ⓘ names every stat's rule and counts every reason", () => {
    assert.strictEqual(info.type, helpers.BandRulesO, "the band rules are the card's ⓘ");
    const drawer = renderText(helpers.BandRulesO(info.props as never));
    for (const tile of tiles) {
      assert.ok(drawer.includes(tile.label), `the drawer names ${tile.key}`);
      assert.ok(drawer.includes(tile.hint), `the drawer states ${tile.key}'s rule`);
    }
    for (const reason of ["Flagged for review 20", "Failed or blocked 3", "Caveat still open 2"]) {
      assert.ok(drawer.includes(reason), `the drawer counts ${reason}: ${drawer}`);
    }
  });
});

test("focusLedgerSectionO: scrolls to and focuses the target, and reports a missing one", () => {
  const calls: string[] = [];
  const el = { scrollIntoView: () => calls.push("scroll"), focus: () => calls.push("focus") };
  assert.strictEqual(helpers.focusLedgerSectionO("x", { getElementById: (id) => (id === "x" ? el : null) }), true);
  assert.deepStrictEqual(calls, ["scroll", "focus"]);
  assert.strictEqual(helpers.focusLedgerSectionO("x", { getElementById: () => null }), false);
});

test("ledger row: the accessible name carries the word that tells Done from Closed", () => {
  const nameOf = (result: string, closedAt: string | null) => String(helpers.ResultTableRow({
    row: { id: 7, agent: "a", task_type: "feature", result, closed_at: closedAt },
    onRowClick: () => {},
    closure: { pendingIds: new Set(), closedOverrides: new Map() },
  }).props!["aria-label"]);
  assert.match(nameOf("done", null), /\bDone\b/);
  assert.match(nameOf("done_with_concerns", "2026-09-01T00:00:00Z"), /\bClosed\b/);
  assert.doesNotMatch(nameOf("done", null), /\bClosed\b/);
  assert.match(nameOf("done_with_concerns", null), /Done with caveats/);
});

// --- ledger layout: the page is the only vertical scroller; wide tables scroll sideways inside their card ---

const LEDGER_AGENT = "glass-atrium-dev-shell";
// the return type carries the optional summary so a loop over built rows can read it back
const ledgerRowOf = (result: string, extra: Record<string, unknown> = {}): LedgerRow & { agent: string; task_type: string; closed_at: string | null; summary?: string } => ({
  id: 11, agent: LEDGER_AGENT, task_type: "feature", result, closed_at: null, ...extra,
});
const renderLedgerRow = (row: ReturnType<typeof ledgerRowOf>) => helpers.ResultTableRow({
  row, onRowClick: () => {}, closure: { pendingIds: new Set(), closedOverrides: new Map() },
});
const textOf = (node: RenderNode): string => flattenNodes(node)
  .flatMap((n) => n.children.filter((c) => typeof c === "string" || typeof c === "number"))
  .join("");
// the ledger's body rows as their row components, unexpanded: the shared Table's bodies, read in its wide view
const ledgerBodyRowsO = (table: unknown): RenderNode[] => {
  const { Table } = helpers.window.UI as unknown as Record<string, unknown>;
  const node = flattenNodes(table).find((n) => n.type === Table);
  const view = { isStacked: false, columnCount: ((node?.props?.columns ?? []) as unknown[]).length };
  const bodies = (node?.props?.bodies ?? [{ rows: node?.props?.children ?? node?.children[0] }]) as { rows: unknown }[];
  return [...bodies].flatMap(({ rows }) => flattenNodes(typeof rows === "function" ? (rows as (v: unknown) => unknown)(view) : rows));
};
// the ledger's column headers, read from the shared Table's columns: a sortable header by its button label, the rest by text
const ledgerHeaderLabelsO = (table: unknown): string[] => {
  const { Table } = helpers.window.UI as unknown as Record<string, unknown>;
  const node = flattenNodes(table).find((n) => n.type === Table);
  const columns = (node?.props?.columns ?? []) as { label: unknown }[];
  return columns.map(({ label }) => {
    if (typeof label === "string") return label;
    const el = label as RenderNode;
    return el.props?.label != null ? String(el.props.label) : renderText(el).trim();
  });
};

test("ledger: each table sits in a clipped .tbl-wrap, never a scroller, so hidden names cannot stretch the page", () => {
  const ledger = helpers.ResultTable({
    rows: [ledgerRowOf("done")], sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {},
  });
  const failures = helpers.AgentFailureBodyO({
    state: {
      status: "ok",
      data: helpers.buildAnalyticsDataO({ by_agent_result: [{ agent: LEDGER_AGENT, result: "fail", count: 1 }], by_agent_top_10: [] }),
    } as unknown as PayloadState<unknown>,
    onRetry: () => {},
  });
  const nodes = [...expandNodes(ledger), ...expandNodes(failures)];
  const wraps = nodes.filter((n) => /\btbl-wrap\b/.test(String(n.props?.className ?? "")));
  assert.strictEqual(wraps.length, 2, "the ledger and the by-agent table each sit in a .tbl-wrap");
  const scrollers = nodes.filter((n) => /\boverflow-(x-|y-)?(auto|scroll)\b/.test(String(n.props?.className ?? "")));
  assert.deepEqual(scrollers.map((n) => n.props?.className), [], "no scroller wraps either table");
});

test("ledger: the ledger and the by-agent table grow with the page instead of capping their height", () => {
  const ledger = helpers.ResultTable({
    rows: [ledgerRowOf("done")], sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {},
  });
  const failures = helpers.AgentFailureBodyO({
    state: {
      status: "ok",
      data: helpers.buildAnalyticsDataO({ by_agent_result: [{ agent: LEDGER_AGENT, result: "fail", count: 1 }], by_agent_top_10: [] }),
    } as unknown as PayloadState<unknown>,
    onRetry: () => {},
  });
  const capped = [...expandNodes(ledger), ...expandNodes(failures)]
    .filter((n) => (n.props?.style as Record<string, unknown> | undefined)?.maxHeight != null);
  assert.deepStrictEqual(capped.map((n) => n.props?.className), []);
});

test("ledger: the rows form one Tab stop and keep their row semantics", () => {
  const rows = [ledgerRowOf("done", { id: 1 }), ledgerRowOf("fail", { id: 2 }), ledgerRowOf("done", { id: 3 })];
  const ledger = helpers.ResultTable({ rows, sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {} });
  const rendered = ledgerBodyRowsO(ledger)
    .filter((n) => n.props?.focusProps != null)
    .map((n) => helpers.ResultTableRow(n.props as Parameters<typeof helpers.ResultTableRow>[0]));
  assert.strictEqual(rendered.length, rows.length);
  assert.strictEqual(rendered.filter((tr) => tr.props!.tabIndex === 0).length, 1);
  assert.deepStrictEqual(rendered.map((tr) => tr.props!.role), rows.map(() => undefined));
});

test("ledger: every column header uses sentence case, never a raw field name", () => {
  const table = helpers.ResultTable({
    rows: [ledgerRowOf("done")], sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {},
  });
  const labels = ledgerHeaderLabelsO(table);
  assert.strictEqual(labels.length, 7);
  for (const label of labels) assert.match(label, /^[A-Z][a-z]*(?: [a-z]+)*$/, `header '${label}'`);
});

test("ledger row: a long summary keeps its full text for a CSS ellipsis and carries it as the title", () => {
  const summary = "Bounded the ledger inside its card so the page ends where its content ends, and truncated the summary with an ellipsis";
  const nodes = expandNodes(renderLedgerRow(ledgerRowOf("done", { summary })));
  const clip = nodes.find((n) => n.children.includes(summary));
  assert.ok(clip, "the summary is rendered in full, not cut in script");
  assert.match(String(clip!.props?.className), /\btruncate\b/);
  assert.ok(nodes.some((n) => n.type === "td" && n.props?.title === summary), "the cell title carries the full text");
});

test("ledger row and filter bar name the same value the same way", () => {
  const cellText = (row: RenderNode, index: number) => textOf(row.children[index] as RenderNode).trim();
  const axes = vm.runInContext("FILTER_AXES_O", helpers as unknown as vm.Context) as Array<{
    axis: string;
    options: Array<{ value: string; label: string }>;
  }>;
  const rows = [
    ...["done", "done_with_concerns", "fail", "blocked", "needs_context"].map((value) => ({ name: `result ${value}`, axis: "result", value, cell: 3 })),
    { name: "task type", axis: "task_type", value: "feature", cell: 2 },
  ];
  for (const row of rows) {
    const rendered = renderLedgerRow(ledgerRowOf(row.axis === "result" ? row.value : "done"));
    const option = axes.find((group) => group.axis === row.axis)?.options.find((o) => o.value === row.value);
    assert.ok(option, `${row.name}: the bar offers the value`);
    assert.strictEqual(cellText(rendered, row.cell), option.label, row.name);
  }
});

// --- drawer order, Needs-you cap, record fields, empty chart days ---

interface LedgerViewHelpers {
  buildLedgerSectionsO: (
    rows: LedgerRow[],
    closure?: ClosureState,
    needsYou?: { rows: LedgerRow[]; total: number } | null,
    needsYouCap?: number | null,
  ) => { key: string; heading: string; rows: LedgerRow[]; hiddenCount: number }[];
  getLedgerDisplayRowsO: (sections: { rows: LedgerRow[] }[]) => LedgerRow[];
  getDetailPositionLabelO: (rows: LedgerRow[], row: LedgerRow) => string;
  splitRecordFieldsO: (markdown: string) => { fields: { label: string; value: string }[]; body: string };
  dropAbsentSectionsO: (markdown: string) => string;
  splitLessonO: (markdown: string) => { lesson: string; body: string };
  getRecordFactO: (label: string, value: string) => { label: string; value: unknown; isMachine?: boolean };
  FileListO: (props: { files: string }) => RenderNode;
  getDetailFactsO: (row: Record<string, unknown>, detail: Record<string, unknown> | null, recordFields: { label: string; value: string }[]) => { label: string }[];
  AttributionLegend: () => RenderNode;
}
const view = helpers as unknown as LedgerViewHelpers;
const collectText = (nodes: RenderNode[]): string =>
  nodes.flatMap((n) => n.children.filter((c) => typeof c === "string" || typeof c === "number")).join(" ");

const needsYouRows = (count: number): LedgerRow[] => Array.from({ length: count }, (_, i) => ({ id: 100 + i, result: "fail" }));

test("buildLedgerSectionsO: a capped Needs-you shows the first N and counts the rest, a null cap shows all", () => {
  const rows = [...needsYouRows(12), { id: 1, result: "done" }];
  const [capped, routine] = sameRealm(view.buildLedgerSectionsO(rows, undefined, null, 10));
  assert.strictEqual(capped.rows.length, 10);
  assert.strictEqual(capped.hiddenCount, 2, "the rows the cap hides are counted, not dropped silently");
  assert.deepStrictEqual(sameRealm(routine.rows.map((r) => r.id)), [1], "the cap never moves a row into Routine");

  const [open] = sameRealm(view.buildLedgerSectionsO(rows, undefined, null, null));
  assert.strictEqual(open.rows.length, 12);
  assert.strictEqual(open.hiddenCount, 0);
});

test("buildLedgerSectionsO: the window heading counts the rows actually shown under the cap", () => {
  const [needsYou] = sameRealm(view.buildLedgerSectionsO([], undefined, {
    rows: needsYouRows(50), total: 1718,
  }, 10));
  assert.strictEqual(needsYou.heading, "Needs you · 10 of 1,718");
});

test("getDetailPositionLabelO: the drawer counts position in the grouped order the ledger displays", () => {
  // search order puts the routine row first; the ledger shows Needs-you first
  const searchRows: LedgerRow[] = [{ id: 1, result: "done" }, { id: 2, result: "fail" }, { id: 3, result: "blocked" }];
  const shown = view.getLedgerDisplayRowsO(view.buildLedgerSectionsO(searchRows));
  assert.deepStrictEqual(sameRealm(shown.map((r) => r.id)), [2, 3, 1]);
  assert.strictEqual(view.getDetailPositionLabelO(shown, shown[0]), "1 of 3", "the first displayed row reads as first");
  assert.strictEqual(view.getDetailPositionLabelO(shown, { id: 99, result: "done" }), "not in this list");
});

test("ResultTable: no Check column, and a capped Needs-you offers one control to show the rest", () => {
  let toggled = 0;
  const nodes = flattenNodes(helpers.ResultTable({
    rows: needsYouRows(12), sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {},
    needsYouCap: 10, onToggleNeedsYou: () => { toggled += 1; },
  }));
  const headerLabels = ledgerHeaderLabelsO(nodes);
  assert.ok(headerLabels.includes("Summary"), "the header row still renders");
  assert.ok(!headerLabels.includes("Check"), "the check verdict lives in the drawer, not a mostly-N/A column");

  // the toggle row is its own component — render it one level to read its control
  const toggle = ledgerBodyRowsO(nodes).find((n) => n.type === (helpers as unknown as Record<string, unknown>).NeedsYouToggleRowO)!;
  const buttons = flattenNodes((toggle.type as (p: unknown) => RenderNode)(toggle.props)).filter((n) => n.type === "button");
  assert.strictEqual(buttons.length, 1);
  assert.strictEqual(collectText([buttons[0]]).trim(), "Show 2 more", "the label counts the hidden rows");
  (buttons[0].props!.onClick as () => void)();
  assert.strictEqual(toggled, 1);
});

test("ResultTable: an expanded Needs-you past the cap offers to fold back to its first rows", () => {
  const nodes = flattenNodes(helpers.ResultTable({
    rows: needsYouRows(12), sort: "record_ts:desc", onSortChange: () => {}, onRowClick: () => {},
    needsYouCap: null, onToggleNeedsYou: () => {},
  }));
  const toggle = ledgerBodyRowsO(nodes).find((n) => n.type === (helpers as unknown as Record<string, unknown>).NeedsYouToggleRowO)!;
  const [button] = flattenNodes((toggle.type as (p: unknown) => RenderNode)(toggle.props)).filter((n) => n.type === "button");
  assert.strictEqual(collectText([button]).trim(), "Show first 10");
});

// body_md as hooks/track-outcome.sh → BODY_MD writes it: a bullet only for a set field, a placeholder body for an unset section
const getRecorderBodyMd = (bullets: string[], sections: { lesson?: string; concerns?: string; directiveHint?: string } = {}): string => [
  "# Outcome Record", "", ...bullets, "",
  "## Summary", "", "Moved the drawer onto one column.", "",
  "## Lesson", "", sections.lesson ?? "(not recorded)", "",
  "## Concerns", "", sections.concerns ?? "(none)", "",
  "## Directive Hint", "", sections.directiveHint ?? "(none)", "",
].join("\n");

test("splitRecordFieldsO: record fields become KV pairs, minus the ones the drawer already shows elsewhere", () => {
  const md = getRecorderBodyMd([
    "- **Agent**: glass-atrium-qa-code-reviewer", "- **Task type**: review", "- **Result**: done",
    "- **Correlation ID**: 2026-09-25T1150_x_9e1a", "- **Tool use**: actual=18 declared=20",
  ]);
  const { fields, body } = sameRealm(view.splitRecordFieldsO(md));
  assert.deepStrictEqual(fields, [{ label: "Tool use", value: "18 tool calls · 20 estimated" }], "the cid stays in references, an unset field is left out");
  assert.doesNotMatch(body, /Outcome Record|\*\*Agent\*\*/, "the bullet list leaves the narrative");
  assert.match(body, /## Summary/);
  assert.deepStrictEqual(sameRealm(view.splitRecordFieldsO("## Summary\n\nx")), { fields: [], body: "## Summary\n\nx" });
});

test("dropAbsentSectionsO: a recorder section shows exactly when the record holds its value, the Lesson included", () => {
  const held = { lesson: "Read the recorder before pinning its shape.", concerns: "F7 focus ring stays open", directiveHint: "User wanted the section dropped" };
  for (const isHeld of [true, false]) {
    const { lesson, body } = view.splitLessonO(view.dropAbsentSectionsO(getRecorderBodyMd(["- **Agent**: glass-atrium-dev-front"], isHeld ? held : {})));
    const name = isHeld ? "held" : "unset";
    assert.strictEqual(lesson, isHeld ? held.lesson : "", `${name}: the lifted Lesson`);
    assert.strictEqual(/^## Concerns$/m.test(body), isHeld, `${name}: the Concerns section`);
    assert.strictEqual(/^## Directive Hint$/m.test(body), isHeld, `${name}: the Directive Hint section`);
    assert.doesNotMatch(body, /\(none\)|\(not recorded\)/, `${name}: no placeholder text`);
    assert.match(body, /^## Summary\n\nMoved the drawer onto one column\.$/m, `${name}: a held section stays`);
  }
});

test("getRecordFactO: path-valued record fields read as machine strings, Files one path per line", () => {
  const paths = ["monitor/public/src/screens/outcomes.jsx", "monitor/test/outcomes.render-structure.e2e.test.ts"];
  const files = view.getRecordFactO("Files", paths.join(", "));
  const list = flattenNodes(view.FileListO((files.value as RenderNode).props as { files: string }));
  const machine = list.filter((n) => n.type === (helpers as unknown as { window: { UI: Record<string, unknown> } }).window.UI.MachineString);
  assert.deepStrictEqual(sameRealm(machine.map((n) => n.children.join(""))), paths, "every path its own machine string, in order");
  assert.strictEqual(list.filter((n) => n.type === "li").length, paths.length, "one list row per path");
  assert.strictEqual(view.getRecordFactO("Style Ref", "monitor/public/src/screens/runs.jsx").isMachine, true);
  assert.notStrictEqual(view.getRecordFactO("Effort", "high").isMachine, true, "a word value stays sans");
});

test("getDetailFactsO: an optional drawer fact shows exactly when the record holds its value", () => {
  const optional = ["Result", "Time", "Confidence", "Self-check", "Flagged for review", "QA score"];
  const full = {
    result: "done", record_ts: "2026-10-01T10:00:00Z", confidence: "high", metric_pass: true, review_flag: false,
    qa_score: "cov=4,ins=4,instr=5,clar=4", revision_count: 0, grader_verdict: "verified_pass",
  };
  const bare = { ...full, result: null, record_ts: null, confidence: null, metric_pass: null, review_flag: null, qa_score: null };
  const shown = (row: Record<string, unknown>) => {
    const labels = view.getDetailFactsO(row, null, []).map((fact) => fact.label);
    return optional.filter((label) => labels.includes(label));
  };
  assert.deepStrictEqual(shown(full), optional, "a held value shows its fact");
  assert.deepStrictEqual(shown(bare), [], "an absent value prints no fact, never a placeholder");
});

test("AttributionLegend: an empty day's two meanings are labelled — no records versus not read", () => {
  const text = collectText(flattenNodes(view.AttributionLegend()));
  assert.match(text, /No records/);
  assert.match(text, /Not read/);
});

// --- Results filter bar: one trigger per axis naming its value; Reset shows while a filter applies ---

describe("isFilterAppliedO: Reset shows for whatever resetFilter clears, never for the page-owned period", () => {
  const AXES = ["agent", "result", "review_flag", "task_type", "confidence", "metric_pass", "attribution_source", "q"];
  const rows = [
    { name: "defaults", filter: { days: 30 }, includeAll: false, isApplied: false },
    { name: "a period of its own", filter: { days: 7 }, includeAll: false, isApplied: false },
    { name: "the all-records scope", filter: { days: 30 }, includeAll: true, isApplied: true },
    ...AXES.map((axis) => ({ name: `the ${axis} axis set`, filter: { days: 30, [axis]: "x" }, includeAll: false, isApplied: true })),
  ];
  for (const row of rows) {
    test(row.name, () => assert.strictEqual(helpers.isFilterAppliedO(row.filter, row.includeAll), row.isApplied));
  }
});

describe("buildAgentOptionsO: All first, and the chosen agent is always one option under its display name", () => {
  const OTHER = "glass-atrium-dev-node";
  const rows = [
    { name: "chosen inside the facet set", agents: [LEDGER_AGENT, OTHER], chosen: LEDGER_AGENT, values: ["", LEDGER_AGENT, OTHER] },
    { name: "chosen outside the facet set (a hash link)", agents: [OTHER], chosen: LEDGER_AGENT, values: ["", LEDGER_AGENT, OTHER] },
    { name: "no agent chosen", agents: [OTHER], chosen: "", values: ["", OTHER] },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const options = sameRealm(helpers.buildAgentOptionsO(row.agents, row.chosen));
      assert.deepEqual(options.map((option) => option.value), row.values);
      assert.deepEqual(options.slice(1).map((option) => option.label), row.values.slice(1).map(helpers.window.UI.getAgentDisplayName));
    });
  }
});

describe("the Why words: the first reason that applies, in sentence case, with every reason behind it — a flag with its note, a Why word by name", () => {
  const rows = [
    { name: "a flagged row reads its reason", row: ledgerRowOf("done", { review_flag: true, review_flag_reasons: ["scope-excess"] }), label: "Outside declared scope", notes: [/^Outside declared scope: /] },
    { name: "a second flag counts after the first", row: ledgerRowOf("done", { review_flag: true, review_flag_reasons: ["overconfidence", "scope-excess"] }), label: "Overconfident +1", notes: [/Overconfident: /, /Outside declared scope: /] },
    { name: "an open caveat", row: ledgerRowOf("done_with_concerns"), label: "Caveat open", notes: [/^Caveat open$/] },
    { name: "a flag outranks an open caveat, whose name still follows", row: ledgerRowOf("done_with_concerns", { review_flag: true, review_flag_reasons: ["overconfidence"] }), label: "Overconfident", notes: [/^Overconfident: /, / · Caveat open$/] },
    { name: "a quarantined row", row: ledgerRowOf("done", { poisoned_window: true }), label: "Quarantined", notes: [/^Quarantined$/] },
    { name: "a budget-killed row", row: ledgerRowOf("fail", { attribution_source: "budget-truncation" }), label: "Budget-killed", notes: [/^Budget-killed$/] },
    { name: "quarantine outranks the budget kill", row: ledgerRowOf("done", { poisoned_window: true, attribution_source: "budget-truncation" }), label: "Quarantined", notes: [/^Quarantined · Budget-killed$/] },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const why = helpers.getNeedsYouReasonO(row.row, row.row.closed_at);
      assert.strictEqual(why?.label, row.label);
      for (const note of row.notes) assert.match(why?.note ?? "", note);
    });
  }
  const none = [
    { name: "a closed caveat", row: ledgerRowOf("done_with_concerns", { closed_at: "2026-09-01T00:00:00Z" }) },
    { name: "a failed row, whose Result cell says it", row: ledgerRowOf("fail") },
    { name: "a routine row", row: ledgerRowOf("done") },
  ];
  for (const row of none) {
    test(`${row.name} has no reason`, () => {
      assert.strictEqual(helpers.getNeedsYouReasonO(row.row, row.row.closed_at), null);
    });
  }
});

describe("Confidence vs. reality: the headline counts confident failures and empty rows are hidden", () => {
  const byCell = {
    "high|true": { count: 80 }, "high|false": { count: 12 }, "medium|true": { count: 100 },
    "low|true": { count: 8 }, "null|true": { count: 0 }, "null|false": { count: 0 },
  };
  test("confident but failed = the high-confidence fail cell over all records", () => {
    assert.deepStrictEqual(
      sameRealm(helpers.getConfidentFailedO({ total: 200, byCell })),
      { count: 12, share: 0.06 },
    );
    assert.strictEqual(helpers.getConfidentFailedO(null), null, "no crosstab → no headline");
  });
  test("a confidence row with no record in any column is dropped", () => {
    assert.deepStrictEqual(sameRealm(helpers.getCrosstabVisibleRowsO(byCell)), ["high", "medium", "low"]);
  });
});

// --- status band: each tile states its share change against the prior window ---

interface PriorTrendHelpers {
  fetchAttentionO: (days: number, signal?: AbortSignal) => Promise<{ total: number; priorTotal: number | null }>;
  buildAnalyticsUrlO: (days: number) => string;
  fetch: (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
}
const trendHelpers = helpers as unknown as PriorTrendHelpers;

// one child arrives as itself, as React passes it → a component reading a string child (DateRange) takes its real path
const getChildrenProp = (el: RenderNode): unknown => (el.children.length === 1 ? el.children[0] : el.children);

// function components expand → the text a reader sees, wherever a sub-component draws it.
// Sibling nodes join with a space, so a token in its own span leaves a double space beside it → whitespace folds to one.
const renderRawText = (node: unknown): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderRawText).join(" ");
  if (node === null || typeof node !== "object" || !("type" in node)) return "";
  const el = node as RenderNode;
  if (typeof el.type === "function") {
    return renderRawText((el.type as (p: unknown) => unknown)({ ...el.props, children: getChildrenProp(el) }));
  }
  return el.children.map(renderRawText).join(" ");
};
const renderText = (node: unknown): string => renderRawText(node).replace(/\s+/g, " ");

// the element tree with function components expanded → a span a sub-component draws is findable by its class
const expandNodes = (node: unknown): RenderNode[] => {
  if (Array.isArray(node)) return node.flatMap(expandNodes);
  if (node === null || typeof node !== "object" || !("type" in node)) return [];
  const el = node as RenderNode;
  if (typeof el.type === "function") {
    return expandNodes((el.type as (p: unknown) => unknown)({ ...el.props, children: getChildrenProp(el) }));
  }
  return [el, ...el.children.flatMap(expandNodes)];
};

const buildPriorWindow = (total: number, byResult: Record<string, number>) => ({
  period_start: "2026-08-02",
  period_end: "2026-09-01",
  total,
  reconstructed_total: 0,
  excluded_poisoned_count: 0,
  by_result: Object.entries(byResult).map(([result, count]) => ({ result, count, reconstructed_count: 0 })),
});

const buildBand = (prior: unknown, priorTotal: number | null): unknown => helpers.StatusBandO({
  analyticsState: {
    status: "ready",
    data: {
      overall: { total: 200, reconstructed_total: 0, excluded_poisoned_count: 0, prior_window: prior } as AnalyticsData["overall"],
      byResultCount: { done: 150, fail: 8, blocked: 4 },
    },
  },
  attentionState: { status: "ready", data: { total: 30, parts: { flagged: 30, fail: 0, blocked: 0, open: 0 }, priorTotal } as { total: number } },
  windowDays: 30,
});

// one band stat's own text, the ⓘ left out → a range or method there cannot pass for the stat's
const getTileText = (band: unknown, key: string): string => {
  const row = flattenNodes(band as RenderNode).find((n) => n.type === helpers.window.UI.StatRow);
  const stats = (row?.props!.stats ?? []) as { key: string; label: unknown; value: unknown; context: string | null }[];
  const stat = stats.find((entry) => entry.key === key);
  return stat ? `${renderText(stat.label)} ${renderText(stat.value)} ${stat.context ?? ""}` : "";
};
const BAND_KEYS = ["attention", "broken", "recorded", "done"];
const getBandText = (band: unknown): string => BAND_KEYS.map((key) => getTileText(band, key)).join(" | ");

test("Recorded: one label, one population — the band never reuses the attribution category's name", () => {
  const row = helpers.AttributionSummaryRow({ summary: { healthy_rate: 0.9 }, totalAttributed: 200 });
  const stats = flattenNodes(row).find((n) => n.type === helpers.window.UI.StatRow)!.props!.stats as { key: string; label: unknown }[];
  const healthyLabel = renderText(stats.find((stat) => stat.key === "healthy")!.label).trim();
  assert.ok(healthyLabel, "the attribution card draws a healthy label");
  const labels = helpers.buildStatusBandTilesO(aboveFloor({ done: 190 }, 40), 0).map((t) => t.label);
  assert.ok(!labels.includes(healthyLabel), `the band's writer-emitted tile must not read '${healthyLabel}'`);
});

describe("StatusBandO: every tile states one share delta, its comparison window inside the band's ⓘ", () => {
  const band = buildBand(buildPriorWindow(100, { done: 80, fail: 3, blocked: 3 }), 10);
  const tileText = (key: string): string => getTileText(band, key);
  const rows = [
    // 30/200 = 15% now vs 10/100 = 10%
    { name: "a share that rose states its signed points", key: "attention", delta: /\+5 pts\b/ },
    // Done: 150/200 = 75% vs 80/100 = 80%
    { name: "a share that fell states its signed points", key: "done", delta: /\u22125 pts\b/ },
    // Failed or blocked: 12/200 = 6% vs 6/100 = 6%
    { name: "an unchanged share reads as level", key: "broken", delta: /\bLevel\b/ },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const text = tileText(row.key);
      assert.match(text, row.delta);
      assert.doesNotMatch(text, /since|\bvs\b|08-02/, "the prior share and window stay out of the tile");
    });
  }
  test("a prior window under the low-N floor claims no comparison", () => {
    const small = getBandText(buildBand(buildPriorWindow(12, { done: 10, fail: 2 }), 2));
    assert.match(small, /No comparison/);
    assert.doesNotMatch(small, / pt\b|08-02/);
  });
  test("a response without a prior window draws no delta", () => {
    assert.doesNotMatch(getBandText(buildBand(undefined, null)), / pt\b|\bLevel\b|No comparison/);
  });
  test("an unread prior attention count leaves the Needs you tile without a delta", () => {
    const unread = buildBand(buildPriorWindow(100, { done: 80, fail: 3, blocked: 3 }), null);
    const heroText = getTileText(unread, "attention");
    assert.match(heroText, /Needs you/);
    assert.doesNotMatch(heroText, / pt\b|\bLevel\b|No comparison/, "an unread prior count is never read as zero");
    assert.match(getTileText(unread, "done"), /\u22125 pts/);
  });
  test("a share beside its own count drops the fraction", () => {
    assert.match(tileText("attention"), /\b15%/);
    assert.doesNotMatch(getBandText(band), /\(\d[\d,]*\/\d[\d,]*\)/);
  });
  test("the band's ⓘ names the comparison window whole in one nowrap span and the reasons' counting method", () => {
    const tiles = helpers.buildStatusBandTilesO({ overall: { total: 200 }, byResultCount: {} }, 30);
    const rules = helpers.BandRulesO({ tiles, reasons: [], priorRange: "08-02 – 08-31" });
    const ranges = expandNodes(rules).filter((n) => /\bwhitespace-nowrap\b/.test(String(n.props?.className ?? ""))
      && renderText(n) === "08-02 – 08-31");
    assert.strictEqual(ranges.length, 1, `nowrap range spans: ${ranges.length}`);
    assert.match(renderText(rules), /counted once, flags first/);
    assert.doesNotMatch(tileText("attention"), /counted once/, "the counting method sits in the ⓘ, not under the reasons");
  });
  test("without a prior window the band's ⓘ states no comparison window", () => {
    const tiles = helpers.buildStatusBandTilesO({ overall: { total: 200 }, byResultCount: {} }, 30);
    assert.doesNotMatch(renderText(helpers.BandRulesO({ tiles, reasons: [], priorRange: null })), /compar/i);
  });
});

describe("Task results reads opt into the prior window", () => {
  test("the cross-analysis read asks for the prior window over the same days", () => {
    const params = new URL(trendHelpers.buildAnalyticsUrlO(30), "http://x").searchParams;
    assert.strictEqual(params.get("days"), "30");
    assert.strictEqual(params.get("prior_window"), "1");
  });
  test("only the needs-you headline asks for the prior count, and its total is returned", async (t) => {
    const urls: string[] = [];
    const realFetch = trendHelpers.fetch;
    t.after(() => {
      trendHelpers.fetch = realFetch;
    });
    trendHelpers.fetch = async (url: string) => {
      urls.push(url);
      const isHead = !url.includes("review_flag");
      return { ok: true, json: async () => (isHead ? { total: 30, prior_window: { total: 11 } } : { total: 1 }) };
    };
    const attention = await trendHelpers.fetchAttentionO(30);
    assert.strictEqual(attention.priorTotal, 11);
    assert.deepStrictEqual(urls.map((u) => new URL(u, "http://x").searchParams.has("prior_window")), [true, false, false, false, false]);
  });
});

// --- ledger row: Why is its own ink column after Result, and the summary text starts its own cell ---

const ledgerCellsOf = (tr: RenderNode): RenderNode[] => expandNodes(tr).filter((n) => n.type === "td");

describe("ledger row: the Why cell names the reason in ink, a title only for what the cell does not read, and the Summary cell holds the text alone", () => {
  const rows = [
    { name: "an open caveat", row: ledgerRowOf("done_with_concerns", { summary: "Caveat" }), why: "Caveat open", title: undefined },
    { name: "a flagged row", row: ledgerRowOf("done", { summary: "Flagged", review_flag: true, review_flag_reasons: ["scope-excess", "overconfidence"] }), why: "Overconfident +1", title: /^Overconfident: .+ · Outside declared scope: / },
    { name: "a quarantined row killed by its budget", row: ledgerRowOf("done", { summary: "Held out", poisoned_window: true, attribution_source: "budget-truncation" }), why: "Quarantined", title: /^Quarantined · Budget-killed$/ },
    { name: "a routine row", row: ledgerRowOf("done", { summary: "Routine" }), why: "None", title: undefined },
  ];
  for (const { name, row, why, title } of rows) {
    test(name, () => {
      const rendered = renderLedgerRow(row);
      const cells = ledgerCellsOf(rendered);
      assert.strictEqual(cells.length, 7, "Time, Agent, Task type, Result, Why, Summary, actions");
      const [, , , , whyCell, summaryCell] = cells;
      assert.strictEqual(renderText(whyCell).trim(), why);
      assert.doesNotMatch(renderText(whyCell), /^flagged:/i);
      assert.match(String(whyCell.props?.className), /\bwhitespace-nowrap\b/, "the reason never wraps");
      assert.doesNotMatch(String(whyCell.props?.className), /\btruncate\b/, "the reason is never cut");
      if (title === undefined) assert.strictEqual(whyCell.props?.title, undefined, "a cell that reads its whole reason carries no hover title");
      else assert.match(String(whyCell.props?.title), title, "every reason that applies rides the title");
      assert.strictEqual(renderText(summaryCell).trim(), row.summary, "the summary starts the cell, no glyph or word before it");
      assert.strictEqual(expandNodes(summaryCell).filter((n) => n.type === "svg" || n.props?.role === "img").length, 0);
      if (why !== "None") assert.match(String(rendered.props!["aria-label"]), new RegExp(why.replace("+", "\\+")));
    });
  }
});

// design.md copy rule: a definition opens from the card's focusable ⓘ, never a hover-only title
describe("Results card: the Why words' definitions open from the card's ⓘ, wording as it was", () => {
  const card = flattenNodes(helpers.ResultTableCard({
    state: { status: "ready" }, rows: [ledgerRowOf("done_with_concerns")], totalMatched: 1, page: 0, limit: 50, sort: "record_ts:desc", filter: { days: 30 },
    closure: { pendingIds: new Set(), closedOverrides: new Map() }, needsYou: null, needsYouCap: 10,
  })).find((n) => n.props?.title === "Results")!;
  const info = card.props!.info as RenderNode;

  test("the ⓘ lists the three Why words in reason order, each with its sentence", () => {
    assert.strictEqual(info.type, helpers.window.UI.StatNotes, "the shared label — sentence notes");
    // the terms originate in the vm realm → copy them out before comparing
    const terms = Array.from(info.props!.stats as { label: string; info: string }[], ({ label, info: sentence }) => `${label}: ${sentence}`);
    assert.deepStrictEqual(terms, [
      "Caveat open: done, with a caveat not yet closed",
      "Quarantined: left out of analysis stats",
      "Budget-killed: hit its budget before reporting",
    ]);
  });

  test("the drawer keeps the shared name", () => {
    assert.strictEqual(card.props!.infoLabel, undefined);
  });

  test("no Why word's definition is left in a hover title", () => {
    const rows = [
      ledgerRowOf("done_with_concerns"),
      ledgerRowOf("done", { poisoned_window: true }),
      ledgerRowOf("fail", { attribution_source: "budget-truncation" }),
      ledgerRowOf("done_with_concerns", { poisoned_window: true, attribution_source: "budget-truncation", review_flag: true, review_flag_reasons: ["overconfidence"] }),
    ];
    for (const row of rows) {
      const note = helpers.getNeedsYouReasonO(row, null)?.note ?? "";
      assert.doesNotMatch(note, /not yet closed|analysis stats|before reporting/, `${note} names the reasons only`);
    }
  });
});

describe("ledger row: only an open caveat offers Close caveat, a quiet button in the row's action cell", () => {
  const closureOf = (pending: number[]) => ({ pendingIds: new Set(pending), closedOverrides: new Map(), onMarkClosed: () => {} });
  const buttonsOf = (row: ReturnType<typeof ledgerRowOf>, pending: number[] = []) =>
    expandNodes(helpers.ResultTableRow({ row, onRowClick: () => {}, closure: closureOf(pending) })).filter((n) => n.type === "button");
  const rows = [
    { name: "an open caveat", row: ledgerRowOf("done_with_concerns"), pending: [], labels: ["Close caveat"] },
    { name: "an open caveat being closed", row: ledgerRowOf("done_with_concerns"), pending: [11], labels: ["Closing…"] },
    { name: "a closed caveat", row: ledgerRowOf("done_with_concerns", { closed_at: "2026-09-01T00:00:00Z" }), pending: [], labels: [] },
    { name: "a failed row", row: ledgerRowOf("fail"), pending: [], labels: [] },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const buttons = buttonsOf(row.row, row.pending);
      assert.deepStrictEqual(buttons.map((button) => renderText(button).trim()), row.labels);
      for (const button of buttons) {
        assert.strictEqual(expandNodes(button).filter((n) => n.type === "svg").length, 0, "a word, no circle-check icon");
        assert.match(String(button.props?.className), /\bghost\b/);
      }
    });
  }
});

// --- sub-tables: numeric columns right-aligned, tabular and one line, every typeface as it was ---

const B5_CLASSES = ["text-right", "tabular-nums", "whitespace-nowrap"];
const assertB5 = (node: RenderNode, what: string): void => {
  const className = String(node.props?.className ?? "");
  // a .tbl cell's num class is the B5 trio as one class (base.css .tbl td.num); any other node spells the trio out
  const isTableCell = node.type === "td" || node.type === "th";
  if (isTableCell && className.split(/\s+/).includes("num")) return;
  for (const cls of B5_CLASSES) assert.ok(className.split(/\s+/).includes(cls), `${what} lacks ${cls}: "${className}"`);
  assert.doesNotMatch(className, /\btext-center\b/, `${what} is centred`);
};

describe("sub-tables: every numeric value and its header are right-aligned, tabular and one line (B5)", () => {
  const sub = helpers as unknown as Record<string, (arg: unknown) => unknown>;

  test("by-agent failures: the count columns and the failure-rate share", () => {
    const failures = helpers.AgentFailureBodyO({
      state: {
        status: "ok",
        data: helpers.buildAnalyticsDataO({
          by_agent_result: [{ agent: LEDGER_AGENT, result: "fail", count: 3 }, { agent: LEDGER_AGENT, result: "done", count: 30 }],
          by_agent_top_10: [],
        }),
      } as unknown as PayloadState<unknown>,
      onRetry: () => {},
    });
    const nodes = expandNodes(failures);
    const heads = nodes.filter((n) => n.type === "th");
    assert.strictEqual(heads.length, 6);
    // own-face cells read left at zero specificity (base.css) → the agent head stays left by carrying no right-align class
    const table = nodes.find((n) => n.type === "table")!;
    assert.match(String(table.props?.className), /\btbl--own-face\b/, "the table reads its cells left");
    assert.doesNotMatch(String(heads[0].props?.className ?? ""), /\b(num|text-right)\b/, "the agent column stays left");
    heads.slice(1).forEach((th) => assertB5(th, `header "${renderText(th).trim()}"`));

    const cells = nodes.filter((n) => n.type === "td");
    assert.strictEqual(cells.length, 6);
    // the rate cell holds a bar → its share, not the cell, carries the alignment, and it ends the cell
    const [, rateCell, ...countCells] = cells;
    countCells.forEach((td) => assertB5(td, `cell "${renderText(td).trim()}"`));
    const rateLine = expandNodes(rateCell).find((n) => n.type === "div")!;
    const isDrawn = (child: unknown) => child !== null && child !== false && child !== undefined;
    const share = rateLine.children.filter(isDrawn).at(-1) as RenderNode;
    assert.strictEqual(renderText(share.children.filter(isDrawn).at(-1) as RenderNode).trim(), "9.1%", "the share ends the rate cell");
    // the share's slot inherits the right alignment of its num cell (.tbl td.num), and keeps its figures tabular on one line
    assert.ok(String(rateCell.props?.className ?? "").split(/\s+/).includes("num"), "the rate cell aligns right as a num cell");
    for (const cls of ["tabular-nums", "whitespace-nowrap"]) assert.match(String(share.props?.className), new RegExp(`\\b${cls}\\b`), `the share keeps ${cls}`);
    assert.doesNotMatch(String(share.props?.className), /\bfont-mono\b/, "the share reads in the sans face, its digits tabular");
  });

  test("the cross table: no centred count, header, cell or total", () => {
    const crosstab = sub.buildCrosstabO([
      { confidence: "high", metric_pass: true, count: 9_000, is_polar_mismatch: false },
      { confidence: "high", metric_pass: false, count: 12, is_polar_mismatch: true },
    ]);
    const nodes = expandNodes(sub.CrosstabBody({ state: { status: "ok", data: { crosstab } }, onRetry: () => {} }));
    const table = nodes.find((n) => n.type === "table");
    assert.ok(table, "a ready cross table renders");
    const tableNodes = expandNodes(table);
    assert.doesNotMatch(String(table.props?.className), /\bfont-mono\b/, "figures read in the sans face, tabular through .num");
    for (const n of tableNodes) assert.doesNotMatch(String(n.props?.className ?? ""), /\b(text|justify)-center\b/);
    const colHeads = tableNodes.filter((n) => n.type === "th" && n.props?.scope === "col");
    assert.strictEqual(renderText(colHeads[0]).trim(), "Confidence \\ self-check", "sentence-case label column head");
    // .tbl th.num / td.num → right-aligned, tabular, one line (base.css), the B5 trio as one class
    for (const n of [...colHeads.slice(1), ...tableNodes.filter((n) => n.type === "td")]) {
      assert.ok(String(n.props?.className ?? "").split(/\s+/).includes("num"), `"${renderText(n).trim()}" lacks num`);
    }
  });

  test("the cross table's total rides the table foot, after its confidence rows", () => {
    const crosstab = sub.buildCrosstabO([
      { confidence: "high", metric_pass: true, count: 30, is_polar_mismatch: false },
      { confidence: "low", metric_pass: false, count: 7, is_polar_mismatch: false },
    ]);
    const nodes = expandNodes(sub.CrosstabBody({ state: { status: "ok", data: { crosstab } }, onRetry: () => {} }));
    const groups = nodes.filter((n) => n.type === "tbody" || n.type === "tfoot");
    assert.deepStrictEqual(groups.map((n) => n.type), ["tbody", "tfoot"]);
    const bodyLabels = expandNodes(groups[0]).filter((n) => n.type === "th").map((th) => renderText(th).trim());
    assert.deepStrictEqual(bodyLabels, ["high", "low"], "only rows holding a record, total excluded");
    const footCells = expandNodes(groups[1]).filter((n) => n.type === "th" || n.type === "td").map((c) => renderText(c).trim());
    assert.deepStrictEqual(footCells, ["Total", "30", "7", "0", "37"], "column totals, then the grand total");
  });
});

// --- "nothing" and number forms (spec 44084 §2): None / 0 / Not loaded, never a dash or a dot ---

type FormHelpers = Record<string, (...args: unknown[]) => unknown>;
const forms = helpers as unknown as FormHelpers;
const TABLE_VIEW = { isStacked: false, columnCount: 6 };
const faintTexts = (node: unknown): string[] =>
  expandNodes(node).filter((n) => /\btext-faint\b/.test(String(n.props?.className ?? ""))).map((n) => renderText(n).trim());

test("an open-caveat count outside the loaded top 10 reads Not loaded with its cause, a loaded zero reads 0", () => {
  const unread = forms.OpenCaveatCellO({ count: null, view: TABLE_VIEW });
  assert.deepEqual(faintTexts(unread), ["Not loaded"]);
  assert.match(String(expandNodes(unread).find((n) => n.props?.title)?.props?.title), /top 10 agents/, "the cause rides the hover title");
  assert.strictEqual(renderText(forms.OpenCaveatCellO({ count: 0, view: TABLE_VIEW })).trim(), "0");
});

test("an empty cross-tab cell reads 0 in faint ink, a filled one in ink", () => {
  const rows = [
    { name: "empty", count: 0, faint: ["0"] },
    { name: "filled", count: 12, faint: [] as string[] },
  ];
  for (const row of rows) {
    const cell = forms.CrosstabCell({ view: TABLE_VIEW, cell: { count: row.count, isPolar: false }, max: 40, rowLabel: "high", colLabel: "fail" });
    assert.ok(!renderText(cell).includes("·"), `${row.name}: no dot`);
    assert.deepEqual(faintTexts(cell), row.faint, row.name);
    assert.match(renderText(cell), new RegExp(`\\b${row.count}\\b`), `${row.name}: the count shows`);
  }
});

test("a rate over no records reads None, a measured one at most one decimal unless its column fixes the precision", () => {
  const rows = [
    { name: "no denominator", args: [null], text: null },
    { name: "a stat drops the .0", args: [0.5], text: "50%" },
    { name: "a near-zero rate never reads 0%", args: [0.0002], text: "<0.1%" },
    { name: "a column keeps its one decimal", args: [1, 1], text: "100.0%" },
  ];
  for (const row of rows) assert.strictEqual(forms.formatRateO(...row.args), row.text, row.name);
});

test("attribution day labels and ledger times use the dash day form", () => {
  // a top-level const alias stays off the context object → read it back through the module's own scope
  const attributionDayLabelO = vm.runInContext("attributionDayLabelO", helpers as unknown as vm.Context) as (day: string) => string;
  assert.strictEqual(attributionDayLabelO("2026-11-14"), "11-14");
  assert.match(String(forms.formatTimestampO("2026-11-14T04:20:00.000Z")), /^\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.strictEqual(forms.formatTimestampO(null), null, "no record time → the caller shows None");
});

test("a task type with no graded records reads 0, never a dash", () => {
  const bar = forms.TaskTypeGraderBarO({ row: { task_type: "plan", total: 0 }, maxTotal: 10, isMuted: false });
  const text = renderText(bar);
  assert.ok(!text.includes("—"), text);
  assert.match(text, /\b0\s*$/, text);
});
