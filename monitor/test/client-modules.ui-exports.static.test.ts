// Client modules — ui.jsx hands its names out twice while screens move to imports: as exports and on window.UI.
// Runner: npx tsx --test test/client-modules.ui-exports.static.test.ts
//
// Browserless: source text only. A name on one list and not the other would work for half the screens.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const uiSource = readFileSync(resolve(SRC_ROOT, "ui.jsx"), "utf8");

// the names between an opener and the first `};` after it, comments dropped
function getNames(source: string, opener: string): string[] {
  const start = source.indexOf(opener);
  assert.notEqual(start, -1, `the source has no "${opener}"`);
  const body = source.slice(start + opener.length, source.indexOf("};", start));

  return body.replace(/\/\/[^\n]*/g, "").split(",").map((name) => name.trim()).filter((name) => name !== "");
}

// a screen that has moved reads ui.jsx by import only
const MOVED_SCREENS = ["cost.jsx", "dashboard.jsx", "improvement-instrumentation.jsx", "remote-access.jsx", "architecture.jsx", "model-config.jsx", "clauded-docs.jsx", "queue.jsx", "wiki.jsx", "improvement.jsx", "improvement-shared.jsx", "outcomes.jsx", "agents.jsx"];
// the files beside ui.jsx that have moved read it from their own folder
const MOVED_SHELL_FILES = ["tweaks-panel.jsx", "app.jsx"];

describe("client modules · ui.jsx names", () => {
  test("every name on window.UI is exported, and nothing else is", () => {
    const published = getNames(uiSource, "window.UI = {");

    assert.ok(published.length > 0, "window.UI publishes no name — the check would be vacuous");
    assert.deepEqual(getNames(uiSource, "export {"), published);
  });

  for (const file of MOVED_SCREENS) {
    test(`${file} reads ui.jsx by import, not through window.UI`, () => {
      const source = readFileSync(resolve(SRC_ROOT, "screens", file), "utf8").replace(/\/\/[^\n]*/g, "");

      assert.match(source, /from "\.\.\/ui\.js";/, "imports the built file name, the path the browser resolves");
      assert.doesNotMatch(source, /window\.UI\b/);
    });
  }

  for (const file of MOVED_SHELL_FILES) {
    test(`${file} reads ui.jsx by import, not through window.UI`, () => {
      const source = readFileSync(resolve(SRC_ROOT, file), "utf8").replace(/\/\/[^\n]*/g, "");

      assert.match(source, /from "\.\/ui\.js";/, "imports the built file name, the path the browser resolves");
      assert.doesNotMatch(source, /window\.UI\b/);
    });
  }

  test("app.jsx takes the queue nav slot by import, and queue.jsx exports it", () => {
    const app = readFileSync(resolve(SRC_ROOT, "app.jsx"), "utf8").replace(/\/\/[^\n]*/g, "");
    const queue = readFileSync(resolve(SRC_ROOT, "screens/queue.jsx"), "utf8");

    assert.match(app, /import \{ QueueNav \} from "\.\/screens\/queue\.js";/);
    assert.doesNotMatch(app, /window\.QueueNav\b/);
    assert.ok(queue.includes("export { QueueNav };"), "queue.jsx exports QueueNav");
  });

  test("app.jsx takes the tweaks panel by import, and tweaks-panel.jsx exports each name it takes", () => {
    const app = readFileSync(resolve(SRC_ROOT, "app.jsx"), "utf8").replace(/\/\/[^\n]*/g, "");
    const panel = readFileSync(resolve(SRC_ROOT, "tweaks-panel.jsx"), "utf8");
    const exported = new Set(getNames(panel, "export {"));
    const taken = /import\s*\{([^}]*)\}\s*from\s*"\.\/tweaks-panel\.js";/.exec(app);

    assert.ok(taken, "app.jsx imports from ./tweaks-panel.js");
    const names = (taken[1] ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "");
    assert.ok(names.length > 0, "the import names at least one thing");
    assert.deepEqual(names.filter((name) => !exported.has(name)), [], "every name app.jsx takes is one tweaks-panel.jsx exports");
    assert.doesNotMatch(app, /window\.useTweaks\b/);
    assert.doesNotMatch(app, /\}\s*=\s*window;/, "no name is unpacked from window");
  });

  test("app.jsx takes every screen by import, and each of those screens exports its component", () => {
    const app = readFileSync(resolve(SRC_ROOT, "app.jsx"), "utf8").replace(/\/\/[^\n]*/g, "");
    const imports = [...app.matchAll(/import \{ (Screen\w+) \} from "\.\/screens\/([\w-]+)\.js";/g)];

    assert.ok(imports.length > 0, "app.jsx imports no screen — the check would be vacuous");
    assert.doesNotMatch(app, /window\.Screen[A-Z]/);
    for (const [, name, file] of imports) {
      const screen = readFileSync(resolve(SRC_ROOT, "screens", `${file}.jsx`), "utf8");

      assert.ok(screen.includes(`export { ${name} };`), `${file}.jsx exports ${name}`);
    }
  });

  // each file is built alone, so the build never looks inside ui.jsx — this is the check that a name exists there
  test("every name a client file imports from ui.js is a name ui.jsx exports", () => {
    const exported = new Set(getNames(uiSource, "export {"));
    const screens = readdirSync(resolve(SRC_ROOT, "screens")).filter((file) => file.endsWith(".jsx"));
    let importCount = 0;

    for (const file of [...MOVED_SHELL_FILES, ...screens.map((screen) => `screens/${screen}`)]) {
      const source = readFileSync(resolve(SRC_ROOT, file), "utf8");
      for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\.?\/ui\.js";/g)) {
        const names = (match[1] ?? "").split(",").map((name) => name.trim().split(/\s+as\s+/)[0] ?? "").filter((name) => name !== "");

        importCount += names.length;
        assert.deepEqual(names.filter((name) => !exported.has(name)), [], `${file} imports a name ui.jsx does not export`);
      }
    }

    assert.ok(importCount > 0, "no import from ui.js was found — the check would be vacuous");
  });

  test("every moved screen is a screen file", () => {
    const files = readdirSync(resolve(SRC_ROOT, "screens"));

    assert.deepEqual(MOVED_SCREENS.filter((file) => !files.includes(file)), []);
  });
});

