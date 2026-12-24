// Unit pins for the PURE derivations behind the cost screen's decision tier (screens/cost.jsx):
// the spend alarm rows' triggers and held state, the stat-1 hot verdict, the window-total delta rule, the session Other-row
// rollup. Each pins a relationship the composition rests on, not a sampled pair.
//
// Runner: npx tsx --test test/cost.client.unit.test.ts
// Sandbox harness (esbuild + node:vm over the real shipped cost.jsx): client-sandbox.ts.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { buildScreenSandbox } from "./client-sandbox.js";
import { collectText, createReactStub, findNodes, loadDataGlobals, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const COST_SRC = resolve(__dirname, "../public/src/screens/cost.jsx");
const PRICING_SRC = resolve(__dirname, "../public/src/data/pricing.js");

type PanelStatus = "loading" | "error" | "empty" | "unavailable" | "ready";

interface PanelState {
  status: string;
  data: unknown;
  error: string | null;
  busy?: boolean;
  key?: string | null;
  pendingKey?: string | null;
}

// the newest trend day outside its rolling band — its figure, its day and the band it left
interface OutsideDay {
  actual: number;
  fullDate: string;
  lowerBand: number;
  upperBand: number;
}

interface HotVerdict {
  todayCost: number | null;
  normalDaily: number | null;
  ratio: number | null;
  paceCost: number | null;
  paceRatio: number | null;
  isHot: boolean;
  isPaceHot: boolean;
}

interface AlarmRow {
  key: string;
  tone: string;
  title: string;
  detail: string | null;
  isHeld: boolean;
}

interface HeldReads {
  kpi: boolean;
  trend: boolean;
  parseError: boolean;
}

interface WindowTotal {
  total: number | null;
  delta: number | null;
  prior: { days: number; period_end: string } | null;
  avgDaily: number | null;
  peakCost: number | null;
  isEmpty: boolean;
}

interface SessionRollup {
  top: ReadonlyArray<{ session_id: string; total_cost_usd: number }>;
  other: { count: number; cost_usd: number } | null;
  total: number;
}

interface ModelTokenRow {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

interface CostHelpers {
  window: {
    getTokenRate?: (model: string) => Record<string, number> | null;
    UI: {
      CARD_SLOTS: Record<"S" | "M" | "L", { rowCount: number; plotPx: number }>;
      INITIAL_REGION_STATE: PanelState;
      formatUsdCompact: (value: number | null) => string;
      getDisplayTimezone: () => string;
      setDisplayTimezone: (zone: string) => void;
      getFreshnessState: (input: {
        at: string | null;
        regions: ReadonlyArray<PanelState>;
        now: number;
      }) => string;
      getFreshnessVerdict: (input: Record<string, unknown>) => { tone: string; label: string };
    };
  };
  computeAlarmRows: (input: {
    hot: HotVerdict;
    outsideDay: OutsideDay | null;
    parseError: { crit: number; total: number };
    heldReads: HeldReads;
  }) => AlarmRow[];
  isRegionHeldC: (state: PanelState) => boolean;
  computeHotVerdict: (kpi: Record<string, unknown>) => HotVerdict;
  computeWindowTotal: (state: PanelState) => WindowTotal;
  getShownDays: (state: PanelState, requestedDays: number) => number;
  computeCacheShare: (state: PanelState) => {
    share: number | null;
    cacheCost: number | null;
    isEmpty: boolean;
  };
  getParseErrorDayCounts: (state: PanelState) => { crit: number; total: number };
  getLatestOutsideBandC: (state: PanelState) => OutsideDay | null;
  rollupSessionRows: (
    sessions: ReadonlyArray<{ session_id: string; total_cost_usd: number }>,
    topN: number,
  ) => SessionRollup;
  getModelTokenDetail: (row: ModelTokenRow) => string;
  getSpendConcentration: (
    sessions: ReadonlyArray<{ session_id: string; total_cost_usd: number }>,
    topN: number,
  ) => { count: number; share: number } | null;
  turnStopReasonMeta: (reason: string | null) => { label: string; raw: string; desc: string };
  getStatStatus: (state: PanelState, value: unknown, isEmpty: boolean) => PanelStatus;
  getStatNote: (status: PanelStatus, unavailableNote: string) => string;
  getFreshnessInputC: (
    asOfAt: string | null,
    panelStates: ReadonlyArray<PanelState>,
  ) => { at: string | null; regions: ReadonlyArray<PanelState> };
  runFetchC: (
    url: string,
    request: AbortController,
    setter: (update: (prev: PanelState) => PanelState) => void,
    onReceived?: () => void,
  ) => Promise<void>;
  getCostSourceFailuresC: (states: Record<string, PanelState>) => {
    banner: { sources: string[]; error: string } | null;
    speakers: Map<string, string>;
  };
  fetch: (url: string, init?: unknown) => Promise<unknown>;
  getModelLabelC: (model: string | null | undefined) => string;
  getClampedInstantC: (iso: string | null | undefined, nowMs: number) => string | null;
  getSessionShortId: (id: string) => string;
  getSessionFactsC: (
    session: Record<string, unknown>,
    nowMs: number,
  ) => ReadonlyArray<readonly [string, string]>;
  getStopReasonSessionShare: (sessionCount: number, population: number) => number | null;
  markPartialDay: (rows: ReadonlyArray<{ actual: number }>) => ReadonlyArray<{
    actual: number;
    isPartial: boolean;
    completeCost: number | null;
    partialCost: number | null;
  }>;
  getUsdAxisFormatter: (maxValue: number) => (value: number) => string;
  getParseErrorChartRows: (
    rows: readonly { event_date: string; error_count: number; total_count: number; error_ratio: number }[],
  ) => { error_count: number; threshold_count: number; isCrit: boolean }[];
  getNoDataLabelC: (values: readonly (number | null)[]) => string | null;
  getCacheTicks: (domain: readonly [number, number]) => number[];
  getUsdTicksC: (maxValue: number) => number[];
  getFlatCacheRate: (rows: readonly { rate_pct: number | null }[]) => number | null;
  getCacheTotalNoteC: (input: { listTotal: number; days: number }) => string;
  formatNormalRangeC: (row: { lowerBand: number; upperBand: number }) => string;
  getTokenAxisFormatter: (maxValue: number) => (value: number) => string;
  computeTokenShares: (
    points: readonly Record<string, number>[],
  ) => ReadonlyArray<{ key: string; label: string; total: number; share: number }> | null;
  getTokenStackOrder: (
    shares: ReadonlyArray<{ key: string; total: number }>,
  ) => ReadonlyArray<{ key: string; total: number }>;
  getSpendAlarmCopyC: (hot: HotVerdict, outsideDay: OutsideDay | null) => { title: string; detail: string | null };
  getSessionTurnStat: (
    turns: { avg_turns_per_session?: number; turn_session_count?: number },
    sessionPopulation: number,
  ) => { label: string; value: string | null; context: string };
  getTrendReadout: (
    row: {
      fullDate: string;
      actual: number | null;
      isPartial: boolean;
      rollingMean?: number | null;
      lowerBand?: number | null;
      upperBand?: number | null;
    },
    bandOn: boolean,
  ) => string;
}

const cost = await buildScreenSandbox<CostHelpers>(COST_SRC);

// buildModelCostRows prices each row through the shipped catalog global, which the browser
// loads from its own script and the sandbox does not. Flat rates keep the split a pure
// token-share computation, so the cache-share relationship stays the thing under test.
cost.window.getTokenRate = () => ({ input: 1, output: 1, cache_read: 1, cache_creation: 1 });

// The renders that price rows keep that flat lookup and take the shipped category list beside it, as the page's
// import of pricing.js does — the By token type split reads the list, not the lookup.
const { TOKEN_CATEGORY_RATES } = await loadDataGlobals(PRICING_SRC);
const FLAT_PRICING = {
  getTokenRate: () => ({ input: 1, output: 1, cache_read: 1, cache_creation: 1 }),
  TOKEN_CATEGORY_RATES,
};

// vm-realm arrays carry the sandbox's own Array.prototype, so a host-side deep compare
// fails on the prototype alone — copy into a host array before comparing.
function getKeys(rows: ReadonlyArray<AlarmRow>): string[] {
  return [...rows].map((r) => r.key);
}

const ready = (data: unknown): PanelState => ({ status: "ready", data, error: null, busy: false });
const loading: PanelState = { status: "loading", data: null, error: null, busy: true };
const failed: PanelState = { status: "error", data: null, error: "HTTP 500 Internal Server Error", busy: false };

// Fetched at UTC noon in a UTC day bucket → 12 hours of the day remain.
const NOON_UTC = "2026-01-10T12:00:00.000Z";
const NOON_HOURS_LEFT = 12;

// kpi payload for a chosen today-vs-normal ratio: the normal is the 7-day cost over 7.
// The burn rate is solved so so-far spend + burn × hours left lands on the chosen pace ratio.
function getKpiAtRatio(ratio: number, paceRatio: number | null): Record<string, unknown> {
  const week7Cost = 70;
  const normalDaily = week7Cost / 7;
  return {
    window_7d_cost_usd: week7Cost,
    today_cost_usd: normalDaily * ratio,
    burn_rate_3h_usd_per_hour:
      paceRatio === null ? null : ((paceRatio - ratio) * normalDaily) / NOON_HOURS_LEFT,
    day_bucket_timezone: "UTC",
    fetched_at: NOON_UTC,
  };
}

function getTrendPoints(costs: readonly number[]): PanelState {
  return ready({ points: costs.map((c, i) => ({ day: `d${i}`, cost_usd: c })) });
}

// a week at $4–$6, then $10.50 on 11-16 → above mean + 2σ of its 7-day window ($5.79 + 2 × $2.14 = $10.06; lower $1.51)
const OUTSIDE_TREND = ready({
  points: [4, 6, 4, 6, 4, 6, 10.5].map((c, i) => ({ date: `2026-11-${10 + i}`, cost_usd: c, session_count: 1 })),
});
const RANGE_ONLY_TITLE = "$10.50 on 11-16, outside its 7-day normal range";
const OUTSIDE_DAY = cost.getLatestOutsideBandC(OUTSIDE_TREND);
const RANGE_ONLY_DETAIL = "Normal range $1.51 \u2013 $10.06";

// every read current → no row reads Last known
const FRESH_READS: HeldReads = { kpi: false, trend: false, parseError: false };

const CALM: HotVerdict = {
  todayCost: 1,
  normalDaily: 1,
  ratio: 1,
  paceCost: 1,
  paceRatio: 1,
  isHot: false,
  isPaceHot: false,
};

test("no alarm row renders without a trigger, each trigger alone fires the one spend row, and the parse-error row follows it", () => {
  assert.strictEqual(
    cost.computeAlarmRows({ hot: CALM, outsideDay: null, parseError: { crit: 0, total: 9 }, heldReads: FRESH_READS })
      .length,
    0,
    "no trigger must render zero rows — the list is not rendered when calm",
  );

  const hotTriggers: ReadonlyArray<readonly [string, Partial<HotVerdict>, boolean]> = [
    ["so-far ratio", { isHot: true }, false],
    ["pace ratio", { isPaceHot: true }, false],
    ["latest day outside band", {}, true],
  ];
  for (const [name, hotDelta, outsideBand] of hotTriggers) {
    const rows = cost.computeAlarmRows({
      hot: { ...CALM, ...hotDelta },
      outsideDay: outsideBand ? OUTSIDE_DAY : null,
      parseError: { crit: 0, total: 9 },
      heldReads: FRESH_READS,
    });
    assert.deepStrictEqual(getKeys(rows), ["hot"], name);
    assert.ok(rows[0]!.title.length > 0, `${name} must state itself in words`);
  }

  const withParse = cost.computeAlarmRows({
    hot: { ...CALM, isHot: true },
    outsideDay: null,
    parseError: { crit: 3, total: 9 },
    heldReads: FRESH_READS,
  });
  assert.deepStrictEqual(
    getKeys(withParse),
    ["hot", "parse-error"],
    "the parse-error row is conditional and follows the hot row",
  );
  assert.match(
    withParse[1]!.title,
    /\b3 of 9\b/,
    "the parse-error row states its count beside the population it came from — never a count alone",
  );
});

test("a payload that failed or never arrived fires no alarm row", () => {
  for (const state of [loading, failed]) {
    const counts = cost.getParseErrorDayCounts(state);
    assert.strictEqual(counts.crit, 0, `${state.status} crit`);
    assert.strictEqual(counts.total, 0, `${state.status} population`);
    assert.strictEqual(cost.getLatestOutsideBandC(state), null, state.status);
  }
  // Below the rolling window the band has no answer, and no answer must not fire a spend row.
  assert.strictEqual(cost.getLatestOutsideBandC(getTrendPoints([1, 9, 1])), null);
});

test("the so-far verdict follows the so-far ratio alone, and a hot pace sets only the pace verdict", () => {
  const hotSoFar = cost.computeHotVerdict(getKpiAtRatio(2, null));
  assert.strictEqual(hotSoFar.isHot, true);
  assert.strictEqual(hotSoFar.isPaceHot, false);

  const hotPaceOnly = cost.computeHotVerdict(getKpiAtRatio(0.1, 2));
  assert.strictEqual(hotPaceOnly.isHot, false, "a hot pace must not make the so-far verdict hot");
  assert.strictEqual(hotPaceOnly.isPaceHot, true);

  // The cut is a threshold, so it holds across the class, not at one hand-picked value.
  for (const ratio of [0.5, 1, 1.24]) {
    assert.strictEqual(cost.computeHotVerdict(getKpiAtRatio(ratio, null)).isHot, false, `${ratio}`);
  }
  for (const ratio of [1.25, 2, 10]) {
    assert.strictEqual(cost.computeHotVerdict(getKpiAtRatio(ratio, null)).isHot, true, `${ratio}`);
  }
});

test("the spend title always carries the so-far amount and adds the pace clause only when measured", () => {
  const withPace = cost.getSpendAlarmCopyC(cost.computeHotVerdict(getKpiAtRatio(1.5, 2)), null);
  assert.match(withPace.title, /so far today/);
  assert.match(withPace.title, /on pace for/);

  const withoutPace = cost.getSpendAlarmCopyC(cost.computeHotVerdict(getKpiAtRatio(1.5, null)), null);
  assert.match(withoutPace.title, /so far today/);
  assert.doesNotMatch(withoutPace.title, /pace/, "a missing burn rate must drop the clause, not guess it");
});

test("the pace lands today's spend so far plus the burn over the hours left, never below what is spent", () => {
  const normalDaily = 10;
  const today = 6.3; // 63% already spent
  const burn = (0.31 * normalDaily) / 24; // a 3h burn that alone extrapolates to 31% of a day

  for (const hour of [0, 6, 12, 18, 23]) {
    const fetchedAt = new Date(Date.UTC(2026, 0, 10, hour)).toISOString();
    const hot = cost.computeHotVerdict({
      window_7d_cost_usd: normalDaily * 7,
      today_cost_usd: today,
      burn_rate_3h_usd_per_hour: burn,
      day_bucket_timezone: "UTC",
      fetched_at: fetchedAt,
    });
    const expected = (today + burn * (24 - hour)) / normalDaily;
    assert.ok(hot.paceRatio !== null && Math.abs(hot.paceRatio - expected) < 1e-9, `${hour}h: ${hot.paceRatio}`);
    assert.ok(hot.paceRatio >= hot.ratio!, `${hour}h: the pace cannot undercut the spend already made`);
  }
});

test("the hours left are read in the day bucket's zone, and an unreadable instant or zone drops the pace", () => {
  const base = { window_7d_cost_usd: 70, today_cost_usd: 5, burn_rate_3h_usd_per_hour: 1, fetched_at: NOON_UTC };
  const utc = cost.computeHotVerdict({ ...base, day_bucket_timezone: "UTC" });
  const kst = cost.computeHotVerdict({ ...base, day_bucket_timezone: "Asia/Seoul" }); // 21:00 KST → 3h left

  assert.ok(Math.abs(utc.paceRatio! - (5 + 12) / 10) < 1e-9);
  assert.ok(Math.abs(kst.paceRatio! - (5 + 3) / 10) < 1e-9);

  for (const broken of [{ day_bucket_timezone: "Not/AZone" }, { day_bucket_timezone: "UTC", fetched_at: "x" }, {}]) {
    // so far at 2× the average → the row fires on the so-far leg alone, so its title can only lose the pace
    const hot = cost.computeHotVerdict({ window_7d_cost_usd: 70, today_cost_usd: 20, burn_rate_3h_usd_per_hour: 1, ...broken });
    assert.strictEqual(hot.paceRatio, null, JSON.stringify(broken));
    assert.strictEqual(hot.paceCost, null, JSON.stringify(broken));
    assert.doesNotMatch(cost.getSpendAlarmCopyC(hot, null).title, /pace/);
  }
});

test("a missing or unusable kpi figure stays null rather than collapsing to zero", () => {
  for (const kpi of [{}, { today_cost_usd: null, window_7d_cost_usd: 0 }, { today_cost_usd: "x", window_7d_cost_usd: "y" }]) {
    const hot = cost.computeHotVerdict(kpi);
    assert.strictEqual(hot.ratio, null, JSON.stringify(kpi));
    assert.strictEqual(hot.isHot, false);
    assert.equal(
      cost.computeAlarmRows({ hot, outsideDay: null, parseError: { crit: 0, total: 9 }, heldReads: FRESH_READS }).length, 0,
      "no ratio means no spend row to state",
    );
  }
});

test("the window total sums the series, and an unloaded window is distinguishable from an empty one", () => {
  const total = cost.computeWindowTotal(getTrendPoints([1, 2, 3, 4]));
  assert.strictEqual(total.total, 10);
  assert.strictEqual(total.avgDaily, 2.5);
  assert.strictEqual(total.peakCost, 4);
  assert.strictEqual(total.isEmpty, false);

  const emptyWindow = cost.computeWindowTotal(ready({ points: [] }));
  assert.strictEqual(emptyWindow.total, null, "an empty window has no total, not a zero total");
  assert.strictEqual(emptyWindow.isEmpty, true);

  for (const state of [loading, failed]) {
    const unloaded = cost.computeWindowTotal(state);
    assert.strictEqual(unloaded.total, null, state.status);
    assert.strictEqual(unloaded.isEmpty, false, `${state.status} must not read as an empty window`);
  }
});

test("a window tag names the range its figures were read for, never the range still in flight", () => {
  const rows = [
    { name: "a 30d payload on screen while 7d loads", state: { status: "ready", data: {}, error: null, busy: true, key: "/api/cost/by-model?days=30", pendingKey: "/api/cost/by-model?days=7" }, requested: 7, shown: 30 },
    { name: "the 7d payload landed", state: { status: "ready", data: {}, error: null, busy: false, key: "/api/cost/by-model?days=7", pendingKey: null }, requested: 7, shown: 7 },
    { name: "the 7d request failed over the held 90d payload", state: { status: "ready", data: {}, error: "boom", busy: false, key: "/api/dashboard/cost-timeseries?days=90&prior_window=1", pendingKey: null }, requested: 7, shown: 90 },
    { name: "nothing landed yet", state: { status: "loading", data: null, error: null, busy: true, key: null, pendingKey: "/api/cost/by-model?days=7" }, requested: 7, shown: 7 },
  ];
  for (const row of rows) {
    assert.strictEqual(cost.getShownDays(row.state, row.requested), row.shown, row.name);
  }
});

// The shown window's prior span, as the server returns it on the opt-in.
const PRIOR_BOUNDS = { period_start: "2025-12-30", period_end: "2026-01-03", cut_time: "14:05:00" };

// Tokens split over all four categories → a delta reading one category alone misses the total.
function getPriorBlock(costUsd: number, tokens = 0): Record<string, unknown> {
  return {
    ...PRIOR_BOUNDS, cost_usd: costUsd,
    input_tokens: tokens / 2, cache_read_tokens: tokens / 4, output_tokens: tokens / 8, cache_creation_tokens: tokens / 8,
  };
}

function getTrendWithPrior(costs: readonly number[], prior: Record<string, unknown> | null): PanelState {
  return ready({
    days: costs.length,
    points: costs.map((c, i) => ({ day: `d${i}`, cost_usd: c })),
    ...(prior === null ? {} : { prior_window: prior }),
  });
}

describe("the cost stat's delta compares the window total with the server's prior window", () => {
  const rows = [
    { name: "a total above the prior window reads up", costs: [1, 2, 3, 4], prior: 5, delta: 100 },
    { name: "a total below the prior window reads down", costs: [1, 2, 3, 4], prior: 20, delta: -50 },
    { name: "a total equal to the prior window reads unchanged, whatever the shape", costs: [4, 3, 2, 1], prior: 10, delta: 0 },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.strictEqual(cost.computeWindowTotal(getTrendWithPrior(row.costs, getPriorBlock(row.prior))).delta, row.delta);
    });
  }
});

