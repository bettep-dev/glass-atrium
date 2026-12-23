// Contract tests for the clauded-docs diagram type declaration (diagram-types.json).
// Run: npx tsx --test test/clauded-docs.diagram-types.test.ts
//
// The oracles are the declaration file's own invariants · type set membership · validator behaviour.
// Behaviour verdicts (erDiagram · pie · RL) catch only row removal → for row additions the membership list is the only gate.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import {
  type DiagramTypes,
  D8_THRESHOLDS,
  loadDiagramTypes,
  validateHtmlStructure,
} from "../src/server/clauded-docs/html-validator.js";

// mermaid's default entry point (mermaid.core.mjs) registers no built-in diagrams, so
// detectType THROWs for everything (measured). Imports the full bundle directly and initializes it.
import mermaid from "mermaid/dist/mermaid.esm.mjs";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const DIAGRAM_TYPES_DIR_PREFIX = "diagram-types-";

/** One entry of the declaration file — type name, actual mermaid fence keywords, one-line purpose. */
interface DiagramTypeEntry {
  type: string;
  keywords: string[];
  purpose?: string;
}

/** Full shape of diagram-types.json. */
interface DiagramTypesDeclaration {
  adopted: DiagramTypeEntry[];
  excluded: DiagramTypeEntry[];
  exclusionReason: string;
  flowDirection: {
    recommended: string;
    allowed: string[];
    forbidden: string[];
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR_ROOT = resolve(HERE, "..");
const DECLARATION_PATH = resolve(MONITOR_ROOT, "src/server/clauded-docs/diagram-types.json");

const declaration = JSON.parse(readFileSync(DECLARATION_PATH, "utf8")) as DiagramTypesDeclaration;

mermaid.initialize({ startOnLoad: false });

function typeNames(entries: DiagramTypeEntry[]): string[] {
  return entries.map((e) => e.type);
}

function allKeywords(entries: DiagramTypeEntry[]): string[] {
  return entries.flatMap((e) => e.keywords);
}

/** Diagram node shape of the stored body — same as the render contract (`pre.mermaid, .mermaid`). */
function wrapMermaid(src: string): string {
  return [
    "<!doctype html>",
    '<html lang="ko">',
    "<head>",
    '<meta charset="utf-8">',
    "<title>diagram fixture</title>",
    "</head>",
    "<body><main><h1>d</h1>",
    `<pre class="mermaid">${src}</pre>`,
    "</main></body>",
    "</html>",
  ].join("\n");
}

/** Compresses the type findings of a passing verdict into an array of type names for comparison. A failing verdict is itself an error. */
function assertNoticeTypes(result: ReturnType<typeof validateHtmlStructure>, expected: string[]): void {
  assert.strictEqual(result.ok, true, `must be report-only — verdict: ${JSON.stringify(result)}`);
  if (result.ok) {
    const types = result.notices.filter((n) => n.code === "diagram_type_excluded").map((n) => n.type);
    assert.deepStrictEqual(types, expected);
  }
}

/** From the same findings array, compresses only direction findings into direction strings for comparison. */
function assertNoticeDirections(result: ReturnType<typeof validateHtmlStructure>, expected: string[]): void {
  assert.strictEqual(result.ok, true, `must be report-only — verdict: ${JSON.stringify(result)}`);
  if (result.ok) {
    const directions = result.notices.filter((n) => n.code === "diagram_flow_direction").map((n) => n.direction);
    assert.deepStrictEqual(directions, expected);
  }
}

/** Writes a temporary declaration JSON, passes its path, and deletes it afterwards. */
function withTempJson(body: unknown, run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), DIAGRAM_TYPES_DIR_PREFIX));
  try {
    const path = join(dir, "diagram-types.json");
    writeFileSync(path, JSON.stringify(body));
    run(path);
  } finally {
    deleteTempDirectory(dir, DIAGRAM_TYPES_DIR_PREFIX);
  }
}

/** Reads the temporary declaration with the same loader as the module and passes it as the injected argument. */
function withFixture(body: DiagramTypes, run: (loaded: DiagramTypes) => void): void {
  withTempJson(body, (path) => run(loadDiagramTypes(path)));
}

