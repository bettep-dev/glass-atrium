// Unit test for the instrumentation view's gauge helpers in
// public/src/screens/improvement-instrumentation.jsx: the per-gauge verdicts the Operator view
// reads through window.ImprovementInstrumentationVerdicts, the flagged-reason ranking, and
// the corpus-growth card's compliance_rate / override_rate. Those two are nullable end to end
// because a null is insufficient data and a 0 is a measured total failure; a
// renderer that folds them together destroys the distinction the column carries.
// The view's cards are rendered too: their tone rides on a glyph, never on a word or a figure.
//
// Sandbox harness (esbuild + node:vm over the real shipped view source): client-sandbox.ts.
//
// Runner: npx tsx --test test/improvement.corpus-growth.client.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { buildScreenSandbox } from "./client-sandbox.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INSTRUMENTATION_SRC = resolve(
  __dirname,
  "../public/src/screens/improvement-instrumentation.jsx",
);

interface GaugeVerdict {
  symbol: string;
  tone: string;
  label: string;
  hint: string;
}

interface ReasonSegment {
  key: string;
  count: number;
}

interface RecordedElement {
  type: unknown;
  props: Record<string, unknown>;
}

type Component = (props: Record<string, unknown>) => unknown;

interface ImprovementHelpers {
  React: { createElement: unknown };
  [card: string]: unknown;
  formatRateI: (rate: number) => string;
  styleRefGradeBadgeI: (emission: number | null, uncorroborated: number | null) => GaugeVerdict;
  getCorpusGrowthVerdictI: (latest: Record<string, unknown> | undefined) => GaugeVerdict;
  getRankedReasonsI: (segments: { items: ReasonSegment[] } | null) => ReasonSegment[];
  getCorpusFactLinesI: (latest: Record<string, unknown>) => Array<Array<[string, unknown]>>;
  window: {
    ImprovementInstrumentationVerdicts?: Record<string, unknown>;
    SymI?: unknown;
    UI: Record<string, unknown>;
  };
}

const SHARED_SRC = resolve(__dirname, "../public/src/screens/improvement-shared.jsx");
const helpers = await buildScreenSandbox<ImprovementHelpers>(INSTRUMENTATION_SRC, [SHARED_SRC]);
const GlyphMarker = () => null;
helpers.window.SymI = GlyphMarker;
helpers.React.createElement = (type: unknown, props: Record<string, unknown> | null, ...rest: unknown[]) => ({
  type,
  props: { ...(props ?? {}), children: rest.length > 1 ? rest : rest[0] },
});
const TONE_GLYPH = helpers.window.UI.TONE_GLYPH as Record<string, string>;

// a falsy-check renderer collapses a measured zero into "no data"
test("a measured zero rate stays a zero percentage", () => {
  assert.equal(helpers.formatRateI(0), "0.0%");
});

test("a fractional rate renders as a one-decimal percentage", () => {
  assert.equal(helpers.formatRateI(0.9532), "95.3%");
  assert.equal(helpers.formatRateI(1), "100.0%");
});

// The Operator view's health strip must read these verdicts, never a copy that can drift.
test("the verdict export is the very helpers the instrumentation tab renders with", () => {
  const exported = helpers.window.ImprovementInstrumentationVerdicts;

  assert.equal(exported?.styleRefGradeBadgeI, helpers.styleRefGradeBadgeI);
  assert.equal(exported?.getCorpusGrowthVerdictI, helpers.getCorpusGrowthVerdictI);
});

