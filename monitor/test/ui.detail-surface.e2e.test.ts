// DetailSurface read in a real browser: the overlay head is the 48 card-head with its title on the close button, its text keeps one type,
// the focus trap's selector, matched by the browser, enters at controls that can take focus, and a mouse press closes it only from the page beside it.
// Runner: npx tsx --test test/ui.detail-surface.e2e.test.ts — needs an installed chromium; no network, no app server.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import { createReactStub, getHtml, loadScreenModule, renderScreen, transformClientScript, type RenderedNode } from "./lib/render-screen.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = resolve(HERE, "..", "public", "styles");
const VENDOR = resolve(HERE, "..", "public", "assets", "vendor", "npm");

const ui = await loadScreenModule(resolve(HERE, "../public/src/ui.jsx"));
const React = ui.React as { createElement: (type: unknown, props: unknown, ...children: unknown[]) => unknown; Fragment: unknown };
const h = React.createElement;

// the Tailwind preflight rules the measured boxes depend on
const PREFLIGHT = `*, ::before, ::after { box-sizing: border-box; border: 0 solid; }
  html { line-height: 1.5; }
  svg { display: block; vertical-align: middle; }
  button { font: inherit; line-height: inherit; color: inherit; margin: 0; padding: 0; }`;

const render = (type: unknown, props: Record<string, unknown>, ...children: unknown[]): string =>
  getHtml(renderScreen(h(type, props, ...children)) as RenderedNode);

const pageOf = (body: string): string =>
  `<!doctype html><html><head><style>${PREFLIGHT}</style></head><body style="margin: 0; padding: 24px;">${body}</body></html>`;

const VIEWPORT = { width: 1024, height: 700 };

let browser: Browser;

before(async () => {
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
});

async function openPage(body: string): Promise<Page> {
  const page = await browser.newPage({ viewport: VIEWPORT });
  await page.setContent(pageOf(body));
  await page.addStyleTag({ path: resolve(STYLES, "tokens.css") });
  await page.addStyleTag({ path: resolve(STYLES, "base.css") });
  return page;
}

// one drawer per head shape; each overlay is fixed over the viewport, so each head is read by its own wrapper
const HEADS = [
  { name: "a one-line title", id: "one-line", props: { title: "Session cost" } },
  { name: "a title with a sub-line", id: "with-sub", props: { title: "dev-react", sub: "Agent · last 30 days" } },
  { name: "a title that wraps", id: "wrapped",
    props: { title: "Review of the monitor control sizing plan, every route and every drawer, measured at both widths on every screen" } },
] as const;
const HEAD_PAGE = HEADS.map((head) =>
  `<div data-head="${head.id}">${render(ui.DetailSurface, { open: true, onClose: () => undefined, ...head.props }, "body")}</div>`).join("\n");

interface HeadReading { head: number; close: number; lines: Array<{ top: number; bottom: number }>; fontSize: number }

describe("the overlay head", () => {
  let page: Page;

  before(async () => {
    page = await openPage(HEAD_PAGE);
  });

  const readHead = (id: string): Promise<HeadReading> => page.$eval(`[data-head="${id}"]`, (wrap) => {
    const title = wrap.querySelector(".detail-title")!;
    const range = document.createRange();
    range.selectNodeContents(title);
    const close = wrap.querySelector(".detail-head > button")!.getBoundingClientRect();
    return {
      head: wrap.querySelector(".detail-head")!.getBoundingClientRect().height,
      close: (close.top + close.bottom) / 2,
      lines: [...range.getClientRects()].map((line) => ({ top: line.top, bottom: line.bottom })),
      fontSize: parseFloat(getComputedStyle(title).fontSize),
    };
  });

  test("a one-line head is the 48 card-head, its rule included", async () => {
    assert.equal((await readHead("one-line")).head, 48);
  });

  for (const head of HEADS) {
    test(`${head.name}: the title's first line centres on the close button within 1px`, async () => {
      const { close, lines } = await readHead(head.id);
      const first = (lines[0].top + lines[0].bottom) / 2;
      assert.ok(Math.abs(first - close) <= 1, `${head.id} title first-line centre ${first} vs close centre ${close}`);
    });
  }

  test("a wrapped title keeps its normal leading", async () => {
    const { lines, fontSize } = await readHead("wrapped");
    assert.ok(lines.length >= 2, "the fixture title wraps");
    const pitch = lines[1].top - lines[0].top;
    assert.ok(Math.abs(pitch - fontSize * 1.5) < 0.5, `line pitch ${pitch} at ${fontSize}px`);
  });
});

