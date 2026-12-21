// FE pure-helper tests for the Wave-2/3 client-semantics fixes (DF-24 / DF-25 / DF-29).
// Evaluates the ACTUAL shipped browser modules in a node:vm sandbox (mirrors
// agents.reconstructed-headline.client.test.ts) — no DB, no render harness.
//   DF-25 → getTokenRate family-prefix rate lookup (pricing.js).
//   DF-24 → buildSuccessRateMatrix / buildTopNFailing consume reconstructed_count.
//   DF-29 → buildQualityHealthRanking low-N floor.
//
// Runner: npx tsx --test test/client.df24-df25-df29.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import esbuild from "esbuild";

import { loadKnownModelIds } from "../src/server/model-config-consts.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const AGENTS_SRC = resolve(__dirname, "../public/src/screens/agents.jsx");
const PRICING_SRC = resolve(__dirname, "../public/src/data/pricing.js");
const PRICING_SOT = resolve(__dirname, "../../hooks/pricing.json");
const MODEL_CONFIG_SRC = resolve(__dirname, "../public/src/screens/model-config.jsx");
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");

interface Rates {
  input: number; output: number; cache_read: number; cache_creation: number;
}
// A SoT row may carry a dated `tiers` window; the mirror has no tier/date input.
interface SotModel extends Rates {
  tiers?: Array<{ until: string }>;
}

// Base row only — a windowed tier expires, so comparing it would rot the guard.
function getBaseRow(r: Rates): Rates {
  return { input: r.input, output: r.output, cache_read: r.cache_read, cache_creation: r.cache_creation };
}
interface AgentsHelpers {
  buildSuccessRateMatrix: (rows: unknown) => {
    agents: string[];
    cells: Record<string, {
      totalCount: number; successCount: number; failureCount: number;
      reconstructed: number; rateDenominator: number; pooledRate: number | null;
    }>;
  };
  buildTopNFailing: (rows: unknown, limit: number) => {
    failingPairs: Array<{
      agent: string; task_type: string; pooledRate: number;
      rateDenominator: number; successCount: number; reconstructed: number;
    }>;
  };
  buildQualityHealthRanking: (
    revisionRows: unknown, reviewRows: unknown, topN: number,
  ) => Array<{ agent: string; healthIndex: number; totalRevisions: number }>;
}

