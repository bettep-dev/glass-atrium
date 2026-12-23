// Unit tests for the F12 review-flag REASON rendering in
// public/src/ui.jsx (window.UI.reviewFlagReasons + REVIEW_FLAG_REASON_ORDER
// + REVIEW_FLAG_REASON_META).
// Runner: npx tsx --test test/ui.review-flag-reasons.unit.test.ts
//
// ui.jsx is a browser module (top-level `const { useEffect } = React`, JSX,
// window export) outside the plain tsx --test import path. To exercise the
// ACTUAL shipped logic (not a drift-prone copy), the test esbuild-transforms
// public/src/ui.jsx in-process and evaluates the IIFE in a node:vm sandbox with
// minimal React/window stubs, then asserts against the real exported function.
// The label map is additionally paired against the recorder's own vocabulary
// declaration, so a recorder token without a monitor label fails here.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");
const RECORDER_LIB = resolve(__dirname, "../../hooks/lib/review-flag-reasons.sh");

type Reason = { key: string; label: string; title: string };
interface ReviewRow {
  review_flag?: boolean | null;
  review_flag_reasons?: unknown;
}
interface UiExport {
  reviewFlagReasons: (row: ReviewRow | null | undefined) => Reason[];
  REVIEW_FLAG_REASON_ORDER: string[];
  REVIEW_FLAG_REASON_META: Record<string, { label: string; title: string }>;
}

// Build the bundle once and evaluate it in a sandbox — the real window.UI.
async function loadUi(): Promise<UiExport> {
  const built = await esbuild.build({
    entryPoints: [UI_SRC],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2022",
    format: "iife",
  });
  const code = built.outputFiles[0].text;

  const windowStub: Record<string, unknown> = {};
  // React stub — every accessed prop returns a no-op factory; module-eval only
  // touches React.createElement inside (uninvoked) component bodies.
  const reactStub = new Proxy(
    { createElement: () => ({}), Fragment: "frag" },
    { get: (t: Record<string, unknown>, p: string) => (p in t ? t[p] : () => ({})) },
  );
  const ctx: Record<string, unknown> = {
    window: windowStub,
    React: reactStub,
    document: { documentElement: {} },
    Intl,
    console,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);

  const ui = windowStub.UI as UiExport | undefined;
  assert.ok(ui, "ui.jsx must export window.UI");
  assert.strictEqual(typeof ui.reviewFlagReasons, "function");
  assert.ok(Array.isArray(ui.REVIEW_FLAG_REASON_ORDER));
  return ui;
}

// The recorder declares the vocabulary once as a space-separated shell literal.
function recorderTokens(): string[] {
  const src = readFileSync(RECORDER_LIB, "utf8");
  const m = src.match(/REVIEW_FLAG_REASON_TOKENS='([^']*)'/);
  assert.ok(m, "recorder lib must declare REVIEW_FLAG_REASON_TOKENS");
  return m[1].split(/\s+/).filter(Boolean);
}

const ui = await loadUi();
// reviewFlagReasons returns an array from the vm realm — its Array prototype
// differs from this realm's, so deepStrictEqual would fail the reference-equal
// prototype check. Re-materialize into a same-realm string[] before asserting.
const reasonKeys = (row: ReviewRow | null | undefined): string[] =>
  Array.from(ui.reviewFlagReasons(row), (r) => r.key);
// Same cross-realm reason for the exported order array.
const reasonOrder: string[] = Array.from(ui.REVIEW_FLAG_REASON_ORDER);

const flagged = (...reasons: string[]): ReviewRow => ({
  review_flag: true,
  review_flag_reasons: reasons,
});

test("reviewFlagReasons: review_flag !== true → empty array (short-circuit)", () => {
  assert.deepStrictEqual(reasonKeys({ review_flag: false }), []);
  assert.deepStrictEqual(reasonKeys({ review_flag: null }), []);
  assert.deepStrictEqual(reasonKeys({}), []);
  assert.deepStrictEqual(reasonKeys(null), []);
  assert.deepStrictEqual(reasonKeys(undefined), []);
});

