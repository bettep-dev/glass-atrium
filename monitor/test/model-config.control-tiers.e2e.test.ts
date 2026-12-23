// Models & budgets controls on their DESIGN.md §7.15 tiers, measured in a real browser on the shipped tokens.css, base.css and type
// scale, rendered from the shipped components: the save-results fold on the disclosure
// atom — each keeps one box closed, open and in every pointer/keyboard state (§7.16) — the Cost & usage links as 24 targets, the agent
// selection bar at one height in every tick state with its controls whole in any face, and a field's inline Reset as a 24 target in a
// saved line that keeps its height whether the field is overridden or not.
// Runner: npx tsx --test test/model-config.control-tiers.e2e.test.ts — needs an installed chromium; no network, no app server.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { Browser, CDPSession, Page } from "playwright";
import { chromium } from "playwright";

import { createReactStub, collectText, findNodes, getHtml, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";
import { createControlProbe } from "./lib/control-probe.js";
import { getRoleKeyCss } from "./lib/role-keys.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = resolve(HERE, "..", "public", "styles");

type Component = (props: unknown) => unknown;
const ui = await loadScreenModule(resolve(HERE, "../public/src/ui.jsx"));
const UI = ui.UI as Record<string, Component>;
const screen = await loadScreenModule(resolve(HERE, "../public/src/screens/model-config.jsx"), {
  UI,
  React: createReactStub(),
  addEventListener: () => {},
  removeEventListener: () => {},
});
const getMarkup = (component: string, props: Record<string, unknown>): string =>
  getHtml(renderScreen((screen[component] as Component)(props)) as RenderedNode);
const TYPE_SCALE_CSS = findNodes(renderScreen(UI.TypeScaleStyle({})), (n) => n.type === "style")
  .map((n) => collectText(n))
  .join("\n");

// The app takes Tailwind preflight and utilities from its built stylesheet (styles/tailwind.css); these are the rules the measured geometry depends on, at their shipped values — role keys come from the shared shim.
const PREFLIGHT = `*, ::before, ::after { box-sizing: border-box; border: 0 solid; }
  html { line-height: 1.5; font-family: ui-sans-serif, system-ui, sans-serif; }
  svg { display: block; vertical-align: middle; }
  table { border-collapse: collapse; } select { font: inherit; }
  button { font: inherit; line-height: inherit; color: inherit; margin: 0; padding: 0; background-color: transparent; }
  a { color: inherit; text-decoration: inherit; }
  summary { display: list-item; }
  .grid { display: grid; } .flex { display: flex; } .inline-flex { display: inline-flex; } .flex-col { flex-direction: column; } .flex-wrap { flex-wrap: wrap; }
  .items-center { align-items: center; } .min-w-0 { min-width: 0; } .max-w-full { max-width: 100%; } .shrink-0 { flex-shrink: 0; }
  .gap-1 { gap: 0.25rem; } .gap-1\\.5 { gap: 0.375rem; } .gap-2 { gap: 0.5rem; }
  .mt-1 { margin-top: 0.25rem; } .px-2 { padding-left: 0.5rem; padding-right: 0.5rem; }
  .py-1 { padding-top: 0.25rem; padding-bottom: 0.25rem; } .border { border-width: 1px; } .border-b { border-bottom-width: 1px; }
  .underline { text-decoration-line: underline; } .underline-offset-2 { text-underline-offset: 2px; }
  .text-right { text-align: right; } .table-fixed { table-layout: fixed; } .tabular-nums { font-variant-numeric: tabular-nums; } .whitespace-nowrap { white-space: nowrap; } .font-mono { font-family: ui-monospace, SFMono-Regular, monospace; }
  .font-medium { font-weight: 500; } .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }`;

const noop = () => undefined;
const MODEL = "claude-opus-5-5";
const DOMAINS = [
  {
    domain: "model.daemon_cycle_worker",
    desired: MODEL,
    actual: MODEL,
    drift: false,
    apply_mode: "next-cycle",
    editable: true,
    pricing_known: true,
  },
];
const BUDGETS = [{ domain: "budget.worker_max_usd", desired: "10.00", actual: "10.00", drift: false, apply_mode: "next-cycle" }];
const MODELS = getMarkup("DomainsSectionMC", {
  state: "ready",
  domains: DOMAINS,
  knownModels: [MODEL],
  form: { models: { "model.daemon_cycle_worker": MODEL } },
  baseline: { models: { "model.daemon_cycle_worker": MODEL } },
  errors: {},
  isStale: false,
  onModelChange: noop,
});
const CAPS = getMarkup("BudgetsSectionMC", {
  state: "ready",
  budgets: BUDGETS,
  form: { budgets: { "budget.worker_max_usd": "10.00" } },
  baseline: { budgets: { "budget.worker_max_usd": "10.00" } },
  errors: {},
  isStale: false,
  onBudgetChange: noop,
});

const AGENTS = getMarkup("AgentModelsSectionMC", {
  state: "ready",
  agents: [{ name: "glass-atrium-dev-android", file: "glass-atrium-dev-android.md", role: "Android apps in Kotlin and Compose", pin: MODEL, effort: { level: "high", release_level: "high", source: "release" }, registered: true }],
  unreadable: [],
  knownModels: [MODEL],
  onAgentsRead: noop,
  showToast: noop,
});

// the selection bar in its card slot: nothing ticked, three ticked, and Apply pressed with neither a model nor an effort chosen
const getBar = (count: number, isChoiceMissing: boolean) =>
  `<div class="card-bar">${getMarkup("AgentBarMC", { count, choice: { model: "", effort: "" }, knownModels: [MODEL], isChoiceMissing, isApplying: false, onChoose: noop, onApply: noop, onClear: noop })}</div>`;
const BAR_STATES = { idle: getBar(0, false), ticked: getBar(3, false), missing: getBar(3, true) } as const;
// the widest one-line content (99 ticked → `Apply to 99 agents`), and the three states again for the narrow form; widths set per test
const NARROW_BARS = { fit: getBar(99, false), idle: getBar(0, false), ticked: getBar(99, false), missing: getBar(99, true) } as const;

// a field's line slot: overridden (Saved value + Reset) and back at the saved value (the empty slot)
const getSavedLine = (overridden: boolean) =>
  getMarkup("LiveValueMC", { value: MODEL, overridden, savedValue: overridden ? MODEL : null, onReset: noop });

const PAGE = `<!doctype html><html><head><style>${PREFLIGHT}</style></head><body style="margin: 0;">
  <div id="models" style="width: 760px; padding: 24px;">${MODELS}</div>
  <div id="agents" style="width: 1100px; padding: 24px;">${AGENTS}</div>
${Object.entries(BAR_STATES).map(([state, bar]) => `  <div id="bar-${state}" style="width: 1100px; padding: 24px;">${bar}</div>`).join("\n")}
${Object.entries(NARROW_BARS).map(([state, bar]) => `  <div id="bar-narrow-${state}">${bar}</div>`).join("\n")}
  <div id="caps" style="width: 560px; padding: 24px;">${CAPS}</div>
  <div id="saved-overridden" style="width: 280px; padding: 24px;">${getSavedLine(true)}</div>
  <div id="saved-empty" style="width: 280px; padding: 24px;">${getSavedLine(false)}</div>
</body></html>`;

let browser: Browser;
let page: Page;
let cdp: CDPSession;
const { readBox, readStyle } = createControlProbe(() => page, () => cdp);

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await page.setContent(PAGE);
  await page.addStyleTag({ path: resolve(STYLES, "tokens.css") });
  await page.addStyleTag({ path: resolve(STYLES, "base.css") });
  await page.addStyleTag({ content: TYPE_SCALE_CSS });
  await page.addStyleTag({ content: getRoleKeyCss() });
  cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
});