describe("a drawer's text is the body step in ink and wraps as prose, whatever line its ⓘ sits in", async () => {
  // the ⓘ's open flag is the only boolean state under these hosts → the stub seats it open
  const openUi = await loadScreenModule(resolve(HERE, "../public/src/ui.jsx"), {
    React: { ...createReactStub(), useState: (initial: unknown) => [initial === false ? true : initial, () => undefined] },
  });
  const learning = await loadScreenModule(resolve(HERE, "../public/src/screens/improvement.jsx"), {
    UI: openUi.UI,
    React: createReactStub(),
  }, [resolve(HERE, "../public/src/screens/improvement-shared.jsx")]);
  const NOTE = "  Runs   past the cap.  ";
  const HOSTS = [
    { name: "a card head", id: "card-head", component: openUi.CardHead, props: { title: "Runs", info: NOTE } },
    { name: "an empty state's title", id: "empty-state", component: openUi.EmptyState, props: { message: "No runs yet", hint: NOTE } },
    { name: "a stat label", id: "stat-label", component: openUi.StatRow,
      props: { stats: [{ key: "cap", label: h(openUi.CardInfo, { label: "Over tool-use cap" }, NOTE), value: "3" }] } },
    { name: "a lane head held on one line", id: "lane-head", component: learning.RejectedHeaderI,
      props: { rowCount: 4, summary: { window_days: 30, total: 12 }, label: "Rejected", symbol: "✕" } },
    { name: "a line that keeps its spaces", id: "kept-spaces", component: "div",
      props: { style: { whiteSpace: "pre" }, children: h(openUi.CardInfo, { label: "Over tool-use cap" }, NOTE) } },
  ];
  // the app takes these utilities from its built stylesheet
  const UTILITIES = "<style>.whitespace-nowrap { white-space: nowrap; }</style>";
  let page: Page;

  before(async () => {
    page = await openPage(`${UTILITIES}<span id="ink" style="color: rgb(var(--ink));"></span>${HOSTS.map((host) =>
      `<div data-host="${host.id}">${render(host.component, host.props)}</div>`).join("")}`);
  });

  for (const host of HOSTS) {
    test(host.name, async () => {
      const ink = await page.$eval("#ink", (el) => getComputedStyle(el).color);
      const type = await page.$eval(`[data-host="${host.id}"] .detail-body`, (el) => {
        const { fontSize, fontWeight, lineHeight, color } = getComputedStyle(el);
        return { fontSize, fontWeight, lineHeight, color };
      });
      assert.deepEqual(type, { fontSize: "15px", fontWeight: "400", lineHeight: "22.5px", color: ink });
    });

    test(`${host.name}: no line runs past the drawer, and spaces read as one`, async () => {
      const { drawn, sent, overflow } = await page.$eval(`[data-host="${host.id}"] .detail-body`, (el) => ({
        drawn: (el as HTMLElement).innerText, sent: el.textContent ?? "", overflow: el.scrollWidth - el.clientWidth,
      }));
      assert.equal(drawn, sent.replace(/\s+/g, " ").trim());
      assert.equal(overflow, 0, "the text is wider than the drawer");
    });
  }
});