describe("client modules · imports between screen files", () => {
  const screens = readdirSync(resolve(SRC_ROOT, "screens")).filter((file) => file.endsWith(".jsx"));
  // file → [neighbour file, names imported from it]
  const imports = new Map(
    screens.map((file) => {
      const source = readFileSync(resolve(SRC_ROOT, "screens", file), "utf8");
      const found = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/([\w-]+)\.js";/g)].map((match): [string, string[]] => [
        `${match[2]}.jsx`,
        (match[1] ?? "").split(",").map((name) => name.trim().split(/\s+as\s+/)[0] ?? "").filter((name) => name !== ""),
      ]);
      return [file, found] as const;
    }),
  );

  // each file is built alone and the test sandboxes answer such an import through window → a misspelt name shows only here
  test("every name a screen file imports from another is a name that file exports", () => {
    let importCount = 0;
    for (const [file, found] of imports) {
      for (const [neighbour, names] of found) {
        const source = readFileSync(resolve(SRC_ROOT, "screens", neighbour), "utf8");
        const exported = new Set(getNames(source, "export {").map((name) => name.split(/\s+as\s+/).pop() ?? ""));

        importCount += names.length;
        assert.deepEqual(names.filter((name) => !exported.has(name)), [], `screens/${file} imports a name screens/${neighbour} does not export`);
      }
    }

    assert.ok(importCount > 0, "no import between screen files was found — the check would be vacuous");
  });

  test("no two screen files import each other", () => {
    for (const [file, found] of imports) {
      for (const [neighbour] of found) {
        const back = (imports.get(neighbour) ?? []).map(([name]) => name);
        assert.ok(!back.includes(file), `screens/${file} and screens/${neighbour} import each other`);
      }
    }
  });
});
