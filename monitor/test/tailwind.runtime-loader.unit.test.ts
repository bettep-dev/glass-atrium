// tailwind-runtime-loader.js: what window.ensureDocTailwind() does when one of its two script loads fails.
// The loader runs in a node:vm sandbox whose document answers each inserted script with a load or an error; no browser.
// Runner: npx tsx --test test/tailwind.runtime-loader.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const LOADER_SRC = readFileSync(resolve(PUBLIC_ROOT, "tailwind-runtime-loader.js"), "utf8");
const PROVENANCE = JSON.parse(readFileSync(resolve(PUBLIC_ROOT, "assets/vendor/tailwindcss-play-cdn.provenance.json"), "utf8")) as { bundle_file: string };
const CONFIG = "tailwind-config.js";
const RUNTIME = `assets/vendor/${PROVENANCE.bundle_file}`;
const THEME = { theme: "the shell's" };

type Listener = () => void;
type Script = { src: string; async: boolean; addEventListener: (name: string, fn: Listener) => void };
type Page = { window: { ensureDocTailwind: () => Promise<void>; tailwind?: object; TAILWIND_CONFIG: unknown }; builds: unknown[]; warnings: string[]; inserted: string[] };

/** The vendored runtime as the loader meets it: nothing is drawn when it starts, and each config assignment is a build. */
function createRuntime(builds: unknown[]): object {
  return {
    set config(theme: unknown) {
      builds.push(theme);
    },
  };
}

/** A page whose inserted scripts end as `failing` says: a src listed there fires error, any other fires load. */
function loadPage(failing: string[]): Page {
  const builds: unknown[] = [];
  const warnings: string[] = [];
  const inserted: string[] = [];
  const window: Page["window"] = { ensureDocTailwind: () => Promise.resolve(), TAILWIND_CONFIG: THEME };
  const document = {
    createElement: (): Script => {
      const listeners: Record<string, Listener> = {};
      return { src: "", async: true, addEventListener: (name, fn) => { listeners[name] = fn; }, ...{ listeners } } as Script;
    },
    head: {
      appendChild: (el: Script & { listeners: Record<string, Listener> }) => {
        inserted.push(el.src);
        const isRuntime = el.src !== CONFIG;
        // the runtime defines window.tailwind when it runs
        if (isRuntime && !failing.includes(el.src)) window.tailwind = createRuntime(builds);
        queueMicrotask(() => el.listeners[failing.includes(el.src) ? "error" : "load"]?.());
      },
    },
  };
  vm.runInNewContext(LOADER_SRC, { window, document, console: { warn: (line: string) => warnings.push(line) }, Promise, Error });
  return { window, builds, warnings, inserted };
}

describe("ensureDocTailwind", () => {
  test("both loads succeed: the runtime builds once with the shell's theme and nothing is logged", async () => {
    const page = loadPage([]);
    await page.window.ensureDocTailwind();

    assert.deepEqual(page.inserted, [CONFIG, RUNTIME], "the theme file is inserted first");
    assert.deepEqual(page.builds, [THEME]);
    assert.deepEqual(page.warnings, []);
  });

  test("the theme file fails: the runtime builds at once on its default theme, and the line names the file and the whole page", async () => {
    const page = loadPage([CONFIG]);
    await page.window.ensureDocTailwind();

    assert.equal(page.builds.length, 1, "the runtime draws nothing until a config is assigned");
    assert.deepEqual(Object.keys(page.builds[0] as object), [], "an empty config leaves the default theme in force");
    assert.equal(page.warnings.length, 1);
    assert.match(page.warnings[0] ?? "", /^\[tailwind-runtime-loader\] tailwind-config\.js did not load — .*default theme.*whole page/);
  });

  test("the runtime fails: the line names it and says the document's own utilities stay unstyled", async () => {
    const page = loadPage([RUNTIME]);
    await page.window.ensureDocTailwind();

    assert.equal(page.window.tailwind, undefined);
    assert.equal(page.warnings.length, 1);
    assert.ok((page.warnings[0] ?? "").startsWith(`[tailwind-runtime-loader] ${RUNTIME} did not load — `));
    assert.match(page.warnings[0] ?? "", /stay unstyled$/);
  });

  test("both fail: one line, for the runtime, since nothing writes the rules either way", async () => {
    const page = loadPage([CONFIG, RUNTIME]);
    await page.window.ensureDocTailwind();

    assert.equal(page.warnings.length, 1);
    assert.match(page.warnings[0] ?? "", /stay unstyled$/);
  });

  test("a second call returns the first call's promise and inserts nothing more", async () => {
    const page = loadPage([]);
    const first = page.window.ensureDocTailwind();

    assert.equal(page.window.ensureDocTailwind(), first);
    await first;
    assert.equal(page.inserted.length, 2);
  });
});