describe("the focus trap enters at controls that can take focus", () => {
  type TrapArgs = { focusables: unknown[]; active: unknown; panel: unknown; shiftKey: boolean };
  const getTrapFocusTarget = ui.getTrapFocusTarget as (args: TrapArgs) => { id: string } | null;
  // vm read is untyped; a missing const throws here, and a non-selector fails querySelectorAll in the page
  const selector = vm.runInContext("FOCUSABLE_SELECTOR", ui) as string;

  // each sheet's body opens and closes on a disabled control around two enabled ones
  const option = () => h("option", null, "Daily");
  const SHEETS = [
    { name: "a disabled input", id: "input", disabled: () => h("input", { disabled: true, "aria-label": "Budget" }) },
    { name: "a disabled select", id: "select", disabled: () => h("select", { disabled: true, "aria-label": "Window" }, option()) },
    { name: "a disabled textarea", id: "textarea", disabled: () => h("textarea", { disabled: true, "aria-label": "Note" }) },
    { name: "a control inside a disabled fieldset", id: "fieldset",
      disabled: () => h("fieldset", { disabled: true }, h("input", { "aria-label": "Budget" })) },
  ] as const;
  const SHEET_PAGE = SHEETS.map((sheet) => {
    const body = h("div", null,
      sheet.disabled(),
      h("button", { type: "button", id: `${sheet.id}-first` }, "Apply"),
      h("input", { id: `${sheet.id}-last`, "aria-label": "Search" }),
      sheet.disabled());
    return `<div data-sheet="${sheet.id}">${render(ui.DetailSurface, { open: true, onClose: () => undefined, title: "Budget", bare: true, variant: "fullscreen" }, body)}</div>`;
  }).join("\n");

  let page: Page;

  before(async () => {
    page = await openPage(SHEET_PAGE);
  });

  // the browser matches the shipped selector; the shipped trap rule picks the entry among the matches
  const getEntry = async (id: string, shiftKey: boolean): Promise<string | undefined> => {
    const ids = await page.$eval(`[data-sheet="${id}"] [role="dialog"]`,
      (panel, sel) => [...panel.querySelectorAll(sel as string)].map((node) => node.id), selector);
    const focusables = ids.map((nodeId) => ({ id: nodeId }));
    const panel = { contains: (node: unknown) => focusables.includes(node as { id: string }) };
    return getTrapFocusTarget({ focusables, active: null, panel, shiftKey })?.id;
  };

  for (const sheet of SHEETS) {
    test(`${sheet.name} first: Tab into the sheet lands on the first enabled control`, async () => {
      assert.equal(await getEntry(sheet.id, false), `${sheet.id}-first`);
    });

    test(`${sheet.name} last: Shift+Tab into the sheet lands on the last enabled control`, async () => {
      assert.equal(await getEntry(sheet.id, true), `${sheet.id}-last`);
    });
  }
});

describe("a mouse press closes a drawer only when it starts and ends on the page beside it", () => {
  // page-side source as text → tsx never wraps its callback in __name(), which the page lacks
  const MOUNT = `const root = ReactDOM.createRoot(document.getElementById("root"));
    root.render(React.createElement(UI.DetailSurface, { open: true, title: "Task record", onClose: () => root.render(null) },
      React.createElement("p", null, "The run stopped at its tool-use cap and left two files unwritten.")));`;

  // the shipped component on the shipped React → the browser itself decides which node a drag clicks
  async function openDrawer(): Promise<Page> {
    const page = await openPage('<div id="root"></div>');
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addScriptTag({ path: resolve(VENDOR, "react@18.3.1/react.production.min.js") });
    await page.addScriptTag({ path: resolve(VENDOR, "react-dom@18.3.1/react-dom.production.min.js") });
    await page.addScriptTag({ content: await transformClientScript(resolve(HERE, "../public/src/ui.jsx")) });
    await page.addScriptTag({ content: MOUNT });
    await page.getByRole("dialog").waitFor();
    // the drawer slides in → its text has its place only once the slide has ended
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
    return page;
  }

  const rows = [
    { name: "text selected in the drawer and let go on the page beside it", from: "text", to: "beside", isOpen: true },
    { name: "a press on the page beside it let go inside the drawer", from: "beside", to: "text", isOpen: true },
    { name: "a press on the page beside it let go further along the same page", from: "beside", to: "edge", isOpen: false },
  ] as const;

  for (const row of rows) {
    test(`${row.name}: the drawer ${row.isOpen ? "stays open" : "closes"}`, async () => {
      const page = await openDrawer();
      const text = (await page.getByText("The run stopped").boundingBox())!;
      const y = text.y + text.height / 2;
      const spots = { text: text.x + 80, beside: 60, edge: 20 };

      await page.mouse.move(spots[row.from], y);
      await page.mouse.down();
      await page.mouse.move(spots[row.to], y, { steps: 5 });
      await page.mouse.up();
      const openCount = await page.getByRole("dialog").count();
      await page.close();

      assert.equal(openCount, row.isOpen ? 1 : 0);
    });
  }
});
