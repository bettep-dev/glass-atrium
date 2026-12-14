// App shell — the monitor's own client scripts load as modules, in the order the build lists them.
// Runner: npx tsx --test test/app-shell.module-scripts.static.test.ts
//
// Browserless: index.html markup against package.json's build:jsx. Whether the page then runs is the e2e suites.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseHtml } from "node-html-parser";

const MONITOR_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scripts = parseHtml(readFileSync(resolve(MONITOR_ROOT, "public/index.html"), "utf8")).querySelectorAll("script");
const buildJsx = (JSON.parse(readFileSync(resolve(MONITOR_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts["build:jsx"];

// the monitor's own code: built screens (dist/) and the plain data scripts (src/); everything else is vendored or a loader
const isOwnScript = (src: string): boolean => src.startsWith("dist/") || src.startsWith("src/");
const ownScripts = scripts.filter((node) => isOwnScript(node.getAttribute("src") ?? ""));
const builtSrcs = ownScripts.map((node) => node.getAttribute("src") ?? "").filter((src) => src.startsWith("dist/"));

describe("app shell · own client scripts", () => {
  test("every own script loads as a module", () => {
    assert.ok(ownScripts.length > 0, "index.html loads the monitor's own scripts");
    for (const node of ownScripts) {
      assert.equal(node.getAttribute("type"), "module", `${node.getAttribute("src")} loads as a module`);
    }
  });

  test("a vendored script or a loader stays a plain script, so it has run before the first module", () => {
    const plain = scripts.filter((node) => node.hasAttribute("src") && !isOwnScript(node.getAttribute("src") ?? ""));
    assert.ok(plain.length > 0);
    for (const node of plain) {
      assert.notEqual(node.getAttribute("type"), "module", `${node.getAttribute("src")} stays a plain script`);
    }
  });

  test("the build emits modules, one for each built script the page loads", () => {
    assert.match(buildJsx, /--format=esm\b/);
    assert.doesNotMatch(buildJsx, /--bundle\b/, "each file is built alone, so dist/ keeps one file per source");

    const entries = buildJsx.split(" ").filter((part) => part.startsWith("public/src/") && part.endsWith(".jsx"));
    const expected = entries.map((entry) => entry.replace("public/src/", "dist/").replace(/\.jsx$/, ".js")).sort();
    assert.deepEqual([...builtSrcs].sort(), expected);
  });

  test("the shell loads the shared pieces before the screens and the app last", () => {
    const at = (src: string): number => builtSrcs.indexOf(src);
    const screens = builtSrcs.filter((src) => src.startsWith("dist/screens/"));

    assert.ok(at("dist/tweaks-panel.js") < at("dist/ui.js"));
    for (const screen of screens) {
      assert.ok(at("dist/ui.js") < at(screen), `${screen} loads after dist/ui.js`);
    }
    assert.equal(at("dist/app.js"), builtSrcs.length - 1);
  });
});

// Module scripts let the page reach its load event before the first render; a face fetched only then arrives
// after text was laid out in the fallback, and every row re-wraps once.
describe("app shell · faces of the first paint", () => {
  const page = parseHtml(readFileSync(resolve(MONITOR_ROOT, "public/index.html"), "utf8"));
  const preloads = page.querySelectorAll('link[rel="preload"][as="font"]');
  const fontsCss = readFileSync(resolve(MONITOR_ROOT, "public/styles/fonts.css"), "utf8");

  test("the sans and the mono face are fetched while the page loads", () => {
    const hrefs = preloads.map((node) => node.getAttribute("href") ?? "");

    assert.equal(hrefs.filter((href) => /PretendardVariable\.woff2$/.test(href)).length, 1, "the sans face");
    assert.equal(hrefs.filter((href) => /jetbrains-mono-latin-wght-normal\.woff2$/.test(href)).length, 1, "the mono face");
  });

  test("every preloaded face is a file a @font-face rule names, fetched the way a face is", () => {
    for (const node of preloads) {
      const href = node.getAttribute("href") ?? "";
      assert.ok(fontsCss.includes(`url("../${href}")`), `${href} is not a face fonts.css names`);
      assert.doesNotThrow(() => readFileSync(resolve(MONITOR_ROOT, "public", href)), `${href} is not on disk`);
      // a face is fetched without credentials — a preload that omits crossorigin is fetched twice
      assert.ok(node.hasAttribute("crossorigin"), `${href} preloads without crossorigin`);
      assert.equal(node.getAttribute("type"), "font/woff2");
    }
  });
});