describe("the corpus-growth verdict warns exactly when a raised alert exists", () => {
  const rows = [
    { name: "no reading yet stays informational", latest: undefined, tone: "text-info", alerts: [] },
    { name: "a quiet reading is ok", latest: { trend_alert: false, absolute_alert: false }, tone: "text-ok", alerts: [] },
    { name: "a trend alert warns and names it", latest: { trend_alert: true, absolute_alert: false }, tone: "text-warn", alerts: ["trend"] },
    { name: "an absolute alert warns and names it", latest: { trend_alert: false, absolute_alert: true }, tone: "text-warn", alerts: ["absolute"] },
    { name: "both alerts warn and name both", latest: { trend_alert: true, absolute_alert: true }, tone: "text-warn", alerts: ["trend", "absolute"] },
  ];

  for (const row of rows) {
    test(row.name, () => {
      const verdict = helpers.getCorpusGrowthVerdictI(row.latest);

      assert.equal(verdict.tone, row.tone);
      for (const alert of row.alerts) assert.match(verdict.label, new RegExp(alert));
    });
  }
});

test("flagged reasons rank by count, largest first, ties keeping the shared reason order", () => {
  const items = [
    { key: "a", count: 3 },
    { key: "b", count: 121 },
    { key: "c", count: 3 },
    { key: "d", count: 40 },
  ];

  // Spread → host-realm arrays; the sandbox's own Array prototype fails deepStrictEqual.
  const ranked = [...helpers.getRankedReasonsI({ items })];

  assert.deepEqual([...ranked.map((r) => r.key)], ["b", "d", "a", "c"]);
  assert.deepEqual(items.map((r) => r.key), ["a", "b", "c", "d"], "the caller's order is left untouched");
  assert.equal(helpers.getRankedReasonsI(null).length, 0);
});

describe("every gauge verdict speaks the shared severity glyph of its own tone", () => {
  const rows = [
    { name: "style check: nothing read yet", verdict: () => helpers.styleRefGradeBadgeI(null, null) },
    { name: "style check: no outcomes in the window", verdict: () => helpers.styleRefGradeBadgeI(null, 0.2) },
    { name: "style check: emission below the gate blocks", verdict: () => helpers.styleRefGradeBadgeI(0.3, 0.05) },
    { name: "style check: nothing adjudicated", verdict: () => helpers.styleRefGradeBadgeI(0.6, null) },
    { name: "style check: passes the gate", verdict: () => helpers.styleRefGradeBadgeI(0.6, 0.05) },
    { name: "style check: too much uncorroborated", verdict: () => helpers.styleRefGradeBadgeI(0.6, 0.2) },
    { name: "corpus growth: an alert", verdict: () => helpers.getCorpusGrowthVerdictI({ trend_alert: true }) },
    { name: "corpus growth: quiet", verdict: () => helpers.getCorpusGrowthVerdictI({}) },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const verdict = row.verdict();
      const toneKey = verdict.tone.replace(/^text-/, "");
      assert.equal(verdict.symbol, TONE_GLYPH[toneKey], `${verdict.label} draws ${verdict.symbol} for the ${toneKey} tone`);
    });
  }
});

function isElement(value: unknown): value is RecordedElement {
  return typeof value === "object" && value !== null && "props" in value && "type" in value;
}

// a wide view for the rows a card hands its Table as a render prop
const WIDE_VIEW = { isStacked: false, columnCount: 0 };

// Flattening walk over every prop value, the plain data objects a stat row takes included;
// renders view-local components, never the shared UI atoms or the glyph.
function viewTree(node: unknown, out: RecordedElement[] = []): RecordedElement[] {
  if (Array.isArray(node)) {
    for (const child of node) viewTree(child, out);
    return out;
  }
  if (!isElement(node)) {
    if (typeof node === "object" && node !== null) for (const value of Object.values(node)) viewTree(value, out);
    return out;
  }
  out.push(node);
  const isViewLocal =
    typeof node.type === "function" &&
    node.type !== GlyphMarker &&
    !Object.values(helpers.window.UI).includes(node.type);
  if (isViewLocal) return viewTree((node.type as Component)(node.props), out);
  for (const [key, value] of Object.entries(node.props)) viewTree(getRenderedProp(node, key, value), out);
  return out;
}

// only a Table's children / foot render props are called — any other function prop (a handler) is never fired
function getRenderedProp(node: RecordedElement, key: string, value: unknown): unknown {
  const isTableRenderProp = node.type === helpers.window.UI.Table && (key === "children" || key === "foot") && typeof value === "function";
  return isTableRenderProp ? (value as (view: unknown) => unknown)(WIDE_VIEW) : value;
}