test("every shown day moves the cost delta — the first day and today's partial point included", () => {
  const base = [2, 2, 2, 2];
  const flat = cost.computeWindowTotal(getTrendWithPrior(base, getPriorBlock(8))).delta;
  for (const index of [0, base.length - 1]) {
    const raised = base.map((c, i) => (i === index ? c + 4 : c));
    const delta = cost.computeWindowTotal(getTrendWithPrior(raised, getPriorBlock(8))).delta;
    assert.ok(delta !== null && flat !== null && delta > flat, `raising day ${index} raises the delta`);
  }
});

test("the cost delta states no percentage without a prior window or against a zero one", () => {
  const absent = cost.computeWindowTotal(getTrendWithPrior([1, 2], null));
  assert.strictEqual(absent.delta, null);
  assert.strictEqual(absent.prior, null, "an absent block is no comparison, never a fallback rule");

  const zero = cost.computeWindowTotal(getTrendWithPrior([1, 2], getPriorBlock(0)));
  assert.strictEqual(zero.delta, null, "a zero base has no percentage change");
  assert.strictEqual(zero.prior?.period_end, PRIOR_BOUNDS.period_end, "a zero prior still names its window");
});

test("the stamp reads the region states: busy is never fresh, and one failed region of several is partial", () => {
  const ui = cost.window.UI;
  const now = Date.parse(NOON_UTC);
  const readAt = new Date(now - 60_000).toISOString();
  const getState = (at: string | null, panels: PanelState[]) =>
    ui.getFreshnessState({ ...cost.getFreshnessInputC(at, panels), now });
  const refreshing: PanelState = { ...ready({}), busy: true };
  const heldFailure: PanelState = { ...ready({}), error: "HTTP 500 Internal Server Error" };

  const rows: ReadonlyArray<{ name: string; at: string | null; panels: PanelState[]; expected: string }> = [
    { name: "every region settled", at: readAt, panels: [ready({}), ready({})], expected: "fresh" },
    { name: "a refresh over held data", at: readAt, panels: [refreshing, ready({})], expected: "refreshing" },
    { name: "the first wave", at: null, panels: [loading, loading], expected: "loading" },
    { name: "one region failed with nothing held", at: readAt, panels: [ready({}), failed], expected: "partial" },
    { name: "one region failed over held data", at: readAt, panels: [ready({}), heldFailure], expected: "partial" },
    { name: "every region failed after a read", at: readAt, panels: [failed, failed], expected: "stale" },
    { name: "every region failed before any read", at: null, panels: [failed, failed], expected: "not-read" },
  ];
  for (const row of rows) {
    assert.strictEqual(getState(row.at, row.panels), row.expected, row.name);
  }
});

test("a refresh keeps the last payload on screen while in flight and after the request fails", async () => {
  const held = { points: [{ day: "d0", cost_usd: 4 }] };
  let state: PanelState = { ...cost.window.UI.INITIAL_REGION_STATE, ...ready(held) };
  const setter = (update: (prev: PanelState) => PanelState) => { state = update(state); };
  cost.fetch = async () => ({
    ok: false,
    status: 500,
    statusText: "Internal Server Error",
    text: async () => "<html><b>relation core.outcomes does not exist</b></html>",
  });

  const pending = cost.runFetchC("/api/cost/kpi", new AbortController(), setter);
  assert.strictEqual(state.busy, true, "the request is in flight");
  assert.strictEqual(state.data, held, "held data stays while the request is in flight");

  await pending;
  assert.strictEqual(state.data, held, "a failed refresh never wipes the held payload");
  assert.strictEqual(state.status, "ready");
  assert.strictEqual(state.busy, false);
  assert.match(String(state.error), /^HTTP 500\b/, "the failure is recorded for the stamp and the error copy");
  assert.doesNotMatch(String(state.error), /</, "response markup never reaches the operator");
});

function getCostStates(overrides: Record<string, PanelState>): Record<string, PanelState> {
  const names = ["kpiState", "tokenState", "modelState", "cacheState", "sessionState", "errorState", "turnState"];
  return { ...Object.fromEntries(names.map((name) => [name, ready({})])), ...overrides };
}

test("an outage shared by two payloads is one banner naming both, and a lone failure stays on its region", () => {
  const withTrend = cost.getCostSourceFailuresC(getCostStates({ kpiState: failed, tokenState: { ...ready({}), error: failed.error } }));
  assert.deepEqual(withTrend.banner && [...withTrend.banner.sources], ["cost KPIs", "cost trend"], "a failure over held data still joins the outage");
  assert.strictEqual(cost.getCostSourceFailuresC(getCostStates({ kpiState: failed })).banner, null, "one failed payload is no page-level outage");
});

test("the payload drawn in two regions counts once toward the outage and speaks from its first region", async () => {
  const lone = cost.getCostSourceFailuresC(getCostStates({ tokenState: failed }));
  assert.strictEqual(lone.banner, null, "one payload in two regions is still one failed source");
  assert.strictEqual(lone.speakers.get("cost trend"), "cost trend", "the trend chart speaks, the token chart defers to it");
  const all = cost.getCostSourceFailuresC(getCostStates(Object.fromEntries(Object.keys(getCostStates({})).map((k) => [k, failed]))));
  assert.strictEqual(all.banner?.sources.length, 7, "seven payloads, seven named sources");

  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const token = renderIn(mod, "TokenStackedBody", { state: failed, days: 30, onRetry: () => {}, failures: lone });
  const card = findNodes(token, (n) => n.props.atom === "RegionFailure")[0];
  assert.deepEqual([card.props.source, card.props.region, card.props.failures], ["cost trend", "token trend", lone]);
});

test("cache share is a share of priced cost, and a zero-cost window yields no share", () => {
  const share = cost.computeCacheShare(
    ready({
      rows: [
        {
          model: "claude-opus-5",
          cost_usd: 100,
          input_tokens: 10,
          output_tokens: 10,
          cache_read_tokens: 60,
          cache_creation_tokens: 20,
        },
      ],
    }),
  );
  assert.ok(share.share !== null);
  assert.ok(Math.abs(share.share - 0.8) < 1e-9, "cache read + write over the priced total");
  assert.strictEqual(share.cacheCost, 80);

  const freeWindow = cost.computeCacheShare(
    ready({ rows: [{ model: "claude-opus-5", cost_usd: 0, input_tokens: 1, output_tokens: 1, cache_read_tokens: 1, cache_creation_tokens: 1 }] }),
  );
  assert.strictEqual(freeWindow.share, null, "0% would read as 'cache is free' rather than 'no share to state'");

  assert.strictEqual(cost.computeCacheShare(ready({ rows: [] })).isEmpty, true);
  assert.strictEqual(cost.computeCacheShare(loading).isEmpty, false);
});

test("the session Other row closes the population it was cut from", () => {
  const sessions = Array.from({ length: 12 }, (_, i) => ({
    session_id: `s${i}`,
    total_cost_usd: i + 1,
  }));
  const topN = 5;
  const rollup = cost.rollupSessionRows(sessions, topN);

  assert.strictEqual(rollup.total, sessions.length);
  assert.strictEqual(rollup.top.length, topN);
  assert.ok(rollup.other !== null);
  assert.strictEqual(
    rollup.top.length + rollup.other.count,
    rollup.total,
    "top rows plus the Other count must exhaust the population — no session may vanish",
  );

  const wholeSum = sessions.reduce((s, r) => s + r.total_cost_usd, 0);
  const topSum = rollup.top.reduce((s, r) => s + Number(r.total_cost_usd), 0);
  assert.ok(
    Math.abs(topSum + rollup.other.cost_usd - wholeSum) < 1e-9,
    "the Other cost must be the remainder, so the panel's arithmetic closes",
  );

  const topCosts = [...rollup.top].map((r) => Number(r.total_cost_usd));
  assert.deepStrictEqual(topCosts, [...topCosts].sort((a, b) => b - a), "the top rows read most-expensive first");
  const restMax = (wholeSum - topSum) / rollup.other.count;
  assert.ok(
    Math.min(...topCosts) >= restMax,
    "every top row must outrank the rows folded into Other",
  );
});

test("nothing is rolled into Other when the population fits", () => {
  const sessions = [
    { session_id: "a", total_cost_usd: 3 },
    { session_id: "b", total_cost_usd: 1 },
  ];
  for (const topN of [2, 5]) {
    const rollup = cost.rollupSessionRows(sessions, topN);
    assert.strictEqual(rollup.other, null, `topN=${topN}`);
    assert.strictEqual(rollup.top.length, sessions.length);
  }
  const none = cost.rollupSessionRows([], 5);
  assert.strictEqual(none.other, null);
  assert.strictEqual(none.total, 0);
});

test("every stat state is distinct, and only ready renders a measured value", () => {
  const cases: ReadonlyArray<readonly [PanelState, unknown, boolean, PanelStatus]> = [
    [loading, 1, false, "loading"],
    [failed, 1, false, "error"],
    [{ ...failed, status: "loading", busy: true }, 1, false, "error"],
    [{ ...ready({}), error: "HTTP 500 Internal Server Error" }, 0, false, "ready"],
    [ready({}), 1, true, "empty"],
    [ready({}), null, false, "unavailable"],
    [ready({}), undefined, false, "unavailable"],
    [ready({}), 0, false, "ready"],
  ];
  for (const [state, value, isEmpty, expected] of cases) {
    const status = cost.getStatStatus(state, value, isEmpty);
    assert.strictEqual(status, expected, `${state.status}/${String(value)}/${isEmpty}`);
  }

  // a failed read's line is the pointer to its notice (the not-current spend stat cases)
  for (const status of ["empty", "unavailable"] as const) {
    assert.ok(cost.getStatNote(status, "no normal to compare against").length > 0, status);
  }
  assert.strictEqual(cost.getStatNote("ready", "x"), "", "a ready stat states its value, not a note");
});

test("a model reads by one display name in every table, and an unattributed model never reads as a model name", () => {
  assert.equal(
    cost.getModelLabelC("claude-opus-5"),
    cost.getModelLabelC("opus-5"),
    "the full id and its short form are one model, so they must read the same",
  );
  assert.notEqual(cost.getModelLabelC("claude-opus-5"), "claude-opus-5", "a raw id is not a display name");
  for (const model of [null, undefined, "", "unknown", "<synthetic>"]) {
    assert.equal(cost.getModelLabelC(model), "Unattributed", `model ${String(model)}`);
  }
});

