// Render guards for the Learning page's loop-output cards in public/src/screens/improvement.jsx.
// Protects two contracts: every count names the population it was taken over, and the
// trend reaches keyboard and screen-reader users through the shared TrendChart atom.
//
// Runner: npx tsx --test test/improvement.loop-output.client.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { buildScreenSandbox } from "./client-sandbox.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const IMPROVEMENT_SRC = resolve(__dirname, "../public/src/screens/improvement.jsx");
const SHARED_SRC = resolve(__dirname, "../public/src/screens/improvement-shared.jsx");

interface RecordedElement {
  type: unknown;
  props: Record<string, unknown>;
}

interface LoopEvent {
  event_ts: string;
  eval_result: string;
  changes_added?: number;
  changes_removed?: number;
}

interface LoopAggregate {
  eventCount: number;
  trend: Array<{ date: string; verified: number; reject: number }>;
}

interface LoopSandbox {
  React: { createElement: unknown };
  window: { UI: Record<string, unknown> & { CARD_SLOTS: Record<"S", { plotPx: number }> } };
  deriveLoopAggregateI: (data: { events: LoopEvent[] }) => LoopAggregate;
  getLoopBasisI: (aggregate: LoopAggregate) => { text: string; title: string };
  ChangeSummaryCardI: (props: Record<string, unknown>) => RecordedElement;
  TrendCardI: (props: Record<string, unknown>) => RecordedElement;
  BucketRowI: (props: Record<string, unknown>) => RecordedElement;
  LoopOutputGroupI: (props: Record<string, unknown>) => RecordedElement;
  LoopOutputNotesI: () => RecordedElement;
  RejectRateHeadlineI: (props: Record<string, unknown>) => RecordedElement;
  BoardNotesI: () => RecordedElement;
  ProposalCardI: (props: Record<string, unknown>) => RecordedElement;
  LineCountI: (props: Record<string, unknown>) => RecordedElement;
  getRejectRatePhraseI: (
    before: { count: number; total: number },
    after: { count: number; total: number },
  ) => { recent: string; earlier: string | null };
  ErrorBannerI: unknown;
  CycleDecompositionRowI: (props: Record<string, unknown>) => RecordedElement;
  getCycleCostI: (data: unknown) => CycleCost | null;
  getCycleCostPartsI: (cost: CycleCost) => CycleCostParts;
  CycleCostRowI: (props: { state?: unknown }) => RecordedElement | null;
}

// one stored cycle's spend ledger, as getCycleCostI reads it out of the report's cost_guard
interface CycleCost {
  runDate: string | null;
  chargedUsd: string;
  calls: number;
  agentsStarted: number | null;
  budgetHeld: number;
  capHeld: number | null;
  budgetUsd: string | null;
  agentCap: number | null;
}

interface CycleCostParts {
  label: string;
  spend: string;
  counts: Array<[string, number]>;
  limits: Array<[string, string | null]>;
}

function isElement(value: unknown): value is RecordedElement {
  return typeof value === "object" && value !== null && "props" in value && "type" in value;
}

function collectElements(node: unknown, out: RecordedElement[]): RecordedElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isElement(node)) return out;
  out.push(node);
  const children = node.props.children;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) collectElements(child, out);
  return out;
}

function getEvents(days: string[], perDay: number): LoopEvent[] {
  return days.flatMap((day) =>
    Array.from({ length: perDay }, (_, i) => ({
      event_ts: `${day}T0${i % 10}:00:00Z`,
      eval_result: i % 3 === 0 ? "reject" : "verified",
    })),
  );
}

const sandbox = await buildScreenSandbox<LoopSandbox>(IMPROVEMENT_SRC, [SHARED_SRC]);
sandbox.React.createElement = (type: unknown, props: Record<string, unknown> | null, ...rest: unknown[]) => ({
  type,
  props: { ...(props ?? {}), children: rest.length > 1 ? rest : rest[0] },
});
function CardHead() {
  return null;
}
function TrendChart() {
  return null;
}
Object.assign(sandbox.window.UI, {
  CardHead,
  TrendChart,
  titleOf: (value: unknown) => value,
  formatPctWithDenominator: (count: number, total: number) => `${count}/${total}`,
  isLowSample: (n: number) => Number.isFinite(n) && n >= 0 && n < 30,
  LowSampleMark: function LowSampleMark() {
    return null;
  },
});

const READY = { status: "ready" };
// the loop-events URL fetches at most this many rows, newest first
const FETCH_CAP = 200;