const READY = { status: "ready" };

// a null rate is a known absence (spec 44084 §2.2): the word None in faint ink, never a dash, a zero or a legend explaining a dash
test("a corpus reading with no compliance or override rate shows each as None", () => {
  const latest = {
    cycle_date: "2026-11-20", word_count: 41250, trend_delta: null, file_count: 38, token_estimate: 53600,
    seeded_threshold: 60000, gate_pass_count: 0, gate_trip_count: 0, gate_total_count: 0,
    compliance_rate: null, override_rate: null, trend_alert: false, absolute_alert: false,
  };
  const tree = viewTree((helpers.CorpusGrowthCardI as Component)({ state: { status: "ready", data: { total_audits: 1, audits: [latest] } } }));
  const absent = tree.filter((el) => el.type === helpers.window.UI.AbsentValue).map((el) => el.props.kind);
  const strings = tree.flatMap((el) => [el.props.children].flat()).filter((child): child is string => typeof child === "string");

  assert.deepEqual(absent, ["none", "none"], "compliance and override each read None");
  assert.deepEqual(strings.filter((text) => /—|insufficient/.test(text)), [], "no dash and no dash legend");
});

describe("instrumentation cards leave their tone on the glyph, never on a word or a figure", () => {
  const card = (name: string) => helpers[name] as Component;
  const rows = [
    {
      name: "results by check status",
      render: () =>
        card("TierBreakdownCardI")({
          state: READY,
          tierBreakdown: { window_days: 30, code_based_pass_30d: 10, code_based_fail_30d: 2, pre_3tier_baseline_count: 1 },
        }),
    },
    {
      name: "suggestion confidence and its lane table",
      render: () =>
        card("ConfidenceDistCardI")({
          state: READY,
          confidenceDist: {
            buckets: [
              { promotion_tier: "candidate", proposal_count: 3, confidence_observed_avg: 0.8 },
              { promotion_tier: "mention", proposal_count: 1, confidence_observed_avg: 0.3 },
            ],
            overall_confidence_observed_avg: 0.7,
          },
        }),
    },
    {
      name: "style-check rate, its split and its per-agent table",
      render: () =>
        card("StyleRefCardI")({
          state: READY,
          styleRef: {
            overall_emission_rate: 0.6,
            overall_uncorroborated_rate: 0.2,
            overall_corroborated_count: 3,
            overall_uncorroborated_count: 1,
            overall_unverifiable_count: 1,
            overall_greenfield_count: 1,
            agents: [
              {
                agent: "glass-atrium-dev-node",
                emission_count: 2,
                emission_total: 3,
                emission_rate: 0.66,
                corroborated_count: 2,
                uncorroborated_count: 1,
                unverifiable_count: 0,
                eligible_count: 3,
              },
            ],
          },
        }),
    },
    {
      name: "detection agreement",
      render: () =>
        card("CorrectionSignalsCardI")({
          state: {
            status: "ready",
            data: {
              total_signals: 5,
              agreement: { total: 5, compared_count: 4, both_matched: 2, stage1_only: 1, stage2_only: 1, neither_matched: 1 },
              revision_delta_sum: 2,
              revision_delta_max: 1,
            },
          },
        }),
    },
    {
      name: "corpus growth under an alert",
      render: () =>
        card("CorpusGrowthCardI")({
          state: {
            status: "ready",
            data: {
              total_audits: 1,
              audits: [
                {
                  cycle_date: "2026-10-01",
                  word_count: 1000,
                  trend_delta: 12,
                  file_count: 3,
                  token_estimate: 900,
                  seeded_threshold: 900,
                  gate_pass_count: 4,
                  gate_trip_count: 1,
                  gate_total_count: 5,
                  compliance_rate: 0.9,
                  override_rate: 0.1,
                  trend_alert: true,
                  absolute_alert: false,
                },
              ],
            },
          },
        }),
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const tree = viewTree(row.render());
      assert.ok(tree.some((el) => el.type === GlyphMarker), "the card renders its tone glyphs");
      const toneOnText = tree
        .filter((el) => el.props.s === undefined && /\btext-(ok|warn|crit|info)\b/.test(String(el.props.className ?? "")))
        .map((el) => String(el.props.className));
      assert.deepEqual(toneOnText, [], "a word or figure repeats the tone its glyph already declares");
    });
  }
});

