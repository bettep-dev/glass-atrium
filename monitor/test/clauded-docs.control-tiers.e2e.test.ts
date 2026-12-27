// Documents controls on their DESIGN.md §7.15 tiers, measured in a real browser on the shipped tokens.css, base.css and the screen's
// own style block, rendered from the shipped components: the list toolbar row and its search field, the lineage and stage pills,
// the open-summary link and the version-history fold — each keeps one box in every state (§7.16) — and an empty list's title line.
// Runner: npx tsx --test test/clauded-docs.control-tiers.e2e.test.ts — needs an installed chromium; no network, no app server.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { Browser, CDPSession, Page } from "playwright";
import { chromium } from "playwright";

import { createReactStub, collectText, findNodes, getHtml, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";
import { type Box, createControlProbe } from "./lib/control-probe.js";
import { getRoleKeyCss } from "./lib/role-keys.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = resolve(HERE, "..", "public", "styles");

type Component = (props: unknown) => unknown;
const ui = await loadScreenModule(resolve(HERE, "../public/src/ui.jsx"));
const docsScreen = await loadScreenModule(resolve(HERE, "../public/src/screens/clauded-docs.jsx"), {
  UI: ui.UI,
  React: createReactStub(),
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
});
const getMarkup = (component: string, props: Record<string, unknown>): string =>
  getHtml(renderScreen((docsScreen[component] as Component)(props)) as RenderedNode);
const SCREEN_CSS = findNodes(renderScreen((docsScreen.ScreenClaudedDocs as Component)({})), (n) => n.type === "style")
  .map((n) => collectText(n))
  .join("\n");

// The app takes Tailwind preflight and utilities from its built stylesheet (styles/tailwind.css) and .fs-meta from ui.jsx; these are the rules the measured
// geometry depends on, at their shipped values — the checkbox lays out on the utilities; role keys come from the shim.
const PREFLIGHT = `*, ::before, ::after { box-sizing: border-box; border: 0 solid; }
  html { line-height: 1.5; font-family: ui-sans-serif, system-ui, sans-serif; }
  svg { display: block; vertical-align: middle; }
  table { border-collapse: collapse; }
  button, input, select { font: inherit; line-height: inherit; color: inherit; margin: 0; padding: 0; background-color: transparent; }
  summary { display: list-item; }
  .flex { display: flex; } .flex-wrap { flex-wrap: wrap; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
  .items-center { align-items: center; } .justify-center { justify-content: center; } .gap-1 { gap: 0.25rem; } .gap-2 { gap: 0.5rem; }
  .gap-x-6 { column-gap: 1.5rem; } .gap-y-2 { row-gap: 0.5rem; } .relative { position: relative; } .absolute { position: absolute; }
  .mx-auto { margin-left: auto; margin-right: auto; } .ml-auto { margin-left: auto; } .min-w-0 { min-width: 0; } .overflow-x-auto { overflow-x: auto; }
  .px-4 { padding-left: 1rem; padding-right: 1rem; } .py-2 { padding-top: 0.5rem; padding-bottom: 0.5rem; } .pointer-events-none { pointer-events: none; }
  .font-mono { font-family: ui-monospace, SFMono-Regular, monospace; } .uppercase { text-transform: uppercase; } .tracking-wider { letter-spacing: 0.05em; }
  .fs-meta { font-size: var(--fs-meta); line-height: 1.4; }
  .inline-flex { display: inline-flex; } .inline-grid { display: inline-grid; } .flex-none { flex: none; }
  .font-sans { font-family: "Pretendard Variable", Pretendard, ui-sans-serif, system-ui; }
  .flex-auto { flex: 1 1 auto; } .basis-full { flex-basis: 100%; } .justify-end { justify-content: flex-end; }
  .whitespace-nowrap { white-space: nowrap; } .invisible { visibility: hidden; } .text-dim { color: rgb(var(--dim) / 1); }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border-width: 0; }
  ${getRoleKeyCss()}`;

const DAY_MS = 86_400_000;
const getDaysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const noop = () => undefined;
const docRow = (id: number, extra: Record<string, unknown> = {}) => ({
  id, title: `Plan ${id}`, doc_status: "implementing", format: "md", audience: "exposed",
  author: "glass-atrium-intel-planner", created_at: getDaysAgo(2), member_count: 1, folder_id: null, ...extra,
});
// the owner's case: the Open filter pressed with group counts, a revision row, and one row tagged apart → the "unless tagged" meta
const LIST_CARD_PROPS = {
  state: { status: "ready", data: {} },
  rows: [docRow(39825, { supersedes_id: 39801, created_at: getDaysAgo(37) }), docRow(39826, { doc_status: "doc_review" }), docRow(39827, { format: "html" })],
  isSearchMode: false, selectedId: null, pendingDelete: null, hiddenCount: 0, total: 17, docTotal: 25,
  groupCounts: { open: 17, done: 26, total: 43 }, visibleCount: 3, canLoadMore: false, loadMoreRemaining: 0, isLoadingMore: false,
  onLoadMore: noop, selectedIds: new Set(), onToggleSelection: noop, onSelectAll: noop, onClearSelection: noop,
  expandedFolderIds: new Set(), onToggleExpand: noop, onGroupCreate: noop, onUngroup: noop, onExportZip: noop, onReorder: noop,
  onPickStage: noop, togglingIds: new Set(), optimisticStatusOverrides: new Map(), onSelect: noop, onRetry: noop,
  inlineFilterProps: { keyword: "", docStatusFilter: "open", audienceFilter: "all", onKeywordChange: noop, onDocStatusChange: noop, onAudienceChange: noop },
};
const LIST_CARD = getMarkup("DocListCardCD", LIST_CARD_PROPS);
const VERSION_HISTORY = getMarkup("PredecessorPanelCD", { predecessorId: 39801, onNavigate: noop });
// two states of one title in a card, as the list draws them: Show All names no filter, a picked audience names itself behind an ⓘ
const EMPTY_STATES = ["all", "agent-only"].map((audienceFilter) => getMarkup("DocEmptyStateCD", {
  isSearchMode: false, groupCounts: LIST_CARD_PROPS.groupCounts,
  inlineFilterProps: { ...LIST_CARD_PROPS.inlineFilterProps, docStatusFilter: "", audienceFilter },
})).join("");

// reference atoms the Documents controls must match
const REFERENCES = `<input id="ref-field" class="field" value="x" /><button id="ref-btn-sm" type="button" class="btn ghost sm">Ref</button>`;
const PAGE = `<!doctype html><html><head><style>${PREFLIGHT}</style></head><body style="margin: 0;">
  <div id="refs" style="padding: 24px; display: flex; gap: 8px;">${REFERENCES}</div>
  <div id="frame" style="padding: 24px;">${LIST_CARD}</div>
  <div style="width: 300px; padding: 24px;">${VERSION_HISTORY}</div>
  <div id="empties" class="card">${EMPTY_STATES}</div>
</body></html>`;

// the toolbar is the list card's first row, whatever class it carries
const TOOLBAR = "#docs-list .card-bar > .control-row";
// card widths: the rail layout, then the 1024–1280 band the audit wrapped in, then the 820 viewport's card and below
const CARD_WIDTHS = [1300, 1100, 960, 760, 640, 520] as const;

let browser: Browser;
let page: Page;
let cdp: CDPSession;
const { readBox, readStyle, assertBoxHeldAcrossStates, assertFoldOnOneBox } = createControlProbe(() => page, () => cdp);

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await page.setContent(PAGE);
  await page.addStyleTag({ path: resolve(STYLES, "tokens.css") });
  await page.addStyleTag({ path: resolve(STYLES, "base.css") });
  await page.addStyleTag({ content: SCREEN_CSS });
  cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
});