const ROWS = {
  // the header line holds a qualified count; the hover title adds the shortest date span that stays unambiguous
  BASIS: [
    {
      name: "a count cut at the row limit reads as the latest cycles, dated in the hover title",
      days: ["2026-09-20", "2026-09-21", "2026-09-22", "2026-09-23"],
      perDay: FETCH_CAP / 4,
      expected: { text: `Last ${FETCH_CAP} cycles`, title: `Last ${FETCH_CAP} cycles · 09-20 – 09-23` },
    },
    {
      name: "a count under the row limit reads as every recorded cycle",
      days: ["2026-09-24", "2026-09-25"],
      perDay: 2,
      expected: { text: "All 4 cycles", title: "All 4 cycles · 09-24 – 09-25" },
    },
    {
      name: "a span across a year boundary names its years, so no month-day pair is ambiguous",
      days: ["2025-12-31", "2026-01-01"],
      perDay: 2,
      expected: { text: "All 4 cycles", title: "All 4 cycles · 2025–2026" },
    },
  ],
  PHRASE: [
    {
      name: "both halves scored → recent count leads over its days, earlier count names its own",
      before: { count: 4, total: 5, days: 2 },
      after: { count: 3, total: 5, days: 3 },
      expected: { recent: "3 of 5 rejected, last 3 cycle days", earlier: "4 of 5 in the 2 before" },
    },
    {
      name: "no earlier scored cycle → recent count alone, still over its days",
      before: { count: 0, total: 0, days: 1 },
      after: { count: 2, total: 7, days: 2 },
      expected: { recent: "2 of 7 rejected, last 2 cycle days", earlier: null },
    },
    {
      name: "a single recent cycle day reads in the singular",
      before: { count: 0, total: 0, days: 1 },
      after: { count: 1, total: 4, days: 1 },
      expected: { recent: "1 of 4 rejected, last 1 cycle day", earlier: null },
    },
    {
      name: "no recent scored cycle → no count to state",
      before: { count: 1, total: 4, days: 2 },
      after: { count: 0, total: 0, days: 2 },
      expected: { recent: "No scored cycles yet", earlier: null },
    },
  ],
};

describe("the loop basis names its count on the header line and its dates in the hover title", () => {
  for (const row of ROWS.BASIS) {
    test(row.name, () => {
      const aggregate = sandbox.deriveLoopAggregateI({ events: getEvents(row.days, row.perDay) });

      assert.deepEqual({ ...sandbox.getLoopBasisI(aggregate) }, row.expected);
    });
  }
});

// the noun only — the one-day span in the title belongs to getDateSpanI, not to this row
test("a single recorded cycle names its basis in the singular, on the line and in the hover title", () => {
  const aggregate = sandbox.deriveLoopAggregateI({ events: getEvents(["2026-09-24"], 1) });
  const { text, title } = sandbox.getLoopBasisI(aggregate);

  assert.equal(text, "All 1 cycle");
  assert.ok(title.startsWith("All 1 cycle · "), title);
});

test("both loop cards head their numbers with the same stated basis", () => {
  const aggregate = sandbox.deriveLoopAggregateI({
    events: getEvents(["2026-09-24", "2026-09-25"], 3),
  });
  const basis = sandbox.getLoopBasisI(aggregate);

  for (const card of [sandbox.ChangeSummaryCardI, sandbox.TrendCardI]) {
    const heads = collectElements(card({ state: READY, aggregate }), []).filter(
      (el) => el.type === CardHead,
    );
    assert.deepEqual(
      heads.map((el) => {
        const meta = el.props.sub as RecordedElement;
        return { text: meta.props.children, title: meta.props.title };
      }),
      [{ ...basis }],
      `${card.name} states the basis once`,
    );
  }
});

test("the trend plots one chart of the daily reject share, ticked by MM-DD and thinned to five", () => {
  const events = [
    ...getEvents(["2026-09-23", "2026-09-24", "2026-09-25"], 3),
    { event_ts: "2026-09-26T00:00:00Z", eval_result: "skipped" },
  ];
  const aggregate = sandbox.deriveLoopAggregateI({ events });

  const charts = collectElements(sandbox.TrendCardI({ state: READY, aggregate }), []).filter(
    (el) => el.type === TrendChart,
  );

  assert.equal(charts.length, 1, "verified and rejected share one axis");
  const points = charts[0].props.points as Array<{ label: string; value: number | null }>;
  assert.deepEqual(
    Array.from(points, (p) => p.label),
    ["09-23", "09-24", "09-25", "09-26"],
  );
  assert.deepEqual(
    Array.from(points, (p) => (p.value === null ? null : Math.round(p.value * 1000) / 1000)),
    [0.333, 0.333, 0.333, null],
    "a day with no scored cycle is a gap, never a zero",
  );
  assert.equal(charts[0].props.maxTicks, 5);
  assert.ok(typeof charts[0].props.label === "string" && (charts[0].props.label as string).length > 0);
});

describe("the reject rate reads as counts, never a percentage", () => {
  for (const row of ROWS.PHRASE) {
    test(row.name, () => {
      assert.deepEqual({ ...sandbox.getRejectRatePhraseI(row.before, row.after) }, row.expected);
    });
  }
});

// the counts are the reading: no glyph leads them, and the sample size is already the "of N"
describe("the reject-rate headline states its counts with no tone glyph and no sample mark", () => {
  const rows = [
    { name: "a rate that fell", before: { count: 4, total: 8, days: 2 }, after: { count: 1, total: 8, days: 2 } },
    { name: "a rate that rose", before: { count: 1, total: 8, days: 2 }, after: { count: 4, total: 8, days: 2 } },
    { name: "a low sample", before: { count: 1, total: 3, days: 2 }, after: { count: 2, total: 3, days: 2 } },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const marks = collectElements(sandbox.RejectRateHeadlineI({ before: row.before, after: row.after }), []).filter(
        (el) => el.type === sandbox.window.UI.ToneGlyph || el.type === sandbox.window.UI.LowSampleMark,
      );
      assert.deepEqual(marks, []);
    });
  }
});