test("every recorded reason token renders with a unique label + substantive title — 0 catch-all", () => {
  const seenLabels = new Set<string>();
  for (const code of recorderTokens()) {
    const reasons = Array.from(ui.reviewFlagReasons(flagged(code)));
    assert.strictEqual(reasons.length, 1, `${code}: must be a single reason`);
    assert.strictEqual(reasons[0].key, code, `${code}: fell into the catch-all`);
    assert.ok(reasons[0].label, `${code}: missing label`);
    assert.ok(!seenLabels.has(reasons[0].label), `${code}: duplicate label (${reasons[0].label})`);
    // title is the badge tooltip's only explanation channel · if either the propagation point or the META entry dies, the tooltip goes empty.
    // With only the equality, emptying META would empty both sides together and pass, so the non-empty assertion closes that gap.
    assert.strictEqual(
      reasons[0].title,
      ui.REVIEW_FLAG_REASON_META[code].title,
      `${code}: title not propagated from the META table value — the badge tooltip shows wording different from the reason (got ${JSON.stringify(reasons[0].title)})`,
    );
    assert.ok(
      reasons[0].title,
      `${code}: title is empty — the tooltip disappears and operators can't tell why this reason was attached`,
    );
    seenLabels.add(reasons[0].label);
  }
});

test("an empty carrier (old row) and an unknown token render as distinct states", () => {
  const legacy = Array.from(ui.reviewFlagReasons({ review_flag: true, review_flag_reasons: [] }));
  const absent = reasonKeys({ review_flag: true });
  const unknown = Array.from(ui.reviewFlagReasons(flagged("not-a-real-reason")));

  assert.deepStrictEqual(legacy.map((r) => r.key), ["unclassified"]);
  assert.deepStrictEqual(absent, ["unclassified"]);
  assert.deepStrictEqual(unknown.map((r) => r.key), ["unknown"]);
  assert.notStrictEqual(legacy[0].label, unknown[0].label);
  // The raw unknown token must be carried in title for operators to know what wasn't attached.
  assert.match(unknown[0].title, /not-a-real-reason/);
});

test("reviewFlagReasons: multiple reasons sorted in ORDER regardless of recording order + deduplicated — the unknown bucket last", () => {
  const keys = reasonKeys(flagged("grader-contradiction", "overconfidence", "overconfidence"));
  assert.deepStrictEqual(keys, ["overconfidence", "grader-contradiction"]);

  const idx = keys.map((k) => reasonOrder.indexOf(k));
  assert.ok(
    idx.every((v, i) => i === 0 || idx[i - 1] <= v),
    `reason keys must be in REVIEW_FLAG_REASON_ORDER sequence, got ${JSON.stringify(keys)}`,
  );

  // The unknown bucket is a separate entry at the end of ORDER · if the tail bucket dropped from the constant, indexOf is -1 and it leaks to the front.
  // Recomputing the expected value from ORDER would self-agree with a mutated constant and pass, so it is written as a literal key list.
  const mixed = reasonKeys(flagged("not-a-real-reason", "grader-contradiction", "overconfidence"));
  assert.deepStrictEqual(
    mixed,
    ["overconfidence", "grader-contradiction", "unknown"],
    `known reasons must always come before the unknown bucket — the improvement screen row split keys on [0].key, so an unknown leaking to the front flips the split (got ${JSON.stringify(mixed)})`,
  );
});

test("reviewFlagReasons: multiple unknown tokens fold into one bucket while each keeps its title", () => {
  const reasons = Array.from(ui.reviewFlagReasons(flagged("ghost-a", "ghost-b")));
  assert.deepStrictEqual(reasons.map((r) => r.key), ["unknown", "unknown"]);
  assert.notStrictEqual(reasons[0].title, reasons[1].title);
});

test("reviewFlagReasons: a carrier that isn't an array or is an empty string is treated as unclassified", () => {
  assert.deepStrictEqual(reasonKeys({ review_flag: true, review_flag_reasons: "overconfidence" }), ["unclassified"]);
  assert.deepStrictEqual(reasonKeys({ review_flag: true, review_flag_reasons: null }), ["unclassified"]);
  assert.deepStrictEqual(reasonKeys(flagged("", "  ".trim())), ["unclassified"]);
});