/** Minimal declaration for injection — each test overrides only the axis it measures, so that axis shows at a glance. */
function buildFixtureTypes(overrides: Partial<DiagramTypes> = {}): DiagramTypes {
  return {
    adopted: [{ type: "flowchart", keywords: ["flowchart"], purpose: "x" }],
    excluded: [],
    exclusionReason: "fixture",
    flowDirection: { recommended: "LR", allowed: ["LR", "TB"], forbidden: ["RL", "BT"] },
    ...overrides,
  };
}

test("declaration file invariants — shape, disjointness, uniqueness and direction policy the loader doesn't check", () => {
  const entries = [...declaration.adopted, ...declaration.excluded];
  // Non-vacuity — with an empty declaration every loop below would pass silently.
  assert.ok(declaration.adopted.length > 0, "adopted list is empty");
  assert.ok(declaration.excluded.length > 0, "excluded list is empty");

  for (const entry of entries) {
    assert.ok(typeof entry.type === "string" && entry.type.length > 0, `missing type name: ${JSON.stringify(entry)}`);
    assert.ok(Array.isArray(entry.keywords) && entry.keywords.length > 0, `missing keywords: ${entry.type}`);
    for (const kw of entry.keywords) {
      assert.ok(typeof kw === "string" && kw.length > 0, `empty keyword: ${entry.type}`);
    }
  }

  for (const entry of declaration.adopted) {
    assert.ok(typeof entry.purpose === "string" && entry.purpose.length > 0, `missing purpose: ${entry.type}`);
    assert.ok(!entry.purpose.includes("\n"), `purpose must be one line: ${entry.type}`);
  }
  assert.ok(typeof declaration.exclusionReason === "string" && declaration.exclusionReason.length > 0);
  for (const entry of declaration.excluded) {
    assert.ok(!("reason" in entry), `exclusion reason duplicated per entry: ${entry.type}`);
  }

  const excludedTypes = new Set(typeNames(declaration.excluded));
  assert.deepStrictEqual(typeNames(declaration.adopted).filter((t) => excludedTypes.has(t)), [], "type name overlaps adopted and excluded");
  const excludedKeywords = new Set(allKeywords(declaration.excluded));
  assert.deepStrictEqual(allKeywords(declaration.adopted).filter((k) => excludedKeywords.has(k)), [], "keyword overlaps adopted and excluded");

  const seen = new Map<string, string>();
  for (const entry of entries) {
    for (const kw of entry.keywords) {
      const prior = seen.get(kw);
      assert.strictEqual(prior, undefined, `keyword ${kw} duplicated in ${prior} and ${entry.type}`);
      seen.set(kw, entry.type);
    }
  }

  const { recommended, allowed, forbidden } = declaration.flowDirection;
  assert.ok(allowed.includes(recommended), "recommended direction not in the allowed list");
  // The render pane constrains only width; height is free — horizontal stacking gets clipped on the right (Pre-drawing Doctrine default).
  assert.equal(recommended, "TD", "the recommended direction is TD — LR is chosen only after re-measuring width overflow");
  const forbiddenSet = new Set(forbidden);
  assert.deepStrictEqual(allowed.filter((d) => forbiddenSet.has(d)), [], "allowed and forbidden overlap");
  // What AC-T24 judges — left→right · top→bottom are allowed, right→left · bottom→top are forbidden.
  for (const d of ["LR", "TB"]) assert.ok(allowed.includes(d), `missing allowed direction: ${d}`);
  for (const d of ["RL", "BT"]) assert.ok(forbiddenSet.has(d), `missing forbidden direction: ${d}`);
});

/** Every type name that must be in the declaration — shape/disjointness checks let a well-formed new row through. */
const DECLARED_ADOPTED_TYPES = [
  "flowchart",
  "sequenceDiagram",
  "stateDiagram-v2",
  "erDiagram",
  "classDiagram",
  "gitGraph",
  "C4",
];
const DECLARED_EXCLUDED_TYPES = [
  "quadrantChart",
  "radar",
  "pie",
  "timeline",
  "journey",
  "mindmap",
  "sankey",
  "xychart",
  "gantt",
  "block",
];