test("the earlier half sits on its own dim line under the recent count", () => {
  const tree = collectElements(sandbox.RejectRateHeadlineI({ before: { count: 6, total: 16, days: 4 }, after: { count: 6, total: 16, days: 4 } }), []);
  const lineOf = (text: string) => tree.find((el) => el.props.children === text);

  assert.ok(lineOf("6 of 16 rejected, last 4 cycle days"), "the recent count leads");
  assert.match(String(lineOf("6 of 16 in the 4 before")?.props.className), /\btext-dim\b/);
});

// the phrase itself is pinned by the table above; this guards that the card is fed both halves
test("the trend card carries the reject-rate headline over the aggregate's halves, clear of its title", () => {
  const events = getEvents(["2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"], 3);
  const aggregate = sandbox.deriveLoopAggregateI({ events }) as LoopAggregate & {
    failBefore: { days: number };
    failAfter: { days: number };
  };
  const tree = collectElements(sandbox.TrendCardI({ state: READY, aggregate }), []);

  const head = tree.find((el) => el.type === CardHead);
  const headline = tree.find((el) => el.type === sandbox.RejectRateHeadlineI);
  assert.equal(head?.props.right, undefined, "the head row holds only the title and its basis, so neither is cut");
  assert.equal(headline?.props.before, aggregate.failBefore);
  assert.equal(headline?.props.after, aggregate.failAfter);
  assert.equal(aggregate.failBefore.days + aggregate.failAfter.days, 4, "the halves split the plotted days");
});

test("the all-days totals name their window, so they never read as the recent half's count", () => {
  const events = getEvents(["2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"], 3);
  const aggregate = sandbox.deriveLoopAggregateI({ events });
  const totals = collectElements(sandbox.TrendCardI({ state: READY, aggregate }), []).find(
    (el) => typeof el.props.children === "string" && (el.props.children as string).includes("verified"),
  );

  assert.match(String(totals?.props.children), /^\d+ verified and \d+ rejected across all 4 cycle days$/);
});

test("a trend with no scored recent cycle says so in one line instead of plotting", () => {
  const scored = sandbox.deriveLoopAggregateI({ events: getEvents(["2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"], 3) }) as LoopAggregate & {
    failAfter: { days: number };
  };
  const aggregate = { ...scored, failAfter: { count: 0, total: 0, days: scored.failAfter.days } };
  const tree = collectElements(sandbox.TrendCardI({ state: READY, aggregate }), []);

  assert.equal(tree.some((el) => el.type === sandbox.window.UI.TrendChart), false, "a chart of unscored days plots nothing a reader can use");
  assert.equal(tree.some((el) => el.type === sandbox.RejectRateHeadlineI), false, "no rate to state");
  const lines = tree.filter((el) => el.type === sandbox.window.UI.EmptyState);
  assert.equal(lines.length, 1, "the one line is the shared empty-state atom");
  assert.equal(lines[0]?.props.message, "Not enough scored cycles to chart yet");
});

test("the trend plots from a zero baseline with room to read, and short y labels", () => {
  const events = getEvents(["2026-09-22", "2026-09-23", "2026-09-24"], 3);
  const aggregate = sandbox.deriveLoopAggregateI({ events });
  const chart = collectElements(sandbox.TrendCardI({ state: READY, aggregate }), []).find(
    (el) => el.type === TrendChart,
  );
  const formatValue = chart?.props.formatValue as (v: number) => string;

  assert.equal(chart?.props.kind, "bars", "a share per day starts at zero, never at the lowest day");
  assert.ok(Number(chart?.props.h) >= 96, "a 64px plot flattens a daily share");
  assert.equal(formatValue(0.8), "80%", "the axis names the share once; labels stay short enough to fit");
  assert.equal(formatValue(0.125), "12.5%", "a share reads in the shared one-decimal percentage form");
});

function getPrintedText(node: RecordedElement): string {
  return collectElements(node, [])
    .flatMap((el) => (Array.isArray(el.props.children) ? el.props.children : [el.props.children]))
    .filter((child) => typeof child === "string" || typeof child === "number")
    .join(" ");
}

// the foot's noun agrees with the basis count, not with the changed count
const FOOT_ROWS = [
  {
    name: "the applied card counts the cycles that changed rule lines out of every cycle in its basis",
    edits: [
      { added: 4, removed: 0 },
      { added: 0, removed: 2 },
      { added: 0, removed: 0 },
      { added: 0, removed: 0 },
      { added: 1, removed: 1 },
    ],
    expected: "3 of 5 cycles changed rule lines",
  },
  {
    name: "the applied card names a single-cycle basis in the singular",
    edits: [{ added: 2, removed: 0 }],
    expected: "1 of 1 cycle changed rule lines",
  },
  {
    name: "one changed cycle out of several keeps the basis noun plural",
    edits: [
      { added: 3, removed: 0 },
      { added: 0, removed: 0 },
      { added: 0, removed: 0 },
      { added: 0, removed: 0 },
      { added: 0, removed: 0 },
    ],
    expected: "1 of 5 cycles changed rule lines",
  },
];

