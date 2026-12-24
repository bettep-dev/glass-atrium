// Stylesheet rules for touch screens and the shared overlay: the native scrollbar on a touch screen, the phone's 44 tap targets
// beyond the Queue, the full-viewport scrim whatever its parent stacks, and an untagged row's title over the empty tag column.
// Runner: npx tsx --test test/styles.touch-and-overlay.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (path: string) => readFileSync(resolve(PUBLIC, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const BASE_CSS = read("styles/base.css");
const PHONE_TARGET = "calc(var(--ctl-min-h) + 2 * var(--space-1_5))";

// the inner text of every `@media <query> {…}` block, and the stylesheet with those blocks cut out
function splitMedia(css: string, query: RegExp): { inside: string; outside: string } {
  const inside: string[] = [];
  let outside = "";
  let from = 0;
  for (const m of css.matchAll(new RegExp(`@media\\s*${query.source}\\s*\\{`, "g"))) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let end = start;
    for (; end < css.length && depth > 0; end++) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    inside.push(css.slice(start, end - 1));
    outside += css.slice(from, m.index);
    from = end;
  }
  return { inside: inside.join("\n"), outside: outside + css.slice(from) };
}

// a selector list cut at its top-level commas — a comma inside :is() / :not() belongs to its selector
function splitSelectors(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    depth += list[i] === "(" ? 1 : list[i] === ")" ? -1 : 0;
    if (list[i] !== "," || depth > 0) continue;
    parts.push(list.slice(from, i));
    from = i + 1;
  }
  return [...parts, list.slice(from)].map((part) => part.trim());
}

// the declarations of every flat rule whose selector list names `selector` exactly
function getBodies(css: string, selector: string): string[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => splitSelectors(m[1]!).includes(selector)).map((m) => m[2]!);
}