test("the declared type set is exactly this list — row additions, deletions and renames are all caught", () => {
  assert.deepStrictEqual(
    typeNames(declaration.adopted).sort(),
    [...DECLARED_ADOPTED_TYPES].sort(),
    "adopted type set changed — adoption is a render/validation contract, so fix the declaration and this list together",
  );
  assert.deepStrictEqual(
    typeNames(declaration.excluded).sort(),
    [...DECLARED_EXCLUDED_TYPES].sort(),
    "excluded type set changed — no other test catches an added excluded row, so this list is the only gate",
  );
});

test("every keyword is a real mermaid 11 diagram keyword", () => {
  for (const entry of [...declaration.adopted, ...declaration.excluded]) {
    for (const kw of entry.keywords) {
      assert.doesNotThrow(
        () => mermaid.detectType(`${kw}\n  A --> B`),
        `keyword mermaid does not recognize: ${kw} (${entry.type})`,
      );
    }
  }
});

test("mermaid rejects a fake keyword — the check above is not vacuous", () => {
  assert.throws(() => mermaid.detectType("notARealDiagramType\n  A --> B"));
});

test("the validator actually reads this declaration file — putting a type in the excluded list yields a finding", () => {
  // Measures AC-T20's "read from one place only" by behaviour rather than symbol names. erDiagram is
  // adopted in the shipped file, so it must have no finding, and injecting a declaration that moves the same type
  // to excluded makes the same body yield a finding — evidence that the verdict flows from the file.
  const html = wrapMermaid("erDiagram\n  A ||--o{ B : has");
  assertNoticeTypes(validateHtmlStructure({ raw: html, sanitized: html }), []);

  withFixture(
    buildFixtureTypes({ excluded: [{ type: "erDiagram", keywords: ["erDiagram"] }] }),
    (injected) => {
      assertNoticeTypes(
        validateHtmlStructure({ raw: html, sanitized: html }, D8_THRESHOLDS, injected),
        ["erDiagram"],
      );
    },
  );
});

test("the validator actually reads this declaration file — removing a type from the excluded list clears the finding", () => {
  // The opposite direction. pie is excluded in the shipped file, so there is 1 finding, and injecting a declaration
  // with excluded emptied makes the same body yield 0 findings.
  const html = wrapMermaid('pie title Share\n  "a" : 40');
  assertNoticeTypes(validateHtmlStructure({ raw: html, sanitized: html }), ["pie"]);

  withFixture(
    buildFixtureTypes({ excluded: [] }),
    (injected) => {
      assertNoticeTypes(
        validateHtmlStructure({ raw: html, sanitized: html }, D8_THRESHOLDS, injected),
        [],
      );
    },
  );
});

test("loadDiagramTypes does not silently swallow a broken declaration", () => {
  withTempJson({ adopted: [] }, (path) => {
    assert.throws(() => loadDiagramTypes(path), /excluded/);
  });
});

test("the validator actually reads the forbidden direction list — moving the list flips the verdict", () => {
  // Measures AC-T24 by behaviour rather than symbol names. RL is forbidden in the shipped file, so there is
  // 1 finding, and injecting a declaration with forbidden emptied makes the same body yield 0 findings. Conversely, moving LR
  // to forbidden makes a previously quiet body yield a finding — evidence that the verdict flows from the file.
  const rl = wrapMermaid("flowchart RL\n  A --> B");
  const lr = wrapMermaid("flowchart LR\n  A --> B");
  assertNoticeDirections(validateHtmlStructure({ raw: rl, sanitized: rl }), ["RL"]);
  assertNoticeDirections(validateHtmlStructure({ raw: lr, sanitized: lr }), []);

  withFixture(
    buildFixtureTypes({ flowDirection: { recommended: "LR", allowed: ["LR", "TB", "RL"], forbidden: [] } }),
    (injected) => {
      assertNoticeDirections(validateHtmlStructure({ raw: rl, sanitized: rl }, D8_THRESHOLDS, injected), []);
    },
  );

  withFixture(
    buildFixtureTypes({ flowDirection: { recommended: "TB", allowed: ["TB"], forbidden: ["LR", "RL", "BT"] } }),
    (injected) => {
      assertNoticeDirections(validateHtmlStructure({ raw: lr, sanitized: lr }, D8_THRESHOLDS, injected), ["LR"]);
    },
  );
});