after(async () => {
  await browser?.close();
});

const setCardWidth = (width: number) => page.$eval("#frame", (el, w) => { (el as HTMLElement).style.width = `${w + 48}px`; }, width);

const centreOf = (box: Box) => (box.top + box.bottom) / 2;

describe("the Documents list toolbar is one control row", () => {
  test("at a width that holds the controls on one line, they and the count centre on the row's first 48 band, the count ending the row", async () => {
    await setCardWidth(1300);
    const row = await readBox(TOOLBAR);
    const { controlCentres, meta, contentRight } = await page.$eval(TOOLBAR, (el) => ({
      controlCentres: [...el.querySelector(".filter-bar")!.children].map((child) => { const r = child.getBoundingClientRect(); return (r.top + r.bottom) / 2; }),
      meta: el.querySelector(".doc-list-meta")!.getBoundingClientRect().toJSON() as DOMRect,
      contentRight: el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight),
    }));
    const bandCentre = row.top + 48 / 2;
    assert.ok(controlCentres.length >= 4, `${controlCentres.length} bar items`);
    for (const [index, centre] of [...controlCentres, centreOf(meta as Box)].entries()) assert.ok(Math.abs(centre - bandCentre) <= 0.5, `item ${index} centre ${centre} vs band centre ${bandCentre}`);
    assert.ok(Math.abs(meta.right - contentRight) <= 0.5, `the count ends at ${meta.right}, the row content at ${contentRight}`);
  });

  // the value slot reserves its widest option → the chosen value starts at the slot's start, one label gap after the axis
  test("each filter trigger sets its value one label gap after its axis, in a slot as wide as its widest option", async () => {
    await setCardWidth(1300);
    const readings = await page.$$eval(`${TOOLBAR} .filter-trigger`, (triggers) => triggers.map((trigger) => {
      const slot = trigger.querySelector(".doc-trigger-value")!;
      const shown = [...slot.children].find((child) => !child.classList.contains("is-idle"))!;
      const text = document.createRange();
      text.selectNodeContents(shown);
      return {
        gap: text.getBoundingClientRect().left - trigger.querySelector(".filter-trigger-axis")!.getBoundingClientRect().right,
        slotWidth: slot.getBoundingClientRect().width,
        widestOption: Math.max(...[...slot.children].map((child) => { const range = document.createRange(); range.selectNodeContents(child); return range.getBoundingClientRect().width; })),
      };
    }));
    const labelGap = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gap-label-inline")));
    assert.equal(readings.length, 2, "Show and Audience");
    for (const [index, reading] of readings.entries()) {
      assert.ok(Math.abs(reading.gap - labelGap) <= 0.5, `trigger ${index}: value starts ${reading.gap}px after its axis, against the ${labelGap} label gap`);
      assert.ok(Math.abs(reading.slotWidth - reading.widestOption) <= 0.5, `trigger ${index}: slot ${reading.slotWidth} vs widest option ${reading.widestOption}`);
    }
  });

  for (const width of CARD_WIDTHS) {
    test(`at a ${width} card every control in the row is one 32 control height`, async () => {
      await setCardWidth(width);
      const heights = await page.$$eval(`${TOOLBAR} :is(input, button)`, (els) => els.map((el) => el.getBoundingClientRect().height));
      // search · Show · Audience · reset (its slot is kept at defaults)
      assert.equal(heights.length, 4, `${heights.length} controls`);
      for (const height of heights) assert.equal(height, 32, `control heights ${heights.join(", ")}`);
    });
  }
});