describe("the applied card foot counts changed cycles out of its basis", () => {
  for (const row of FOOT_ROWS) {
    test(row.name, () => {
      const events = row.edits.map((edit, i) => ({
        event_ts: `2026-09-2${i}T01:00:00Z`,
        eval_result: "verified",
        changes_added: edit.added,
        changes_removed: edit.removed,
      }));
      const aggregate = sandbox.deriveLoopAggregateI({ events });
      const text = getPrintedText(sandbox.ChangeSummaryCardI({ state: READY, aggregate }));

      assert.ok(text.includes(row.expected), text);
    });
  }
});

// each hover title's nouns agree with their own counts: lines with the line count, cycles with the basis
const LINE_TITLE_ROWS = [
  {
    name: "several lines over several cycles read in the plural",
    edits: [
      { added: 3, removed: 2 },
      { added: 1, removed: 0 },
    ],
    expected: [
      "4 rule/instruction lines added across 2 cycles",
      "2 rule/instruction lines removed across 2 cycles",
    ],
  },
  {
    name: "a single cycle and a single line each read in the singular",
    edits: [{ added: 1, removed: 2 }],
    expected: [
      "1 rule/instruction line added across 1 cycle",
      "2 rule/instruction lines removed across 1 cycle",
    ],
  },
];

describe("the applied card's line counts title their lines and cycles in agreement with each count", () => {
  for (const row of LINE_TITLE_ROWS) {
    test(row.name, () => {
      const events = row.edits.map((edit, i) => ({
        event_ts: `2026-09-2${i}T01:00:00Z`,
        eval_result: "verified",
        changes_added: edit.added,
        changes_removed: edit.removed,
      }));
      const aggregate = sandbox.deriveLoopAggregateI({ events });
      const titles = collectElements(sandbox.ChangeSummaryCardI({ state: READY, aggregate }), [])
        .filter((el) => el.type === sandbox.LineCountI)
        .map((el) => el.props.title);

      assert.deepEqual(titles, row.expected);
    });
  }
});

const LOOP_SLOTS = ["i-loop-metric", "i-loop-visual", "card-foot"];

function getLoopCards() {
  const aggregate = sandbox.deriveLoopAggregateI({ events: getEvents(["2026-09-24", "2026-09-25"], 3) });
  const buckets = { ctm: 12, epm: 4, outcome: null, joinMeta: null };
  return [
    { name: "applied", card: sandbox.ChangeSummaryCardI({ state: READY, aggregate }) },
    { name: "trend", card: sandbox.TrendCardI({ state: READY, aggregate }) },
    { name: "learning memory", card: sandbox.BucketRowI({ state: READY, buckets }) },
  ];
}

function getSlotOf(card: RecordedElement, slot: string): RecordedElement[] {
  return collectElements(card, []).filter((el) => new RegExp(`\\b${slot}\\b`).test(String(el.props.className ?? "")));
}

// three sibling cards loading at once → one slot, so their loading lines sit at one height
test("every loading loop card draws its loading line in the metric slot, unsized", () => {
  const LOADING = { status: "loading" };
  const cards = [
    sandbox.ChangeSummaryCardI({ state: LOADING, aggregate: null }),
    sandbox.TrendCardI({ state: LOADING, aggregate: null }),
    sandbox.BucketRowI({ state: LOADING, buckets: null }),
  ];
  for (const card of cards) {
    const [metric] = getSlotOf(card, "i-loop-metric");
    const placeholders = collectElements(card, []).filter((el) => el.type === sandbox.window.UI.LoadingPlaceholder);
    assert.equal(placeholders.length, 1);
    assert.ok(metric && collectElements(metric, []).includes(placeholders[0]), "the loading line sits in the metric slot");
    assert.equal(placeholders[0].props.minHeight, undefined, "the slot, not the line, sets the height");
  }
});

const isPlottedCard = (card: RecordedElement) => collectElements(card, []).some((el) => el.type === sandbox.window.UI.TrendChart);

describe("every loop card stacks its metric, its plot when it draws one, then its pinned foot", () => {
  for (const { name, card } of getLoopCards()) {
    test(name, () => {
      const order = collectElements(card, [])
        .map((el) => LOOP_SLOTS.find((slot) => new RegExp(`\\b${slot}\\b`).test(String(el.props.className ?? ""))))
        .filter(Boolean);
      const expected = isPlottedCard(card) ? LOOP_SLOTS : LOOP_SLOTS.filter((slot) => slot !== "i-loop-visual");
      assert.deepEqual(order, expected, `${name}: slots ${order.join(" > ")}`);
    });
  }
});

// a card with no plot ends at its content → no empty visual block, and a plot sits in a plot-height slot
describe("a loop card draws its visual slot exactly when it draws a plot, at the plot height", () => {
  for (const { name, card } of getLoopCards()) {
    test(name, () => {
      const visuals = getSlotOf(card, "i-loop-visual");
      const heights = visuals.map((visual) => (visual.props.style as { height?: unknown } | undefined)?.height);
      assert.deepEqual(heights, isPlottedCard(card) ? [sandbox.window.UI.CARD_SLOTS.S.plotPx] : [], `${name}: visual heights ${String(heights)}`);
    });
  }
});

