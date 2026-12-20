// Source-contract assertions over public/src/screens/architecture.jsx — a text read of the
// shipped screen, not a render. Two clause kinds live here: ABSENCE of a construct the screen
// must no longer carry, and SURVIVAL of a rule that a nearby deletion can take with it.
// Runner: npx tsx --test test/architecture.source-contract.static.test.ts
//
// The screen is a browser JSX module: it sits outside the tsx --test import path and outside
// tsconfig's include, so neither an import nor a type check reaches it — reading the text is
// what is left.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCREEN_SRC = readFileSync(
  fileURLToPath(new URL("../public/src/screens/architecture.jsx", import.meta.url)),
  "utf8",
);

// Traces the removed interactive legend (collapsible · focus · hit) could leave — style selectors · state classes · components · state hooks.
// The caption's static swatch legend (.arch-legend · .arch-legend-item · .arch-legend-swatch) is current and out of scope.
const LEGEND_TOKENS = [
  ".arch-legend-details",
  ".arch-legend-grid",
  ".arch-legend-swatch-box",
  ".arch-legend-swatch-line",
  ".arch-mermaid-canvas.legend-focus",
  "legend-focus",
  "legend-hit",
  "legendFocus",
  "legendUsedSets",
  "LegendDetails",
  "LegendBlock",
];

// If the screen re-judged a verdict the server already emits, the same input would have two answers.
// Instead of chasing the comparison expression with a regex, measure the absence of its ingredients — if the screen reads staleness nowhere,
// an expression comparing it to cadence can't exist, and this assertion doesn't wobble with formatting changes.
const CLIENT_THRESHOLD_TOKENS = [
  "staleness_minutes",
  "daemonEffectiveTone",
];

function countOccurrences(haystack: string, needle: string): number {
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    n += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

test("no rule or wiring of the retired interactive legend survives in the screen source", () => {
  const residue = LEGEND_TOKENS.map(
    (token) => [token, countOccurrences(SCREEN_SRC, token)] as const,
  ).filter(([, count]) => count > 0);

  assert.deepEqual(
    residue.map(([token]) => token),
    [],
    `retired legend residue in architecture.jsx: ${residue.map(([t, c]) => `${t}×${c}`).join(", ")}`,
  );
});

// This rule lives in the **same inline <style> block** as the legend rules, so removing the legend could easily take it along.
// The JS-side second safeguard (svgEl.style.maxWidth) sits after `if (!window.svgPanZoom) return;`
// and evaporates when that script fails to load, so this CSS is the only always-on safeguard against mermaid's inline max-width stamp.
// A green-to-green regression lock, not an AC.
test("the canvas svg width override survives legend excision", () => {
  // scoped to the diagram host's svg → the zoom controls' icons keep their own size
  const rule = SCREEN_SRC.match(/"\.arch-mermaid-canvas \.arch-mermaid-host > svg \{[^"]*"/);

  assert.ok(rule, "the canvas diagram-svg rule must still be declared in the inline style block");
  assert.match(rule[0], /max-width:\s*none\s*!important/);
  assert.match(rule[0], /width:\s*100%\s*!important/);
});

test("no cadence-vs-staleness comparison survives in the screen source", () => {
  const residue = CLIENT_THRESHOLD_TOKENS.map(
    (token) => [token, countOccurrences(SCREEN_SRC, token)] as const,
  ).filter(([, count]) => count > 0);

  assert.deepEqual(
    residue.map(([token]) => token),
    [],
    `staleness re-computation residue in architecture.jsx: ${residue.map(([t, c]) => `${t}\u00d7${c}`).join(", ")}`,
  );
});

// ui.jsx Badge keeps the label neutral and carries the tone on its glyph — a status badge without one carries no tone at all.
test("no status badge drops its glyph, which would leave its status without a tone cue", () => {
  const offenders = (SCREEN_SRC.match(/<Badge\b[^>]*>/g) || []).filter(
    (tag) => tag.includes('role="status"') && tag.includes("glyph={false}"),
  );

  assert.deepEqual(offenders, []);
});

// Counts alert slots by name — counting by number would pass even if one slot were removed and another added.
test("alert role is declared by the alarm row only — region and page failures use the shared atoms", () => {
  const declarers = SCREEN_SRC.split(/^function /m)
    .slice(1)
    .filter((block) => block.includes('role="alert"'))
    .map((block) => block.slice(0, block.indexOf("(")));

  assert.deepEqual(declarers.sort(), ["AlarmRowAR"]);
});

// fs-micro is the retired type step, now an alias of fs-meta — the screen names the meta step directly, by class or by variable
test("no text on the screen is set at the micro type step", () => {
  const sites = SCREEN_SRC.split("\n")
    .map((line, i) => [i + 1, line] as const)
    .filter(([, line]) => line.includes("fs-micro"));

  assert.deepEqual(
    sites.map(([n]) => n),
    [],
    `fs-micro in architecture.jsx: ${sites.map(([n, l]) => `${n}: ${l.trim()}`).join(" | ")}`,
  );
});