describe("the count meta wraps as one right-aligned unit", () => {
  for (const width of CARD_WIDTHS) {
    test(`at a ${width} card`, async () => {
      await setCardWidth(width);
      // runs in the page → no named helper: tsx's keepNames wraps one in a __name call the page does not define
      const reading = await page.$eval(TOOLBAR, (row) => ({
        count: row.querySelector("[aria-live]")?.getBoundingClientRect().toJSON() as DOMRect | undefined,
        shared: row.querySelector(".doc-list-shared")?.getBoundingClientRect().toJSON() as DOMRect | undefined,
        contentRight: row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight),
      }));
      const { count, shared } = reading;
      assert.ok(count && shared, "the count and the shared tags show");
      assert.ok(Math.abs(centreOf(count as Box) - centreOf(shared as Box)) <= 1, `count line ${centreOf(count as Box)} vs shared tags ${centreOf(shared as Box)}`);
      assert.ok(Math.abs((shared as Box).right - reading.contentRight) <= 1, `meta ends at ${(shared as Box).right}, row content at ${reading.contentRight}`);
    });
  }

  test("the count and the shared tags on one line sit one list gap apart", async () => {
    await setCardWidth(1300);
    const { countRight, sharedLeft, listGap } = await page.$eval(TOOLBAR, (row) => ({
      countRight: row.querySelector("[aria-live]")!.getBoundingClientRect().right,
      sharedLeft: row.querySelector(".doc-list-shared")!.getBoundingClientRect().left,
      listGap: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gap-list")),
    }));
    assert.equal(listGap, 8);
    assert.ok(Math.abs(sharedLeft - countRight - listGap) <= 0.5, `count ends at ${countRight}, shared tags start at ${sharedLeft}`);
  });

  test("the counter is one unbroken span that carries its value in a title", async () => {
    await setCardWidth(520);
    const counter = `${TOOLBAR} [aria-live]`;
    assert.equal(await readStyle(counter, "white-space"), "nowrap");
    const { text, title } = await page.$eval(counter, (el) => ({ text: el.textContent, title: el.getAttribute("title") }));
    assert.equal(title, text);
  });
});