function getStrings(tree: RecordedElement[]): string[] {
  return tree.flatMap((el) => [el.props.children].flat()).filter((child): child is string => typeof child === "string");
}

const STYLE_AGENT = {
  agent: "glass-atrium-dev-node",
  emission_count: 2,
  emission_total: 3,
  emission_rate: 0.66,
  corroborated_count: 2,
  uncorroborated_count: 1,
  unverifiable_count: 0,
  eligible_count: 3,
};

// the gate's verdict is a word an operator reads, one per tone: the strip and the card show the same word
describe("the graduation gate's verdict word follows its tone", () => {
  const WORD_BY_TONE: Record<string, string> = { "text-ok": "Pass", "text-warn": "Warn", "text-crit": "Block", "text-info": "Pending" };
  const rows = [
    { name: "nothing read yet", emission: null, uncorroborated: null },
    { name: "emission below the gate", emission: 0.3, uncorroborated: 0.05 },
    { name: "nothing adjudicated", emission: 0.6, uncorroborated: null },
    { name: "passes the gate", emission: 0.6, uncorroborated: 0.05 },
    { name: "too much uncorroborated", emission: 0.6, uncorroborated: 0.2 },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const verdict = helpers.styleRefGradeBadgeI(row.emission, row.uncorroborated);

      assert.equal(verdict.label, WORD_BY_TONE[verdict.tone]);
    });
  }
});

// glyph and word read together on the value line; the label stays the bare stat name
describe("the graduation gate stat puts its glyph beside the verdict, not the label", () => {
  const rows = [
    { name: "a passing gate", emission: 0.6, uncorroborated: 0.05 },
    { name: "a blocking gate", emission: 0.3, uncorroborated: 0.05 },
    { name: "a pending gate", emission: 0.6, uncorroborated: null },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const card = (helpers.StyleRefCardI as Component)({
        state: READY,
        styleRef: { overall_emission_rate: row.emission, overall_uncorroborated_rate: row.uncorroborated, agents: [STYLE_AGENT] },
      });
      const statRow = viewTree(card).find((el) => el.type === helpers.window.UI.StatRow);
      const gate = (statRow?.props.stats as Array<Record<string, unknown>>).find((stat) => stat.key === "gate");
      const verdict = helpers.styleRefGradeBadgeI(row.emission, row.uncorroborated);
      const value = viewTree(gate?.value);

      assert.equal(typeof gate?.label, "string", "the label is the bare stat name");
      assert.deepEqual(value.filter((el) => el.type === GlyphMarker).map((el) => el.props.s), [verdict.symbol]);
      assert.ok(getStrings(value).some((text) => text.includes(verdict.label)), "the verdict word sits beside its glyph");
    });
  }
});

// a header is a whole word, and a stacked cell names its column by that same header
test("the per-agent style-check table spells each header out and its stacked cells repeat it", () => {
  const tree = viewTree((helpers.StyleRefAgentTableI as Component)({ rows: [STYLE_AGENT] }));
  const table = tree.find((el) => el.type === helpers.window.UI.Table);
  // spread → host-realm array; the sandbox realm fails deepStrictEqual
  const headers = [...(table?.props.columns as Array<{ label: string; isNumeric?: boolean }>)];
  const cellLabels = tree.filter((el) => el.type === helpers.window.UI.TableCell && el.props.label).map((el) => el.props.label);

  assert.deepEqual(headers.filter((c) => c.label.endsWith(".")), [], "no abbreviated header");
  assert.deepEqual(cellLabels, headers.filter((c) => c.isNumeric).map((c) => c.label));
});