test("a session's last-seen instant never lands after now, and a past instant passes through", () => {
  const now = Date.parse("2026-09-25T00:48:00.000Z");
  const rows: ReadonlyArray<readonly [string, string, number]> = [
    ["future by hours", "2026-09-25T06:54:20.000Z", now],
    ["future by a second", "2026-09-25T00:48:01.000Z", now],
    ["past", "2026-09-24T21:00:00.000Z", Date.parse("2026-09-24T21:00:00.000Z")],
    ["exactly now", "2026-09-25T00:48:00.000Z", now],
  ];
  for (const [name, iso, expectedMs] of rows) {
    assert.equal(Date.parse(cost.getClampedInstantC(iso, now)!), expectedMs, name);
  }
  for (const blank of [null, undefined, "", "not a date"]) {
    assert.equal(cost.getClampedInstantC(blank, now), null, `blank ${String(blank)}`);
  }
});

test("a session reads by the leading 8 characters of its id", () => {
  const id = "12345678-9abc-4def-8123-456789abcdef";
  assert.equal(cost.getSessionShortId(id), "12345678");
  assert.ok(id.startsWith(cost.getSessionShortId(id)), "the short form is a prefix, so it can be searched");
  assert.equal(cost.getSessionShortId("short"), "short", "an id at or under 8 characters is kept whole");
});

test("the session drawer hides a field it has no value for, and keeps the full id", () => {
  const now = Date.parse("2026-09-25T00:48:00.000Z");
  const full = {
    session_id: "12345678-9abc-4def-8123-456789abcdef",
    top_model: "claude-opus-5",
    total_cost_usd: 12.5,
    total_tokens: 1000,
    event_count: 4,
    last_event_at: "2026-09-24T21:00:00.000Z",
  };
  const terms = (session: Record<string, unknown>) => [...cost.getSessionFactsC(session, now)].map((f) => f[0]);
  assert.ok(terms(full).includes("Last seen"));
  assert.equal(cost.getSessionFactsC(full, now)[0]![1], full.session_id, "the drawer is where the whole id lives");
  assert.ok(!terms({ ...full, last_event_at: null }).includes("Last seen"), "no instant → no Last seen row");
});

test("the session drawer's task-results link does not promise a session-scoped view it cannot open", async () => {
  interface DrawerElement {
    type: unknown;
    props: Record<string, unknown>;
  }
  interface DrawerSandbox {
    React: { createElement: unknown };
    SessionDetailDrawerC: (props: Record<string, unknown>) => DrawerElement;
  }
  // Own sandbox → the element-recording factory never leaks into the shared `cost` one.
  const sandbox = await buildScreenSandbox<DrawerSandbox>(COST_SRC);
  sandbox.React.createElement = (type: unknown, props: Record<string, unknown> | null, ...rest: unknown[]) => ({
    type,
    props: { ...(props ?? {}), children: rest.length > 1 ? rest : rest[0] },
  });
  const collectLinks = (node: unknown, out: DrawerElement[]): DrawerElement[] => {
    if (Array.isArray(node)) {
      for (const child of node) collectLinks(child, out);
      return out;
    }
    if (typeof node !== "object" || node === null || !("props" in node)) return out;
    const el = node as DrawerElement;
    if (typeof el.props.href === "string") out.push(el);
    return collectLinks(el.props.children, out);
  };
  const session = { session_id: "12345678-9abc-4def-8123-456789abcdef", total_cost_usd: 1 };
  const drawer = sandbox.SessionDetailDrawerC({ session, onClose: () => {} });

  const links = collectLinks(drawer, []);
  assert.deepEqual(links.map((l) => l.props.href), ["#outcomes"], "the one destination carries no session scope");
  const [link] = links;
  assert.ok(link, "the drawer still links to Task results");
  assert.match(String(link.props.children), /^All task results/, "an unscoped destination is labelled as the whole list");
});

test("the session drawer sets only the session id in the machine-string face; every other fact reads in sans", async () => {
  interface DrawerElement {
    type: unknown;
    props: Record<string, unknown>;
  }
  interface DrawerSandbox {
    React: { createElement: unknown };
    SessionDetailDrawerC: (props: Record<string, unknown>) => DrawerElement;
  }
  const sandbox = await buildScreenSandbox<DrawerSandbox>(COST_SRC);
  sandbox.React.createElement = (type: unknown, props: Record<string, unknown> | null, ...rest: unknown[]) => ({
    type,
    props: { ...(props ?? {}), children: rest.length > 1 ? rest : rest[0] },
  });
  const collect = (node: unknown, isMatch: (el: DrawerElement) => boolean, out: DrawerElement[] = []): DrawerElement[] => {
    if (Array.isArray(node)) {
      for (const child of node) collect(child, isMatch, out);
      return out;
    }
    if (typeof node !== "object" || node === null || !("props" in node)) return out;
    const el = node as DrawerElement;
    if (isMatch(el)) out.push(el);
    return collect(el.props.children, isMatch, out);
  };
  const isMachine = (el: DrawerElement) => typeof el.type === "function" && el.type.name === "MachineString";
  const session = {
    session_id: "12345678-9abc-4def-8123-456789abcdef", top_model: "claude-opus-5-5",
    total_cost_usd: 1.25, total_tokens: 120_000, event_count: 42,
  };
  const facts = collect(sandbox.SessionDetailDrawerC({ session, onClose: () => {} }), (el) => el.type === "dd");

  assert.ok(facts.length >= 4, `the drawer lists the session facts (${facts.length})`);
  const machineText = facts.map((dd) => collect(dd.props.children, isMachine).map((el) => String(el.props.children)));
  assert.deepEqual(machineText.filter((texts) => texts.length > 0), [[session.session_id]]);
  assert.ok(facts.every((dd) => !/font-mono/.test(String(dd.props.className))), "no fact falls back to a mono class");
});

test("the spend amount is stated once, in the alarm rows, exactly when a spend leg reaches the cut", () => {
  const cases: ReadonlyArray<readonly [string, Partial<HotVerdict>, boolean]> = [
    ["calm", {}, false],
    ["so-far ratio", { isHot: true }, false],
    ["pace ratio", { isPaceHot: true }, false],
    ["outlier day only", {}, true],
    ["both ratios", { isHot: true, isPaceHot: true }, true],
  ];
  for (const [name, delta, outsideBand] of cases) {
    const hot = { ...CALM, todayCost: 842, ...delta };
    const titles = [...cost.computeAlarmRows({ hot, outsideDay: outsideBand ? OUTSIDE_DAY : null, parseError: { crit: 3, total: 9 }, heldReads: FRESH_READS })]
      .map((r) => r.title);
    const places = titles.filter((t) => t.startsWith("$842 so far today")).length;
    assert.equal(places, hot.isHot || hot.isPaceHot ? 1 : 0, name);
  }
});

// spec 44084 §3.4: the spend alarm takes one glyph on Cost and Dashboard alike, whichever leg fires it
test("every spend row is a warning, whichever trigger fires it, as on the Dashboard", () => {
  const cases: ReadonlyArray<readonly [string, Partial<HotVerdict>, boolean]> = [
    ["so-far ratio", { isHot: true }, false],
    ["so-far and pace", { isHot: true, isPaceHot: true }, true],
    ["pace only", { isPaceHot: true }, false],
    ["outlier day only", {}, true],
  ];
  for (const [name, delta, outsideBand] of cases) {
    const rows = cost.computeAlarmRows({ hot: { ...CALM, ...delta }, outsideDay: outsideBand ? OUTSIDE_DAY : null, parseError: { crit: 0, total: 9 }, heldReads: FRESH_READS });
    assert.equal(rows[0]!.tone, "warn", name);
  }
});

test("a stop reason's session share is taken over the whole session population, never over the column sum", () => {
  // Two reasons each hit by 6 of 10 sessions: the column sums to 12, yet each share stays 0.6.
  assert.equal(cost.getStopReasonSessionShare(6, 10), 0.6);
  assert.equal(cost.getStopReasonSessionShare(10, 10), 1);
  assert.equal(cost.getStopReasonSessionShare(0, 0), null, "an empty population has no share");
});

test("only today's point is partial, and its dashed segment joins the last complete day", () => {
  for (const count of [1, 2, 5]) {
    const rows = [...cost.markPartialDay(Array.from({ length: count }, (_, i) => ({ actual: i + 1 })))];
    const last = count - 1;
    rows.forEach((row, i) => {
      assert.strictEqual(row.isPartial, i === last, `row ${i} of ${count}`);
      assert.strictEqual(row.completeCost, i === last ? null : row.actual, `complete line, row ${i} of ${count}`);
      assert.strictEqual(row.partialCost, i >= last - 1 ? row.actual : null, `so-far segment, row ${i} of ${count}`);
    });
  }
});

test("every tick on one cost axis carries the same decimals and reads back as its own value", () => {
  const axes = [
    { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] },
    { max: 10, ticks: [0, 2.5, 5, 7.5, 10] },
    { max: 600, ticks: [0, 150, 300, 450, 600] },
    { max: 12000, ticks: [0, 3000, 6000, 9000, 12000] },
  ];
  for (const { max, ticks } of axes) {
    const format = cost.getUsdAxisFormatter(max);
    const labels = ticks.map((t) => format(t));
    const decimals = new Set(labels.map((l) => (l.split(".")[1] ?? "").length));
    assert.strictEqual(decimals.size, 1, `max ${max}: ${labels.join(" ")}`);
    labels.forEach((label, i) => {
      assert.strictEqual(Number(label.replace(/[$,]/g, "")), ticks[i], `max ${max}: ${label}`);
    });
  }
});

test("a hit-rate axis ticks on one even step inside its domain, whole percents on a wide one, and a top clamped at 100 is always a tick", () => {
  const rows = [
    { name: "the [0,100] fallback", domain: [0, 100] as const },
    { name: "a wide window clamped at 100", domain: [88.5, 100] as const },
    { name: "a narrow window clamped at 100", domain: [96, 100] as const },
    { name: "a window below 100", domain: [40.3, 62.7] as const },
  ];
  for (const { name, domain } of rows) {
    const ticks = cost.getCacheTicks(domain);
    const steps = new Set(ticks.slice(1).map((t, i) => (t - ticks[i]!).toFixed(6)));
    assert.ok(ticks.length >= 2 && ticks.length <= 6, `${name}: ${ticks.join(" ")}`);
    assert.ok(ticks.every((t) => t >= domain[0] && t <= domain[1]), `${name}: ${ticks.join(" ")}`);
    assert.strictEqual(steps.size, 1, `${name}: ${ticks.join(" ")}`);
    if (domain[1] - domain[0] >= 5) assert.ok(ticks.every(Number.isInteger), `${name}: ${ticks.join(" ")}`);
    if (domain[1] === 100) assert.strictEqual(ticks.at(-1), 100, `${name}: ${ticks.join(" ")}`);
  }
});

test("the focus readout names the normal range exactly when the band is on and the day has one", () => {
  const banded = { fullDate: "Sep 20", actual: 12, isPartial: false, rollingMean: 10, lowerBand: 4, upperBand: 16 };
  const unbanded = { fullDate: "Sep 14", actual: 3, isPartial: false, rollingMean: null, lowerBand: null, upperBand: null };
  const rows = [
    { name: "band on, day inside the rolling window", row: banded, bandOn: true, hasRange: true },
    { name: "band off hides the range the tooltip also hides", row: banded, bandOn: false, hasRange: false },
    { name: "band on, day before the window fills", row: unbanded, bandOn: true, hasRange: false },
  ];
  for (const { name, row, bandOn, hasRange } of rows) {
    const text = cost.getTrendReadout(row, bandOn);
    assert.ok(text.startsWith("Sep "), `${name}: ${text}`);
    assert.ok(text.includes(cost.window.UI.formatUsdCompact(row.actual)), `${name}: ${text}`);
    assert.strictEqual(/normal range/i.test(text), hasRange, `${name}: ${text}`);
    if (hasRange) {
      const low = cost.window.UI.formatUsdCompact(4);
      const high = cost.window.UI.formatUsdCompact(16);
      assert.ok(text.includes(low) && text.includes(high), `${name}: ${text}`);
    }
  }
});

test("the focus readout marks today's point as so far, never as a finished day", () => {
  const today = { fullDate: "Sep 25", actual: 2, isPartial: true, rollingMean: null, lowerBand: null, upperBand: null };
  assert.match(cost.getTrendReadout(today, false), /Sep 25 so far/);
  assert.doesNotMatch(cost.getTrendReadout({ ...today, isPartial: false }, false), /so far/);
});

test("an expanded model detail line names the model it belongs to", () => {
  const tokens = { input_tokens: 1_190_000, output_tokens: 5_840_000, cache_read_tokens: 9e8, cache_creation_tokens: 2e7 };
  const models = ["opus 5", "fable 5.1", "Unattributed"];
  const lines = models.map((model) => cost.getModelTokenDetail({ model, ...tokens }));
  models.forEach((model, i) => assert.ok(lines[i].startsWith(model), lines[i]));
  assert.strictEqual(new Set(lines).size, models.length);
});

test("the spend headline's share is held by exactly the rows the table shows", () => {
  const toSessions = (costs: readonly number[]) =>
    costs.map((c, i) => ({ session_id: `s${i}`, total_cost_usd: c }));
  const rows = [
    { name: "more sessions than the table shows", costs: [30, 10, 40, 10, 5, 5, 1] },
    { name: "fewer sessions than the table holds", costs: [10, 80, 10] },
    { name: "flat spend", costs: Array.from({ length: 20 }, () => 1) },
  ];
  const topN = 5;
  for (const { name, costs } of rows) {
    const got = cost.getSpendConcentration(toSessions(costs), topN);
    assert.ok(got, name);
    const shown = cost.rollupSessionRows(toSessions(costs), topN).top;
    const total = costs.reduce((s, c) => s + c, 0);
    assert.equal(got.count, shown.length, `${name}: the lead counts the shown rows`);
    const shownSum = [...shown].reduce((s, r) => s + r.total_cost_usd, 0);
    assert.ok(Math.abs(got.share - shownSum / total) < 1e-9, name);
  }
  assert.strictEqual(cost.getSpendConcentration(toSessions([0, 0]), topN), null);
});

test("stop reasons read as plain words, with the raw id kept as the secondary label", () => {
  for (const reason of ["no_assistant_in_turn", "end_turn", "tool_use", "unknown", "max_tokens"]) {
    const meta = cost.turnStopReasonMeta(reason);
    assert.strictEqual(meta.raw, reason);
    if (reason !== "max_tokens") assert.doesNotMatch(meta.label, /_|^unknown$/, reason);
  }
});

test("a turn with no stop reason reads as not recorded, never a dash", () => {
  for (const reason of [null, ""]) {
    const meta = cost.turnStopReasonMeta(reason);
    assert.strictEqual(meta.label, cost.turnStopReasonMeta("unknown").label, `${JSON.stringify(reason)} takes the unrecorded label`);
    assert.strictEqual(meta.raw, "");
  }
});

test("a log-integrity bar reads as over threshold exactly when it rises above the threshold line on the same count axis", () => {
  const rows = [
    { event_date: "2026-09-01", error_count: 6, total_count: 100 },
    { event_date: "2026-09-02", error_count: 5, total_count: 100 },
    { event_date: "2026-09-03", error_count: 0, total_count: 40 },
    { event_date: "2026-09-04", error_count: 3, total_count: 20 },
    { event_date: "2026-09-05", error_count: 0, total_count: 0 },
  ].map((r) => ({ ...r, error_ratio: r.total_count > 0 ? r.error_count / r.total_count : 0 }));
  const chartRows = cost.getParseErrorChartRows(rows);
  assert.strictEqual(chartRows.length, rows.length);
  chartRows.forEach((r, i) => {
    assert.strictEqual(r.isCrit, r.error_count > r.threshold_count, rows[i].event_date);
  });
  assert.ok(chartRows.some((r) => r.isCrit) && chartRows.some((r) => !r.isCrit));
});