// one card per filter state, all at one width → every state is compared box for box with the first; the corpus counts the
// Show menu carries stay the same in every state (the server never narrows them by the filter), so only the state itself differs
const FILTERS = LIST_CARD_PROPS.inlineFilterProps;
const CORPUS_COUNTS = { open: 23, done: 1094, total: 1117 };
const FILTER_STATES = [
  { name: "Open with a short count", props: { total: 23, docTotal: 23, inlineFilterProps: FILTERS } },
  { name: "Done with a long count", props: { total: 1094, docTotal: 1203, hiddenCount: 12, inlineFilterProps: { ...FILTERS, docStatusFilter: "done" } } },
  { name: "All with a long count", props: { total: 1117, docTotal: 1240, hiddenCount: 12, inlineFilterProps: { ...FILTERS, docStatusFilter: "" } } },
  { name: "Agent-only audience", props: { total: 23, docTotal: 23, inlineFilterProps: { ...FILTERS, audienceFilter: "agent-only" } } },
  // the screen keeps the last corpus counts while a search response, which carries none, is shown
  { name: "Searching", props: { isSearchMode: true, total: 3, docTotal: null, inlineFilterProps: { ...FILTERS, keyword: "plan" } } },
] as const;
// the 1440 and 1180 viewports' cards, where the audit saw the count change lines, then the band above
const STATE_WIDTHS = [1170, 1074, ...CARD_WIDTHS] as const;

describe("no Show, Audience or search state moves the Documents search, a trigger or the reset slot", () => {
  let statePage: Page;

  before(async () => {
    statePage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const cards = FILTER_STATES.map((state, index) =>
      `<div data-state="${index}">${getMarkup("DocListCardCD", { ...LIST_CARD_PROPS, groupCounts: CORPUS_COUNTS, ...state.props })}</div>`);
    await statePage.setContent(`<!doctype html><html><head><style>${PREFLIGHT}</style></head><body style="margin: 0;">${cards.join("")}</body></html>`);
    await statePage.addStyleTag({ path: resolve(STYLES, "tokens.css") });
    await statePage.addStyleTag({ path: resolve(STYLES, "base.css") });
    await statePage.addStyleTag({ content: SCREEN_CSS });
  });

  after(async () => {
    await statePage?.close();
  });

  test("the search note paints only while searching, in a slot list mode keeps", async () => {
    const searchingIndex = FILTER_STATES.findIndex((state) => state.name === "Searching");
    const notes = await statePage.$$eval("[data-state]", (frames) => frames.map((frame) => {
      const note = frame.querySelector(".doc-show-note")!;
      return { visibility: getComputedStyle(note).visibility, width: note.getBoundingClientRect().width };
    }));
    for (const [index, { visibility, width }] of notes.entries()) {
      assert.equal(visibility, index === searchingIndex ? "visible" : "hidden", FILTER_STATES[index].name);
      assert.ok(Math.abs(width - notes[searchingIndex].width) <= 0.5, `${FILTER_STATES[index].name}: note slot ${width} vs ${notes[searchingIndex].width} while searching`);
    }
  });

  for (const width of STATE_WIDTHS) {
    test(`at a ${width} card every state matches ${FILTER_STATES[0].name}`, async () => {
      await statePage.$$eval("[data-state]", (frames, w) => { for (const frame of frames) (frame as HTMLElement).style.width = `${w}px`; }, width);
      // runs in the page → no named helper (tsx keepNames); positions are read from each card's own corner
      const readings = await statePage.$$eval("[data-state]", (frames, toolbar) => frames.map((frame) => {
        const origin = frame.getBoundingClientRect();
        const row = frame.querySelector(toolbar)!;
        const named = [
          ["search", row.querySelector(".bar-search")!],
          ...[...row.querySelectorAll(".filter-trigger")].map((el) => [`trigger ${el.querySelector(".filter-trigger-axis")!.textContent}`, el]),
          ["reset", row.querySelector(".filter-bar-reset")!],
        ] as Array<[string, Element]>;
        return {
          items: named.map(([name, el]) => {
            const r = el.getBoundingClientRect();
            return { name, x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height };
          }),
        };
      }), TOOLBAR);
      const [reference, ...others] = readings;
      for (const [index, reading] of others.entries()) {
        const state = FILTER_STATES[index + 1].name;
        assert.deepEqual(reading.items.map((item) => item.name), reference.items.map((item) => item.name), `${state}: the same controls`);
        for (const [i, item] of reading.items.entries()) {
          for (const key of ["x", "y", "width", "height"] as const) {
            const expected = reference.items[i][key];
            assert.ok(Math.abs(item[key] - expected) <= 0.5, `${state}: ${item.name} ${key} ${item[key]} vs ${expected}`);
          }
        }
      }
    });
  }
});

