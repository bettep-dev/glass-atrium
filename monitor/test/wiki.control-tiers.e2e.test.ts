// Wiki folds on the DESIGN.md §7.15 disclosure tier, measured in a real browser on the shipped tokens.css, base.css and the screen's
// own style block, rendered from the shipped components: each fold's summary is a 32 row — chevron, heading and count on one centre
// line, the count at the row's far end — that keeps one box open, closed and in every pointer/keyboard state (§7.16).
// The Runs table holds its columns in place whether its runs are healthy or not; a fold's empty line sits on its card column.
// Runner: npx tsx --test test/wiki.control-tiers.e2e.test.ts — needs an installed chromium; no network, no app server.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { Browser, CDPSession, Page } from "playwright";
import { chromium } from "playwright";

import { createReactStub, collectText, findNodes, getHtml, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";
import { type Box, createControlProbe, QUARTER_TURN, isSameBox } from "./lib/control-probe.js";
import { getRoleKeyCss } from "./lib/role-keys.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = resolve(HERE, "..", "public", "styles");

type Component = (props: unknown) => unknown;
const ui = await loadScreenModule(resolve(HERE, "../public/src/ui.jsx"));
const uiAtoms = ui.UI as Record<string, unknown>;
// React hands a lone child over as itself, the stub always as an array → the Table's row function only runs unwrapped
const Table = (props: Record<string, unknown>) => {
  const { children } = props;
  return (uiAtoms.Table as Component)(Array.isArray(children) && children.length === 1 ? { ...props, children: children[0] } : props);
};
const wikiScreen = await loadScreenModule(resolve(HERE, "../public/src/screens/wiki.jsx"), { UI: { ...uiAtoms, Table }, React: createReactStub() });
const getMarkup = (component: string, props: Record<string, unknown>): string =>
  getHtml(renderScreen((wikiScreen[component] as Component)(props)) as RenderedNode);
// the screen's style block carries the .fs-* type scale too (TypeScaleStyle renders inside it)
const SCREEN_CSS = findNodes(renderScreen((wikiScreen.ScreenWiki as Component)({})), (n) => n.type === "style")
  .map((n) => collectText(n))
  .join("\n");

// The app takes Tailwind preflight and utilities from its built stylesheet (styles/tailwind.css); these are the rules the measured geometry depends on, at their shipped values.
// Spacing comes from the role-key utilities, emitted by the shared shim from the shipped config.
const PREFLIGHT = `*, ::before, ::after { box-sizing: border-box; border: 0 solid; }
  html { line-height: 1.5; font-family: ui-sans-serif, system-ui, sans-serif; }
  h2 { font-size: inherit; font-weight: inherit; margin: 0; } p, pre { margin: 0; } ul { list-style: none; margin: 0; padding: 0; }
  svg { display: block; vertical-align: middle; }
  button { font: inherit; line-height: inherit; color: inherit; margin: 0; padding: 0; background-color: transparent; }
  summary { display: list-item; }
  .flex { display: flex; } .flex-col { flex-direction: column; } .flex-wrap { flex-wrap: wrap; } .items-center { align-items: center; }
  .ml-auto { margin-left: auto; } .min-w-0 { min-width: 0; }
  .inline-block { display: inline-block; } .font-medium { font-weight: 500; } .leading-tight { line-height: 1.25; }
  .rounded-md { border-radius: 0.375rem; } .border { border-width: 1px; } .table-fixed { table-layout: fixed; }`;

const noop = () => undefined;
const LOADING = { status: "loading", data: null, error: null, busy: true };
const READY_BACKLOG = {
  status: "ready",
  error: null,
  data: { backlog: { run_date: "2026-10-28", dedup_proposals: { proposals: [{ cluster_hash: "c1", notes: ["a", "b"] }] } } },
};
const RUN_TABLE = getMarkup("WikiRunTableSection", { reportState: LOADING, days: 30, onChangeDays: noop, onRetry: noop });
const MAINTENANCE = getMarkup("WikiMaintenanceSection", { backlogState: READY_BACKLOG, cyclesState: LOADING, onRetry: noop });
const MAINTENANCE_EMPTY = getMarkup("WikiMaintenanceSection", {
  backlogState: { status: "ready", error: null, data: { backlog: { run_date: "2026-10-28", dedup_proposals: { proposals: [] } } } },
  cyclesState: LOADING,
  onRetry: noop,
});
const runOf = (run_date: string, status: string) => ({ run_date, status, deadlinks_count: 1016, dedup_count: 12, started_at: `${run_date}T19:30:00Z` });
// rest: every run healthy · alarm: the widest status words a run can show after its date
const RUN_WINDOWS = {
  rest: [runOf("2026-11-24", "ok"), runOf("2026-11-23", "ok")],
  alarm: [runOf("2026-11-24", "quota_exceeded"), runOf("2026-11-23", "fail"), runOf("2026-11-22", "partial")],
};

// the fold widths the audit measured: the 1440 content column (1170) and the 820 one
const FOLD_WIDTHS = [1170, 740] as const;
const PAGE = `<!doctype html><html><head><style>${PREFLIGHT}</style></head><body style="margin: 0;">
  ${FOLD_WIDTHS.map((w) => `<div id="runs-${w}" style="width: ${w}px; padding: 24px;">${RUN_TABLE}</div>`).join("")}
  <div id="merge" style="width: ${FOLD_WIDTHS[0]}px; padding: 24px;">${MAINTENANCE}</div>
  <div id="merge-empty" style="width: ${FOLD_WIDTHS[0]}px; padding: 24px;">${MAINTENANCE_EMPTY}</div>
  ${Object.entries(RUN_WINDOWS).map(([name, reports]) => `<div id="run-table-${name}" style="width: ${FOLD_WIDTHS[0]}px;">${getMarkup("WikiReportsTable", { reports })}</div>`).join("")}
</body></html>`;

const FOLDS = [...FOLD_WIDTHS.map((w) => ({ name: `Runs at ${w}`, id: `runs-${w}` })), { name: "Merge proposals", id: "merge" }];
const SUMMARY = (id: string) => `#${id} details > summary`;

let browser: Browser;
let page: Page;
let cdp: CDPSession;
const { readBox, readStyle, assertBoxHeldAcrossStates } = createControlProbe(() => page, () => cdp);

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await page.setContent(PAGE);
  await page.addStyleTag({ path: resolve(STYLES, "tokens.css") });
  await page.addStyleTag({ path: resolve(STYLES, "base.css") });
  await page.addStyleTag({ content: getRoleKeyCss() });
  await page.addStyleTag({ content: SCREEN_CSS });
  cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
});

