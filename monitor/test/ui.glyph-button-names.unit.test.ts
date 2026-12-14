// Every glyph button in the client source says what it does twice: an aria-label for a screen reader and a title for a pointer —
// a square with no word has no other way to name its act. Source scan, no browser.
// Runner: npx tsx --test test/ui.glyph-button-names.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, relative, resolve } from "node:path";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
// the scan must see the buttons this suite exists for — a floor well under today's count, so a broken scan fails instead of passing empty
const MIN_GLYPH_BUTTONS = 15;

function listJsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return listJsx(path);
    return entry.name.endsWith(".jsx") ? [path] : [];
  });
}

// the opening tag that starts at `from` — up to the first `>` outside a {…} expression and outside a quoted string
function readOpeningTag(source: string, from: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < source.length; i++) {
    const char = source[i]!;
    if (quote) {
      if (char === quote && source[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    else if (char === ">" && depth === 0) return source.slice(from, i + 1);
  }
  throw new Error(`unterminated tag at offset ${from}`);
}

// true when a quoted class list in the tag's className carries both tokens — a conditional className counts by any of its branches
function isGlyphButton(tag: string): boolean {
  const className = tag.match(/\bclassName=(?:"([^"]*)"|\{([\s\S]*?)\}(?=\s|\/?>))/);
  if (!className) return false;
  const lists = className[1] !== undefined ? [className[1]] : [...className[2]!.matchAll(/(["'`])((?:(?!\1).)*)\1/g)].map((m) => m[2]!);
  return lists.some((list) => {
    const tokens = list.split(/\s+/);
    return tokens.includes("btn") && tokens.includes("icon");
  });
}

type GlyphButton = { at: string; tag: string; body: string };

function readGlyphButtons(): GlyphButton[] {
  return listJsx(SRC).flatMap((path) => {
    const source = readFileSync(path, "utf8");
    return [...source.matchAll(/<button\b/g)].map((m) => ({ offset: m.index ?? 0, tag: readOpeningTag(source, m.index ?? 0) }))
      .filter(({ tag }) => isGlyphButton(tag))
      .map(({ offset, tag }) => ({
        at: `${relative(SRC, path)}:${source.slice(0, offset).split("\n").length}`,
        tag,
        // what the button draws: from the end of its opening tag to its closing tag (a glyph button nests no button)
        body: source.slice(offset + tag.length, source.indexOf("</button>", offset + tag.length)),
      }));
  });
}

const BUTTONS = readGlyphButtons();

test("the scan finds the client's glyph buttons", () => {
  assert.ok(BUTTONS.length >= MIN_GLYPH_BUTTONS, `found ${BUTTONS.length} glyph buttons, expected at least ${MIN_GLYPH_BUTTONS}`);
  assert.ok(BUTTONS.some(({ at }) => at.startsWith("ui.jsx:")), "the shared atoms are among them");
});

test("every glyph button carries an aria-label and a title", () => {
  const unnamed = BUTTONS.filter(({ tag }) => !/\baria-label=/.test(tag) || !/\btitle=/.test(tag))
    .map(({ at, tag }) => `${at} lacks ${[/\baria-label=/.test(tag) ? null : "aria-label", /\btitle=/.test(tag) ? null : "title"].filter(Boolean).join(" + ")}`);
  assert.deepEqual(unnamed, []);
});

// one glyph size for every glyph button (design.md §7.4 · §7.15): the Icon atom's default 16, or 16 named
test("every glyph button draws its glyph at 16", () => {
  const sized = BUTTONS.flatMap(({ at, body }) => [...body.matchAll(/<\w*Icon\w*\b[^>]*?\bsize=\{([^}]*)\}/g)].map((m) => ({ at, size: m[1]!.trim() })));
  assert.ok(sized.length >= MIN_GLYPH_BUTTONS, `read ${sized.length} sized glyphs`);
  assert.deepEqual(sized.filter(({ size }) => size !== "16").map(({ at, size }) => `${at} draws ${size}`), []);
});