after(async () => {
  await browser?.close();
});

// engine floors the half-leading → only a whole-pixel line box keeps any face within 0.5; the line-height check is face-independent
const assertTextOnTargetCentre = async (selector: string) => {
  const box = await readBox(selector);
  assert.equal(box.height, 24);
  const lineHeight = await readStyle(selector, "line-height");
  assert.ok(Number.isInteger(parseFloat(lineHeight)), `line box ${lineHeight} is not a whole pixel`);
  const text = await page.$eval(selector, (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const { top, height } = range.getClientRects()[0];
    return top + height / 2;
  });
  assert.ok(Math.abs(text - (box.top + box.height / 2)) <= 0.5, `text centre ${text} vs box centre ${box.top + box.height / 2}`);
};

describe("the Cost & usage links are 24 targets", () => {
  for (const [name, selector] of [
    ["the agent card's Cost & usage link", "#agents a[href='#cost']"],
    ["the caps card's Recent costs link", "#caps a[href='#cost']"],
  ] as const) {
    test(`${name} is 24 tall with its text on the box's centre line`, () => assertTextOnTargetCentre(selector));
  }
});

describe("a field's inline Reset is a 24 target in a slot that holds its height", () => {
  const RESET = "#saved-overridden button[aria-label='Reset this field to the saved value']";
  const SLOT = (state: "overridden" | "empty") => `#saved-${state} [data-slot='line-slot']`;

  test("Reset is 24 tall with its text on the box's centre line", () => assertTextOnTargetCentre(RESET));

  test("the saved line is as tall overridden as back at the saved value", async () => {
    const overridden = await readBox(SLOT("overridden"));
    const empty = await readBox(SLOT("empty"));
    assert.equal(overridden.height, empty.height, `overridden ${overridden.height} vs empty ${empty.height}`);
  });
});

