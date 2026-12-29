// tailwind-runtime-loader.js: what window.ensureDocTailwind() hands the runtime, and what it does when one of its two scripts does not load or does not run.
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
// the box around the document container (clauded-docs.jsx → ViewerBodyCD), at no weight of its own
const DOC_SCOPE = ":where(.doc-fs-body-inner)";
// the name the vendored runtime writes the page's class names to and reads them back from
const CLASS_NAMES = "/template.html";

type Listener = () => void;
type Script = { src: string; async: boolean; addEventListener: (name: string, fn: Listener) => void };
/** How a script ends: "error" — it does not arrive; "broken" — it arrives, does not parse or throws, and load fires all the same. */
type Failure = "error" | "broken";
type Build = { theme?: unknown; important?: unknown };
type Page = { window: { ensureDocTailwind: () => Promise<void>; tailwind?: object; TAILWIND_CONFIG?: unknown; [CLASS_NAMES]?: string }; builds: Build[]; warnings: string[]; inserted: string[] };

/** The vendored runtime as the loader meets it: nothing is drawn when it starts, and each config assignment is a build. */
function createRuntime(builds: Build[]): object {
  return {
    set config({ theme, important }: Build) {
      builds.push({ theme, important });
    },
  };
}

/** A page whose inserted scripts end as `failures` says; a src it does not list loads and runs. */
function loadPage(failures: Record<string, Failure> = {}): Page {
  const builds: Build[] = [];
  const warnings: string[] = [];
  const inserted: string[] = [];
  const window: Page["window"] = { ensureDocTailwind: () => Promise.resolve() };
  const document = {
    createElement: (): Script => {
      const listeners: Record<string, Listener> = {};
      return { src: "", async: true, addEventListener: (name, fn) => { listeners[name] = fn; }, ...{ listeners } } as Script;
    },
    head: {
      appendChild: (el: Script & { listeners: Record<string, Listener> }) => {
        inserted.push(el.src);
        const failure = failures[el.src];
        // a script that runs defines its one global
        if (!failure && el.src === CONFIG) window.TAILWIND_CONFIG = THEME;
        if (!failure && el.src === RUNTIME) window.tailwind = createRuntime(builds);
        queueMicrotask(() => el.listeners[failure === "error" ? "error" : "load"]?.());
      },
    },
  };
  vm.runInNewContext(LOADER_SRC, { window, document, console: { warn: (line: string) => warnings.push(line) }, Promise });
  return { window, builds, warnings, inserted };
}

describe("ensureDocTailwind", () => {
  test("both loads succeed: the runtime builds once with the shell's theme, tied to the document, and nothing is logged", async () => {
    const page = loadPage();
    await page.window.ensureDocTailwind();

    assert.deepEqual(page.inserted, [CONFIG, RUNTIME], "the theme file is inserted first");
    assert.deepEqual(page.builds, [{ ...THEME, important: DOC_SCOPE }]);
    assert.deepEqual(page.warnings, []);
  });

  const rows: { condition: string; failure: Failure; said: string }[] = [
    { condition: "does not load", failure: "error", said: "did not load" },
    { condition: "loads but does not run", failure: "broken", said: "loaded but did not run" },
  ];
  for (const { condition, failure, said } of rows) {
    test(`the theme file ${condition}: the runtime builds at once on its default theme, tied to the document, and the line names the file and the document`, async () => {
      const page = loadPage({ [CONFIG]: failure });
      await page.window.ensureDocTailwind();

      assert.deepEqual(page.builds, [{ theme: undefined, important: DOC_SCOPE }], "one build that names no theme: the default stays in force");
      assert.equal(page.warnings.length, 1);
      assert.ok((page.warnings[0] ?? "").startsWith(`[tailwind-runtime-loader] ${CONFIG} ${said} — `), page.warnings[0]);
      assert.match(page.warnings[0] ?? "", /default theme.*styles the document$/);
    });

    test(`the runtime ${condition}: the line names it and says the document's own utilities stay unstyled`, async () => {
      const page = loadPage({ [RUNTIME]: failure });
      await page.window.ensureDocTailwind();

      assert.deepEqual(page.builds, []);
      assert.equal(page.warnings.length, 1);
      assert.ok((page.warnings[0] ?? "").startsWith(`[tailwind-runtime-loader] ${RUNTIME} ${said} — `), page.warnings[0]);
      assert.match(page.warnings[0] ?? "", /stay unstyled$/);
    });
  }

  test("both fail: one line, for the runtime, since nothing writes the rules either way", async () => {
    const page = loadPage({ [CONFIG]: "error", [RUNTIME]: "error" });
    await page.window.ensureDocTailwind();

    assert.equal(page.warnings.length, 1);
    assert.match(page.warnings[0] ?? "", /stay unstyled$/);
  });

  test("a second call returns the first call's promise and inserts nothing more", async () => {
    const page = loadPage();
    const first = page.window.ensureDocTailwind();

    assert.equal(page.window.ensureDocTailwind(), first);
    await first;
    assert.equal(page.inserted.length, 2);
  });

  const retries: { condition: string; failures: Record<string, Failure> }[] = [
    { condition: "neither script loaded", failures: { [CONFIG]: "error", [RUNTIME]: "error" } },
    { condition: "the runtime did not load", failures: { [RUNTIME]: "error" } },
    { condition: "the runtime loaded but did not run", failures: { [RUNTIME]: "broken" } },
    { condition: "the theme file did not load", failures: { [CONFIG]: "error" } },
  ];
  for (const { condition, failures } of retries) {
    test(`${condition}: the next document asks again for what is missing alone, and is styled with the shell's theme`, async () => {
      const page = loadPage(failures);
      const missing = Object.keys(failures);
      await Promise.all([page.window.ensureDocTailwind(), page.window.ensureDocTailwind()]);
      assert.equal(page.inserted.length, 2, "documents opened together share one load");

      for (const src of missing) delete failures[src];
      await page.window.ensureDocTailwind();
      assert.deepEqual(page.inserted.slice(2), missing);
      assert.equal(page.builds.at(-1)?.theme, THEME.theme);

      await page.window.ensureDocTailwind();
      assert.equal(page.inserted.length, 2 + missing.length, "once both ran, nothing is asked for again");
    });
  }
});