// the three cards sit on different windows → each names its own, the group head names none
test("the all-time learning memory card names its window in its own head, the group head none", () => {
  const head = collectElements(sandbox.BucketRowI({ state: READY, buckets: { ctm: 1, epm: 1 } }), []).find((el) => el.type === CardHead);
  const group = collectElements(sandbox.LoopOutputGroupI({ statsState: { status: "loading" }, loopEventsState: READY, listState: READY }), []).find((el) => el.type === CardHead);

  assert.deepEqual({ title: head?.props.title, sub: head?.props.sub }, { title: "Learning memory", sub: "All time" });
  assert.equal(group?.props.sub, undefined);
});

// R-c: a loop-card foot hands its sentence to the shared DayTokens atom, so "28 cycle days" and "7-day" never break
test("every loop-card foot rides DayTokens, so its cycle-day and 7-day tokens stay whole", () => {
  const expected: Record<string, RegExp> = {
    trend: /^\d+ verified and \d+ rejected across all 2 cycle days$/,
    "learning memory": /^All agents$/,
  };
  for (const { name, card } of getLoopCards()) {
    const [foot] = getSlotOf(card, "card-foot");
    const tokens = collectElements(foot, []).filter((el) => el.type === sandbox.window.UI.DayTokens);
    assert.equal(tokens.length, 1, `${name}: the foot rides one DayTokens`);
    if (expected[name]) assert.match(String(tokens[0].props.children), expected[name], `${name}: the sentence reaches it whole`);
  }
});

// neighbouring cards at one height → the reject-rate sentence is stated once, by the chart it describes
test("the reject-rate sentence appears once across the loop cards, in the trend card", () => {
  const holders = getLoopCards().filter(({ card }) =>
    collectElements(card, []).some((el) => el.type === sandbox.RejectRateHeadlineI),
  );
  assert.deepEqual(holders.map(({ name }) => name), ["trend"]);
});

test("the applied card leads with its line counts, in the metric slot", () => {
  const [applied] = getLoopCards();
  const [metric] = getSlotOf(applied.card, "i-loop-metric");
  assert.ok(metric && collectElements(metric, []).some((el) => el.type === sandbox.LineCountI), "the line counts head the card");
});

test("the learning-memory card heads its card with both counts and keeps what each means behind its info button", () => {
  const [, , { card }] = getLoopCards();
  const tree = collectElements(card, []);
  const metricText = getPrintedText(getSlotOf(card, "i-loop-metric")[0]);
  const info = tree.find((el) => el.type === CardHead)?.props.info as RecordedElement | undefined;

  assert.match(metricText, /\b12\b/, metricText);
  assert.match(metricText, /\b4\b/, metricText);
  assert.ok(info, "the definitions sit in the head's info drawer");
  assert.match(getPrintedText(info), /Confidence high · check passed · done/);
  assert.match(getPrintedText(info), /failed or needed repeated rework/);
  assert.equal(tree.some((el) => /\bsub-card\b/.test(String(el.props.className ?? ""))), false, "no bordered definition tile on the card face");
});

// numeral and word share a baseline; the sign glyph centres on the numeral's line box instead of sitting on the baseline by its bottom edge
test("a line count centres its sign glyph on the numeral and keeps the numeral and word on one baseline", () => {
  const count = sandbox.LineCountI({ symbol: "＋", tone: "text-ok", count: 6, word: "added", title: "6 lines added" });
  assert.match(String(count.props.className), /\bitems-baseline\b/, "numeral and word share a baseline");
  const [glyph] = count.props.children as RecordedElement[];
  assert.match(String(glyph.props.className), /\bself-center\b/, String(glyph.props.className));
  assert.match(String(glyph.props.className), /\btext-ok\b/, "the tone stays on the glyph");
});

// a failed stats read stands where the chip row stands → on the same inline text column
test("a failed loop stats read sits on the chip row's text column", () => {
  const failed = collectElements(
    sandbox.LoopOutputGroupI({ statsState: { status: "error", error: new Error("stats down") }, loopEventsState: READY, listState: READY }),
    [],
  ).find((el) => el.type === sandbox.ErrorBannerI);
  const chipRow = sandbox.CycleDecompositionRowI({ stats: {} });
  const padOf = (el: RecordedElement | undefined) => String(el?.props.className ?? "").split(/\s+/).filter((word) => /^px-/.test(word));

  assert.ok(failed, "the failure renders");
  assert.deepEqual(padOf(failed), padOf(chipRow));
  assert.notDeepEqual(padOf(chipRow), [], "the chip row holds an inline pad");
});

// cost_guard of a cycle that ran under both limits, verbatim as autoagent/daemon_cycle.py run_cycle writes it:
// three agents started, one left by each limit
const CAPPED_GUARD = {
  max_haiku_calls: 10,
  agent_cap: 5,
  cycle_max_budget_usd: "60.00",
  cycle_charged_usd: "60.00",
  cycle_calls: 6,
  cycle_agents_started: 3,
  cycle_deferred_agents: 1,
  agent_cap_deferred_agents: 1,
};