// design.md §12.6 Cells: an unmeasured table cell reads None in faint ink → the shared absent atom, never a local copy
describe("an unmeasured instrumentation table cell renders through the shared absent atom", () => {
  const rows = [
    {
      name: "a confidence group with no measured average",
      render: () => (helpers.ConfidenceLaneTableI as Component)({ buckets: [{ promotion_tier: "auto", proposal_count: 3, confidence_observed_avg: null }] }),
    },
    {
      name: "an agent with no style-check rate",
      render: () => (helpers.StyleRefAgentTableI as Component)({ rows: [{ ...STYLE_AGENT, emission_rate: null }] }),
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const absent = viewTree(row.render()).filter((el) => el.type === helpers.window.UI.AbsentValue).map((el) => el.props.kind);

      assert.deepEqual(absent, ["none"]);
    });
  }
});

// the agent column reads through the shared short-name atom, its full name kept for assistive tech
describe("an instrumentation agent cell renders through the shared agent-name atom", () => {
  const rows = [
    { name: "style-check rate by agent", render: () => (helpers.StyleRefAgentTableI as Component)({ rows: [STYLE_AGENT] }) },
    {
      name: "add-only patches by agent",
      render: () => (helpers.ProseOnlyAddCardI as Component)({
        state: READY,
        summary: { window_days: 30, agents: [{ agent: STYLE_AGENT.agent, count: 2 }], total: 2 },
      }),
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const names = viewTree(row.render()).filter((el) => el.type === helpers.window.UI.AgentName).map((el) => el.props.name);

      assert.deepEqual(names, [STYLE_AGENT.agent]);
    });
  }
});

const CORPUS_READING = {
  cycle_date: "2026-11-20", word_count: 41250, trend_delta: 120, file_count: 38, token_estimate: 53600,
  seeded_threshold: 60000, gate_pass_count: 9, gate_trip_count: 1, gate_total_count: 10,
  compliance_rate: 0.9, override_rate: null, trend_alert: true, absolute_alert: false,
};

// the size reads against its threshold in one phrase; the remaining readings are one term-and-value list
test("corpus growth leads with its size of the threshold and lists the rest as term-value pairs", () => {
  const tree = viewTree((helpers.CorpusGrowthCardI as Component)({ state: { status: "ready", data: { total_audits: 1, audits: [CORPUS_READING] } } }));
  const statRow = tree.find((el) => el.type === helpers.window.UI.StatRow);
  const [lead] = statRow?.props.stats as Array<{ value: string; unit: string }>;
  const lists = tree.filter((el) => el.type === "dl");
  const terms = tree.filter((el) => el.type === "dt");
  const values = tree.filter((el) => el.type === "dd");

  assert.equal(`${lead.value} ${lead.unit}`, "41,250 of 60,000 words");
  assert.equal(lists.length, 1, "one fact list");
  assert.ok(terms.length > 0 && terms.length === values.length, "every term holds one value");
  assert.deepEqual(getStrings(tree).filter((text) => /threshold/.test(text)), [], "the threshold reads once, in the lead");
});

