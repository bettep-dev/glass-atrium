// The committed public/styles/tailwind.css is what `npm run build:css` produces from the current sources.
// A class added to public/src without a rebuild ships unstyled, silently — this rebuilds into a temp file and compares.
// Runner: npx tsx --test test/tailwind.static-css.unit.test.ts (offline; needs the tailwindcss dev dependency)

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const TAILWIND_CSS_DIR_PREFIX = "tailwind-css-";

const MONITOR_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMMITTED = resolve(MONITOR_ROOT, "public", "styles", "tailwind.css");
const PACKAGE = JSON.parse(readFileSync(resolve(MONITOR_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };

const workDir = mkdtempSync(join(tmpdir(), TAILWIND_CSS_DIR_PREFIX));

after(() => {
  deleteTempDirectory(workDir, TAILWIND_CSS_DIR_PREFIX);
});

/** The build:css command with its output pointed at `out`; the npm script stays the one source of the flags. */
function rebuild(out: string): string {
  const [bin, ...args] = PACKAGE.scripts["build:css"].split(/\s+/);
  const at = args.indexOf("--output");
  assert.ok(bin === "tailwindcss" && at !== -1, `build:css is no longer "tailwindcss … --output <file>": ${PACKAGE.scripts["build:css"]}`);
  args[at + 1] = out;
  execFileSync(resolve(MONITOR_ROOT, "node_modules", ".bin", bin), args, { cwd: MONITOR_ROOT, stdio: "pipe" });
  return readFileSync(out, "utf8");
}

describe("the static Tailwind CSS matches its sources", () => {
  test("npm run build:css reproduces the committed public/styles/tailwind.css byte for byte", () => {
    const fresh = rebuild(join(workDir, "tailwind.css"));
    assert.ok(fresh === readFileSync(COMMITTED, "utf8"), "public/styles/tailwind.css is stale — run `npm run build:css` in monitor/ and commit the result");
  });

  // a tone variable picks the colour at run time (`text-${tone}`) → no literal for the scan; the config's safelist covers each theme colour
  test("every theme colour has its text utility, the ones only a tone variable names included", () => {
    const css = readFileSync(COMMITTED, "utf8");
    const config = readFileSync(resolve(MONITOR_ROOT, "public", "tailwind-config.js"), "utf8");
    const colors = [...config.slice(config.indexOf("colors:"), config.indexOf("padding:")).matchAll(/^\s+([a-z]+):\s*\{ DEFAULT/gm)].map((m) => m[1]);
    assert.ok(colors.length >= 10, `read only ${colors.length} theme colours from tailwind-config.js`);
    assert.deepEqual(colors.filter((color) => !new RegExp(`^\\.text-${color} \\{`, "m").test(css)), []);
  });
});