test("the hit-rate strip names its no-data days, and says nothing when every day has a rate", () => {
  const rows = [
    { name: "no gaps", rates: [98.1, 97.5, 99.0], gaps: 0 },
    { name: "one gap", rates: [98.1, null, 99.0], gaps: 1 },
    { name: "all gaps", rates: [null, null], gaps: 2 },
  ];
  for (const { name, rates, gaps } of rows) {
    const label = cost.getNoDataLabelC(rates);
    if (gaps === 0) {
      assert.strictEqual(label, null, name);
      continue;
    }
    assert.ok(label, name);
    assert.match(label, new RegExp(`^${gaps} of ${rates.length} days? no data$`), name);
  }
});

const TOKEN_UNIT: Record<string, number> = { "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

test("every tick on one token axis carries one unit, fits the axis, and reads back as its own value", () => {
  // Recharts rounds its top tick up past the data max, so each row's ticks reach beyond it.
  const axes = [
    { name: "hundreds of millions", max: 8.7e8, ticks: [0, 2.5e8, 5e8, 7.5e8, 1e9] },
    { name: "tens of billions", max: 3.6e10, ticks: [0, 1e10, 2e10, 3e10, 4e10] },
    { name: "a single-digit lead needs one decimal", max: 1.5e9, ticks: [0, 4e8, 8e8, 1.2e9, 1.6e9] },
    { name: "thousands", max: 8000, ticks: [0, 2500, 5000, 7500, 10000] },
    { name: "below a thousand", max: 60, ticks: [0, 15, 30, 45, 60] },
  ];
  for (const { name, max, ticks } of axes) {
    const format = cost.getTokenAxisFormatter(max);
    const labels = ticks.map((t) => format(t));
    const suffixes = new Set(labels.filter((l) => l !== "0").map((l) => l.replace(/[\d.]/g, "")));
    assert.strictEqual(suffixes.size, 1, `${name}: ${labels.join(" ")}`);
    labels.forEach((label, i) => {
      // the 48px axis at the 13px mono meta step holds five characters
      assert.ok(label.length <= 5, `${name}: ${label}`);
      const digits = label.replace(/[^\d.]/g, "");
      const unit = TOKEN_UNIT[label.replace(/[\d.]/g, "")]!;
      const step = unit * 10 ** -((digits.split(".")[1] ?? "").length);
      assert.ok(Math.abs(Number(digits) * unit - ticks[i]!) <= step / 2, `${name}: ${label} vs ${ticks[i]}`);
    });
  }
});

test("token shares split the window total by category and sum to the whole", () => {
  const points = [
    { input_tokens: 1_000, output_tokens: 5_000, cache_read_tokens: 900_000, cache_creation_tokens: 20_000 },
    { input_tokens: 3_000, output_tokens: 1_000, cache_read_tokens: 700_000, cache_creation_tokens: 0 },
  ];
  const shares = cost.computeTokenShares(points);
  assert.ok(shares);
  const total = points.reduce((s, p) => s + Object.values(p).reduce((a, b) => a + b, 0), 0);
  for (const row of shares) {
    const expected = points.reduce((s, p) => s + (p[row.key as keyof typeof p] ?? 0), 0);
    assert.strictEqual(row.total, expected, row.key);
    assert.ok(Math.abs(row.share - expected / total) < 1e-12, row.key);
  }
  assert.ok(Math.abs(shares.reduce((s, r) => s + r.share, 0) - 1) < 1e-12);
  assert.strictEqual(cost.computeTokenShares([{ input_tokens: 0, output_tokens: 0 }]), null, "a zero window has no share");
});

test("the stack draws the largest category last, so the top edge carries that series' own stroke", () => {
  const rows = [
    { name: "cache read dominates", totals: { cache_creation_tokens: 2e7, cache_read_tokens: 9e8, input_tokens: 1e6, output_tokens: 6e6 } },
    { name: "output dominates", totals: { cache_creation_tokens: 10, cache_read_tokens: 20, input_tokens: 30, output_tokens: 400 } },
  ];
  for (const { name, totals } of rows) {
    const shares = Object.entries(totals).map(([key, total]) => ({ key, total }));
    const order = [...cost.getTokenStackOrder(shares)];
    assert.deepStrictEqual(order.map((r) => r.key).sort(), Object.keys(totals).sort(), name);
    order.slice(1).forEach((r, i) => assert.ok(r.total >= order[i]!.total, `${name}: ${order.map((o) => o.key).join(" ")}`));
  }
});

test("the turns-per-session stat reconciles its session count with the population in its hint", () => {
  const rows = [
    { name: "fewer sessions logged a turn count", counted: 257, population: 582, context: "257 of 582 sessions" },
    { name: "every session logged a turn count", counted: 582, population: 582, context: "582 sessions" },
    { name: "no session logged a turn count", counted: 0, population: 40, context: "No session logged a turn count." },
  ];
  for (const { name, counted, population, context } of rows) {
    const stat = cost.getSessionTurnStat({ avg_turns_per_session: 91.25, turn_session_count: counted }, population);
    assert.deepStrictEqual(
      { label: stat.label, value: stat.value, context: stat.context },
      { label: "Turns per session", value: counted === 0 ? null : "91.3", context },
      name,
    );
  }
});

// --- Error cards survive their Retry, and a held read under a failure never reads current ---

type ElementFactory = (props: unknown) => unknown;
interface RenderModule {
  React: { createElement: (type: unknown, props: unknown) => unknown };
  [name: string]: unknown;
}

// the spend stats and the ledgers are models over shared atoms → the real stat row, loading row, Stack and table atoms render, other atoms stay stubs
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");
const realUi = ((await loadScreenModule(UI_SRC)) as { UI: Record<string, unknown> }).UI;
const REAL_ATOMS = new Set(["StatRow", "StatNotes", "QuietButton", "AlarmRow", "AbsentValue", "LoadingPlaceholder", "Stack", "Table", "TableRow", "TableCell"]);

// real ui.jsx helpers, with every rendered atom a host element carrying its props (the stat row anatomy itself real)
function getAtomUi(overrides: Record<string, unknown> = {}): unknown {
  const real = cost.window.UI as Record<string, unknown>;
  return new Proxy({}, {
    get: (_target, name: string) => {
      if (name in overrides) return overrides[name];
      if (REAL_ATOMS.has(name)) return getReactPropsAtom(realUi[name] as (props: Record<string, unknown>) => unknown);
      const value = real[name];
      if (typeof value !== "function" || /^[a-z]/.test(name)) return value;
      return (props: Record<string, unknown>) => ({ __element: true, type: "ui-atom", props: { ...props, atom: name } });
    },
    has: () => true,
  });
}

// React hands a lone child over as itself, the stub always as an array → a render-function child (Table rows) only runs unwrapped
function getReactPropsAtom(atom: (props: Record<string, unknown>) => unknown) {
  return (props: Record<string, unknown>) => {
    const { children } = props;
    return atom(Array.isArray(children) && children.length === 1 ? { ...props, children: children[0] } : props);
  };
}

const isStat = (n: RenderedNode) => n.type === "div" && n.props.className === "stat";

// each stat of a rendered body as [label, value]
const readStats = (tree: RenderedNode) => findNodes(tree, isStat).map((stat) => {
  const [label] = findNodes(stat, (n) => n.props.className === "stat-label");
  const [value] = findNodes(stat, (n) => typeof n.props.className === "string" && n.props.className.startsWith("stat-value"));
  return [collectText(label), collectText(value)];
});

// the spend card's ⓘ body, rendered — the stub Card holds it as a prop
function renderSpendNotes(tree: RenderedNode): RenderedNode {
  const [card] = findNodes(tree, (n) => n.props.atom === "Card" && n.props.title === "Spend");
  assert.ok(card?.props.info, "the spend card carries an info trigger");
  return renderScreen(card.props.info) as RenderedNode;
}

function renderIn(mod: RenderModule, name: string, props: Record<string, unknown>): RenderedNode {
  return renderScreen(mod.React.createElement(mod[name] as ElementFactory, props)) as RenderedNode;
}

test("a cold-failed region keeps its error card mounted and busy while its Retry is in flight", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const retrying: PanelState = { status: "loading", data: null, error: "HTTP 500 Internal Server Error", busy: true };
  const bodies = [
    "CostTrendBody", "TokenStackedBody", "ModelCostBody", "CacheHitBody", "SessionDistributionBody", "ParseErrorBody", "TurnStatsBody",
  ];
  // the ids the page renders on its region wrappers, which stay mounted through any recovery
  const page = renderIn(mod, "ScreenCost", {});
  const regionIds = new Set(findNodes(page, (n) => n.type === "div" && typeof n.props.id === "string").map((n) => n.props.id));
  for (const name of bodies) {
    const tree = renderIn(mod, name, { state: retrying, days: 30, onRetry: () => {} });
    const cards = findNodes(tree, (n) => n.props.atom === "RegionFailure");
    assert.equal(cards.length, 1, `${name} keeps its error card`);
    assert.equal(findNodes(tree, (n) => n.props.atom === "LoadingPlaceholder").length, 0, `${name} never swaps in a loader`);
    assert.equal(cards[0].props.isBusy, true, `${name} shows the Retry in flight`);
    assert.ok(regionIds.has(String(cards[0].props.focusTargetId)), `${name} hands focus to a region wrapper`);
  }
});

test("a cold-failed KPI payload retrying reads as failed on its stats, never a skeleton beside its busy error card", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const kpiState: PanelState = { status: "loading", data: null, error: "HTTP 500 Internal Server Error", busy: true };
  const settled = ready({ points: [{ day: "2026-01-09", cost_usd: 2 }], rows: [] });
  const tree = renderIn(mod, "SpendCardC", {
    kpiState, hot: cost.computeHotVerdict({}), trendState: settled, modelState: settled, days: 30, onRetry: () => {},
  });

  const cards = findNodes(tree, (n) => n.props.atom === "RegionFailure");
  assert.equal(cards.length, 1, "the KPI error card stays mounted");
  assert.equal(cards[0].props.isBusy, true);
  const failedStats = findNodes(tree, isStat).filter((stat) => /Not loaded/.test(collectText(stat)));
  assert.equal(failedStats.length, 2, "the two stats the KPI payload feeds read as not loaded");
  assert.equal(findNodes(tree, (n) => n.props["aria-busy"] === "true").length, 0, "no stat reads as loading beside the card");
});

test("a failed KPI read states its cause as the Spend card's first body row, above the stats it blanks, never on the page ground", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const kpiState: PanelState = { status: "error", data: null, error: "HTTP 500 Internal Server Error", busy: false };
  const settled = ready({ points: [{ day: "2026-01-09", cost_usd: 2 }], rows: [] });
  const tree = renderIn(mod, "SpendCardC", {
    kpiState, hot: cost.computeHotVerdict({}), trendState: settled, modelState: settled, days: 30, onRetry: () => {},
  });

  const [card] = findNodes(tree, (n) => n.props.atom === "Card" && n.props.title === "Spend");
  assert.ok(card, "the Spend card renders");
  const inCard = findNodes(card, (n) => n.props.atom === "RegionFailure" || isStat(n));
  assert.equal(findNodes(tree, (n) => n.props.atom === "RegionFailure").length, 1, "one notice for the KPI read");
  assert.equal(inCard[0]?.props.atom, "RegionFailure", "the notice sits inside the card, before every stat");
});

test("a spend stat that read nothing says so in faint words — Not loaded for a failed read, None for an empty one — never a dash", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const rows = [
    { name: "a failed read", status: "error", word: "Not loaded" },
    { name: "a window with no spend", status: "empty", word: "None" },
    { name: "a figure with no basis", status: "unavailable", word: "None" },
  ];
  for (const row of rows) {
    const tree = renderIn(mod, "SpendStatValueC", { stat: { key: "today", label: "Today", status: row.status } });
    assert.equal(collectText(tree).trim(), row.word, row.name);
    assert.equal(findNodes(tree, (n) => n.type === "span" && hasFaintClass(n) && collectText(n) === row.word).length, 1, `${row.name}: the word is faint`);
    assert.equal(findNodes(tree, (n) => n.props["aria-hidden"] === "true").length, 0, `${row.name}: nothing is hidden from a screen reader`);
  }
});

test("a firing spend stat draws the shared stat tone glyph in its tone, read as running hot, before the figure", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const stat = renderIn(mod, "SpendStatValueC", { stat: { key: "today", label: "Today", status: "ready", tone: "warn", value: "$1,790" } });
  const glyphs = findNodes(stat, (n) => n.props.atom === "ToneGlyph");

  assert.deepEqual(glyphs.map((n) => [n.props.tone, n.props.label]), [["warn", "Running hot"]]);
  assert.equal(collectText(stat).trim(), "$1,790");
});

function hasFaintClass(node: RenderedNode): boolean {
  return String(node.props.className ?? "").split(/\s+/).includes("text-faint");
}

// spec 44084 §3.4: amount first in the title; the multiple, the basis noun and the basis amount in the detail
describe("the spend alarm reads amount first, then its multiple of the 7-day average", () => {
  // a $1,380/day average, read at UTC noon → 12 hours of the day remain
  const getKpi = (today: number, endOfDay: number | null): Record<string, unknown> => ({
    window_7d_cost_usd: 1_380 * 7,
    today_cost_usd: today,
    burn_rate_3h_usd_per_hour: endOfDay === null ? null : (endOfDay - today) / NOON_HOURS_LEFT,
    day_bucket_timezone: "UTC",
    fetched_at: NOON_UTC,
  });
  const rows = [
    {
      name: "a pace figure names where the day lands, and the multiple is the pace's",
      kpi: getKpi(842, 2_480), isOutsideBand: false,
      title: "$842 so far today, on pace for $2,480 by end of day", detail: "1.8\u00d7 the 7-day average ($1,380/day)",
    },
    {
      name: "without a pace figure the multiple is the so-far share",
      kpi: getKpi(1_790, null), isOutsideBand: false,
      title: "$1,790 so far today", detail: "1.3\u00d7 the 7-day average ($1,380/day)",
    },
    {
      name: "with no spend leg at the cut the latest day leads with its amount and date, its range as the detail",
      kpi: getKpi(842, null), isOutsideBand: true,
      title: RANGE_ONLY_TITLE, detail: RANGE_ONLY_DETAIL,
    },
    {
      name: "a pace figure under the cut does not lead a row the range fact fired",
      kpi: getKpi(842, 1_000), isOutsideBand: true,
      title: RANGE_ONLY_TITLE, detail: RANGE_ONLY_DETAIL,
    },
    {
      name: "the range fact joins the detail only beside a spend leg at the cut",
      kpi: getKpi(1_790, null), isOutsideBand: true,
      title: "$1,790 so far today", detail: "1.3\u00d7 the 7-day average ($1,380/day) \u00b7 the latest day is outside its 7-day normal range",
    },
    {
      name: "with no spend figure the latest day still leads with its amount",
      kpi: {}, isOutsideBand: true,
      title: RANGE_ONLY_TITLE, detail: RANGE_ONLY_DETAIL,
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const copy = cost.getSpendAlarmCopyC(cost.computeHotVerdict(row.kpi), row.isOutsideBand ? OUTSIDE_DAY : null);
      assert.equal(copy.title, row.title);
      assert.equal(copy.detail, row.detail);
    });
  }

});

test("log integrity with no unreadable entry says so in plain words, never the raw column name", async () => {
  const mod = await loadCostRender();
  const state = ready({ rows: [{ event_date: "2026-01-09", error_count: 0, total_count: 1187 }] });
  const tree = renderIn(mod, "ParseErrorBody", { state, days: 30, onRetry: () => {} });
  // the message prop rides down the EmptyState atom's own nodes → one distinct message per empty state
  const messages = new Set(findNodes(tree, (n) => typeof n.props.message === "string").map((n) => n.props.message));
  assert.deepEqual([...messages], ["No unreadable entries"]);
  const hints = new Set(findNodes(tree, (n) => typeof n.props.message === "string").map((n) => n.props.hint));
  assert.deepEqual([...hints], ["1 day analyzed in the last 30 days · 1,187 events total"]);
});

