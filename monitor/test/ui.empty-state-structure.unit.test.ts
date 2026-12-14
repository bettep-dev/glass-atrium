// Every empty screen, list and table state is the shared EmptyState atom with its whole structure (design.md §7.10 · §12.5):
// a title and one description sentence at every call site, the icon by the atom, at most one action. Source scan, no browser.
// Runner: npx tsx --test test/ui.empty-state-structure.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, relative, resolve } from "node:path";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
// a floor well under today's count, so a broken scan fails instead of passing empty
const MIN_CALL_SITES = 40;
// the atom itself and the screen wrappers that forward both props to it
const EMPTY_TAG = /<(?:window\.UI\.)?(EmptyState|EmptyStateC|EmptyCardI)\b/g;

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

type CallSite = { at: string; name: string; tag: string };

function readCallSites(): CallSite[] {
  return listJsx(SRC).flatMap((path) => {
    const source = readFileSync(path, "utf8");
    return [...source.matchAll(EMPTY_TAG)].map((m) => ({
      at: `${relative(SRC, path)}:${source.slice(0, m.index ?? 0).split("\n").length}`,
      name: m[1]!,
      tag: readOpeningTag(source, m.index ?? 0),
    }));
  });
}

const hasProp = (tag: string, prop: string) => new RegExp(`[\\s}]${prop}=`).test(tag);
// a spread hands the props on from a helper that builds both (`{...describeRunHistoryEmptyW(…)}`, `{...emptyMessage}`, `{...head}`)
const hasSpread = (tag: string) => /\{\s*\.\.\./.test(tag);

const sites = readCallSites();

test("the scan sees the empty states it exists for", () => {
  assert.ok(sites.length >= MIN_CALL_SITES, `found ${sites.length} empty-state call sites`);
});

test("every empty state names what is missing: a title, or the no-results kind that carries the fixed one", () => {
  const untitled = sites.filter(({ tag }) => !hasProp(tag, "message") && !/kind="no-results"/.test(tag) && !hasSpread(tag));
  assert.deepEqual(untitled.map(({ at }) => at), []);
});

test("every empty state carries its one description sentence", () => {
  // the no-results kind falls back to the atom's fixed sentence; the instrumentation card form defaults to its window sentence
  const bare = sites.filter(({ name, tag }) => !hasProp(tag, "hint") && !/kind="no-results"/.test(tag) && !hasSpread(tag) && name !== "EmptyCardI");
  assert.deepEqual(bare.map(({ at }) => at), []);
});

test("an empty state offers at most one action", () => {
  const doubled = sites.filter(({ tag }) => hasProp(tag, "action") && hasProp(tag, "onReset"));
  assert.deepEqual(doubled.map(({ at }) => at), []);
});

test("no screen draws an empty line of its own with the atom's class", () => {
  const direct = listJsx(SRC).filter((path) => !path.endsWith("/ui.jsx"))
    .flatMap((path) => [...readFileSync(path, "utf8").matchAll(/className=(["'`])[^"'`]*(?<![\w-])placeholder(?![\w-])[^"'`]*\1/g)].map(() => relative(SRC, path)));
  assert.deepEqual(direct, []);
});
