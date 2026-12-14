// A glyph button (.btn.ghost.icon) read in a real browser, outside the Queue: one 32 square with no fill at rest, the selection tint
// under the pointer, the tag fill while held, the faint glyph once disabled, half strength while in progress — and on a phone a 44
// target that leaves a card head's 48 line, a drawer head and a stat label's line as they were. A drawer's own close keeps the system's hover.
// Runner: npx tsx --test test/ui.glyph-button.e2e.test.ts — needs an installed chromium; no network, no app server.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { Browser, CDPSession, Page } from "playwright";
import { chromium } from "playwright";

import { createControlProbe } from "./lib/control-probe.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = resolve(HERE, "..", "public", "styles");

// the Tailwind preflight rules the measured boxes depend on
const PREFLIGHT = `*, ::before, ::after { box-sizing: border-box; border: 0 solid; }
  html { line-height: 1.5; }
  svg { display: block; vertical-align: middle; }
  button { font: inherit; line-height: inherit; color: inherit; margin: 0; padding: 0; }`;

const GLYPH = `<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"></svg>`;
const glyphButton = (atom: string, classes: string, name: string, attrs = "") =>
  `<button type="button" class="${classes}" data-atom="${atom}" aria-label="${name}" title="${name}"${attrs ? ` ${attrs}` : ""}>${GLYPH}</button>`;

// a non-Queue route's shell: a card whose head holds an ⓘ, a body with the Refresh glyph in its three states beside a quiet word button,
// a stat label with its line-high ⓘ, and a drawer head with its close
const PAGE = `<!doctype html><html><head><style>${PREFLIGHT}</style></head><body style="margin: 0; padding: 24px;">
  <div data-route="cost">
    <div class="card" style="width: 320px;">
      <div class="card-head" data-box="card-head">
        <div class="card-head-text"><span class="card-title">Spend by day</span></div>
        ${glyphButton("info", "btn ghost sm icon", "How spend is counted")}
      </div>
      <div class="card-bar" data-box="card-bar" style="display: flex; align-items: center; justify-content: space-between;">
        <span>2 selected</span>
        ${glyphButton("bar-clear", "btn ghost icon", "Clear selection")}
      </div>
      <div style="display: flex; align-items: center; gap: 8px; padding: 16px;">
        ${glyphButton("glyph", "btn ghost icon", "Refresh cost data")}
        ${glyphButton("glyph-off", "btn ghost icon", "Refresh cost data", "disabled")}
        ${glyphButton("glyph-busy", "btn ghost icon", "Refresh cost data", `aria-disabled="true" aria-busy="true"`)}
        <button type="button" class="btn ghost sm" data-atom="word">Reset</button>
      </div>
      <div style="padding: 16px;">
        <div class="stat-label" data-box="stat-label">Spend today ${glyphButton("stat-info", "btn ghost sm icon", "How today is counted")}</div>
      </div>
    </div>
    <div class="detail-head" data-box="detail-head" style="width: 320px;">
      <div class="flex-1 min-w-0" style="flex: 1 1 0; min-width: 0;"><div class="detail-title">Run 42</div></div>
      ${glyphButton("close", "btn ghost sm icon", "Close details")}
    </div>
    <div style="position: relative; width: 160px; height: 32px;">
      <div class="menu" role="menu"><button type="button" class="menu-item" role="menuitem" data-atom="menu-item">Rename</button></div>
    </div>
  </div>
  <span data-probe="tint-select" style="background: var(--tint-select);">select</span>
  <span data-probe="tint-fill" style="background: var(--tint-fill);">fill</span>
  <span data-probe="ink" style="color: rgb(var(--ink));">ink</span>
  <span data-probe="dim" style="color: rgb(var(--dim));">dim</span>
  <span data-probe="faint" style="color: rgb(var(--faint));">faint</span>
</body></html>`;

const TRANSPARENT = "rgba(0, 0, 0, 0)";
const PHONE_TARGET = 44;
const CARD_HEAD = 48;
const CARD_BAR = 48;
const MENU_ITEM = 32;

let browser: Browser;
let desktop: Page;
let phone: Page;
let cdp: CDPSession;

async function openPage(width: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.emulateMedia({ reducedMotion: "reduce" }); // base.css drops its colour transitions → a computed colour is read settled
  await page.setContent(PAGE);
  await page.addStyleTag({ path: resolve(STYLES, "tokens.css") });
  await page.addStyleTag({ path: resolve(STYLES, "base.css") });
  return page;
}