test("the log-integrity hint counts two analyzed days in the plural", async () => {
  const mod = await loadCostRender();
  const state = ready({ rows: [
    { event_date: "2026-01-08", error_count: 0, total_count: 400 },
    { event_date: "2026-01-09", error_count: 0, total_count: 787 },
  ] });
  const tree = renderIn(mod, "ParseErrorBody", { state, days: 30, onRetry: () => {} });
  const hints = new Set(findNodes(tree, (n) => typeof n.props.message === "string").map((n) => n.props.hint));
  assert.deepEqual([...hints], ["2 days analyzed in the last 30 days · 1,187 events total"]);
});

describe("log integrity's Last seen counts calendar days in the display zone, the zone the server dates its rows in", () => {
  const rows = [
    { name: "west of UTC, today's entry reads today through the evening", zone: "America/New_York", now: "2026-06-02T00:30:00Z", lastSeen: "2026-06-01", word: "today" },
    { name: "east of UTC, yesterday's entry reads 1d ago from midnight on", zone: "Asia/Seoul", now: "2026-06-01T15:10:00Z", lastSeen: "2026-06-01", word: "1d ago" },
    { name: "a 23-hour day between the two still counts as a day", zone: "America/New_York", now: "2026-03-09T04:30:00Z", lastSeen: "2026-03-07", word: "2d ago" },
  ];
  for (const row of rows) {
    test(row.name, async (t) => {
      const ui = cost.window.UI;
      const zoneBefore = ui.getDisplayTimezone();
      t.after(() => ui.setDisplayTimezone(zoneBefore));
      ui.setDisplayTimezone(row.zone);
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(row.now) });
      const mod = (await loadScreenModule(COST_SRC, {
        UI: getAtomUi(), React: createReactStub(), Recharts: RECHARTS_STUB, Date,
      })) as RenderModule;
      const state = ready({ rows: [{ event_date: row.lastSeen, error_count: 3, total_count: 1187 }] });

      const stats = Object.fromEntries(readStats(renderIn(mod, "ParseErrorBody", { state, days: 30, onRetry: () => {} })));

      assert.equal(stats["Last seen"].trim(), row.word);
    });
  }
});

test("an average turn count drops a trailing .0", () => {
  const { value } = cost.getSessionTurnStat({ avg_turns_per_session: 4, turn_session_count: 10 }, 10);
  assert.strictEqual(value, "4");
});

describe("an instrumentation card sets its figures in one stat row, never a tile grid", () => {
  const rows = [
    {
      name: "log integrity with unreadable entries",
      body: "ParseErrorBody",
      data: { rows: [
        { event_date: "2026-01-08", error_count: 0, total_count: 1240 },
        { event_date: "2026-01-09", error_count: 3, total_count: 1187 },
      ] },
      stats: [["Unreadable entries", "3"], ["Last seen", undefined]],
    },
    {
      name: "log integrity with none — Last seen reads None",
      body: "ParseErrorBody",
      data: { rows: [{ event_date: "2026-01-09", error_count: 0, total_count: 1187 }] },
      stats: [["Unreadable entries", "0"], ["Last seen", "None"]],
    },
    {
      name: "turn statistics",
      body: "TurnStatsBody",
      data: {
        stop_reasons: [{ stop_reason: "end_turn", event_count: 1830, session_count: 412 }],
        stop_reason_session_count: 412,
        turns: { avg_turns_per_session: 14.4, avg_turns: 3.25, max_turns: 1204, total_turns: 5948, turn_session_count: 412 },
      },
      stats: [["Turns per session", "14.4"], ["Avg turns per event", "3.3"], ["Most turns in one event", "1,204"], ["Total turns", "5,948"]],
    },
  ];

  for (const row of rows) {
    test(`${row.name}: each figure is a stat, label then value`, async () => {
      const mod = (await loadScreenModule(COST_SRC, {
        UI: getAtomUi(), React: createReactStub(), Recharts: RECHARTS_STUB,
      })) as RenderModule;
      const stats = readStats(renderIn(mod, row.body, { state: ready(row.data), days: 30, onRetry: () => {} }));

      assert.deepEqual(stats.map(([label]) => label), row.stats.map(([label]) => label));
      // a relative day count moves with the clock → only its presence is pinned
      row.stats.forEach(([label, value], i) => {
        assert.ok(value === undefined ? stats[i][1].length > 0 : stats[i][1] === value, `${label} reads ${value ?? "a value"}`);
      });
    });
  }
});

test("every cost region error card carries the page Retry, so a region the banner does not cover still offers one", async () => {
  const mod = (await loadScreenModule(COST_SRC, {
    UI: getAtomUi({ INITIAL_REGION_STATE: failed }), React: createReactStub(),
  })) as RenderModule;
  const tree = renderIn(mod, "ScreenCost", {});

  assert.equal(findNodes(tree, (n) => n.props.atom === "PageErrorBanner").length, 1, "the shared outage shows its banner");
  const cards = findNodes(tree, (n) => n.props.atom === "RegionFailure");
  assert.ok(cards.length >= 7, "every payload's region renders its error card");
  for (const card of cards) {
    assert.equal(typeof card.props.onRetry, "function", `${String(card.props.source)} keeps its Retry for RegionFailure to hide or show`);
  }
});

describe("the page banner's Retry hands focus to a region card every page state renders", () => {
  const renderInState = async (state: PanelState) => renderIn((await loadScreenModule(COST_SRC, {
    UI: getAtomUi({ INITIAL_REGION_STATE: state }), React: createReactStub(),
  })) as RenderModule, "ScreenCost", {});
  const rows = [
    { name: "loading", state: loading },
    { name: "error", state: failed },
    { name: "ready", state: ready({ ...getKpiAtRatio(1, 1), points: [], rows: [] }) },
  ];

  for (const row of rows) {
    test(`${row.name}: the fallback card renders once, outside the banner`, async () => {
      const [banner] = findNodes(await renderInState(failed), (n) => n.props.atom === "PageErrorBanner");
      const fallbackId = banner.props.focusTargetId;
      // host nodes and stubbed atoms only — a screen component also carries the id it passes down
      const targets = findNodes(await renderInState(row.state), (n) => /^[a-z]/.test(n.type) && n.props.id === fallbackId);

      assert.equal(targets.length, 1, `focus target ${String(fallbackId)} is one rendered element`);
      assert.notEqual(targets[0].props.atom, "PageErrorBanner", "never the banner that unmounts on recovery");
    });
  }
});

// each ScreenCost region state reads its initial value from this queue, in declaration order; the rest are first loads
function renderCostWithRegions(regions: PanelState[]): Promise<RenderedNode> {
  const regionInitial = {};
  const queue = [...regions];
  const react = {
    ...createReactStub(),
    useState: (initial: unknown) => [initial === regionInitial ? (queue.shift() ?? loading) : initial, () => undefined],
  };
  return loadScreenModule(COST_SRC, { UI: getAtomUi({ INITIAL_REGION_STATE: regionInitial }), React: react })
    .then((mod) => renderIn(mod as RenderModule, "ScreenCost", {}));
}

describe("the cost banner reads Retrying only while a failed region is re-read", () => {
  const rows = [
    { name: "two failed regions beside other panels' first loads are not retrying", regions: [failed, failed], isBusy: false },
    { name: "a failed region being re-read is retrying", regions: [failed, { ...failed, busy: true }], isBusy: true },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const [banner] = findNodes(await renderCostWithRegions(row.regions), (n) => n.props.atom === "PageErrorBanner");
      assert.equal(banner?.props.isBusy, row.isBusy);
    });
  }
});

test("the header stamp over a warm error reads stale, and no page verdict restates it", async () => {
  const ui = cost.window.UI;
  const now = Date.parse(NOON_UTC);
  const readAt = new Date(now - 60_000).toISOString();
  const warmError: PanelState = { ...ready({ ...getKpiAtRatio(1, 1), points: [], rows: [] }), error: "HTTP 500 Internal Server Error" };
  // ScreenCost's only null-initial state is the read instant → a settled earlier read
  const react = { ...createReactStub(), useState: (initial: unknown) => [initial === null ? readAt : initial, () => undefined] };
  const mod = (await loadScreenModule(COST_SRC, {
    UI: getAtomUi({ INITIAL_REGION_STATE: warmError }), React: react,
  })) as RenderModule;
  const tree = renderIn(mod, "ScreenCost", {});
  const [header] = findNodes(tree, (n) => n.props.atom === "PageHeader");
  const stamp = header.props.freshness as { props: { at: string | null; regions: readonly PanelState[] } };
  assert.equal(ui.getFreshnessState({ ...stamp.props, now }), "stale", "a held read under a failure is never fresh");
});

// every Recharts part renders as a host node named after it, so a chart's wrapper and data are inspectable
const RECHARTS_STUB = new Proxy({}, {
  get: (_target, name: string) => (props: Record<string, unknown>) => ({ __element: true, type: `recharts-${name}`, props }),
  has: () => true,
});

async function loadCostRender(overrides: Record<string, unknown> = {}): Promise<RenderModule> {
  return (await loadScreenModule(COST_SRC, {
    UI: getAtomUi(overrides), React: createReactStub(), Recharts: RECHARTS_STUB,
  })) as RenderModule;
}

const isChart = (n: RenderedNode): boolean => typeof n.type === "string" && /^recharts-\w+Chart$/.test(n.type);

function getTokenDay(date: string, costUsd: number, sessions: number): Record<string, unknown> {
  return {
    date, cost_usd: costUsd, session_count: sessions,
    input_tokens: costUsd * 10, output_tokens: costUsd * 5, cache_read_tokens: costUsd * 100, cache_creation_tokens: costUsd * 20,
  };
}

// the server zero-fills a day nothing was recorded on → 01-06 is that day
const TREND_WITH_GAP = ready({
  points: [
    getTokenDay("2026-01-05", 3, 2), getTokenDay("2026-01-06", 0, 0), getTokenDay("2026-01-07", 4, 3),
    getTokenDay("2026-01-08", 2, 2), getTokenDay("2026-01-09", 5, 4), getTokenDay("2026-01-10", 1, 1),
  ],
});

// each day's rate is its own read share → the pooled figure is the series' weighted mean
const CACHE_ROWS = ["2026-01-08", "2026-01-09", "2026-01-10"].map((event_date, i) => {
  const read = 900;
  const input = [28, 9, 14][i]!;
  return { event_date, cache_hit_rate: read / (read + input), total_cache_read: read, total_input: input };
});

// Prior cost far above the shown cost → a delta reading cost instead of tokens would read down.
function getTokenTrend(tokens: readonly number[], priorTokens: number | null): PanelState {
  return ready({
    days: tokens.length,
    points: tokens.map((count, i) => ({
      date: `2026-01-0${i + 3}`, cost_usd: 1, session_count: 1,
      input_tokens: count, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
    })),
    ...(priorTokens === null ? {} : { prior_window: getPriorBlock(1000, priorTokens) }),
  });
}

// text a screen reader announces \u2014 an aria-hidden subtree is skipped whole
function getSpokenText(node: RenderedNode | string | null): string {
  if (node === null || typeof node === "string") return collectText(node);
  if (node.props["aria-hidden"] === "true" || node.props["aria-hidden"] === true) return "";
  return node.children.map(getSpokenText).join(" ");
}

describe("the token volume total compares with the server's prior window", () => {
  const span = "on the previous 4 days";
  const rows = [
    { name: "more tokens than the prior window read up, whatever cost did", tokens: [100, 100, 100, 100], prior: 200, glyph: "\u25b2", spoken: new RegExp(`\\bup\\s+100\\s*%\\s*${span}`) },
    { name: "fewer tokens read down", tokens: [50, 50, 50, 50], prior: 400, glyph: "\u25bc", spoken: new RegExp(`\\bdown\\s+50\\s*%\\s*${span}`) },
    { name: "equal totals read level, with no glyph", tokens: [100, 100, 100, 100], prior: 400, glyph: null, spoken: /Level with the previous 4 days/ },
    { name: "today's partial day counts toward the total it sits under", tokens: [100, 100, 100, 500], prior: 400, glyph: "\u25b2", spoken: new RegExp(`\\bup\\s+100\\s*%\\s*${span}`) },
    { name: "an absent prior window reads as no comparison", tokens: [100, 100], prior: null, glyph: null, spoken: /No comparison — the prior window did not arrive/ },
    { name: "a zero prior window states no percentage", tokens: [100, 100], prior: 0, glyph: null, spoken: /No comparison — the previous 2 days held no tokens\./ },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const mod = await loadCostRender();
      const tree = renderIn(mod, "TokenStackedBody", { state: getTokenTrend(row.tokens, row.prior), days: 30, onRetry: () => {} });
      const text = collectText(tree);
      if (row.glyph === null) assert.doesNotMatch(text, /[\u25b2\u25bc]/, "no direction glyph is drawn without a comparison");
      else assert.ok(text.includes(row.glyph), `the direction glyph ${row.glyph} is drawn`);
      assert.match(getSpokenText(tree), row.spoken, "the direction is announced in words, not only drawn");
    });
  }
});

// spec 44084 §2.2 + §3.2: a stat whose read is not current says so in the Dashboard's words — its cause, or Last known
describe("a spend stat whose read is not current says so on its context line, as the Dashboard stats do", () => {
  const kpi = getKpiAtRatio(1, null);
  const heldKpi: PanelState = { ...ready(kpi), error: "HTTP 500 Internal Server Error" };
  const trend = getTrendPoints([1, 2, 3]);
  const rows = [
    {
      name: "a failed kpi read states its cause",
      props: { kpiState: failed, hot: cost.computeHotVerdict({}), trendState: trend },
      label: "Spend today", context: "Server error, not read.", title: "Server error, not read.",
    },
    {
      name: "a failed trend read states its own cause",
      props: { kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: { ...failed, error: "TypeError: Failed to fetch" } },
      label: "Cost, 30d", context: "No answer, not read.", title: "No answer, not read.",
    },
    {
      name: "a held kpi read says Last known and names the failed refresh on hover",
      props: { kpiState: heldKpi, hot: cost.computeHotVerdict(kpi), trendState: trend },
      label: "Spend today", context: "Last known", title: "Last known \u2014 couldn't refresh cost KPIs",
    },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const mod = await loadCostRender();
      const tree = renderIn(mod, "SpendCardC", { modelState: ready({ rows: [] }), days: 30, onRetry: () => {}, ...row.props });
      const stat = findNodes(tree, isStat).find((n) => collectText(findNodes(n, (c) => c.props.className === "stat-label")[0]!) === row.label);
      assert.ok(stat, `a stat labelled ${row.label}`);
      const [context] = findNodes(stat, (n) => n.props.className === "stat-context");
      assert.equal(collectText(context!).trim(), row.context);
      assert.equal(findNodes(context!, (n) => n.type === "span" && n.props.title === row.title).length, 1, "the hover title carries the cause");
    });
  }
});

// spec 44084 §9 (R8): a firing stat is value + tone glyph; the alarm row above it owns the sentence
test("while the spend row is up, the Today stat's line leaves the 7-day average to the row", async () => {
  const mod = await loadCostRender();
  const rows = [
    { name: "calm", kpi: getKpiAtRatio(0.5, null), hasAverage: true },
    { name: "so-far leg at the cut", kpi: getKpiAtRatio(2, null), hasAverage: false },
  ];
  for (const row of rows) {
    const tree = renderIn(mod, "SpendCardC", {
      kpiState: ready(row.kpi), hot: cost.computeHotVerdict(row.kpi), trendState: getTrendPoints([1, 2, 3]),
      modelState: ready({ rows: [] }), days: 30, onRetry: () => {},
    });
    const today = findNodes(tree, isStat).find((n) => /Spend today/.test(collectText(n)))!;
    assert.equal(/7-day average/.test(collectText(today)), row.hasAverage, row.name);
  }
});

