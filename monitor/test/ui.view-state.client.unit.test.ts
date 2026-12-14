// The shared view-state helper of ui.jsx: a screen's filters, search text, sort, tab and page read from and
// written to the query part of the hash. Runs the shipped source against a window that holds only an address.
//
// Runner: npx tsx --test test/ui.view-state.client.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadScreenModule } from "./lib/render-screen.js";
import { createHashWindow, type HashWindow } from "./lib/hash-window.js";

const UI_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src/ui.jsx");

type State = Record<string, unknown>;
interface ViewHelpers {
  getViewState: (view: unknown, hash?: string) => State;
  getViewHash: (view: unknown, state: State, hash?: string) => string;
  setViewState: (view: unknown, state: State) => void;
  watchViewState: (view: unknown, onState: (state: State) => void) => () => void;
}

const VIEW = {
  screen: "ledger",
  keys: {
    q: { kind: "text", fallback: "" },
    status: { kind: "choice", values: ["", "failed", "done"], fallback: "" },
    days: { kind: "choice", values: [7, 30, 90], fallback: 30 },
    page: { kind: "int", min: 1, max: 500, fallback: 1 },
  },
};
const DEFAULTS = { q: "", status: "", days: 30, page: 1 };

async function load(hash: string): Promise<{ ui: ViewHelpers; win: HashWindow }> {
  const win = createHashWindow(hash);
  await loadScreenModule(UI_SRC, { window: win });
  return { ui: win.UI as ViewHelpers, win };
}
// vm-realm objects → this realm's prototypes, so deepEqual compares content
const getPlain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const { ui } = await load("");

describe("reading the address", () => {
  const rows = [
    { name: "a bare screen address reads as every default", hash: "#ledger", expected: DEFAULTS },
    { name: "an empty address reads as every default", hash: "", expected: DEFAULTS },
    { name: "each declared key reads its value", hash: "#ledger?q=timeout&status=failed&days=7&page=3", expected: { q: "timeout", status: "failed", days: 7, page: 3 } },
    { name: "a choice outside the allowed set reads as the default", hash: "#ledger?status=exploded&days=14", expected: DEFAULTS },
    { name: "a page that is not a whole number in range reads as the default", hash: "#ledger?page=0", expected: DEFAULTS },
    { name: "a page above the range reads as the default", hash: "#ledger?page=501", expected: DEFAULTS },
    { name: "a negative page reads as the default", hash: "#ledger?page=-2", expected: DEFAULTS },
    { name: "a page with trailing text reads as the default", hash: "#ledger?page=3abc", expected: DEFAULTS },
    { name: "an unknown key changes nothing", hash: "#ledger?token=abc&status=done", expected: { ...DEFAULTS, status: "done" } },
    { name: "another screen's query reads as every default", hash: "#cost?status=failed&page=4", expected: DEFAULTS },
    { name: "a value that does not decode reads as absent", hash: "#ledger?q=%E0%A4%A&status=done", expected: { ...DEFAULTS, status: "done" } },
    { name: "a query of separators alone reads as every default", hash: "#ledger?&&=&=x&?", expected: DEFAULTS },
    { name: "a key without a value reads as its default", hash: "#ledger?page&status", expected: DEFAULTS },
    { name: "a repeated key reads its first value", hash: "#ledger?status=done&status=failed", expected: { ...DEFAULTS, status: "done" } },
    { name: "a plus sign reads as a space", hash: "#ledger?q=slow+query", expected: { ...DEFAULTS, q: "slow query" } },
    { name: "search text longer than the limit reads as the default", hash: `#ledger?q=${"a".repeat(201)}`, expected: DEFAULTS },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.deepEqual(getPlain(ui.getViewState(VIEW, row.hash)), row.expected);
    });
  }

  test("a choice declared as a number reads back as a number", () => {
    assert.strictEqual(ui.getViewState(VIEW, "#ledger?days=90").days, 90);
  });
});