before(async () => {
  browser = await chromium.launch();
  desktop = await openPage(1024);
  phone = await openPage(390);
  cdp = await desktop.context().newCDPSession(desktop);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
});

after(async () => {
  await browser?.close();
});

const wide = createControlProbe(() => desktop, () => cdp);
// the phone page is only measured, never forced into a state → it borrows the desktop session it never uses
const narrow = createControlProbe(() => phone, () => cdp);
const atom = (id: string) => `[data-atom="${id}"]`;
const box = (id: string) => `[data-box="${id}"]`;
const probeStyle = (id: string, prop: string) => wide.readStyle(`[data-probe="${id}"]`, prop);

async function readForced<T>(id: string, pseudo: readonly string[], read: () => Promise<T>): Promise<T> {
  await wide.forcePseudo(atom(id), pseudo);
  try { return await read(); } finally { await wide.forcePseudo(atom(id), []); }
}

const readLook = async (id: string) => ({
  fill: await wide.readStyle(atom(id), "background-color"),
  glyph: await wide.readStyle(atom(id), "color"),
  opacity: await wide.readStyle(atom(id), "opacity"),
});

describe("precondition: the fixture's tokens resolve and a forced state reaches the cascade", () => {
  test("the two tints are two visible fills", async () => {
    const [select, fill] = [await probeStyle("tint-select", "background-color"), await probeStyle("tint-fill", "background-color")];
    assert.notEqual(select, TRANSPARENT);
    assert.notEqual(fill, TRANSPARENT);
    assert.notEqual(select, fill);
  });

  test("forced hover repaints the quiet word button", async () => {
    const rest = await wide.readStyle(atom("word"), "background-color");
    assert.notEqual(await readForced("word", ["hover"], () => wide.readStyle(atom("word"), "background-color")), rest);
  });
});

describe("a glyph button outside the Queue", () => {
  test("at rest it is a 32 square with no fill and no edge, its glyph dim", async () => {
    const size = await wide.readBox(atom("glyph"));
    assert.deepEqual([size.width, size.height], [32, 32]);
    const look = await readLook("glyph");
    assert.equal(look.fill, TRANSPARENT);
    assert.equal(look.glyph, await probeStyle("dim", "color"));
    assert.equal(look.opacity, "1");
    const edge = await wide.readStyle(atom("glyph"), "border-top-color");
    assert.match(edge, /^rgba\(\d+, \d+, \d+, 0\)$/, `the edge is transparent: ${edge}`);
  });

  test("under the pointer it takes the selection tint and the ink glyph, in the same box", async () => {
    const rest = await wide.readBox(atom("glyph"));
    const hover = await readForced("glyph", ["hover"], async () => ({ look: await readLook("glyph"), size: await wide.readBox(atom("glyph")) }));
    assert.equal(hover.look.fill, await probeStyle("tint-select", "background-color"));
    assert.equal(hover.look.glyph, await probeStyle("ink", "color"));
    assert.deepEqual([hover.size.width, hover.size.height], [rest.width, rest.height]);
  });

  test("while held it takes the tag fill, one step stronger", async () => {
    const held = await readForced("glyph", ["hover", "active"], () => readLook("glyph"));
    assert.equal(held.fill, await probeStyle("tint-fill", "background-color"));
    assert.equal(held.glyph, await probeStyle("ink", "color"));
  });

  test("a card head's small ⓘ takes the same hover as the full-size glyph button", async () => {
    const hover = await readForced("info", ["hover"], () => readLook("info"));
    assert.equal(hover.fill, await probeStyle("tint-select", "background-color"));
  });

  test("disabled it is the faint glyph at full strength on no fill, and the pointer changes nothing", async () => {
    const faint = await probeStyle("faint", "color");
    const rest = await readLook("glyph-off");
    const hover = await readForced("glyph-off", ["hover"], () => readLook("glyph-off"));
    for (const look of [rest, hover]) assert.deepEqual(look, { fill: TRANSPARENT, glyph: faint, opacity: "1" });
  });

  test("in progress it keeps the system's half strength and never takes the glyph button's pointer tint", async () => {
    const rest = await readLook("glyph-busy");
    const hover = await readForced("glyph-busy", ["hover"], () => readLook("glyph-busy"));
    assert.equal(rest.opacity, "0.5");
    assert.equal(hover.opacity, "0.5");
    assert.notEqual(hover.fill, await probeStyle("tint-select", "background-color"), "an inert glyph button is not offered as pressable");
  });

  test("a drawer's own close keeps the quiet word button's hover", async () => {
    const word = await readForced("word", ["hover"], () => readLook("word"));
    const close = await readForced("close", ["hover"], () => readLook("close"));
    assert.equal(close.fill, word.fill);
    assert.notEqual(close.fill, await probeStyle("tint-select", "background-color"));
  });
});