// the /api/health/daemon-payload answer for the newest autoagent report
function getReport(costGuard: unknown, runDate: unknown = "2026-11-30") {
  return { daemon: "autoagent", entries: [{ run_date: runDate, daemon_name: "autoagent", payload: { cycle_date: runDate, cost_guard: costGuard } }] };
}

const CAPPED_COST: CycleCost = {
  runDate: "2026-11-30",
  chargedUsd: "60.00",
  calls: 6,
  agentsStarted: 3,
  budgetHeld: 1,
  capHeld: 1,
  budgetUsd: "60.00",
  agentCap: 5,
};

// through JSON: the sandbox builds its values in its own realm, the expectations are built in this one
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("a cycle that ran under both limits yields its spend, its counts and both limits", () => {
  assert.deepEqual(plain(sandbox.getCycleCostI(getReport(CAPPED_GUARD))), CAPPED_COST);
});

// the report carries the no-cap sentinel and an empty ceiling → neither reaches the row as a number
test("a cycle that ran with no limit reads null for both limits", () => {
  const guard = { ...CAPPED_GUARD, agent_cap: 1_000_000, cycle_max_budget_usd: "", cycle_charged_usd: "480.00", cycle_calls: 48, cycle_agents_started: 24, cycle_deferred_agents: 0, agent_cap_deferred_agents: 0 };

  assert.deepEqual(plain(sandbox.getCycleCostI(getReport(guard))), {
    runDate: "2026-11-30",
    chargedUsd: "480.00",
    calls: 48,
    agentsStarted: 24,
    budgetHeld: 0,
    capHeld: 0,
    budgetUsd: null,
    agentCap: null,
  });
});

// a report written before the two agent counts existed keeps its ledger; the counts it never recorded read null, not 0
test("a report without the agent counts keeps its ledger and reads those counts null", () => {
  const olderGuard = { max_haiku_calls: 10, agent_cap: 5, cycle_max_budget_usd: "60.00", cycle_charged_usd: "60.00", cycle_calls: 6, cycle_deferred_agents: 1 };
  const cost = sandbox.getCycleCostI(getReport(olderGuard));

  assert.deepEqual(plain(cost), { ...CAPPED_COST, agentsStarted: null, capHeld: null });
});

describe("a report the ledger cannot be read from yields no ledger at all", () => {
  const rows: Array<{ name: string; data: unknown }> = [
    { name: "no answer", data: null },
    { name: "an answer with no stored report", data: { daemon: "autoagent", entries: [] } },
    { name: "an answer that is not the payload shape", data: { rows: [] } },
    { name: "a report with no payload", data: { entries: [{ run_date: "2026-11-30", payload: null }] } },
    { name: "a report with no cost_guard", data: getReport(undefined) },
    { name: "a cost_guard that is a list", data: getReport([CAPPED_GUARD]) },
    // the shape every report had before the spend ledger was added
    { name: "a cost_guard from before the ledger", data: getReport({ max_haiku_calls: 10, agent_cap: 5 }) },
    { name: "a charged amount that is a number, not a string", data: getReport({ ...CAPPED_GUARD, cycle_charged_usd: 60 }) },
    { name: "a charged amount that is not an amount", data: getReport({ ...CAPPED_GUARD, cycle_charged_usd: "lots" }) },
    { name: "a negative charged amount", data: getReport({ ...CAPPED_GUARD, cycle_charged_usd: "-1.00" }) },
    { name: "a call count that is a string", data: getReport({ ...CAPPED_GUARD, cycle_calls: "6" }) },
    { name: "a fractional call count", data: getReport({ ...CAPPED_GUARD, cycle_calls: 1.5 }) },
    { name: "a budget-held count that is a list of names", data: getReport({ ...CAPPED_GUARD, cycle_deferred_agents: ["agent-d"] }) },
    { name: "a missing agent cap", data: getReport({ ...CAPPED_GUARD, agent_cap: undefined }) },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(sandbox.getCycleCostI(row.data), null);
    });
  }
});

// a malformed optional field costs that one field, not the ledger around it
describe("a malformed optional field reads null and leaves the ledger standing", () => {
  const rows: Array<{ name: string; data: unknown; expected: Partial<CycleCost> }> = [
    { name: "a ceiling that is not an amount", data: getReport({ ...CAPPED_GUARD, cycle_max_budget_usd: "unlimited" }), expected: { budgetUsd: null } },
    { name: "a started count that is a string", data: getReport({ ...CAPPED_GUARD, cycle_agents_started: "3" }), expected: { agentsStarted: null } },
    { name: "a cap-held count that is a list of names", data: getReport({ ...CAPPED_GUARD, agent_cap_deferred_agents: ["agent-e"] }), expected: { capHeld: null } },
    { name: "a report date that is not a string", data: getReport(CAPPED_GUARD, 20261130), expected: { runDate: null } },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.deepEqual(plain(sandbox.getCycleCostI(row.data)), { ...CAPPED_COST, ...row.expected });
    });
  }
});