describe("the runtime is given the class names whose rule stays on their element and what it holds", () => {
  const rows: { name: string; found: string[]; isGiven: boolean }[] = [
    {
      name: "a name with no bracket, or with one in its value alone",
      found: ["p-4", "-mt-2", "md:hover:bg-blue-500/50", "!max-w-3xl", "w-[10px]", "[color:red]", "bg-[url(https://x.example/a.png?a=1&b=2)]", "group-hover/side:block"],
      isGiven: true,
    },
    {
      name: "a bracket variant that starts at the element",
      found: ["[&_p]:mt-2", "[&>li:not(:last-child)]:border-b", "md:[&[data-tone=warn]]:p-2", "group-[.is-open]:block", "group-[&:hover]/side:block", "has-[img,video]:p-0", "group-has-[img,video]:p-0", "data-[state=open]:block", "aria-[sort='ascending']:underline"],
      isGiven: true,
    },
    {
      name: "a bracket variant that ends at the element, behind a combinator",
      found: ["[.is-open_&]:block", "[.card:hover_&]:underline", "[[data-tone='a,b']_&]:p-2", "[ul>&]:mt-2", "md:[:is(.a,.b)~&]:p-2", "group-[:nth-of-type(3)_&]:block", "peer-[.is-checked+&]/side:p-2"],
      isGiven: true,
    },
    { name: "a bracket variant that is a condition", found: ["min-[900px]:grid-cols-2", "supports-[display:grid]:grid", "supports-[(display:grid)_and_(gap:1px)]:grid", "supports-[selector(:focus-visible)]:p-2", "[@media_print]:hidden", "[@media(min-width:900px)]:flex"], isGiven: true },
    { name: "a bracket variant that uses its element anywhere but at its start or its end", found: ["[:not(&)]:hidden", "md:[:not(&)]:hidden", "[&:hover_&]:p-2", "group-[:not(&)]:hidden", "[.a_&_p]:hidden", "[.a&]:hidden", "[@media_print_&]:hidden", "[_@media_print_&]:hidden", "data-[x_&]:hidden"], isGiven: false },
    { name: "a bracket variant that lists selectors for its element or its group", found: ["group-[&,.b]:hidden", "peer-[.is-checked,]:peer-focus:hidden", "group-[,.b_&]:hidden", "group-[.a,.b_&]:hidden", "peer-[.a:is(.b,.c),.d_&]/side:p-2", "[.a,.b_&]:hidden"], isGiven: false },
    { name: "a bracket variant that reaches into the runtime's own mark for a group", found: ["[&:merge(.a,,.b)]:hidden", "group-[&_:merge(.a)]:hidden", "[:merge(.a)_&]:hidden", "group-[(,.b)]:hidden", "group-[_(,.b)]:hidden", "peer-[&(.a)]/side:hidden"], isGiven: false },
    { name: "a bracket variant that is another at-rule", found: ["[@keyframes_spin]:hidden", "[@font-face]:[font-family:Pretendard]", "[@media-x]:p-2"], isGiven: false },
    { name: "a bracket variant that leaves a quote, a bracket or a comment open, or a comma in an attribute", found: ["data-[x],*[y]:hidden", "has-[a),_b]:p-0", "[&[title='a]]:p-0", "[&/*,*/_p]:p-0", "[&_a\\)]:p-0", "[&[title=a,b]]:p-0"], isGiven: false },
    { name: "a brace anywhere", found: ["[--x:{}]", "content-['}']", "[@media(any-hover:hover){&:hover}]:flex"], isGiven: false },
    { name: "a url( left open", found: ["bg-[url(a.png]", "md:[--x:url(]", "[&_p]:bg-[url('a]"], isGiven: false },
    { name: "a support condition that names no property", found: ["supports-[_]:flex", "supports-[\u00a0]:flex", "supports-[:hover]:p-2", "[@supports_not_(:x)]:p-2", "[@supports(:x)]:p-2"], isGiven: false },
  ];
  for (const { name, found, isGiven } of rows) {
    test(`${name}: ${isGiven ? "given" : "not given"}`, () => {
      const { window } = loadPage();
      window[CLASS_NAMES] = found.join(" ");

      assert.deepEqual(window[CLASS_NAMES]?.split(" "), isGiven ? found : [""]);
    });
  }
});