describe("a glyph button on a phone, outside the Queue", () => {
  for (const id of ["glyph", "glyph-off", "glyph-busy", "info", "bar-clear", "close"]) {
    test(`${id} is a 44 target`, async () => {
      const size = await narrow.readBox(atom(id));
      assert.deepEqual([size.width, size.height], [PHONE_TARGET, PHONE_TARGET]);
    });
  }

  test("a card head stays its 48 line around the 44 ⓘ, which stays inside it", async () => {
    const [wideHead, head, info] = [await wide.readBox(box("card-head")), await narrow.readBox(box("card-head")), await narrow.readBox(atom("info"))];
    assert.equal(wideHead.height, CARD_HEAD, "precondition: the head is 48 on a wide screen");
    assert.equal(head.height, CARD_HEAD);
    assert.ok(info.top >= head.top && info.bottom <= head.bottom, `ⓘ ${info.top}–${info.bottom} inside head ${head.top}–${head.bottom}`);
  });

  test("a card bar stays its 48 line around the 44 glyph button, which stays inside it", async () => {
    const [wideBar, bar, clear] = [await wide.readBox(box("card-bar")), await narrow.readBox(box("card-bar")), await narrow.readBox(atom("bar-clear"))];
    assert.equal(wideBar.height, CARD_BAR, "precondition: the bar is 48 on a wide screen");
    assert.equal(bar.height, CARD_BAR);
    assert.ok(clear.top >= bar.top && clear.bottom <= bar.bottom, `button ${clear.top}–${clear.bottom} inside bar ${bar.top}–${bar.bottom}`);
  });

  test("a menu's item is a 44 row, 32 on a wide screen", async () => {
    assert.equal((await wide.readBox(atom("menu-item"))).height, MENU_ITEM, "precondition: the control height on a wide screen");
    assert.equal((await narrow.readBox(atom("menu-item"))).height, PHONE_TARGET);
  });

  test("a drawer head keeps its height around the 44 close", async () => {
    const [wideHead, head] = [await wide.readBox(box("detail-head")), await narrow.readBox(box("detail-head"))];
    assert.equal(head.height, wideHead.height);
  });

  test("a stat label's ⓘ stays one label line tall, so the label's line does not grow", async () => {
    const [wideLabel, label] = [await wide.readBox(box("stat-label")), await narrow.readBox(box("stat-label"))];
    const [wideInfo, info] = [await wide.readBox(atom("stat-info")), await narrow.readBox(atom("stat-info"))];
    assert.equal(label.height, wideLabel.height);
    assert.deepEqual([info.width, info.height], [wideInfo.width, wideInfo.height]);
  });

  test("a stat label's ⓘ takes a touch across a 44 square centred on its glyph, 24 tall on a wide screen", async () => {
    // a point `reach` from the box's centre on each axis: does it still land on the trigger?
    const readReach = (target: Page, reach: number) => target.$eval(atom("stat-info"), (button, distance) => {
      const rect = button.getBoundingClientRect();
      const [x, y] = [rect.left + rect.width / 2, rect.top + rect.height / 2];
      return [[x, y - distance], [x, y + distance], [x - distance, y], [x + distance, y]].map(([px, py]) => button.contains(document.elementFromPoint(px!, py!)));
    }, reach);
    assert.deepEqual(await readReach(phone, PHONE_TARGET / 2 - 0.5), [true, true, true, true], "21.5 from the centre, every way");
    assert.deepEqual(await readReach(phone, PHONE_TARGET / 2 + 1), [false, false, false, false], "and no further");
    assert.deepEqual((await readReach(desktop, 11.5)).slice(0, 2), [true, true], "the wide screen's 24");
    assert.deepEqual((await readReach(desktop, 13)).slice(0, 2), [false, false]);
  });
});