const COST_ROWS = [
  {
    name: "a cycle under both limits names its spend, its counts and both limits",
    cost: CAPPED_COST,
    expected: {
      label: "Last cycle spend, 11-30",
      spend: "At most $60.00 for 6 calls",
      counts: [["Agents started", 3], ["Agents left for the next cycle", 2]],
      limits: [["Cycle budget", "$60.00"], ["Agent cap", "5"]],
    },
  },
  {
    name: "a cycle with no limit and nobody waiting reads no value for either limit and drops the waiting count",
    cost: { ...CAPPED_COST, chargedUsd: "1200.00", calls: 120, agentsStarted: 24, budgetHeld: 0, capHeld: 0, budgetUsd: null, agentCap: null },
    expected: {
      label: "Last cycle spend, 11-30",
      spend: "At most $1,200.00 for 120 calls",
      counts: [["Agents started", 24]],
      limits: [["Cycle budget", null], ["Agent cap", null]],
    },
  },
  {
    name: "a single call reads in the singular",
    cost: { ...CAPPED_COST, chargedUsd: "10.00", calls: 1, agentsStarted: 1, budgetHeld: 0, capHeld: 0 },
    expected: {
      label: "Last cycle spend, 11-30",
      spend: "At most $10.00 for 1 call",
      counts: [["Agents started", 1]],
      limits: [["Cycle budget", "$60.00"], ["Agent cap", "5"]],
    },
  },
  {
    name: "a cycle that started nobody keeps its zero, and a zero spend stays a zero",
    cost: { ...CAPPED_COST, chargedUsd: "0.00", calls: 0, agentsStarted: 0, budgetHeld: 0, capHeld: 0 },
    expected: {
      label: "Last cycle spend, 11-30",
      spend: "At most $0.00 for 0 calls",
      counts: [["Agents started", 0]],
      limits: [["Cycle budget", "$60.00"], ["Agent cap", "5"]],
    },
  },
  {
    // a report written before the two agent counts existed → neither is shown as 0
    name: "a report without the agent counts leaves the started count out and counts the budget-held agents alone",
    cost: { ...CAPPED_COST, agentsStarted: null, capHeld: null, budgetHeld: 2 },
    expected: {
      label: "Last cycle spend, 11-30",
      spend: "At most $60.00 for 6 calls",
      counts: [["Agents left for the next cycle", 2]],
      limits: [["Cycle budget", "$60.00"], ["Agent cap", "5"]],
    },
  },
  {
    name: "a report with no readable date keeps the label without one",
    cost: { ...CAPPED_COST, runDate: null },
    expected: {
      label: "Last cycle spend",
      spend: "At most $60.00 for 6 calls",
      counts: [["Agents started", 3], ["Agents left for the next cycle", 2]],
      limits: [["Cycle budget", "$60.00"], ["Agent cap", "5"]],
    },
  },
];

describe("the last cycle's spend reads as a bound, with the limits it ran under", () => {
  for (const row of COST_ROWS) {
    test(row.name, () => {
      assert.deepEqual(plain(sandbox.getCycleCostPartsI(row.cost)), row.expected);
    });
  }
});

const REPORT_READY = { status: "ready", data: getReport(CAPPED_GUARD), error: null };

// no stored ledger is not a cycle that cost nothing → the row is absent, never a row of zeros
describe("a read that holds no ledger draws no spend row", () => {
  const rows: Array<{ name: string; state: unknown }> = [
    { name: "no state handed in", state: undefined },
    { name: "the read still in flight", state: { status: "loading", data: null, error: null } },
    { name: "no stored report", state: { status: "ready", data: { daemon: "autoagent", entries: [] }, error: null } },
    { name: "a report from before the ledger", state: { status: "ready", data: getReport({ max_haiku_calls: 10, agent_cap: 5 }), error: null } },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(sandbox.CycleCostRowI({ state: row.state }), null);
    });
  }
});

test("the loop group hands the spend row its own read, apart from the loop stats", () => {
  const rows = collectElements(
    sandbox.LoopOutputGroupI({ statsState: { status: "loading" }, cycleReportState: REPORT_READY, loopEventsState: READY, listState: READY }),
    [],
  ).filter((el) => el.type === sandbox.CycleCostRowI);

  assert.deepEqual(rows.map((el) => el.props.state), [REPORT_READY]);
});

const padOf = (el: RecordedElement | null) => String(el?.props.className ?? "").split(/\s+/).filter((word) => /^px-/.test(word));

test("the spend row sits on the chip row's text column and carries no hover-only definition", () => {
  const row = sandbox.CycleCostRowI({ state: REPORT_READY });
  const chipRow = sandbox.CycleDecompositionRowI({ stats: {} });

  assert.ok(row, "the row renders");
  assert.deepEqual(padOf(row), padOf(chipRow));
  const spend = collectElements(row, []).find((el) => el.props.children === "At most $60.00 for 6 calls");
  assert.ok(spend, "the spend amount renders");
  assert.equal(spend.props.title, undefined);
  assert.match(getPrintedText(row), /^Last cycle spend, 11-30 At most \$60\.00 for 6 calls /);
});