const getDecl = (body: string, prop: string) => body.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`))?.[1]!.trim();

describe("a touch screen keeps its native scrollbar; a mouse gets the styled one", () => {
  for (const path of ["styles/tokens.css", "sign-in.css"]) {
    test(path, () => {
      const { inside, outside } = splitMedia(read(path), /\(pointer:\s*fine\)/);
      assert.match(inside, /::-webkit-scrollbar\s*\{/, "the styled bar is drawn for a mouse");
      assert.doesNotMatch(outside, /::-webkit-scrollbar/, "no styled bar outside the mouse-only block");
    });
  }
});

test("on a phone a segmented choice and every glyph button outside a stat label or an empty state's title reach the 44 tap target", () => {
  const phone = splitMedia(BASE_CSS, /\(max-width:\s*640px\)/).inside;
  const seg = getBodies(phone, ".seg button").map((body) => getDecl(body, "min-height"));
  const glyph = getBodies(phone, ".btn.icon:not(.stat-label > .btn.icon):not(.placeholder-title > .btn.icon)").map((body) => [getDecl(body, "width"), getDecl(body, "height")]);
  assert.deepEqual([seg, glyph], [[PHONE_TARGET], [[PHONE_TARGET, PHONE_TARGET]]]);
});

test("on a phone a menu's items are 44 rows, the height of every other tap target", () => {
  const phone = splitMedia(BASE_CSS, /\(max-width:\s*640px\)/).inside;
  assert.deepEqual(getBodies(phone, ".menu-item").map((body) => getDecl(body, "min-height")), [PHONE_TARGET]);
});

for (const host of [".stat-label", ".placeholder-title"]) {
  test(`the ⓘ in ${host} keeps its one-line box and reaches a 24 target, 44 on a phone, through a hit area that adds no height`, () => {
    const { inside: phone, outside: desk } = splitMedia(BASE_CSS, /\(max-width:\s*640px\)/);
    const box = getBodies(desk, `${host} > .btn.icon`).filter((body) => getDecl(body, "height") !== undefined);
    assert.deepEqual(box.map((body) => [getDecl(body, "height"), getDecl(body, "min-height")]), [["1lh", "0"]], "one text line tall");
    assert.deepEqual(getBodies(phone, `${host} > .btn.icon`), [], "no phone rule resizes the box itself");
    assert.deepEqual(getBodies(desk, `${host} > .btn.icon::after`).map((body) => [getDecl(body, "position"), getDecl(body, "inset")]),
      [["absolute", "calc((100% - 24px) / 2) 0"]]);
    assert.deepEqual(getBodies(phone, `${host} > .btn.icon::after`).map((body) => getDecl(body, "inset")),
      ["calc((100% - (var(--ctl-min-h) + 2 * var(--space-1_5))) / 2)"], "44 on both axes, centred on the glyph");
  });
}

test("an empty state's ⓘ sits the inline label gap after its title", () => {
  const gaps = getBodies(BASE_CSS, ".placeholder-title > .btn.icon").map((body) => getDecl(body, "margin-inline-start")).filter(Boolean);
  assert.deepEqual(gaps, ["var(--gap-label-inline)"]);
});

test("the Refresh square's in-flight word hangs under it out of flow, so no state moves the header's line", () => {
  const wrap = getBodies(BASE_CSS, ".refresh-ctl");
  const word = getBodies(BASE_CSS, ".refresh-busy");
  assert.deepEqual(wrap.map((body) => [getDecl(body, "position"), getDecl(body, "display")]), [["relative", "inline-flex"]]);
  assert.deepEqual(word.map((body) => ["position", "inset-block-start", "inset-inline-end", "font-size", "line-height", "white-space", "pointer-events"]
    .map((prop) => getDecl(body, prop))),
    [["absolute", "100%", "0", "var(--fs-meta)", "var(--gap-header)", "nowrap", "none"]], "one line of the header → content gap, on the square's end edge");
});

test("on a phone a glyph button in a head, a card bar, a toolbar, a pagination row, a drawer foot or a stacked row overhangs the line's padding by the 12 it grew, outside the Queue", () => {
  const phone = splitMedia(BASE_CSS, /\(max-width:\s*640px\)/).inside;
  const selector = '[data-route]:not([data-route="queue"]) :is(.card-head, .card-bar, .control-row, .filter-bar, .agent-bar-line, .pagination, .detail-head, .detail-foot, .tbl--stacked td) .btn.icon:not(.stat-label > .btn.icon):not(.placeholder-title > .btn.icon)';
  assert.deepEqual(getBodies(phone, selector).map((body) => getDecl(body, "margin-block")), ["calc(-1 * var(--space-1_5))"]);
});

describe("a phone's typed text is the 16 step, the size under which a focused field zooms the page in", () => {
  const rows = [
    { path: "styles/base.css", tokens: "styles/tokens.css", selectors: [".field", ".bar-search-field", ".queue-compose-text"] },
    { path: "sign-in.css", tokens: "sign-in.css", selectors: [".field"] },
  ];
  for (const row of rows) {
    test(row.path, () => {
      const css = read(row.path);
      const phone = splitMedia(css, /\(max-width:\s*640px\)/).inside;
      for (const selector of row.selectors) {
        assert.deepEqual(getBodies(phone, selector).map((body) => getDecl(body, "font-size")), ["var(--fs-title)"], selector);
      }
      assert.match(read(row.tokens), /--fs-title:\s*16px/, "the page declares the 16 step it reads");
    });
  }

  test("the phone rule comes after each field's own size, so it is the one that applies", () => {
    const at = (needle: RegExp) => BASE_CSS.search(needle);
    const phoneRule = at(/@media\s*\(max-width:\s*640px\)\s*\{\s*\.field,\s*\.bar-search-field,\s*\.queue-compose-text\s*\{/);
    assert.ok(phoneRule > 0, "the three fields share one phone rule");
    for (const own of [/\n\.field\s*\{/, /\n\.bar-search-field\s*\{/, /\n\.queue-compose-text\s*\{[^}]*font-size/]) {
      assert.ok(at(own) > 0 && at(own) < phoneRule, `${own.source} sits before the phone rule`);
    }
  });
});

describe("a press on a control acts at once and flashes the selection tint", () => {
  const CONTROLS = ["a", "button", "input", "label"];
  const rows = [
    { path: "styles/base.css", tint: "var(--tint-select)" },
    { path: "sign-in.css", tint: "rgb(var(--ink) / 0.08)" },
  ];
  for (const row of rows) {
    test(row.path, () => {
      const css = read(row.path);
      const rule = [...css.matchAll(/:is\(([^{}]+)\)\s*\{([^{}]*)\}/g)].find((m) => getDecl(m[2]!, "touch-action") !== undefined);
      assert.ok(rule, "one :is() rule sets touch-action");
      assert.equal(getDecl(rule[2]!, "touch-action"), "manipulation", "the page still pans and pinches");
      const named = splitSelectors(rule[1]!);
      for (const control of CONTROLS) assert.ok(named.includes(control), `${control} is in the list`);
      assert.deepEqual(getBodies(css, "html").map((body) => getDecl(body, "-webkit-tap-highlight-color")).filter(Boolean), [row.tint]);
    });
  }

  test("the selection tint the monitor's pages read is the value the sign-in page copies", () => {
    assert.match(read("styles/tokens.css"), /--tint-select:\s*rgb\(var\(--ink\) \/ 0\.08\)/);
  });
});

test("a drawer's body keeps a scroll that reaches its end from moving the page under the scrim", () => {
  const bodies = getBodies(BASE_CSS, ".detail-body");
  assert.deepEqual(bodies.map((body) => [getDecl(body, "overflow-y"), getDecl(body, "overscroll-behavior")]), [["auto", "contain"]]);
});

describe("a glyph button's states are one rule on every screen", () => {
  const LIVE = ':not(:disabled, [aria-disabled="true"], .detail-head .btn)';
  const OFF = ':is(:disabled, [aria-disabled="true"]):not([aria-busy="true"], .detail-head .btn)';
  const rows = [
    { name: "hover takes the selection tint and the ink glyph", selector: `.btn.ghost.icon${LIVE}:hover`, decls: { background: "var(--tint-select)", color: "rgb(var(--ink))" } },
    { name: "held takes the tag fill, one step stronger", selector: `.btn.ghost.icon${LIVE}:active`, decls: { background: "var(--tint-fill)", color: "rgb(var(--ink))" } },
    { name: "disabled and not in progress is the faint glyph at full strength on no fill", selector: `.btn.ghost.icon${OFF}`,
      decls: { opacity: "1", background: "transparent", color: "rgb(var(--faint))" } },
  ] as const;
  for (const row of rows) {
    test(row.name, () => {
      const bodies = getBodies(BASE_CSS, row.selector);
      assert.equal(bodies.length, 1, `one rule names ${row.selector}`);
      for (const [prop, value] of Object.entries(row.decls)) assert.equal(getDecl(bodies[0]!, prop), value, prop);
    });
  }

  test("the hover and held fills have no Queue-scoped rule of their own beside the shared one", () => {
    assert.doesNotMatch(BASE_CSS, /\.queue-screen \.btn\.ghost\.icon[^{]*:(?:hover|active)\s*\{/);
  });
});

test("the shared overlay's scrim zeroes any margin a parent's stack rule would give it, so it starts at the viewport's top edge", () => {
  const bodies = getBodies(BASE_CSS, ".detail-overlay");
  assert.ok(bodies.some((body) => getDecl(body, "margin") === "0 !important"), ".detail-overlay declares margin: 0 !important");
  assert.ok(bodies.some((body) => getDecl(body, "inset") === "0"), "the scrim still covers the viewport");
});

test("a row with no tag in a band that draws the tag column runs its title over that column", () => {
  const bodies = getBodies(BASE_CSS, '[data-cols~="tag"] > .queue-row:not(:has(> .queue-row-tag)) > .queue-row-title');
  assert.deepEqual(bodies.map((body) => getDecl(body, "grid-column")), ["span 2"]);
});