describe("the selection bar never moves a row as ticks come and go", () => {
  test("idle, three ticked and the missing-choice alert lay the bar out at one 48 height", async () => {
    const heights = await Promise.all(Object.keys(BAR_STATES).map(async (state) => [state, (await readBox(`#bar-${state} .card-bar`)).height] as const));
    assert.deepEqual(Object.fromEntries(heights), { idle: 48, ticked: 48, missing: 48 });
  });

  test("the count cell keeps its width when the missing-choice alert takes its place", async () => {
    const cell = (state: string) => readBox(`#bar-${state} .agent-bar-line > :first-child`);
    const [count, alert] = await Promise.all([cell("ticked"), cell("missing")]);
    assert.equal(alert.width, count.width, `count ${count.width} vs alert ${alert.width}`);
  });
});

// em values → every platform's own face widens alike: first the choices give way, then the count's alert wraps too
const FACES = [
  { name: "this machine's face", css: "" },
  { name: "the text spacing WCAG 1.4.12 lets a reader set", css: "letter-spacing: 0.12em; word-spacing: 0.16em;" },
  { name: "a face half again as wide", css: "letter-spacing: 0.25em;" },
] as const;
// the bar on a 320 screen: 320 - 2 x 16 page - 2 x 16 card - 2 card border
const NARROWEST_BAR_PX = 254;
// a choice gives way down to three control heights while it shares its line with the other one
const CHOICE_FLOOR_PX = 3 * 32;

// the bar's break widths, widest first, read from the shipped @container rules
async function getBreaks(): Promise<number[]> {
  const breaks = await page.evaluate(() =>
    [...document.styleSheets]
      .flatMap((sheet) => [...sheet.cssRules])
      .filter((r) => r instanceof CSSContainerRule && r.containerName === "agent-bar")
      .map((r) => Number(/(\d+(?:\.\d+)?)px/.exec((r as CSSContainerRule).containerQuery)?.[1]))
      .sort((a, b) => b - a));
  assert.equal(breaks.length, 2, `the bar ships two breaks: ${breaks}`);
  return breaks;
}

// every narrow host → a bar of this width, card padding added, its text set in the face
async function setNarrowBars(barPx: number, faceCss: string): Promise<void> {
  await page.evaluate(({ width, css }) => {
    const pad = parseFloat(getComputedStyle(document.querySelector("#bar-narrow-fit .card-bar")!).paddingLeft);
    for (const host of document.querySelectorAll<HTMLElement>("[id^=bar-narrow-]")) {
      host.style.width = `${width + 2 * pad}px`;
      for (const el of host.querySelectorAll<HTMLElement>("span, select, button")) {
        for (const property of ["letter-spacing", "word-spacing"]) el.style.removeProperty(property);
        el.style.cssText += css;
      }
    }
  }, { width: barPx, css: faceCss });
}

async function readBarParts(host: string) {
  return page.evaluate((id) => {
    const root = document.getElementById(id)!;
    const box = root.querySelector(".agent-bar")!.getBoundingClientRect();
    const button = root.querySelector(".btn.primary")!;
    const words = document.createRange();
    words.selectNodeContents(root.querySelector(".agent-bar-line > :first-child > :first-child")!);
    const line = words.getBoundingClientRect();
    const parts = ["#mc-agent-model", "#mc-agent-effort", ".btn.primary", ".agent-bar-line > :last-child", ".agent-bar-line > :first-child"].map((sel) => root.querySelector(sel)!.getBoundingClientRect());
    const [model, effort, apply, clear, count] = parts.map((r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, mid: (r.top + r.bottom) / 2 }));
    return { model, effort, apply, clear, count, countTextMid: (line.top + line.bottom) / 2, isLabelCut: button.scrollWidth > button.clientWidth, right: box.right, left: box.left };
  }, host);
}

type BarParts = Awaited<ReturnType<typeof readBarParts>>;