describe("a menu trigger points its chevron down, in the box the fold chevron reserves", () => {
  test("every filter trigger draws the down glyph, never the fold's turning chevron", () => {
    const tree = renderScreen((docsScreen.DocListCardCD as Component)(LIST_CARD_PROPS)) as RenderedNode;
    const triggers = findNodes(tree, (n) => n.type === "FilterTrigger");
    assert.ok(triggers.length >= 2, `${triggers.length} triggers`);
    for (const trigger of triggers) {
      const axis = String(trigger.props.axis);
      assert.deepEqual(findNodes(trigger, (n) => n.type === "Icon").map((n) => n.props.name), ["chevD"], axis);
      assert.equal(findNodes(trigger, (n) => /\bdisclosure-chevron\b/.test(String(n.props.className ?? ""))).length, 0, axis);
    }
  });

  test("the trigger's chevron keeps the fold chevron's width and height", async () => {
    await setCardWidth(1300);
    const fold = await readBox("details.doc-version-history > summary .disclosure-chevron");
    const chevrons = await page.$$eval(`${TOOLBAR} .filter-trigger > svg`, (els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect));
    assert.ok(chevrons.length >= 2, `${chevrons.length} trigger chevrons`);
    for (const chevron of chevrons) assert.deepEqual([chevron.width, chevron.height], [fold.width, fold.height]);
  });
});

describe("the ledger's row controls keep their tier boxes", () => {
  const LINEAGE = "#docs-list button.doc-lineage";

  test("the lineage link is a 24 inline target and its row stays 40 like a row without one", async () => {
    await setCardWidth(1300);
    assert.equal((await readBox(LINEAGE)).height, 24);
    const heights = await page.$$eval("#docs-list tr.doc-row", (rows) => rows.map((tr) => tr.getBoundingClientRect().height));
    for (const height of heights) assert.ok(Math.abs(height - 40) < 0.5, `ledger rows ${heights.join(", ")}`);
  });

  test("hover, focus-visible and active keep the lineage link's box", () => assertBoxHeldAcrossStates(LINEAGE));

  test("the clamped stage label keeps its face's descenders inside its box", async () => {
    const labels = await page.$$eval("#docs-list .doc-ledger .doc-stage-label", (els) => els.map((el) => ({ scroll: el.scrollHeight, client: el.clientHeight })));
    assert.ok(labels.length > 0);
    for (const { scroll, client } of labels) assert.ok(scroll <= client, `label content ${scroll} in a ${client} box`);
  });
});

describe("an empty list's title line is as tall with an ⓘ as without one", () => {
  after(() => page.setViewportSize({ width: 1440, height: 900 }));

  for (const width of [1440, 360]) {
    test(`at ${width}px`, async () => {
      await page.setViewportSize({ width, height: 900 });
      const titles = await page.$$eval("#empties .placeholder-title", (els) =>
        els.map((el) => ({ text: el.textContent, infoCount: el.querySelectorAll("button").length, height: el.getBoundingClientRect().height })));
      assert.deepEqual(titles.map(({ text, infoCount }) => [text, infoCount]), [["No results", 0], ["No results", 1]]);
      assert.equal(titles[1].height, titles[0].height);
    });
  }
});

describe("the version-history fold opens on the disclosure atom", () => {
  const SUMMARY = "details.doc-version-history > summary";

  test("its summary is a 32 disclosure with the chevron as the one open-state cue, turned 90 once open", () => assertFoldOnOneBox("details.doc-version-history", SUMMARY));

  test("hover, focus-visible and active keep its box", () => assertBoxHeldAcrossStates(SUMMARY));
});
