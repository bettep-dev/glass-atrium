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

// the declarations of every flat rule whose selector list names `selector` exactly
function getBodies(css: string, selector: string): string[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1]!.split(",").some((s) => s.trim() === selector)).map((m) => m[2]!);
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

test("on a phone a segmented choice and a System map part row's open glyph reach the 44 tap target", () => {
  const phone = splitMedia(BASE_CSS, /\(max-width:\s*640px\)/).inside;
  const seg = getBodies(phone, ".seg button").map((body) => getDecl(body, "min-height"));
  const open = getBodies(phone, ".arch-part-row > .btn.icon").map((body) => [getDecl(body, "width"), getDecl(body, "height")]);
  assert.deepEqual([seg, open], [[PHONE_TARGET], [[PHONE_TARGET, PHONE_TARGET]]]);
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