after(async () => {
  await browser?.close();
});

async function setOpen(id: string, isOpen: boolean): Promise<void> {
  await page.$eval(`#${id} details`, (el, value) => { (el as HTMLDetailsElement).open = value; }, isOpen);
}

const centreOf = (box: Box) => box.top + box.height / 2;

for (const fold of FOLDS) {
  describe(`the ${fold.name} fold opens from a 32 disclosure row`, () => {
    const summary = SUMMARY(fold.id);

    test("its summary is 32 tall, with no UA marker", async () => {
      assert.equal((await readBox(summary)).height, 32);
      assert.notEqual(await readStyle(summary, "display"), "list-item", "no UA marker");
    });

    test("chevron, heading and count share one centre line, the count at the row's far end", async () => {
      const row = await readBox(summary);
      const items = await Promise.all([".disclosure-chevron", "h2", "h2 + span"].map((s) => readBox(`${summary} > ${s}`)));
      for (const item of items) assert.ok(Math.abs(centreOf(item) - centreOf(row)) < 0.5, `item centre ${centreOf(item)} vs row ${centreOf(row)}`);
      // the fold's inner edge, not the summary's own: a shrink-wrapped summary would end its count at its own edge
      const foldEnd = await page.$eval(`#${fold.id} details`, (el) => el.getBoundingClientRect().left + el.clientLeft + el.clientWidth);
      const inlineEnd = foldEnd - parseFloat(await readStyle(summary, "padding-right"));
      assert.ok(Math.abs(items[2].right - inlineEnd) < 0.5, `count ends ${items[2].right} vs fold content end ${inlineEnd}`);
    });

    test("the shared chevron turns a quarter once open, and the row keeps its box", async () => {
      const chevron = `${summary} > .disclosure-chevron`;
      // a warn-toned fold renders open (Merge proposals here) → read the closed state first, then restore the rendered one
      const wasOpen = await page.$eval(`#${fold.id} details`, (el) => (el as HTMLDetailsElement).open);
      try {
        await setOpen(fold.id, false);
        const closed = await readBox(summary);
        assert.equal(await readStyle(chevron, "transform"), "none");
        await setOpen(fold.id, true);
        const open = await readBox(summary);
        assert.ok(isSameBox(open, closed), `open ${open.width}x${open.height} vs closed ${closed.width}x${closed.height}`);
        assert.match(await readStyle(chevron, "transform"), QUARTER_TURN);
      } finally {
        await setOpen(fold.id, wasOpen);
      }
    });

    test("hover, focus-visible and active keep its box", () => assertBoxHeldAcrossStates(summary));
  });
}

describe("the Runs table holds its columns whether its runs are healthy or not", () => {
  const readColumnLefts = (id: string) =>
    page.$$eval(`#${id} thead th`, (heads) => heads.map((th) => th.getBoundingClientRect().left));

  test("every column starts at the same x in rest and alarm", async () => {
    const [rest, alarm] = await Promise.all([readColumnLefts("run-table-rest"), readColumnLefts("run-table-alarm")]);
    assert.equal(rest.length, 4, "four columns");
    assert.deepEqual(alarm, rest);
  });

  test("no cell's content overflows its column", async () => {
    const cells = await page.$$eval("[id^=run-table-] th, [id^=run-table-] td", (nodes) =>
      nodes.map((cell) => ({ text: cell.textContent, isOverflowing: cell.scrollWidth > cell.clientWidth })));
    const expected = Object.values(RUN_WINDOWS).reduce((sum, runs) => sum + (runs.length + 1) * 4, 0);
    assert.equal(cells.length, expected, "every head and run cell rendered");
    assert.deepEqual(cells.filter((cell) => cell.isOverflowing).map((cell) => cell.text), []);
  });
});

test("an empty Merge proposals fold starts its empty line on the fold's card column", async () => {
  await setOpen("merge-empty", true);
  const column = await page.$eval(SUMMARY("merge-empty"), (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft));
  const textLeft = await page.$eval("#merge-empty .placeholder", (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().left;
  });
  assert.ok(Math.abs(textLeft - column) <= 1, `empty line x ${textLeft} vs card column ${column}`);
});