// ui = the window.UI the screen reads (the real ui.jsx export where a helper calls into it)
async function loadScreen(src: string, ui: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const built = await esbuild.build({
    entryPoints: [src],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2022",
    format: "esm",
  });
  const code = built.outputFiles[0].text;
  const reactStub = new Proxy(
    {
      createElement: () => ({}),
      Fragment: "frag",
      useState: () => [undefined, () => {}],
      useEffect: () => {},
      useRef: () => ({ current: null }),
      useCallback: (fn: unknown) => fn,
      useMemo: (fn: () => unknown) => fn(),
    },
    { get: (t: Record<string, unknown>, p: string) => (p in t ? t[p] : () => ({})) },
  );
  const ctx: Record<string, unknown> = {
    window: { UI: ui },
    React: reactStub,
    document: { documentElement: {} },
    Intl,
    console,
    URLSearchParams,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}

// TOKEN_RATES rides along so a test can distinguish an exact-key hit from a prefix hit.
interface PricingMirror {
  getTokenRate: (m: string) => Rates | null;
  TOKEN_RATES: Record<string, Rates>;
}

// pricing.js is a plain script that assigns window.* — run it verbatim in a vm.
function loadPricing(): PricingMirror {
  const code = readFileSync(PRICING_SRC, "utf8");
  const ctx: Record<string, unknown> = { window: {} };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return (ctx.window as PricingMirror);
}

// MODEL_CAP_MC is a module-local UI constant with no export seam — evaluate the real
// literal out of the source so this reads the shipped map, not a copy of it.
function loadModelCapMap(): Record<string, string> {
  const src = readFileSync(MODEL_CONFIG_SRC, "utf8");
  const start = src.indexOf("const MODEL_CAP_MC = {");
  assert.ok(start >= 0, "model-config.jsx lost its MODEL_CAP_MC descriptor map");
  const end = src.indexOf("\n};", start);
  assert.ok(end > start, "MODEL_CAP_MC literal is unterminated");
  const ctx: Record<string, unknown> = {};
  vm.createContext(ctx);
  vm.runInContext(`${src.slice(start, end + 3)}\nresult = MODEL_CAP_MC;`, ctx);
  return ctx.result as Record<string, string>;
}

const REAL_UI = ((await loadScreen(UI_SRC)).window as { UI: Record<string, unknown> }).UI;
// only the shipped crit step the failing-pairs rule reads → the rest of window.UI stays empty, as these helpers were written against
const CRIT_STEP_UI = { outcomeShareTone: REAL_UI.outcomeShareTone, OUTCOME_BREAKAGE_CRIT_SHARE: REAL_UI.OUTCOME_BREAKAGE_CRIT_SHARE };
const agents = (await loadScreen(AGENTS_SRC, CRIT_STEP_UI)) as unknown as AgentsHelpers;
const pricing = loadPricing();

// --- DF-25: getTokenRate family-prefix ---

test("getTokenRate: exact catalog key resolves directly", () => {
  const r = pricing.getTokenRate("claude-opus-4-8");
  assert.ok(r);
  assert.strictEqual(r.input, 5);
});

test("getTokenRate: date-suffixed id resolves the family rate (silent COUNT-fallback avoided)", () => {
  const r = pricing.getTokenRate("claude-opus-4-8-20260101");
  assert.ok(r, "date-suffixed opus id must resolve");
  assert.strictEqual(r.input, 5, "resolves the claude-opus-4-8 family rate");
});

test("getTokenRate: longest-prefix wins (opus-4-8 not shadowed by opus-4)", () => {
  const r = pricing.getTokenRate("claude-opus-4-8-20260515");
  // opus-4 ($75, retained) and opus-4-8 ($25, SoT) now carry different rates.
  // Longest-prefix regression to the shorter stem → this assertion fails.
  assert.strictEqual(r?.output, 25);
});

test("getTokenRate: a genuine miss returns null (pill trigger)", () => {
  assert.strictEqual(pricing.getTokenRate("gpt-4o"), null);
  assert.strictEqual(pricing.getTokenRate(""), null);
});

// --- SoT consistency: hooks/pricing.json → the pricing.js display mirror ---

test("getTokenRate: every SoT model resolves to its base-row rate (mirror drift guard)", () => {
  const sot = JSON.parse(readFileSync(PRICING_SOT, "utf8")) as { models: Record<string, SotModel> };
  const models = Object.entries(sot.models);
  assert.ok(models.length > 0, "SoT declares no model — path or schema regression");

  for (const [model, sotRate] of models) {
    const r = pricing.getTokenRate(model);
    assert.ok(r, `${model}: unresolved → COUNT-ratio fallback + 'unpriced' pill`);
    assert.deepStrictEqual(
      getBaseRow(r), getBaseRow(sotRate), `${model}: mirror drifted from the SoT base row`,
    );
  }
});

test("getTokenRate: claude-fable-5-1 resolves from its own mirror row, not the family prefix", () => {
  // Losing the row falls through to the claude-fable-5 prefix, which prices
  // cache_read at 1.00 — 4x the litellm-fetched 0.25 this id is priced at.
  const explicit = pricing.TOKEN_RATES["claude-fable-5-1"];
  assert.ok(explicit, "mirror lost its explicit claude-fable-5-1 row");
  assert.strictEqual(pricing.getTokenRate("claude-fable-5-1"), explicit);
  assert.strictEqual(explicit.cache_read, 0.25);
  assert.strictEqual(pricing.TOKEN_RATES["claude-fable-5"].cache_read, 1.0);
});

// Losing an own row falls through to the family prefix — the resolved object is no longer the id's own row.
const OWN_ROW_IDS = [
  { id: "claude-opus-5-6", family: "claude-opus-5", input: 4.0 },
  { id: "claude-opus-5-5", family: "claude-opus-5", input: 4.0 },
  { id: "claude-sonnet-5-6", family: "claude-sonnet-5", input: 2.0 },
  { id: "claude-sonnet-5-5", family: "claude-sonnet-5", input: 2.0 },
  { id: "claude-fable-5-2", family: "claude-fable-5", input: 8.0 },
] as const;

for (const row of OWN_ROW_IDS) {
  test(`getTokenRate: ${row.id} resolves from its own mirror row, not the ${row.family} prefix`, () => {
    const explicit = pricing.TOKEN_RATES[row.id];
    assert.ok(explicit, `mirror lost its explicit ${row.id} row`);
    assert.strictEqual(pricing.getTokenRate(row.id), explicit);
    // An unstripped context-variant suffix would miss the exact row and fall through to the family prefix.
    assert.strictEqual(pricing.getTokenRate(`${row.id}[1m]`), explicit);
    assert.strictEqual(explicit.input, row.input);
  });
}

test("getTokenRate: claude-opus-5 is the pricier prefix, so a lost claude-opus-5-5 or claude-opus-5-6 row would overcharge", () => {
  for (const id of ["claude-opus-5-5", "claude-opus-5-6"]) {
    assert.ok(pricing.TOKEN_RATES["claude-opus-5"].input > pricing.TOKEN_RATES[id].input, id);
  }
});

// Two ids claiming one "Latest" label means a superseded row was never demoted.
const LATEST_BY_LABEL = [
  ["Latest Opus", "claude-opus-5-6"],
  ["Latest Sonnet", "claude-sonnet-5-6"],
  ["Latest Fable", "claude-fable-5-2"],
] as const;

test("loadKnownModelIds: the repository pricing file offers every described id, the latest of each family included", async () => {
  const described = Object.keys(loadModelCapMap()).filter((id) => id !== "inherit");
  const saved = process.env.PRICING_SOT_PATH;
  process.env.PRICING_SOT_PATH = PRICING_SOT;
  try {
    const roster = await loadKnownModelIds();
    for (const id of [...described, ...LATEST_BY_LABEL.map(([, latest]) => latest)]) {
      assert.ok(roster.has(id), `${id} is not selectable: no hooks/pricing.json row`);
    }
  } finally {
    if (saved === undefined) delete process.env.PRICING_SOT_PATH;
    else process.env.PRICING_SOT_PATH = saved;
  }
});

test("MODEL_CAP_MC: every described id is priced, and one id alone is the latest of each family", () => {
  const caps = loadModelCapMap();

  // An option whose id the mirror cannot price renders a cost-less radio card.
  for (const [id, desc] of Object.entries(caps)) {
    if (id === "inherit") continue;
    assert.ok(pricing.getTokenRate(id), `descriptor id ${id} resolves to no mirror rate`);
    assert.ok(desc.length > 0, `descriptor id ${id} carries an empty label`);
  }

  for (const [label, id] of LATEST_BY_LABEL) {
    const latest = Object.keys(caps).filter((key) => caps[key].startsWith(label));
    assert.deepStrictEqual(latest, [id], label);
  }
});

// --- DF-24: matrix consumes reconstructed_count (writer-emitted basis) ---

test("buildSuccessRateMatrix: reconstructed successes excluded from headline rate + denominator", () => {
  // 10 success of which 6 are harness-synthesized, 4 real failures.
  const rows = [
    { agent: "dev-x", task_type: "feature", event_date: "2026-07-01",
      total_count: 14, success_count: 10, failure_count: 4, reconstructed_count: 6, success_rate: 0.714 },
  ];
  const { cells } = agents.buildSuccessRateMatrix(rows);
  const cell = cells["dev-x|feature"];
  assert.ok(cell);
  assert.strictEqual(cell.reconstructed, 6, "reconstructed preserved for disclosure");
  assert.strictEqual(cell.successCount, 4, "writer-emitted success = 10 - 6");
  assert.strictEqual(cell.rateDenominator, 8, "denominator = writerSuccess(4) + failure(4)");
  assert.ok(Math.abs((cell.pooledRate ?? 0) - 0.5) < 1e-9, "pooled = 4/8 (not the inflated 10/14)");
  assert.strictEqual(cell.totalCount, 14, "totalCount stays raw = disclosed total");
});

test("buildSuccessRateMatrix: all-reconstructed success cell → pooledRate null (nothing to rate)", () => {
  const rows = [
    { agent: "dev-y", task_type: "doc", event_date: "2026-07-02",
      total_count: 5, success_count: 5, failure_count: 0, reconstructed_count: 5, success_rate: 1 },
  ];
  const cell = agents.buildSuccessRateMatrix(rows).cells["dev-y|doc"];
  assert.strictEqual(cell.successCount, 0);
  assert.strictEqual(cell.pooledRate, null);
  assert.strictEqual(cell.totalCount, 5, "still disclosed, not 'no data'");
});

test("buildSuccessRateMatrix: backward-compat — no reconstructed_count → raw basis", () => {
  const rows = [
    { agent: "dev-z", task_type: "bug-fix", event_date: "2026-07-03",
      total_count: 8, success_count: 6, failure_count: 2, success_rate: 0.75 },
  ];
  const cell = agents.buildSuccessRateMatrix(rows).cells["dev-z|bug-fix"];
  assert.strictEqual(cell.reconstructed, 0);
  assert.strictEqual(cell.successCount, 6);
  assert.ok(Math.abs((cell.pooledRate ?? 0) - 0.75) < 1e-9);
});

// --- DF-24: Top-N failing consumes reconstructed_count ---

test("buildTopNFailing: reconstructed successes removed → pooled rate drops below threshold (denom clears min-sample)", () => {
  // Raw pooled = 10/12 ≈ 83%. Writer-emitted: 10 success incl. 7 synthesized →
  // writerSuccess 3, failure 2, denom 5 (≥ TOPN_MIN_SAMPLE) → 3/5 = 60% (fail share past the crit step).
  const rows = [
    { agent: "dev-q", task_type: "review", event_date: "2026-07-01",
      total_count: 12, success_count: 10, failure_count: 2, reconstructed_count: 7 },
  ];
  const { failingPairs } = agents.buildTopNFailing(rows, 8);
  const pair = failingPairs.find((p) => p.agent === "dev-q");
  assert.ok(pair, "pair present at writer-emitted basis");
  assert.strictEqual(pair.successCount, 3, "writer-emitted success = 10 - 7");
  assert.strictEqual(pair.rateDenominator, 5, "denom = writerSuccess(3) + failure(2)");
  assert.strictEqual(pair.reconstructed, 7);
  assert.ok(Math.abs(pair.pooledRate - 0.6) < 1e-9);
});

// --- DF-29: buildQualityHealthRanking low-N floor ---

test("buildQualityHealthRanking: agent below the low-N sample floor is excluded from ranking", () => {
  const revisionRows = [
    { agent: "thin", revision_bucket: "0", occurrence_count: 2 },   // total 2 < 3 → excluded
    { agent: "solid", revision_bucket: "0", occurrence_count: 10 }, // total 10 → kept
  ];
  const ranking = agents.buildQualityHealthRanking(revisionRows, [], 10);
  assert.ok(ranking.find((e) => e.agent === "solid"), "sufficient-sample agent ranked");
  assert.strictEqual(ranking.find((e) => e.agent === "thin"), undefined, "thin-sample agent floored out");
});