// each instrumentation figure reads as its own phrase: a count with its noun, a gate trip count against its total
describe("the corpus and agreement figures read their counts in words", () => {
  // a fact value is a plain string or an element holding its glyph and words → its words, either way
  const getFact = (latest: Record<string, unknown>, term: string) => {
    const value = helpers.getCorpusFactLinesI(latest).flat().find(([t]) => t === term)?.[1];
    return typeof value === "string" ? value : getStrings(viewTree(value)).join("").trim();
  };
  const getAgreementContext = (total: number, latestTs: string) => {
    const card = (helpers.CorrectionSignalsCardI as Component)({
      state: {
        status: "ready",
        data: {
          total_signals: total,
          latest_event_ts: latestTs,
          agreement: { total, compared_count: 118, both_matched: 90, stage1_only: 18, stage2_only: 10, neither_matched: 10 },
          revision_delta_sum: 4,
          revision_delta_max: 2,
        },
      },
    });
    const statRow = viewTree(card).find((el) => el.type === helpers.window.UI.StatRow);
    return (statRow?.props.stats as Array<{ context: string }>)[0].context;
  };
  const getAuditLine = (totalAudits: number) => {
    const tree = viewTree((helpers.CorpusGrowthCardI as Component)({ state: { status: "ready", data: { total_audits: totalAudits, audits: [CORPUS_READING] } } }));
    return tree.filter((el) => el.type === "div").map((el) => [el.props.children].flat().join("")).find((text) => / · latest /.test(text));
  };
  const rows = [
    { name: "one gate trip reads singular against the check total", read: () => getFact({ ...CORPUS_READING, gate_trip_count: 1, gate_total_count: 10 }, "Gate checks"), text: "1 trip in 10" },
    { name: "several gate trips read plural against the check total", read: () => getFact({ ...CORPUS_READING, gate_trip_count: 3, gate_total_count: 1200 }, "Gate checks"), text: "3 trips in 1,200" },
    { name: "the Alert value names the raised kinds only", read: () => getFact({ ...CORPUS_READING, trend_alert: true, absolute_alert: true }, "Alert"), text: "trend + absolute" },
    { name: "the agreement context counts the signals and dates the latest", read: () => getAgreementContext(128, "2026-11-22T03:00:00Z"), text: "128 signals · latest 11-22" },
    { name: "one audit reads singular on the corpus body line beside the latest cycle", read: () => getAuditLine(1), text: "1 audit · latest 11-20" },
    { name: "several audits read plural on the corpus body line beside the latest cycle", read: () => getAuditLine(2), text: "2 audits · latest 11-20" },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(row.read(), row.text);
    });
  }
});

// the agreement share compares the two stages only on signals at least one of them matched
describe("the agreement share is the signals both stages matched over the compared ones", () => {
  const getShare = (agreement: Record<string, number>) => {
    const card = (helpers.CorrectionSignalsCardI as Component)({
      state: { status: "ready", data: { total_signals: agreement.total, agreement, revision_delta_sum: 0, revision_delta_max: 0 } },
    });
    const statRow = viewTree(card).find((el) => el.type === helpers.window.UI.StatRow);
    return (statRow?.props.stats as Array<{ value: string | null }>)[0].value;
  };
  const rows = [
    {
      name: "signals neither stage matched are in neither term",
      agreement: { total: 50, compared_count: 40, both_matched: 30, stage1_only: 6, stage2_only: 4, neither_matched: 10 },
      value: "75.0%",
    },
    {
      name: "compared signals that never agree read a measured zero",
      agreement: { total: 12, compared_count: 12, both_matched: 0, stage1_only: 7, stage2_only: 5, neither_matched: 0 },
      value: "0.0%",
    },
    {
      name: "with no compared signal there is no share to show",
      agreement: { total: 9, compared_count: 0, both_matched: 0, stage1_only: 0, stage2_only: 0, neither_matched: 9 },
      value: null,
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(getShare(row.agreement), row.value);
    });
  }
});

// a reason reads label → count → bar, so the count sits right after the words it counts
test("each flagged reason reads its count right after its label, before its bar", () => {
  const list = (helpers.FlaggedReasonBarsI as Component)({
    segments: { classifiedTotal: 9, items: [{ key: "a", label: "Size overrun", count: 6 }, { key: "b", label: "Low confidence", count: 3 }] },
  }) as RecordedElement;
  const items = [list.props.children].flat(2).filter(isElement);
  const getPart = (cell: RecordedElement) => {
    if (cell.type === helpers.window.UI.Bar) return "bar";
    return /^\d[\d,]*$/.test(getStrings([cell]).join("")) ? "count" : "label";
  };
  const orders = items.map((item) => [item.props.children].flat().filter(isElement).map(getPart));

  assert.equal(items.length, 2);
  for (const order of orders) assert.deepEqual(order, ["label", "count", "bar"]);
});
