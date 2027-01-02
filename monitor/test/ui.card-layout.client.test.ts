// Side-by-side layout atoms: ratio-preset split rows (xl and up) and the tile-internal two-column slot (below xl).
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { collectText, findNodes, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");

type Component = (props: Record<string, unknown>) => unknown;

const ui = await loadScreenModule(UI_SRC);
const React = ui.React as { createElement: (t: unknown, p: unknown, ...c: unknown[]) => unknown };
// top-level consts stay out of the vm context — read the exported map off window.UI.
const ratios = (ui.UI as Record<string, unknown>).SPLIT_ROW_RATIOS as Record<string, string>;
const layouts = (ui.UI as Record<string, unknown>).SPLIT_ROW_LAYOUTS as Record<string, string>;

function render(name: string, props: Record<string, unknown>, ...children: unknown[]): RenderedNode {
  return renderScreen(React.createElement(ui[name] as Component, props, ...children)) as RenderedNode;
}

const classesOf = (n: RenderedNode) => String(n.props.className ?? "").split(/\s+/);

describe("split row ratio presets", () => {
  for (const [ratio, modifier] of Object.entries(ratios)) {
    test(`${ratio} renders its modifier`, () => {
      const row = findNodes(render("SplitRow", { ratio }, "a", "b"), (n) => classesOf(n).includes("split-row"))[0];
      assert.ok(classesOf(row).includes(`split-row--${modifier}`));
    });
  }

  test("the even, wide-even and two-to-one spans and the rest-beside-content span are offered", () => {
    assert.deepEqual(Object.keys(ratios).sort(), ["1:1", "1:1-wide", "2:1", "rest:content"]);
  });

  test("an unknown ratio falls back to the even split rather than a missing modifier", () => {
    const row = findNodes(render("SplitRow", { ratio: "9:1" }, "a"), (n) => classesOf(n).includes("split-row"))[0];
    assert.ok(classesOf(row).includes(`split-row--${ratios["1:1"]}`));
  });

  test("columns keep their reading order", () => {
    assert.equal(collectText(render("SplitRow", {}, "first", "second")).replace(/\s+/g, ""), "firstsecond");
  });
});

describe("split row layout variants", () => {
  const rowOf = (props: Record<string, unknown>) =>
    findNodes(render("SplitRow", props, "a", "b"), (n) => classesOf(n).includes("split-row"))[0];

  for (const [layout, modifier] of Object.entries(layouts)) {
    test(`${layout} renders its modifier beside the ratio modifier`, () => {
      const classes = classesOf(rowOf({ ratio: "2:1", layout }));
      assert.ok(classes.includes(`split-row--${modifier}`));
      assert.ok(classes.includes(`split-row--${ratios["2:1"]}`));
    });
  }

  test("equal is the default, so peer cards end at one edge unless the row opts out", () => {
    assert.ok(classesOf(rowOf({})).includes(`split-row--${layouts.equal}`));
  });

  test("an aligned row carries its own modifier, so peer cards share the row's tracks", () => {
    assert.ok(classesOf(rowOf({ layout: "aligned" })).includes("split-row--aligned"));
  });

  test("a divided row carries its own modifier, so two in-card blocks part on a hairline", () => {
    assert.ok(classesOf(rowOf({ layout: "divided" })).includes("split-row--divided"));
  });

  test("an unknown layout falls back to equal rather than a missing modifier", () => {
    assert.ok(classesOf(rowOf({ layout: "masonry" })).includes(`split-row--${layouts.equal}`));
  });
});

describe("split column stack", () => {
  test("a column stack renders its cards in order inside one column", () => {
    const tree = render("SplitColumn", {}, "first", "second", "third");
    const columns = findNodes(tree, (n) => classesOf(n).includes("split-col"));
    assert.equal(columns.length, 1);
    assert.equal(collectText(columns[0]).replace(/\s+/g, ""), "firstsecondthird");
  });

  test("only a rail column carries the sticky rail modifier", () => {
    const railOf = (props: Record<string, unknown>) =>
      findNodes(render("SplitColumn", props, "x"), (n) => classesOf(n).includes("split-col--rail")).length;
    assert.equal(railOf({ isRail: true }), 1);
    assert.equal(railOf({}), 0);
  });
});

// useState stub whose state starts at `state` and records every setter call → open/closed states without a DOM
function loadWithState(state: unknown) {
  const calls: unknown[] = [];
  const react = { ...React, useState: () => [state, (next: unknown) => calls.push(next)] };
  return { calls, mod: loadScreenModule(UI_SRC, { React: react }) };
}

describe("card header", () => {
  const headOf = (props: Record<string, unknown>) => render("CardHead", props);

  test("title and meta share one header line rather than stacking", () => {
    const tree = headOf({ title: "Spend by model", sub: "last 7 days" });
    const [line] = findNodes(tree, (n) => classesOf(n).includes("card-head-text"));
    assert.ok(line, "a one-line text group");
    assert.equal(findNodes(line, (n) => n.type === "h2").length, 1);
    assert.equal(findNodes(line, (n) => classesOf(n).includes("card-sub")).length, 1);
  });

  test("an ellipsised text meta keeps its whole text in the hover title; a node meta sets none", () => {
    const rows = [
      { name: "text meta", sub: "1,234 · 10.3% of 11,352 records this window", title: "1,234 · 10.3% of 11,352 records this window" },
      { name: "node meta", sub: React.createElement("span", null, "3 sources"), title: undefined },
    ];
    for (const row of rows) {
      const [meta] = findNodes(headOf({ title: "Confident but failed", sub: row.sub }), (n) => classesOf(n).includes("card-sub"));
      assert.equal(meta?.props.title, row.title, row.name);
    }
  });

  test("the info trigger is a real button described by the card title", () => {
    const tree = headOf({ title: "Spend by model", info: "Counted once per model." });
    const [h2] = findNodes(tree, (n) => n.type === "h2");
    const [button] = findNodes(tree, (n) => n.type === "button");
    assert.ok(h2.props.id, "the title carries an id to be described by");
    assert.equal(button.props.type, "button");
    assert.equal(button.props["aria-describedby"], h2.props.id);
    assert.equal(button.props["aria-haspopup"], "dialog");
    assert.ok(String(button.props["aria-label"] ?? "").length > 0, "an accessible name");
    assert.equal(typeof button.props.onClick, "function", "opens on click and keyboard, not on hover");
  });

  // design.md §7.4: a glyph button names its act twice, and the pointer's copy is the rendered title
  test("the info trigger's tooltip is its name, in a card head and where a screen places it alone", () => {
    const [inHead] = findNodes(headOf({ title: "Spend by model", info: "Counted once per model." }), (n) => n.type === "button");
    const [named] = findNodes(headOf({ title: "Spend", info: "x", infoLabel: "How spend is counted" }), (n) => n.type === "button");
    const [alone] = findNodes(render("CardInfo", { label: "How a change is counted" }, "body"), (n) => n.type === "button");

    assert.ok(String(inHead.props.title ?? "").length > 0, "the default label is the tooltip");
    assert.equal(inHead.props.title, inHead.props["aria-label"]);
    assert.equal(named.props.title, "How spend is counted");
    assert.equal(alone.props.title, "How a change is counted");
  });

  // the "?" form: one short sentence in place, in the page at rest too → its button is described by it and needs no tooltip of its own
  test("the ? form of the info trigger is one named button described by its sentence, with no drawer and no second tooltip", () => {
    const tree = render("CardInfo", { isHint: true, hintId: "hint-own" }, "Names are unverified.");
    const buttons = findNodes(tree, (n) => n.type === "button");
    const [sentence] = findNodes(tree, (n) => n.props?.role === "tooltip");

    assert.deepEqual(buttons.map((n) => [n.props["aria-label"], n.props["aria-describedby"], n.props.title, n.props["aria-haspopup"]]), [["More information", "hint-own", undefined, undefined]]);
    assert.deepEqual([sentence.props.id, collectText(sentence), findNodes(buttons[0], (n) => n === sentence).length], ["hint-own", "Names are unverified.", 0]);
  });

  describe("a ? sentence stands beside its mark and inside the screen", () => {
    const screen = { width: 360, height: 640 };
    const text = { width: 200, height: 40 };
    const markAt = (left: number, top: number) => ({ left, top, bottom: top + 32 });
    const rows = [
      { name: "under the mark, from its left edge", mark: markAt(100, 100), expected: { left: 100, top: 132 } },
      { name: "above the mark where the screen ends first", mark: markAt(100, 600), expected: { left: 100, top: 560 } },
      { name: "drawn in from the far edge", mark: markAt(320, 100), expected: { left: 152, top: 132 } },
      { name: "never nearer the near edge than 8", mark: markAt(0, 100), expected: { left: 8, top: 132 } },
    ];
    for (const row of rows) {
      test(row.name, () => assert.deepEqual({ ...(ui.getHintPlace as (...args: unknown[]) => object)(row.mark, text, screen) }, row.expected));
    }
  });

  const compactRows = [
    { name: "a compact header carries the compact modifier", isCompact: true, hasModifier: true },
    { name: "a default header carries none", isCompact: undefined, hasModifier: false },
  ];
  for (const row of compactRows) {
    test(row.name, () => {
      const [head] = findNodes(headOf({ title: "Run log", isCompact: row.isCompact }), (n) => classesOf(n).includes("card-head"));
      assert.equal(classesOf(head).includes("card-head--compact"), row.hasModifier);
    });
  }

  // the mark qualifies the card's content → it leads the right group, so ⓘ stays beside the actions
  describe("a head mark is the first item of the right group", () => {
    const mark = React.createElement("span", null, "1 file not readable");
    const link = React.createElement("a", { href: "#cost" }, "Cost & usage");
    const rows = [
      { name: "beside the info trigger and an action, it comes before both", props: { mark, info: "Counted once per model.", right: link }, expected: ["span", "button", "a"] },
      { name: "with neither, it still draws", props: { mark }, expected: ["span"] },
    ];
    for (const row of rows) {
      test(row.name, () => {
        const [group] = findNodes(headOf({ title: "Agent models", ...row.props }), (n) => classesOf(n).includes("ml-auto"));
        assert.deepEqual(findNodes(group, (n) => ["span", "button", "a"].includes(String(n.type))).map((n) => n.type), row.expected);
      });
    }
  });

  test("a header with no info renders no trigger", () => {
    assert.equal(findNodes(headOf({ title: "Spend by model" }), (n) => n.type === "button").length, 0);
  });

  test("activating the trigger opens the drawer that holds the info text", async () => {
    const closed = loadWithState(false);
    const closedUi = await closed.mod;
    const create = (closedUi.React as typeof React).createElement;
    const closedTree = renderScreen(create(closedUi.CardHead as Component, { title: "Spend", info: "Counted once per model." })) as RenderedNode;
    assert.ok(!collectText(closedTree).includes("Counted once per model."), "closed → info stays off the page");
    (findNodes(closedTree, (n) => n.type === "button")[0].props.onClick as () => void)();
    assert.deepEqual(closed.calls, [true]);

    const openUi = await loadWithState(true).mod;
    const openTree = renderScreen(create(openUi.CardHead as Component, { title: "Spend", info: "Counted once per model." })) as RenderedNode;
    const [drawer] = findNodes(openTree, (n) => n.type === "DetailSurface");
    assert.ok(drawer, "open → a detail drawer");
    assert.ok(collectText(drawer).includes("Counted once per model."));
  });
});

describe("card slots", () => {
  const slots = (ui.UI as Record<string, unknown>).CARD_SLOTS as Record<string, { rowCount: number; plotPx: number }>;
  const getSlotRows = (ui.UI as Record<string, unknown>).getSlotRows as (items: unknown[], size?: string) => { rows: unknown[]; hiddenCount: number };

  test("S, M and L grow in both visible rows and plot height", () => {
    assert.deepEqual(Object.keys(slots), ["S", "M", "L"]);
    const [s, m, l] = [slots.S, slots.M, slots.L];
    assert.ok(s.rowCount < m.rowCount && m.rowCount < l.rowCount);
    assert.ok(s.plotPx < m.plotPx && m.plotPx < l.plotPx);
  });

  for (const size of ["S", "M", "L"]) {
    for (const total of [0, slots[size].rowCount, slots[size].rowCount + 7]) {
      test(`a ${size} card shows at most its row budget and counts the rest (${total} items)`, () => {
        const items = Array.from({ length: total }, (_, i) => i);
        const { rows, hiddenCount } = getSlotRows(items, size);
        assert.deepEqual(rows, items.slice(0, rows.length), "rows keep their order");
        assert.ok(rows.length <= slots[size].rowCount);
        assert.equal(rows.length + hiddenCount, total);
      });
    }
  }

  test("an unknown size budgets as M", () => {
    const items = Array.from({ length: 30 }, (_, i) => i);
    assert.equal(getSlotRows(items, "XL").rows.length, slots.M.rowCount);
  });
});

describe("card", () => {
  test("a sized card carries its slot modifier, and an unsized one none", () => {
    const sized = findNodes(render("Card", { size: "M", title: "Runs" }, "body"), (n) => classesOf(n).includes("card"))[0];
    const plain = findNodes(render("Card", { title: "Runs" }, "body"), (n) => classesOf(n).includes("card"))[0];
    assert.ok(classesOf(sized).includes("card--m"));
    assert.equal(classesOf(plain).filter((c) => c.startsWith("card--")).length, 0);
  });

  test("the foot renders after the body, so it pins to the card's bottom edge", () => {
    const card = findNodes(render("Card", { title: "Runs", foot: "Show all 12" }, "rows"), (n) => classesOf(n).includes("card"))[0];
    const parts = card.children.filter((c): c is RenderedNode => typeof c !== "string").map((c) => classesOf(c));
    const bodyAt = parts.findIndex((c) => c.includes("card-body"));
    const footAt = parts.findIndex((c) => c.includes("card-foot"));
    assert.ok(bodyAt >= 0 && footAt > bodyAt, `parts ${JSON.stringify(parts)}`);
  });

  test("the bar sits between the head and the body, so filters read before the rows", () => {
    const card = findNodes(render("Card", { title: "Runs", bar: "filters" }, "rows"), (n) => classesOf(n).includes("card"))[0];
    const nodes = card.children.filter((c): c is RenderedNode => typeof c !== "string");
    const parts = nodes.map((c) => classesOf(c));
    const headAt = nodes.findIndex((c) => c.props.title === "Runs");
    const barAt = parts.findIndex((c) => c.includes("card-bar"));
    const bodyAt = parts.findIndex((c) => c.includes("card-body"));
    assert.ok(headAt >= 0 && barAt > headAt && bodyAt > barAt, `parts ${JSON.stringify(parts)}`);
  });

  test("a card with no bar or foot renders neither empty strip", () => {
    const card = render("Card", { title: "Runs" }, "rows");
    assert.equal(findNodes(card, (n) => classesOf(n).includes("card-foot") || classesOf(n).includes("card-bar")).length, 0);
  });
});

describe("disclosure in a stretched row", () => {
  test("only a collapsed fold is marked collapsed", () => {
    const cardOf = (kind: string) => findNodes(render("Disclosure", { kind, title: "History" }, "rows"), (n) => classesOf(n).includes("card"))[0];
    assert.ok(classesOf(cardOf("detail")).includes("is-collapsed"), "detail starts collapsed");
    assert.ok(!classesOf(cardOf("status")).includes("is-collapsed"), "status starts open");
  });
});