describe("building the address", () => {
  const rows = [
    { name: "every default leaves a bare screen address", state: DEFAULTS, from: "#ledger", expected: "#ledger" },
    { name: "only the values that differ from their default are written, in declared order", state: { ...DEFAULTS, page: 3, q: "timeout" }, from: "#ledger", expected: "#ledger?q=timeout&page=3" },
    { name: "a value back at its default leaves the address", state: DEFAULTS, from: "#ledger?status=failed&page=2", expected: "#ledger" },
    { name: "a value the key does not accept is left out", state: { ...DEFAULTS, status: "exploded", page: 9999, days: 14 }, from: "#ledger", expected: "#ledger" },
    { name: "a key the view does not declare keeps its place ahead of the declared ones", state: { ...DEFAULTS, status: "done" }, from: "#ledger?status=failed&item=41", expected: "#ledger?item=41&status=done" },
    { name: "another screen's query is not carried over", state: { ...DEFAULTS, status: "done" }, from: "#cost?days=7&item=41", expected: "#ledger?status=done" },
    { name: "reserved characters in search text are percent-encoded", state: { ...DEFAULTS, q: "a&b=c #1?" }, from: "#ledger", expected: "#ledger?q=a%26b%3Dc%20%231%3F" },
    { name: "a plus sign and non-Latin text are percent-encoded", state: { ...DEFAULTS, q: "1+1 검색" }, from: "#ledger", expected: `#ledger?q=${encodeURIComponent("1+1 검색")}` },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(ui.getViewHash(VIEW, row.state, row.from), row.expected);
    });
  }

  const states = [
    DEFAULTS,
    { q: "timeout", status: "failed", days: 7, page: 3 },
    { q: "a&b=c #1? 50% +plus", status: "", days: 90, page: 500 },
    { q: "  spaced  ", status: "done", days: 30, page: 1 },
    { q: "검색 ünïcode \u{1F50D}", status: "", days: 30, page: 2 },
  ];
  for (const state of states) {
    test(`a state survives the round trip through the address: ${JSON.stringify(state)}`, () => {
      const hash = ui.getViewHash(VIEW, state, "#ledger");
      assert.doesNotMatch(hash.slice("#ledger".length), /[ #]/, "the query holds no raw space or hash sign");
      assert.deepEqual(getPlain(ui.getViewState(VIEW, hash)), state);
    });
  }
});

describe("writing the address", () => {
  test("a write replaces the current history entry and adds none", async () => {
    const { ui: local, win } = await load("#ledger");
    local.setViewState(VIEW, { ...DEFAULTS, q: "t" });
    local.setViewState(VIEW, { ...DEFAULTS, q: "ti" });
    local.setViewState(VIEW, { ...DEFAULTS, q: "ti", page: 2 });

    assert.deepEqual(win.replaced, ["#ledger?q=t", "#ledger?q=ti", "#ledger?q=ti&page=2"]);
    assert.deepEqual(win.pushed, []);
  });

  test("a write that changes nothing leaves the history alone", async () => {
    const { ui: local, win } = await load("#ledger?status=done");
    local.setViewState(VIEW, { ...DEFAULTS, status: "done" });
    assert.deepEqual(win.replaced, []);
  });

  test("a write from a screen the address no longer names is dropped", async () => {
    const { ui: local, win } = await load("#cost?days=7");
    local.setViewState(VIEW, { ...DEFAULTS, q: "late" });
    assert.equal(win.location.hash, "#cost?days=7");
    assert.deepEqual(win.replaced, []);
  });

  test("a browser that refuses the write leaves the screen running", async () => {
    const { ui: local, win } = await load("#ledger");
    win.history.replaceState = () => {
      throw new Error("too many calls");
    };
    assert.doesNotThrow(() => local.setViewState(VIEW, { ...DEFAULTS, q: "x" }));
    assert.equal(win.location.hash, "#ledger");
  });

  test("a window without an address reads defaults and writes nothing", async () => {
    const bare = (await loadScreenModule(UI_SRC)).UI as ViewHelpers;
    assert.deepEqual(getPlain(bare.getViewState(VIEW)), DEFAULTS);
    assert.doesNotThrow(() => bare.setViewState(VIEW, { ...DEFAULTS, q: "x" }));
    assert.doesNotThrow(() => bare.watchViewState(VIEW, () => undefined)());
  });
});

describe("watching the address", () => {
  test("Back, Forward and a hand edit deliver the state the address now names", async () => {
    const { ui: local, win } = await load("#ledger");
    const seen: State[] = [];
    local.watchViewState(VIEW, (state) => seen.push(getPlain(state)));

    win.go("#ledger?status=failed&page=2");
    win.go("#ledger?status=bogus");

    assert.deepEqual(seen, [{ ...DEFAULTS, status: "failed", page: 2 }, DEFAULTS]);
  });

  test("a move to another screen is not delivered", async () => {
    const { ui: local, win } = await load("#ledger");
    const seen: State[] = [];
    local.watchViewState(VIEW, (state) => seen.push(state));
    win.go("#cost?page=2");
    assert.deepEqual(seen, []);
  });

  test("the returned function stops the watch", async () => {
    const { ui: local, win } = await load("#ledger");
    const seen: State[] = [];
    const stop = local.watchViewState(VIEW, (state) => seen.push(state));
    assert.equal(win.listenerCount(), 1);
    stop();
    win.go("#ledger?page=2");
    assert.equal(win.listenerCount(), 0);
    assert.deepEqual(seen, []);
  });
});
