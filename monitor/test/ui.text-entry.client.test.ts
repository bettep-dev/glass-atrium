// What a typed field tells the browser and a phone's keyboard: a machine string is typed as written (no capital, no correction,
// no earlier entry offered), a list filter shows Search on the action key, and the pages name the ground the browser's own bars take.
// Runner: npx tsx --test test/ui.text-entry.client.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { findNodes, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";
import { getRootBlock, getTripletOrFail } from "./lib/css-source.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = resolve(HERE, "../public");
const UI = (await loadScreenModule(resolve(PUBLIC, "src/ui.jsx"))).UI as Record<string, unknown>;
const agents = await loadScreenModule(resolve(PUBLIC, "src/screens/agents.jsx"), { window: { UI } });
const models = await loadScreenModule(resolve(PUBLIC, "src/screens/model-config.jsx"), { window: { UI } });

type Component = (props: Record<string, unknown>) => unknown;
const noop = () => undefined;

// the one text field a component draws, with the props it hands the DOM
function getField(tree: unknown): Record<string, unknown> {
  const fields = findNodes(renderScreen(tree) as RenderedNode, (node) => node.type === "input" && node.props.type !== "checkbox");
  assert.equal(fields.length, 1, "the component draws one text field");
  return fields[0]!.props;
}

const AS_WRITTEN = { autoComplete: "off", autoCapitalize: "none", autoCorrect: "off", spellCheck: false };
const pick = (props: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, props[key]]));

describe("a machine string is typed as written", () => {
  test("the agent name that confirms a delete", () => {
    const field = getField((agents.AgentDeleteConfirmPanel as Component)({ agentName: "dev-react", value: "", committing: false, error: null, onChange: noop }));
    assert.deepEqual(pick(field, Object.keys(AS_WRITTEN)), AS_WRITTEN);
  });

  test("a custom model id", () => {
    const field = getField((models.ModelSelectMC as Component)({ id: "m", domain: "x", knownModels: ["known-model"], value: "", error: null, onChange: noop }));
    assert.equal(field.placeholder, "model id (lowercase)");
    assert.deepEqual(pick(field, Object.keys(AS_WRITTEN)), AS_WRITTEN);
  });
});

test("a bar's search field offers no earlier entry over the rows, flags no word, and shows Search on a phone's action key", () => {
  const field = getField((UI.BarSearch as Component)({ label: "Search runs", value: "", onChange: noop }));
  assert.deepEqual(pick(field, ["type", "autoComplete", "spellCheck", "enterKeyHint"]), { type: "search", autoComplete: "off", spellCheck: false, enterKeyHint: "search" });
});

describe("a search field's placeholder ends with an ellipsis", () => {
  const SRC = resolve(PUBLIC, "src");
  const listJsx = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return listJsx(path);
    return entry.name.endsWith(".jsx") ? [path] : [];
  });

  test("the atom's own placeholder is Search… when the caller names none", () => {
    assert.equal(getField((UI.BarSearch as Component)({ label: "Search runs", value: "", onChange: noop })).placeholder, "Search…");
    assert.equal(getField((UI.BarSearch as Component)({ label: "Keyword search", value: "", onChange: noop, placeholder: "Search summary, lesson, concerns…" })).placeholder,
      "Search summary, lesson, concerns…");
  });

  test("every search field a screen draws names a placeholder that ends with the one-character ellipsis", () => {
    const placeholders = listJsx(SRC).flatMap((path) => {
      const source = readFileSync(path, "utf8");
      // a screen's search field is the shared atom; a raw type="search" input outside it has no rule to follow
      const raw = [...source.matchAll(/<input\b[^>]*type="search"[^>]*>/g)].filter(() => !path.endsWith("/ui.jsx")).map(() => `${path}: raw search input`);
      const named = [...source.matchAll(/<BarSearch\b[\s\S]*?\/>/g)].map((m) => m[0].match(/placeholder="([^"]*)"/)?.[1] ?? "Search…");
      return [...raw, ...named];
    });
    assert.deepEqual(placeholders.sort(), ["Search summary, lesson, concerns…", "Search…"]);
    for (const text of placeholders) assert.match(text, /[^.…]…$/, `${text} ends with one ellipsis character`);
  });
});

describe("the browser's own bars take the page ground", () => {
  const toHex = (triplet: { r: number; g: number; b: number }) => `#${[triplet.r, triplet.g, triplet.b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  const rows = [
    { page: "index.html", tokens: "styles/tokens.css" },
    { page: "sign-in.html", tokens: "sign-in.css" },
  ];
  for (const row of rows) {
    test(row.page, () => {
      const surface = getTripletOrFail(getRootBlock(readFileSync(resolve(PUBLIC, row.tokens), "utf8")), "--surface");
      const metas = [...readFileSync(resolve(PUBLIC, row.page), "utf8").matchAll(/<meta name="theme-color" content="([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(metas, [toHex(surface)]);
    });
  }
});