// design.md §5.3 / §12.8: a definition opens from the head's focusable ⓘ, never from a hover-only title
test("the loop group's head ⓘ says the spend amount is a bound", () => {
  const head = collectElements(
    sandbox.LoopOutputGroupI({ statsState: { status: "loading" }, cycleReportState: REPORT_READY, loopEventsState: READY, listState: READY }),
    [],
  ).find((el) => el.type === CardHead);

  assert.ok(head, "the group head renders");
  const info = head.props.info as RecordedElement | undefined;
  assert.equal(info?.type, sandbox.LoopOutputNotesI);
  // one `label — sentence` paragraph: the row's own label in the emphasis span, then the definition
  const [line] = collectElements(sandbox.LoopOutputNotesI(), []).filter((el) => el.type === "p");
  const [label, dash, sentence] = line?.props.children as [RecordedElement, string, string];
  assert.equal(label.props.children, "Last cycle spend");
  assert.equal(`${dash}${sentence}`, " — Each call counts at its per-call budget cap, so the cycle spent no more than this");
});

test("a limit that was not in force reads None in the shared absent atom, a limit in force as its value", () => {
  const { AbsentValue } = sandbox.window.UI;
  const absentOf = (guard: unknown) => {
    const row = sandbox.CycleCostRowI({ state: { status: "ready", data: getReport(guard), error: null } });
    return row ? collectElements(row, []).filter((el) => el.type === AbsentValue).map((el) => ({ kind: el.props.kind, title: el.props.title })) : null;
  };

  assert.deepEqual(absentOf(CAPPED_GUARD), []);
  assert.deepEqual(absentOf({ ...CAPPED_GUARD, agent_cap: 1_000_000, cycle_max_budget_usd: "" }), [
    { kind: "none", title: "No cycle budget was in force" },
    { kind: "none", title: "No agent cap was in force" },
  ]);
});

// a failed read is not an absent ledger → the row keeps its label and says so, on the chip row's column, with the reason on hover
test("a failed cycle-report read keeps the row's label and reads Not loaded, never a figure", () => {
  const { AbsentValue } = sandbox.window.UI;
  const row = sandbox.CycleCostRowI({ state: { status: "error", data: null, error: "HTTP 503" } });
  const chipRow = sandbox.CycleDecompositionRowI({ stats: {} });

  assert.ok(row, "the row renders");
  assert.deepEqual(padOf(row), padOf(chipRow));
  assert.equal(getPrintedText(row), "Last cycle spend");
  assert.deepEqual(
    collectElements(row, []).filter((el) => el.type === AbsentValue).map((el) => ({ kind: el.props.kind, title: el.props.title })),
    [{ kind: "not-loaded", title: "HTTP 503" }],
  );
});

// design.md §5.3 / §12.8: what a figure or a badge means opens from the head's focusable ⓘ, never from a hover-only title
describe("the reject headline and the pre-check badge say their meaning in the head ⓘ, with no hover", () => {
  const paragraphsOf = (notes: RecordedElement) =>
    collectElements(notes, []).filter((el) => el.type === "p").map((el) => {
      const [label, dash, sentence] = el.props.children as [RecordedElement, string, string];
      return typeof label === "string" ? label : `${String(label.props.children)}${dash}${sentence}`;
    });

  test("the reject headline carries no hover title", () => {
    const tree = collectElements(sandbox.RejectRateHeadlineI({ before: { count: 4, total: 8, days: 2 }, after: { count: 1, total: 8, days: 2 } }), []);
    assert.deepEqual(tree.filter((el) => el.props.title !== undefined), []);
  });

  test("the loop group's ⓘ says what the headline's two lines cover", () => {
    assert.equal(
      paragraphsOf(sandbox.LoopOutputNotesI())[1],
      "Verified vs rejected — rejected cycles out of scored cycles. The first line covers the newer half of the cycle days, the line under it the older half.",
    );
  });

  const badges = [
    { name: "a passed pre-check", row: { pre_verify_status: "passed", pre_verify_passed: true }, text: "Pre-check passed" },
    { name: "a failed pre-check", row: { pre_verify_status: "failed", pre_verify_passed: false }, text: "Pre-check failed" },
    { name: "a budget stop", row: { pre_verify_status: "error: budget wall", pre_verify_passed: null }, text: "Budget hit" },
    { name: "no pre-check yet", row: { pre_verify_status: null, pre_verify_passed: null }, text: "Pending" },
  ];
  for (const entry of badges) {
    test(`an awaiting card's badge states ${entry.name} in words, with no hover`, () => {
      const card = sandbox.ProposalCardI({ row: { id: 7, status: "pending", ...entry.row }, onClick: () => undefined, onAction: () => undefined, pendingActionId: null });
      const [badge] = collectElements(card, []).filter((el) => el.type === sandbox.window.UI.Badge && el.props.role === "status");
      assert.deepEqual([badge?.props.children, badge?.props.title], [entry.text, undefined]);
    });
  }

  test("the board's ⓘ says what a pre-check is", () => {
    assert.ok(paragraphsOf(sandbox.BoardNotesI()).includes("Pre-check — a dry run of the suggestion before it is applied."));
  });
});