describe("the window stat names its prior window in words", () => {
  const rows = [
    { name: "a measured change names the window it compares with", prior: 5, spoken: /^\s*up\s+100\s*%\s*on the previous 4 days\s*$/ },
    { name: "an equal prior reads level, with no direction word", prior: 10, spoken: /^\s*Level with the previous 4 days\s*$/ },
    { name: "a zero prior says the window held no cost", prior: 0, spoken: /^\s*No comparison — the previous 4 days held no cost\.\s*$/ },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const mod = await loadCostRender();
      const kpi = getKpiAtRatio(1, 1);
      const tree = renderIn(mod, "SpendCardC", {
        kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: getTrendWithPrior([1, 2, 3, 4], getPriorBlock(row.prior)),
        modelState: ready({ rows: [] }), days: 30, onRetry: () => {},
      });
      const window = findNodes(tree, isStat).find((n) => collectText(findNodes(n, (c) => c.props.className === "stat-label")[0]!) === "Cost, 30d")!;
      const [context] = findNodes(window, (n) => n.props.className === "stat-context");
      assert.match(getSpokenText(context!), row.spoken);
    });
  }
});

test("the window stat's ⓘ states the cut its change line compares at, and only when a prior window arrived", async () => {
  const mod = await loadCostRender();
  const kpi = getKpiAtRatio(1, 1);
  const rows = [
    { name: "a prior window", trend: getTrendWithPrior([1, 2, 3, 4], getPriorBlock(5)), hasCut: true },
    { name: "no prior window", trend: getTrendPoints([1, 2, 3, 4]), hasCut: false },
  ];
  for (const row of rows) {
    const tree = renderIn(mod, "SpendCardC", {
      kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: row.trend, modelState: ready({ rows: [] }), days: 4, onRetry: () => {},
    });
    const notes = collectText(renderSpendNotes(tree));
    assert.equal(notes.includes("Compared with the 4 days before 01-03, same time of day."), row.hasCut, row.name);
  }
});

test("every stat hint fits the 40-character one-line cap at the widest realistic figures", async () => {
  const mod = (await loadScreenModule(COST_SRC, {
    UI: getAtomUi(), React: createReactStub(), Recharts: RECHARTS_STUB,
    ...FLAT_PRICING,
  })) as RenderModule;
  const kpi = {
    // a calm day (under the cut, no pace) → the Today stat keeps its hint; a firing stat leaves it to the row
    window_7d_cost_usd: 699_999.93, today_cost_usd: 123_456.78, burn_rate_3h_usd_per_hour: 0,
    cost_per_done_usd: 1_234.56, done_count_7d: 123_456, day_bucket_timezone: "UTC", fetched_at: NOON_UTC,
  };
  const modelRows = [{
    model: "claude-opus-4", cost_usd: 999_999.99, session_count: 12_345,
    input_tokens: 9e9, output_tokens: 9e9, cache_read_tokens: 9e11, cache_creation_tokens: 9e10,
  }];
  const tree = renderIn(mod, "SpendCardC", {
    kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), modelState: ready({ rows: modelRows }), days: 90, onRetry: () => {},
    trendState: ready({ days: 90, points: Array.from({ length: 90 }, (_, i) => ({ date: `d${i}`, cost_usd: 123_456.78 - i })) }),
  });
  const hints = findNodes(tree, (n) => n.type === "span" && typeof n.props.title === "string" && n.props["aria-hidden"] !== "true")
    .map((n) => collectText(n));
  assert.equal(hints.length, 3, "every stat without a delta line states a hint at these figures");
  for (const hint of hints) assert.ok(hint.length <= 40, `"${hint}" is ${hint.length} chars`);
});

test("the cache stat's list-price note keeps its window (\"30 days\") whole as one DateRange token", async () => {
  const mod = (await loadScreenModule(COST_SRC, {
    UI: getAtomUi(), React: createReactStub(), Recharts: RECHARTS_STUB,
    ...FLAT_PRICING,
  })) as RenderModule;
  const kpi = getKpiAtRatio(1, 1);
  const modelRows = [{
    model: "claude-opus-4", cost_usd: 120, session_count: 3,
    input_tokens: 1e6, output_tokens: 1e6, cache_read_tokens: 1e7, cache_creation_tokens: 1e6,
  }];
  const tree = renderIn(mod, "SpendCardC", {
    kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: getTrendPoints([1, 2, 3]),
    modelState: ready({ rows: modelRows }), days: 30, onRetry: () => {},
  });
  const ranges = findNodes(renderSpendNotes(tree), (n) => n.props.atom === "DateRange");
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].props.range, "30 days");
  assert.match(String(ranges[0].props.children), /, last 30 days\b/, "the sentence carries the token as a plain string");
});

test("the window delta foot hands its sentence to DayTokens, so \"30 days\" before its end date never breaks", async () => {
  const mod = await loadCostRender();
  const prior = { days: 30, period_end: "2026-09-30" };
  const rows = [
    { delta: 12, sentence: "12% on the previous 30 days" },
    { delta: null, sentence: "No comparison — the previous 30 days held no cost." },
  ];
  for (const row of rows) {
    const tree = renderIn(mod, "TrendDeltaC", { delta: row.delta, prior, noun: "cost" });
    const tokens = findNodes(tree, (n) => n.props.atom === "DayTokens");
    assert.equal(tokens.length, 1, `delta ${row.delta}: the sentence rides one DayTokens`);
    assert.equal(String(tokens[0].props.children), row.sentence, "the sentence reaches DayTokens whole, as one string");
  }
});

// R-c: every KPI-band sentence carrying a dashed "7-day" token hands it to DayTokens, so the compound never breaks at its hyphen
test("the spend card's 7-day sentences (today hint, per-task hint and its window note) each ride one DayTokens", async () => {
  const mod = await loadCostRender();
  const kpi = { ...getKpiAtRatio(0.15, null), cost_per_done_usd: 0.39, done_count_7d: 2_396 };
  const tree = renderIn(mod, "SpendCardC", {
    kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: getTrendPoints([1, 2, 3]),
    modelState: ready({ rows: [] }), days: 30, onRetry: () => {},
  });
  const sentences = [tree, renderSpendNotes(tree)]
    .flatMap((root) => findNodes(root, (n) => n.props.atom === "DayTokens"))
    .map((n) => String(n.props.children));
  for (const sentence of [
    "7-day average $10.00/day",
    "2,396 finished tasks",
    "Fixed 7-day window — the range above does not change it.",
  ]) {
    assert.ok(sentences.includes(sentence), `"${sentence}" reaches DayTokens whole; got ${JSON.stringify(sentences)}`);
  }
});

test("each stat with a counting rule keeps it behind the spend card's one info trigger, led by the stat label", async () => {
  const mod = await loadCostRender();
  const kpi = getKpiAtRatio(1, 1);
  const tree = renderIn(mod, "SpendCardC", {
    kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: getTrendPoints([1, 2, 3]),
    modelState: ready({ rows: [] }), days: 30, onRetry: () => {},
  });
  const rules = [
    { label: "Cost, 30d", rule: /^Cost, 30d\s+—\s+Sum of recorded cost per day, today so far included\. Average \$2\.00\/day · peak day \$3\.00\.$/ },
    { label: "Cost per finished task, 7d", rule: /fixed 7-day window/i },
  ];
  const notes = findNodes(renderSpendNotes(tree), (n) => n.type === "p");
  assert.equal(notes.length, rules.length, "only the stats with a counting rule carry a note");
  for (const note of notes) {
    const [lead] = findNodes(note, (n) => n.type === "strong");
    const row = rules.find((r) => r.label === (lead ? collectText(lead) : null));
    assert.ok(row, `a note led by ${lead ? collectText(lead) : "nothing"}`);
    assert.match(collectText(note), row.rule, row.label);
  }
});

// one row per chart the page draws
const CHART_BODIES = [
  { name: "cost over time", component: "CostTrendBody", props: { state: TREND_WITH_GAP, days: 30, bandOn: false } },
  { name: "token volume, area", component: "TokenStackedBody", props: { state: TREND_WITH_GAP, days: 30 } },
  { name: "token volume, columns", component: "TokenStackedBody", props: { state: TREND_WITH_GAP, days: 7 } },
  { name: "cache hit rate", component: "CacheHitBody", props: { state: ready({ rows: CACHE_ROWS }), days: 30 } },
  {
    name: "log integrity", component: "ParseErrorBody",
    props: { state: ready({ rows: [{ event_date: "2026-01-09", error_count: 3, total_count: 40, error_ratio: 0.075 }] }), days: 30 },
  },
  {
    name: "session cost distribution", component: "SessionHistogramDrawerC",
    props: { bins: [{ label: "$0–0.01", count: 3, isOutlier: false }, { label: "$1–5", count: 2, isOutlier: false }], total: 5 },
  },
];

test("every chart is a focusable image carrying its own name", async () => {
  const mod = await loadCostRender();
  for (const row of CHART_BODIES) {
    const tree = renderIn(mod, row.component, { onRetry: () => {}, onClose: () => {}, ...row.props });
    const charts = findNodes(tree, isChart);
    const images = findNodes(tree, (n) => n.props.role === "img" && findNodes(n, isChart).length > 0);
    assert.ok(charts.length > 0, `${row.name} draws a chart`);
    assert.equal(images.reduce((sum, n) => sum + findNodes(n, isChart).length, 0), charts.length, `${row.name}: every chart sits in an image`);
    for (const image of images) {
      assert.equal(image.props.tabIndex, 0, `${row.name} is reachable by keyboard`);
      assert.match(String(image.props["aria-label"] ?? ""), /\S/, `${row.name} is named`);
    }
  }
});

test("a no-data day is a gap in both trend charts and in their names, never $0", async () => {
  const mod = await loadCostRender();
  const rows = [
    { name: "cost over time", component: "CostTrendBody", field: "completeCost" },
    { name: "token volume", component: "TokenStackedBody", field: "cache_read_tokens" },
  ];
  for (const row of rows) {
    const tree = renderIn(mod, row.component, { state: TREND_WITH_GAP, days: 30, bandOn: false, onRetry: () => {} });
    const [chart] = findNodes(tree, isChart);
    const gapDay = (chart.props.data as ReadonlyArray<Record<string, unknown>>)[1];
    assert.strictEqual(gapDay[row.field], null, `${row.name} draws the gap day as a gap`);
    const [image] = findNodes(tree, (n) => n.props.role === "img" && findNodes(n, isChart).length > 0);
    const label = String(image.props["aria-label"]);
    assert.match(label, /1 of 6 days no data/, `${row.name} names its gap`);
    assert.doesNotMatch(label, /\$0(\.0+)?(?![.\d])/, `${row.name} never names a $0 day`);
  }
});

test("the pace figure is stated once on the page", async () => {
  const state = ready({ ...getKpiAtRatio(1, 1.5), points: (TREND_WITH_GAP.data as { points: unknown[] }).points, rows: [] });
  const mod = await loadCostRender({ INITIAL_REGION_STATE: state });
  const text = collectText(renderIn(mod, "ScreenCost", {}));
  assert.equal(text.match(/\bpace\b|heading past/gi)?.length ?? 0, 1, text);
});

test("the token legend is printed once", async () => {
  const state = ready({ ...getKpiAtRatio(1, 1), points: (TREND_WITH_GAP.data as { points: unknown[] }).points, rows: [] });
  const mod = await loadCostRender({ INITIAL_REGION_STATE: state });
  const tree = renderIn(mod, "ScreenCost", {});
  const [volume] = findNodes(tree, (n) => n.props.atom === "Disclosure" && n.props.title === "Token volume");
  const swatches = findNodes(volume, (n) => String(n.props.className ?? "").includes("rounded-sm") && n.props.style !== undefined);
  const colors = swatches.map((n) => String((n.props.style as { background?: string }).background));
  assert.ok(colors.length > 0);
  assert.equal(new Set(colors).size, colors.length, `each category colour once: ${colors.join(", ")}`);
});

test("the trend card names its band in plain words and keeps its live echo off screen", async () => {
  const mod = await loadCostRender();
  const tree = renderIn(mod, "CostTrendCard", { state: TREND_WITH_GAP, days: 30, onRetry: () => {} });
  const [card] = findNodes(tree, (n) => n.props.atom === "Card");
  const toggle = renderScreen(card.props.right) as RenderedNode;
  assert.doesNotMatch(collectText(toggle) + String(toggle.props.title ?? ""), /σ/);
  const echoes = findNodes(tree, (n) => n.props["aria-live"] === "polite");
  assert.ok(echoes.length > 0);
  for (const echo of echoes) assert.match(String(echo.props.className), /\bsr-only\b/);
});

test("a flat hit-rate strip collapses to one line instead of an empty chart", async () => {
  const mod = await loadCostRender();
  const flat = CACHE_ROWS.map((r) => ({ ...r, cache_hit_rate: 1, total_input: 0 }));
  const tree = renderIn(mod, "CacheHitBody", { state: ready({ rows: flat }), days: 30, onRetry: () => {} });
  assert.equal(findNodes(tree, isChart).length, 0);
  assert.match(collectText(tree), /Flat at 100% every day/);
});

// --- Cost & usage: every figure pair agrees or names its difference; the legend lists only drawn series ---

describe("the cost trend y-axis steps in round amounts", () => {
  const rows = [
    { name: "a $2,750 peak (the old $550-step case)", max: 2750 },
    { name: "a sub-dollar window", max: 0.37 },
    { name: "a two-digit peak", max: 87 },
    { name: "a five-digit peak", max: 12_345 },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const ticks = cost.getUsdTicksC(row.max);
      const step = ticks[1] - ticks[0];
      const mantissa = Number((step / 10 ** Math.floor(Math.log10(step))).toFixed(6));
      assert.strictEqual(ticks[0], 0, "the axis starts at zero");
      assert.ok([1, 2, 5].includes(mantissa), `step ${step} is 1, 2 or 5 times a power of ten`);
      assert.ok(ticks.at(-1)! >= row.max, "the top tick covers the peak");
      assert.ok(ticks.length <= 7, `${ticks.length} ticks stay readable`);
      ticks.forEach((t, i) => assert.ok(Math.abs(t - i * step) < 1e-9, "every tick is a multiple of one step"));
    });
  }
});

test("a hit-rate series that reads as one figure at the shown precision is flat, one that reads as two is not", () => {
  const toRows = (values: (number | null)[]) => values.map((rate_pct) => ({ rate_pct }));
  assert.strictEqual(cost.getFlatCacheRate(toRows([100, 100, null, 100])), 100, "every day reads 100%");
  assert.strictEqual(cost.getFlatCacheRate(toRows([99.97, 100, 99.99])), null, "a day under 100 reads >99.9%, a second figure beside 100%");
  assert.strictEqual(cost.getFlatCacheRate(toRows([99.5, 100])), null, "99.5% and 100% are two figures");
});

test("the spend concentration sentence prints its share through formatPct, so a share short of the whole never reads 100%", () => {
  const getText = (cost as unknown as { getSpendConcentrationText: (c: unknown, n: number) => string }).getSpendConcentrationText;
  assert.match(getText({ share: 0.9996, count: 1 }, 40), /holds >99\.9% of the spend/);
  assert.match(getText({ share: 0.4125, count: 3 }, 40), /hold 41\.3% of the spend/);
});

// spec 44084 §9.2: the two 30-day totals differ by an edge-day cut → the note states its one sum, no reconciling clause
test("the cache stat's list-price note states one sum and its window, and closes as a sentence", () => {
  assert.strictEqual(cost.getCacheTotalNoteC({ listTotal: 40_001.2, days: 30 }), "of $40,001 at list token prices, last 30 days.");
});