// every form: line 1 holds the count at the bar's start and Clear at its end; no control is squeezed off its 32 height, past the bar's end or over another part
function assertBarHead(bar: BarParts): void {
  const { model, effort, apply, clear, count } = bar;
  for (const [name, part] of Object.entries({ model, effort, apply, clear })) {
    assert.equal(part.height, 32, `${name} is squeezed off its 32 height: ${JSON.stringify(bar)}`);
    assert.ok(part.right <= bar.right + 0.5, `${name} ends at ${part.right}, inside the bar's ${bar.right}`);
  }
  assert.ok(Math.abs(bar.clear.mid - bar.countTextMid) <= 1, `the count's words and Clear share line 1: ${bar.countTextMid} vs ${bar.clear.mid}`);
  assert.ok(Math.abs(bar.count.left - bar.left) <= 1, `the count starts at the bar's start: ${bar.count.left} vs ${bar.left}`);
  assert.ok(Math.abs(bar.clear.right - bar.right) <= 1, `Clear ends at the bar's end: ${bar.clear.right} vs ${bar.right}`);
  assert.ok(!bar.isLabelCut, `Apply holds its whole label: ${JSON.stringify(bar.apply)}`);
  for (const [a, b] of [[count, model], [count, clear], [model, effort], [effort, apply], [apply, clear]]) {
    assert.ok(a.right <= b.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5, `two parts overlap: ${JSON.stringify(bar)}`);
  }
}

const assertOneLine = (a: BarParts["model"], b: BarParts["model"], what: string) => assert.ok(Math.abs(a.mid - b.mid) <= 1, `${what}: ${a.mid} vs ${b.mid}`);

function assertChoicesAboveFloor({ model, effort }: BarParts): void {
  for (const [name, part] of Object.entries({ model, effort })) assert.ok(part.right - part.left >= CHOICE_FLOOR_PX - 0.5, `${name} is ${part.right - part.left} wide, under its ${CHOICE_FLOOR_PX} floor`);
}

for (const face of FACES) {
  describe(`in ${face.name}, the selection bar is one line, then two arranged lines, then three on a phone, by its own width alone`, () => {
    test("at the first break width the widest ticked bar is one line inside the card", async () => {
      const [first] = await getBreaks();
      await setNarrowBars(first, face.css);
      const bar = await readBarParts("bar-narrow-fit");

      assertBarHead(bar);
      assertChoicesAboveFloor(bar);
      for (const part of [bar.model, bar.effort, bar.apply]) assertOneLine(part, bar.count, "one line");
    });

    for (const [name, breakIndex, offset] of [["one px under the first break", 0, -1], ["at the second break width", 1, 0]] as const) {
      test(`${name}, the count and Clear lead and both choices and Apply share a second line`, async () => {
        await setNarrowBars((await getBreaks())[breakIndex] + offset, face.css);
        const bar = await readBarParts("bar-narrow-ticked");

        assertBarHead(bar);
        assertChoicesAboveFloor(bar);
        assert.ok(bar.model.top >= Math.max(bar.count.bottom, bar.clear.bottom), "the model choice sits under line 1");
        assertOneLine(bar.effort, bar.model, "the effort choice shares the model's line");
        assertOneLine(bar.apply, bar.model, "Apply shares the choices' line");
        assert.ok(Math.abs(bar.model.left - bar.left) <= 1, `line 2 starts at the bar's start: ${bar.model.left} vs ${bar.left}`);
      });
    }

    for (const [name, getBarPx] of [["one px under the second break", async () => (await getBreaks())[1] - 1], ["on the narrowest phone", async () => NARROWEST_BAR_PX]] as const) {
      test(`${name}, the model takes a line and the effort shares the last one with Apply`, async () => {
        await setNarrowBars(await getBarPx(), face.css);
        const bar = await readBarParts("bar-narrow-ticked");

        assertBarHead(bar);
        assert.ok(bar.model.top >= Math.max(bar.count.bottom, bar.clear.bottom), "the model choice sits under line 1");
        assert.ok(Math.abs(bar.model.left - bar.left) <= 1 && Math.abs(bar.model.right - bar.right) <= 1, `the model choice fills line 2: ${bar.model.left}–${bar.model.right}`);
        assert.ok(bar.effort.top >= bar.model.bottom, "the effort choice sits under the model's");
        assertOneLine(bar.apply, bar.effort, "Apply shares the effort's line");
        assert.ok(Math.abs(bar.effort.left - bar.left) <= 1 && Math.abs(bar.apply.right - bar.right) <= 1, `line 3 fills the bar: ${bar.effort.left}–${bar.apply.right}`);
      });
    }

    test("idle, ticked and the missing-choice alert hold one bar height in every form", async () => {
      const [first, second] = await getBreaks();
      for (const [barPx, lines] of [[first, 1], [first - 1, 2], [second - 1, 3], [NARROWEST_BAR_PX, 3]]) {
        await setNarrowBars(barPx, face.css);
        const heights = await Promise.all(["idle", "ticked", "missing"].map(async (state) => (await readBox(`#bar-narrow-${state} .card-bar`)).height));

        assert.deepEqual(heights, Array(3).fill(8 + lines * 32 + (lines - 1) * 8 + 8), `a ${barPx} bar, idle / ticked / missing: ${heights}`);
      }
    });
  });
}