// spec 44084 §2.1: the two bounds of one range are one set → one precision for both
describe("a normal range reads both bounds in one precision", () => {
  const rows = [
    { name: "a bound under $100 keeps cents on both", lowerBand: 0, upperBand: 2307, text: "Normal range $0.00 \u2013 $2,307.00" },
    { name: "both bounds under $100 keep cents", lowerBand: 1.51, upperBand: 10.06, text: "Normal range $1.51 \u2013 $10.06" },
    { name: "both bounds of $100 or more drop cents", lowerBand: 150.4, upperBand: 2307.2, text: "Normal range $150 \u2013 $2,307" },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.strictEqual(cost.formatNormalRangeC(row), row.text);
    });
  }
});

// one day's band, one form: the hover tooltip and the keyboard readout share the money-set precision
test("the hover tooltip prints a day's normal range in the readout's one form", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const row = { fullDate: "Nov 16, 2026", actual: 120, isPartial: false, rollingMean: 102.6, lowerBand: 85.2, upperBand: 120 };
  const text = collectText(renderIn(mod, "CostTrendTooltipC", { active: true, payload: [{ payload: row }], bandOn: true }));
  assert.ok(text.includes(cost.formatNormalRangeC(row)), text);
});

test("the cost trend legend names the no-data days on screen, not only in the chart label", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  const gapped = collectText(renderIn(mod, "CostTrendLegendC", { bandOn: false, rows: [{ actual: 3 }, { actual: null }, { actual: 4 }] }));
  assert.match(gapped, /1 of 3 days no data/);
  const whole = collectText(renderIn(mod, "CostTrendLegendC", { bandOn: false, rows: [{ actual: 3 }, { actual: 4 }] }));
  assert.doesNotMatch(whole, /no data/);
});

test("the log integrity legend lists the over-threshold swatch only when such a day is drawn", async () => {
  const mod = (await loadScreenModule(COST_SRC, { UI: getAtomUi(), React: createReactStub() })) as RenderModule;
  assert.doesNotMatch(collectText(renderIn(mod, "ParseErrorLegendC", { hasCritDay: false })), /Day over threshold/);
  assert.match(collectText(renderIn(mod, "ParseErrorLegendC", { hasCritDay: true })), /Day over threshold/);
});

describe("the card pairs share one edge", () => {
  const LG_SPLIT = /lg:grid-cols-\[minmax\(0,(\d+)fr\)_minmax\(0,(\d+)fr\)\]/;

  test("every pair stretches as peers, and the one lg override names the same split as its ratio", async () => {
    const mod = await loadCostRender();
    const rows = findNodes(renderIn(mod, "ScreenCost", {}), (n) => n.props.atom === "SplitRow");
    assert.equal(rows.length, 2, "the decision pair and the instrumentation pair");
    assert.deepEqual(rows.map((row) => row.props.layout), ["equal", "equal"]);
    const overrides = rows.flatMap((row) => {
      const split = String(row.props.className ?? "").match(LG_SPLIT);
      return split ? [{ ratio: row.props.ratio, lg: `${split[1]}:${split[2]}` }] : [];
    });
    assert.deepEqual(overrides, [{ ratio: "2:1", lg: "2:1" }]);
  });
});

describe("the decision lists keep to their slot's row budget and roll the rest into the card foot", () => {
  const getCard = async (name: string, data: unknown): Promise<RenderedNode> => {
    const mod = (await loadScreenModule(COST_SRC, {
      UI: getAtomUi(), React: createReactStub(), Recharts: RECHARTS_STUB,
      ...FLAT_PRICING,
    })) as RenderModule;
    const tree = renderIn(mod, name, { state: ready(data), days: 30, onRetry: () => {} });
    const [card] = findNodes(tree, (n) => n.props.atom === "Card");
    assert.ok(card, `${name} renders the shared Card`);
    return card;
  };
  const slots = cost.window.UI.CARD_SLOTS;
  // the ledger card also carries the share bar, Total row and footnote → sessions take the larger slot
  const modelBudget = slots.M.rowCount;
  const sessionBudget = slots.L.rowCount;
  const getPopulations = (budget: number) => [
    { name: "a population inside the budget", count: budget },
    { name: "one past the budget", count: budget + 1 },
    { name: "far past the budget", count: budget + 12 },
  ];

  for (const { name, count } of getPopulations(modelBudget)) {
    const budget = modelBudget;
    test(`models — ${name}`, async () => {
      const rows = Array.from({ length: count }, (_, i) => ({
        model: `model-${i}`, cost_usd: 100 - i, session_count: 2,
        input_tokens: 10, output_tokens: 10, cache_read_tokens: 10, cache_creation_tokens: 10,
      }));
      const card = await getCard("ModelCostCard", { rows });
      assert.equal(card.props.size, "M");
      const shown = findNodes(card, (n) => n.type === "button" && n.props["aria-expanded"] !== undefined).length;
      const hidden = count - shown;
      assert.equal(shown, Math.min(count, budget), "rows shown never pass the budget");
      assert.equal(Boolean(card.props.foot), hidden > 0, "the card carries a foot exactly when rows are rolled up");
      const foot = card.props.foot ? collectText(renderScreen(card.props.foot)) : "";
      assert.equal(foot.includes(`Show all ${count}`), hidden > 0, foot || "no foot");
      assert.doesNotMatch(foot, /Other/, "the rolled-up line is a table row, so the Total under it closes every part");
      const bodyRows = findNodes(card, (n) => n.type === "tbody").flatMap((body) => findNodes(body, (n) => n.type === "tr"));
      const lastRow = bodyRows.length > 0 ? collectText(bodyRows[bodyRows.length - 1]!) : "";
      assert.equal(lastRow.startsWith(`Other · ${hidden} more model`), hidden > 0, lastRow);
    });
  }

  for (const { name, state } of [
    { name: "a loading", state: loading },
    { name: "a failed", state: failed },
    { name: "an empty", state: ready({ rows: [] }) },
  ]) {
    test(`models — ${name} ledger carries no foot`, async () => {
      const mod = await loadCostRender();
      const [card] = findNodes(renderIn(mod, "ModelCostCard", { state, days: 30, onRetry: () => {} }), (n) => n.props.atom === "Card");
      assert.ok(card, "ModelCostCard renders the shared Card");
      assert.equal(Boolean(card.props.foot), false, "no foot strip without a rolled-up row");
    });
  }

  // one head in every state: the ⓘ opens the ranking note whether or not the read drew rows
  for (const { name, state } of [
    { name: "a loading", state: loading },
    { name: "a failed", state: failed },
    { name: "an empty", state: ready({ rows: [], total_session_count: 0, truncated: false }) },
    { name: "a ready", state: ready({ rows: [{ session_id: "s-1", total_cost_usd: 12.5 }], total_session_count: 1, truncated: false }) },
  ]) {
    test(`sessions — ${name} read keeps the ranking note behind the head ⓘ`, async () => {
      const mod = await loadCostRender();
      const [card] = findNodes(renderIn(mod, "SessionDistributionCard", { state, days: 30, failures: [], onRetry: () => {} }), (n) => n.props.atom === "Card");
      assert.match(String(card?.props.info ?? ""), /^Sessions ranked by spend in this window\./);
    });
  }

  test("sessions — an empty window states no Top count in the head; the body says what is missing", async () => {
    const card = await getCard("SessionDistributionCard", { rows: [], total_session_count: 0, truncated: false });
    assert.equal(card.props.sub, undefined);
  });

  const tokens ={ input_tokens: 10, output_tokens: 10, cache_read_tokens: 10, cache_creation_tokens: 10 };
  const priced = { model: "claude-opus-5-5", cost_usd: 30, session_count: 4, ...tokens };
  const unattributedCases = [
    {
      name: "both unattributed buckets fold into one row — summed cost, no summed session count",
      rows: [priced, { model: "unknown", cost_usd: 2.5, session_count: 3, ...tokens }, { model: "<synthetic>", cost_usd: 1.25, session_count: 1, ...tokens }],
      cost: "3.75", sessions: "None",
    },
    {
      name: "a lone unattributed bucket keeps its own session count",
      rows: [priced, { model: "unknown", cost_usd: 2.5, session_count: 3, ...tokens }],
      cost: "2.50", sessions: "3",
    },
  ];
  for (const row of unattributedCases) {
    test(`models — ${row.name}`, async () => {
      const card = await getCard("ModelCostCard", { rows: row.rows });
      const ledgerRows = findNodes(card, (n) => n.type === "tr" && findNodes(n, (c) => c.type === "button").length > 0);
      const unattributed = ledgerRows.filter((tr) => collectText(tr).includes("Unattributed"));
      assert.equal(ledgerRows.length, 2, "one priced row plus one Unattributed row");
      assert.equal(unattributed.length, 1, "Unattributed is stated once");
      const cells = findNodes(unattributed[0]!, (n) => n.type === "td").map((td) => collectText(td));
      assert.ok(cells[1]!.includes(row.cost), `cost cell ${cells[1]}`);
      assert.equal(cells[2], row.sessions);
    });
  }

  for (const { name, count } of getPopulations(sessionBudget)) {
    const budget = sessionBudget;
    test(`sessions — ${name}`, async () => {
      const rows = Array.from({ length: count }, (_, i) => ({ session_id: `session-${i}`, total_cost_usd: 50 - i }));
      const card = await getCard("SessionDistributionCard", { rows, total_session_count: count, truncated: false });
      assert.equal(card.props.size, "L");
      assert.equal(card.props.sub, `Top ${Math.min(count, budget)} of ${count}`);
      const shown = findNodes(card, (n) => n.type === "tr" && /^Session /.test(String(n.props["aria-label"] ?? ""))).length;
      const hidden = count - shown;
      assert.equal(shown, Math.min(count, budget), "rows shown never pass the budget");
      assert.equal(findNodes(card, (n) => /^Other /.test(String(n.props["aria-label"] ?? ""))).length, 0, "Other is no table row");
      assert.equal(Boolean(card.props.foot), hidden > 0, "the card carries a foot exactly when rows are rolled up");
      const foot = card.props.foot ? collectText(renderScreen(card.props.foot)) : "";
      assert.equal(foot.includes(`Other · ${hidden} of ${count} sessions`), hidden > 0, foot || "no foot");
    });
  }
});

// --- Floating surfaces and motion follow the shared overlay and reduced-motion contracts ---

test("every chart tooltip floats on the opaque overlay surface and follows the pointer without motion", async () => {
  const mod = await loadCostRender();
  for (const row of CHART_BODIES) {
    const tree = renderIn(mod, row.component, { onRetry: () => {}, onClose: () => {}, ...row.props });
    const [chart] = findNodes(tree, isChart);
    const tooltips = findNodes(tree, (n) => n.type === "recharts-Tooltip");
    assert.equal(tooltips.length, 1, `${row.name}: one tooltip`);
    const [tooltip] = tooltips;
    assert.equal(tooltip.props.isAnimationActive, false, `${row.name}: no tooltip slide`);
    const content = tooltip.props.content as { type: unknown; props: Record<string, unknown> };
    const datum = (chart.props.data as unknown[])[0];
    const card = renderScreen({ ...content, props: { ...content.props, active: true, payload: [{ payload: datum }] } });
    const [surface] = findNodes(card, (n) => n.type === "div");
    const style = (surface?.props.style ?? {}) as Record<string, unknown>;
    assert.equal(style.background, "rgb(var(--overlay-surface))", `${row.name}: opaque overlay surface`);
    assert.equal(style.boxShadow, "var(--shadow-overlay)", `${row.name}: overlay shadow token`);
    assert.equal(style.borderRadius, "var(--radius-tile)", `${row.name}: tile radius token`);
  }
});

// the stat label already names the figure → the loader repeats none of it
test("a loading spend stat reads Loading… alone under its label", async () => {
  const loading: PanelState = { status: "loading", data: null, error: null, busy: false };
  const tree = renderIn(await loadCostRender(), "SpendCardC", {
    kpiState: loading, hot: cost.computeHotVerdict({}), trendState: loading, modelState: loading, days: 30, onRetry: () => {},
  });
  const loaders = findNodes(tree, isStat).map((stat) => findNodes(stat, (n) => n.props.role === "status").map(collectText).join("").trim());
  assert.deepEqual(loaders, Array(4).fill("Loading\u2026"));
});

// the stats load through the shared loading row → its indicator, not a screen-local skeleton, carries the motion
test("a loading stat's indicator animates only through a motion-safe class, so reduced motion holds it still", async () => {
  const mod = await loadCostRender();
  const loading: PanelState = { status: "loading", data: null, error: null, busy: false };
  const tree = renderIn(mod, "SpendCardC", {
    kpiState: loading, hot: cost.computeHotVerdict({}), trendState: loading, modelState: loading, days: 30, onRetry: () => {},
  });
  const stats = findNodes(tree, isStat);
  assert.equal(stats.length, 4);
  assert.equal(findNodes(tree, (n) => n.props["aria-busy"] === "true").length, 1, "the loading row says so once");
  for (const stat of stats) {
    const animated = findNodes(stat, (n) => /\banimate-/.test(String(n.props.className ?? "")));
    assert.ok(animated.length > 0, "each loading stat shows a moving indicator");
    for (const node of animated) {
      assert.equal((node.props.style as Record<string, unknown> | undefined)?.animation, undefined, "no inline loop a stylesheet cannot override");
      const loops = String(node.props.className).split(/\s+/).filter((c) => /animate-/.test(c));
      for (const loop of loops) assert.match(loop, /^motion-safe:/, `${loop} runs under reduced motion`);
    }
  }
});

test("a refreshing region dims at the 120ms state timing, and only when motion is allowed", async () => {
  const mod = await loadCostRender();
  const busy = { status: "ready", data: { points: [] }, error: null, busy: true };
  const region = findNodes(renderIn(mod, "RefreshingRegionC", { id: "r", states: [busy], children: "x" }), (n) => n.type === "div")[0];
  const tokens = String(region?.props.className ?? "").split(/\s+/);
  assert.ok(tokens.includes("opacity-60"), "a refresh dims the held payload");
  assert.deepEqual(tokens.filter((t) => /^(?:transition|duration-|animate-)/.test(t)), [], "every motion utility is gated");
  assert.ok(tokens.includes("motion-safe:duration-[120ms]"), "the dim eases at the state timing");
});

describe("a Cost series mark carries the data colour; a tone marks only a bar over its stated threshold", () => {
  const getPaints = (tree: RenderedNode | null): string[] => findNodes(tree, () => true).flatMap((n) => {
    const style = n.props.style as Record<string, unknown> | undefined;
    const dot = n.props.dot as Record<string, unknown> | undefined;
    const cursor = n.props.cursor as Record<string, unknown> | undefined;
    return [n.props.fill, n.props.stroke, style?.background, style?.border, style?.borderTop, dot?.fill, cursor?.fill]
      .filter((paint) => typeof paint === "string").map(String);
  });
  const trendRows = [
    { date: "01-05", fullDate: "2026-01-05", actual: 12, completeCost: 12, partialCost: null, isPartial: false, rollingMean: 10, upperBand: 14, lowerBand: 6 },
    { date: "01-06", fullDate: "2026-01-06", actual: 4, completeCost: null, partialCost: 4, isPartial: true, rollingMean: 10, upperBand: 14, lowerBand: 6 },
  ];

  test("the daily spend line and today's dashed segment take --data, the 7-day normal is a 1px dashed faint reference", async () => {
    const tree = renderIn(await loadCostRender(), "CostTrendChart", { rows: trendRows, bandOn: true });
    const lines = findNodes(tree, (n) => n.type === "recharts-Line");
    const byKey = Object.fromEntries(lines.map((line) => [line.props.dataKey, line.props]));
    assert.equal(byKey.completeCost.stroke, "rgb(var(--data))");
    assert.equal(byKey.partialCost.stroke, "rgb(var(--data))");
    assert.ok(byKey.partialCost.strokeDasharray, "today's partial day stays dashed");
    assert.deepEqual([byKey.rollingMean.stroke, byKey.rollingMean.strokeWidth, Boolean(byKey.rollingMean.strokeDasharray)], ["rgb(var(--faint))", 1, true]);
    assert.deepEqual((byKey.completeCost.activeDot as Record<string, unknown>).fill, "rgb(var(--ink))", "the hovered day takes ink");
    assert.deepEqual(getPaints(tree).filter((paint) => /--(?:accent|info)\b/.test(paint)), [], "the accent paints no chart mark");
  });

  test("the cache hit rate, one quantity, is a --data line with no dots", async () => {
    const tree = renderIn(await loadCostRender(), "CacheHitChart", { rows: [], yDomain: [90, 100] });
    const lines = findNodes(tree, (n) => n.type === "recharts-Line");
    assert.deepEqual(lines.map((line) => [line.props.type, line.props.stroke, line.props.dot]), [["linear", "rgb(var(--data))", false]]);
  });

  test("the session histogram paints its bands --data and only the outlier bands, over their stated floor, warn", async () => {
    const mod = await loadCostRender();
    const bins = [{ label: "$0–1", count: 9, isOutlier: false }, { label: "$50+", count: 1, isOutlier: true }];
    const chart = renderIn(mod, "SessionDistributionChart", { bins });
    const cells = findNodes(chart, (n) => n.type === "recharts-Cell").map((n) => n.props.fill);
    assert.equal(cells[0], "rgb(var(--data))");
    assert.match(String(cells[1]), /--warn/);
    const legend = renderIn(mod, "SessionHistogramLegendC", {});
    const [outlierKey] = findNodes(legend, (n) => n.type === "li" && /Outlier/.test(collectText(n)));
    assert.ok(findNodes(outlierKey, (n) => /\btext-warn\b/.test(String(n.props.className ?? "")) && collectText(n).trim() === "\u26a0").length === 1,
      "the warn mark is keyed by its glyph beside the words");
    assert.deepEqual([...getPaints(chart), ...getPaints(legend)].filter((paint) => /--(?:accent|info)\b/.test(paint)), []);
  });

  test("log integrity: readable-day bars take --data, the threshold is a faint reference, crit marks only a day over it", async () => {
    const mod = await loadCostRender();
    const rows = [{ date: "01-05", error_count: 2, threshold_count: 5, isCrit: false }, { date: "01-06", error_count: 9, threshold_count: 5, isCrit: true }];
    const chart = renderIn(mod, "ParseErrorChart", { rows });
    assert.deepEqual(findNodes(chart, (n) => n.type === "recharts-Cell").map((n) => /--crit/.test(String(n.props.fill)) ? "crit" : n.props.fill),
      ["rgb(var(--data))", "crit"]);
    const [threshold] = findNodes(chart, (n) => n.type === "recharts-Line");
    assert.deepEqual([threshold.props.stroke, threshold.props.strokeWidth], ["rgb(var(--faint))", 1]);
    const legend = renderIn(mod, "ParseErrorLegendC", { hasCritDay: true });
    const [critKey] = findNodes(legend, (n) => n.type === "li" && /over threshold/.test(collectText(n)));
    assert.ok(findNodes(critKey, (n) => /\btext-crit\b/.test(String(n.props.className ?? "")) && collectText(n).trim() === "\u2715").length === 1,
      "the crit mark is keyed by its glyph beside the words");
    assert.deepEqual([...getPaints(chart), ...getPaints(legend)].filter((paint) => /--(?:accent|info)\b/.test(paint)), []);
  });
});

// spec 44084 \u00a73.2 States \u2192 held: the last reading stands while its read failed
describe("an alarm row is held exactly when a read its sentence states failed after loading", () => {
  type RegionUi = {
    INITIAL_REGION_STATE: PanelState;
    putRegionRequest: (state: PanelState, key: string, request: object) => PanelState;
    putRegionData: (state: PanelState, request: object, data: unknown) => PanelState;
    putRegionFailure: (state: PanelState, request: object, err: unknown) => PanelState;
  };
  const regionUi = realUi as unknown as RegionUi; // ui.jsx's own region reducers, typed for this block only
  const getRead = (key: string): PanelState => {
    const request = new AbortController();
    return regionUi.putRegionData(regionUi.putRegionRequest(regionUi.INITIAL_REGION_STATE, key, request), request, { rows: [] });
  };
  const getFailedRead = (state: PanelState, key: string): PanelState => {
    const request = new AbortController();
    return regionUi.putRegionFailure(regionUi.putRegionRequest(state, key, request), request, new Error("HTTP 500 Internal Server Error"));
  };

  test("a region is held only while it keeps loaded data beside a failed refresh", () => {
    const loaded = getRead("/api/cost/kpi");
    const held = getFailedRead(loaded, "/api/cost/kpi");
    const retrying = regionUi.putRegionRequest(held, "/api/cost/kpi", new AbortController());
    const cold = getFailedRead(regionUi.INITIAL_REGION_STATE, "/api/cost/kpi");

    assert.deepEqual(
      [loaded, held, retrying, cold].map((state) => cost.isRegionHeldC(state)),
      [false, true, true, false],
      "loaded \u00b7 held \u00b7 held and re-reading \u00b7 never loaded",
    );
  });

  const rows = [
    { name: "a spend leg on a held kpi read", delta: { isHot: true }, isOutsideBand: false, heldReads: { ...FRESH_READS, kpi: true }, expected: true },
    { name: "a spend leg on a fresh kpi read beside a held trend read", delta: { isHot: true }, isOutsideBand: false, heldReads: { ...FRESH_READS, trend: true }, expected: false },
    { name: "the range fact on a held trend read", delta: {}, isOutsideBand: true, heldReads: { ...FRESH_READS, trend: true }, expected: true },
    { name: "the range fact alone beside a held kpi read", delta: {}, isOutsideBand: true, heldReads: { ...FRESH_READS, kpi: true }, expected: false },
    { name: "a spend leg joined by the range fact on a held trend read", delta: { isPaceHot: true }, isOutsideBand: true, heldReads: { ...FRESH_READS, trend: true }, expected: true },
    { name: "every read fresh", delta: { isHot: true, isPaceHot: true }, isOutsideBand: true, heldReads: FRESH_READS, expected: false },
  ];
  for (const row of rows) {
    test(`spend row \u2014 ${row.name}`, () => {
      const [spend] = cost.computeAlarmRows({
        hot: { ...CALM, ...row.delta }, outsideDay: row.isOutsideBand ? OUTSIDE_DAY : null, parseError: { crit: 0, total: 9 }, heldReads: row.heldReads,
      });
      assert.equal(spend!.isHeld, row.expected);
    });
  }

  test("the parse-error row is held with the log-integrity read alone", () => {
    const getParseRow = (heldReads: HeldReads) =>
      [...cost.computeAlarmRows({ hot: CALM, outsideDay: null, parseError: { crit: 3, total: 9 }, heldReads })]
        .find((r) => r.key === "parse-error")!;

    assert.equal(getParseRow({ ...FRESH_READS, parseError: true }).isHeld, true);
    assert.equal(getParseRow({ kpi: true, trend: true, parseError: false }).isHeld, false);
  });

  // the page reads each row's held state from its own region → regions in ScreenCost declaration order: kpi, trend, model, cache, session, log
  const hotKpi = getKpiAtRatio(3, null);
  const getHeld = (state: PanelState): PanelState => ({ ...state, error: "HTTP 500 Internal Server Error" });
  const critLog = ready({ rows: [{ error_ratio: 0.2 }, { error_ratio: 0.01 }] });
  const screenRows = [
    { name: "a held kpi read behind a spend leg holds the spend row", regions: [getHeld(ready(hotKpi)), ready({ points: [] })], words: /so far today/, isHeld: true },
    { name: "a fresh kpi read beside a held trend read leaves the spend row current", regions: [ready(hotKpi), getHeld(ready({ points: [] }))], words: /so far today/, isHeld: false },
    {
      name: "a held log-integrity read holds the parse-error row",
      regions: [ready(getKpiAtRatio(1, null)), ready({ points: [] }), loading, loading, loading, getHeld(critLog)],
      words: /unreadable-log/, isHeld: true,
    },
  ];
  for (const row of screenRows) {
    test(`on the page, ${row.name}`, async () => {
      const tree = await renderCostWithRegions(row.regions);
      const alarmRows = findNodes(tree, (n) => String(n.props.className ?? "").split(" ").includes("alarm-row"));
      const [target] = alarmRows.filter((n) => row.words.test(collectText(n)));

      assert.ok(target, `the row renders: ${alarmRows.map((n) => collectText(n)).join(" | ")}`);
      assert.equal(/Last known/.test(collectText(target)), row.isHeld);
    });
  }
});

describe("the spend alarm rows lead the Spend card, under its head, and leave it untouched when calm", () => {
  const kpi = getKpiAtRatio(3, null);
  const rows = [
    { name: "firing", alarmRows: [{ key: "hot", tone: "warn", title: "$30.00 so far today", detail: "3.0\u00d7 the 7-day average ($10.00/day)" }], count: 1 },
    { name: "calm", alarmRows: [], count: 0 },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const mod = await loadCostRender();
      const tree = renderIn(mod, "SpendCardC", {
        kpiState: ready(kpi), hot: cost.computeHotVerdict(kpi), trendState: getTrendPoints([1, 2, 3]),
        modelState: ready({ rows: [] }), days: 30, onRetry: () => {}, alarmRows: row.alarmRows,
      });
      const [card] = findNodes(tree, (n) => n.props.atom === "Card" && n.props.title === "Spend");
      const order = findNodes(card!, (n) => (n.type === "div" && n.props.role === "alert") || String(n.props.className ?? "").split(" ").includes("stat-row"))
        .map((n) => (n.props.role === "alert" ? "alarm" : "stats"));
      assert.deepEqual(order, [...Array(row.count).fill("alarm"), "stats"], "alarm rows first, then the stat row, all inside the Spend card");
    });
  }
});

// spec 44084 §2.1: one precision per money column, decided from its own values — the session list and the token-type set
describe("a money set with any amount under $100 keeps cents on every amount of the set", () => {
  test("the session list's cost column", async () => {
    const mod = await loadCostRender();
    const rows = [
      { session_id: "a1b2c3d4-0000", top_model: "claude-opus-4", total_cost_usd: 16_764, total_tokens: 9e8, event_count: 900, last_event_at: null },
      { session_id: "e5f6a7b8-0000", top_model: "claude-opus-4", total_cost_usd: 5.22, total_tokens: 1e5, event_count: 4, last_event_at: null },
    ];
    const text = collectText(renderIn(mod, "SessionDistributionBody", { state: ready({ rows }), rows, days: 30, onRetry: () => {} }));
    assert.match(text, /\$16,764\.00/);
    assert.match(text, /\$5\.22/);
  });

  test("the By token type legend", async () => {
    const mod = await loadCostRender();
    const rows = [
      { key: "cache_read_tokens", label: "Cache read", colorVar: "--cat-2", cost: 112, pct: 112 / 156.61 },
      { key: "output_tokens", label: "Output", colorVar: "--cat-4", cost: 44.61, pct: 44.61 / 156.61 },
    ];
    const text = collectText(renderIn(mod, "CategoryShareRowC", { rows }));
    assert.match(text, /\$112\.00/);
    assert.match(text, /\$44\.61/);
  });
});

// spec 44084 §9 (R12): the Total row is one line — the reason is two words, the full sentence rides the cell's title
test("the ledger Total row's count cell reads Not summed and keeps the reason on its title", async () => {
  const mod = (await loadScreenModule(COST_SRC, {
    UI: getAtomUi(), React: createReactStub(), Recharts: RECHARTS_STUB,
    ...FLAT_PRICING,
  })) as RenderModule;
  const rows = [{ model: "claude-opus-4", cost_usd: 120, session_count: 3, input_tokens: 1e6, output_tokens: 1e6, cache_read_tokens: 1e7, cache_creation_tokens: 1e6 }];
  const tree = renderIn(mod, "ModelCostBody", { state: ready({ rows }), days: 30, onRetry: () => {} });
  const [foot] = findNodes(tree, (n) => n.type === "tfoot");
  const cells = findNodes(foot!, (n) => n.type === "td" || n.type === "th");
  const reason = cells[cells.length - 1]!;
  assert.equal(collectText(reason).trim(), "Not summed");
  assert.match(String(reason.props.title), /a session using several models counts under each/);
});

// d1 read-back finding 2: a stop reason is a word, not a colour — no stripe before the label, no bar before the count
test("the stop-reason table paints no colour mark on any row", async () => {
  const mod = await loadCostRender();
  const data = {
    stop_reasons: [
      { stop_reason: "end_turn", event_count: 1830, session_count: 412 },
      { stop_reason: "tool_use", event_count: 245, session_count: 80 },
    ],
    stop_reason_session_count: 412,
    turns: { avg_turns: 3.25, max_turns: 1204, total_turns: 5948, turn_session_count: 412 },
  };
  const tree = renderIn(mod, "TurnStatsBody", { state: ready(data), days: 30, onRetry: () => {} });
  const [table] = findNodes(tree, (n) => n.type === "table");
  assert.ok(table, "the stop-reason table renders");
  // a rendered style prop is a plain object of CSS properties
  const hasBackground = (n: RenderedNode) => (n.props.style as Record<string, unknown> | undefined)?.background !== undefined;
  assert.equal(findNodes(table, hasBackground).length, 0);
});

// pre-compose A16: the band toggle is the quiet pressed toggle — ink text and the ✓ slot, no edge
test("the Normal range toggle is the quiet toggle and reports its pressed state", async () => {
  const mod = await loadCostRender();
  const tree = renderIn(mod, "CostTrendCard", { state: TREND_WITH_GAP, days: 30, onRetry: () => {} });
  const [card] = findNodes(tree, (n) => n.props.atom === "Card");
  const [toggle] = findNodes(renderScreen(card.props.right) as RenderedNode, (n) => n.type === "button");
  assert.ok(toggle, "the toggle is a button");
  assert.match(String(toggle.props.className), /^btn ghost sm$/);
  assert.equal(toggle.props["aria-pressed"], false);
});

// design.md §5.3 / §12.8: what a column counts opens from the card head's focusable ⓘ, never from the table's caption or a hover
describe("the stop-reason table is named for what it lists, and its Sessions column is defined in the Turn statistics ⓘ", () => {
  test("the table's caption reads Stop reasons", async () => {
    const mod = await loadCostRender();
    const rows = [{ stop_reason: "end_turn", event_count: 8, session_count: 4 }];
    const tree = renderIn(mod, "TurnStopReasonTable", { rows, totalEvents: 8, sessionPopulation: 4 });
    assert.deepEqual(findNodes(tree, (n) => n.type === "caption").map((n) => collectText(n)), ["Stop reasons"]);
  });

  test("the Sessions column is defined once, as not a total", async () => {
    const mod = await loadCostRender();
    const [fold] = findNodes(renderIn(mod, "ScreenCost", {}), (n) => n.props.title === "Turn statistics" && n.props.info !== undefined);
    assert.ok(fold, "the Turn statistics fold carries an info slot");
    const [notes] = findNodes(renderScreen(fold.props.info) as RenderedNode, (n) => Array.isArray(n.props.stats));
    assert.deepEqual(JSON.parse(JSON.stringify(notes?.props.stats)), [
      { label: "Sessions", info: "a session counts once under each stop reason it logged, so the column is not a total." },
    ]);
  });
});
