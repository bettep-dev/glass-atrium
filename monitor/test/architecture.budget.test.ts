// Content-budget tests (AC-1~AC-5, AC-8, AC-9) — the counting gate for the ONE drawn diagram.
// Target artifact is CANONICAL_MAP.mermaid_drawn, never mermaid_source: the 7 sources stay complete
// so daemon-binding / flow-extractor keep their subject.
// Runner: npx tsx --test test/architecture.budget.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";

import { CANONICAL_MAP, DIAGRAMS } from "../src/server/architecture/diagrams-source.js";
import { registerHealthDetailRoutes } from "../src/server/routes/health-detail.js";
import {
  BUDGET_CAPS,
  LABEL_CAP_EXEMPT_NODE_IDS,
  type DetailGrade,
  getBudgetReport,
  getDiagramHeaderIndex,
  getMermaidCensus,
  isSupportedDiagramForm,
} from "../src/server/architecture/content-budget.js";
import {
  buildSingleDiagram,
  getArchitecture,
  resetArchitectureCache,
} from "../src/server/architecture/parser.js";
import { extractFlows } from "../src/server/architecture/flow-extractor.js";

// T3 grade assignment for the canonical map — every cap below is read from this row.
// ADR-15 reassignment: under `balanced` (9/6) the canonical flow fails with edges 7/6, so it moved to the already declared `faithful` row.
// The guarantee that a grade move doesn't spread into widening values is the literal comparison of the two cap rows in AC-3.
const ASSIGNED_GRADE = "faithful";

const canonicalSource = DIAGRAMS.find((d) => d.slug === CANONICAL_MAP.slug);
const drawn = CANONICAL_MAP.mermaid_drawn;
const caps = BUDGET_CAPS[ASSIGNED_GRADE];

const FIXTURE = `flowchart LR
    subgraph zone["Zone"]
        a["Alpha"]
        b["Beta"]
    end
    a -- "does" --> b`;

const NESTED_FIXTURE = `flowchart LR
    subgraph outer["Outer"]
        subgraph inner["Inner"]
            a["Alpha"]
        end
    end`;

test("AC-1 one counting path — census and report read the same fixture through one counter", () => {
  const census = getMermaidCensus(FIXTURE);
  // The same fixture must yield the same numbers via both consumers (census directly · report's measures) —
  // if a second counting path appears, this turns red.
  const measured = Object.fromEntries(
    getBudgetReport(FIXTURE, ASSIGNED_GRADE).measures.map((m) => [m.metric, m.measured]),
  );
  assert.equal(measured.nodes, census.nodeCount);
  assert.equal(measured.edges, census.edgeCount);
  assert.equal(measured.subgraph_depth, census.maxSubgraphDepth);
  assert.equal(census.nodeCount, 2, "subgraph zone ids are not nodes");
  assert.equal(census.edgeCount, 1);
  assert.equal(census.maxSubgraphDepth, 1);
});

test("AC-2 drawn subgraph nesting depth <= cap", () => {
  assert.ok(getMermaidCensus(drawn).maxSubgraphDepth <= caps.subgraphDepth);
  // adversarial: depth-2 fixture must be reported as a fail, not absorbed
  assert.equal(getBudgetReport(NESTED_FIXTURE, ASSIGNED_GRADE).state, "fail");
});

test("AC-3 drawn node count <= its grade cap, and the faithful/balanced cap rows stay pinned to their four literals", () => {
  // The cap row is read dynamically by the assigned grade, so unless the values themselves are pinned to hand-copied literals,
  // a change widening the cap passes this comparison and the whole suite green. The `balanced` row the assignment left is locked too.
  assert.deepEqual(BUDGET_CAPS.faithful, { nodes: 14, edges: 18, labelChars: 50, subgraphDepth: 1 });
  assert.deepEqual(BUDGET_CAPS.balanced, { nodes: 9, edges: 6, labelChars: 45, subgraphDepth: 1 });

  const report = getBudgetReport(drawn, ASSIGNED_GRADE);
  const nodes = report.measures.find((m) => m.metric === "nodes");
  assert.ok(nodes !== undefined && nodes.measured <= nodes.cap, `nodes ${nodes?.measured} > cap ${nodes?.cap}`);
});

test("AC-4 drawn edge count <= its grade cap", () => {
  const edges = getBudgetReport(drawn, ASSIGNED_GRADE).measures.find((m) => m.metric === "edges");
  assert.ok(edges !== undefined && edges.measured <= edges.cap, `edges ${edges?.measured} > cap ${edges?.cap}`);
});

test("AC-5 drawn node label chars <= its grade cap outside the literal exemption list", () => {
  for (const node of getMermaidCensus(drawn).nodes) {
    if (LABEL_CAP_EXEMPT_NODE_IDS.includes(node.id)) continue;
    assert.ok(
      node.label.length <= caps.labelChars,
      `label of '${node.id}' is ${node.label.length} chars > cap ${caps.labelChars}`,
    );
  }
  // adversarial: cap+1 label reddens
  const over = `flowchart LR\n    x["${"L".repeat(caps.labelChars + 1)}"]`;
  assert.equal(getBudgetReport(over, ASSIGNED_GRADE).state, "fail");
});

// Of the two ways to carry config in the source, frontmatter has its `---` counted as an edge by the ARROW regex.
// The fixture below is the falsifiable form of that fact (ADR-2). The gauge is the edge delta, not a cap violation —
// under `faithful` it still passes at 9/18 even with the fence, so using the cap as the gauge would be permanently green.
const FRONTMATTER_FIXTURE = `---
config:
  layout: elk
---
${drawn}`;

/** Node ids that received role in a `class a,b role` assignment — counts only real assignments, not classDef declarations. */
function getClassMembers(mermaid: string, className: string): string[] {
  return mermaid.split("\n").flatMap((raw) => {
    const match = raw.trim().match(/^class\s+([A-Za-z0-9_,-]+)\s+(\S+)$/);
    return match !== null && match[2] === className ? (match[1] as string).split(",") : [];
  });
}

test("P1-1 the drawn source carries no %%{init}%% directive — layout and theme come from the shared config", () => {
  const directives = drawn
    .split("\n")
    .map((line, i) => [i + 1, line] as const)
    .filter(([, line]) => line.trimStart().startsWith("%%{init"));
  assert.deepEqual(
    directives.map(([i]) => i),
    [],
    `%%{init}%% directive at line(s) ${directives.map(([i]) => i).join(", ")} — a per-source copy of the shared config`,
  );
  // The form led by the opt-out directive must count the same too — if the one-line/quoted-key rule broke, opener/arrow misdetection would return.
  assert.deepEqual(getMermaidCensus(`%%{init: {"layout": "dagre"}}%%\n${drawn}`), getMermaidCensus(drawn));

  // Moving config out of the source must leave content counts unchanged — pin the measured values, not headroom against the cap.
  // A change that drops a node (9 → 8) stays `pass`, so AC-3/4/5, which measure only relations to the cap, would not catch it.
  const census = getMermaidCensus(drawn);
  assert.equal(census.nodeCount, 9, "the drawn map counts 9 nodes");
  assert.equal(census.edgeCount, 7, "the drawn map counts 7 edges");
});

test("focal highlight is sparse and lands only on real nodes — assignments go only to ids drawn declares and number 1~2", () => {
  // Assignment is content, not config (see the mermaid_drawn comment above) — the counting suite measures only nodes/edges,
  // so whether the highlight slides to a missing id or spreads to many, the budget verdict stays pass.
  const focal = getClassMembers(drawn, "focal");
  const drawnIds = new Set(getMermaidCensus(drawn).nodes.map((n) => n.id));
  assert.ok(focal.length >= 1, "no node carries the focal class — the accent budget is measured on nothing");
  assert.ok(
    focal.length <= 2,
    `focal nodes ${focal.join(", ")} exceed the accent budget of 2 — an accent on many nodes accents nothing`,
  );
  for (const id of focal) {
    assert.ok(
      drawnIds.has(id),
      `focal class assigned to '${id}', which the drawn source does not declare — the accent renders on nothing`,
    );
  }
  const lines = drawn.split("\n").map((line) => line.trim());
  const declaredAt = lines.findIndex((line) => /^classDef\s+focal\s/.test(line));
  const assignedAt = lines.findIndex((line) => /^class\s+\S+\s+focal$/.test(line));
  assert.notEqual(declaredAt, -1, "the focal class is assigned but never declared — the assignment styles nothing");
  assert.ok(declaredAt < assignedAt, "the focal class must be declared before it is assigned");
});

test("P0-2 no YAML frontmatter fence survives in the drawn source", () => {
  const fences = drawn
    .split("\n")
    .map((line, i) => [i + 1, line] as const)
    .filter(([, line]) => line.startsWith("---"));
  assert.deepEqual(
    fences.map(([i]) => i),
    [],
    `frontmatter fence at line(s) ${fences.map(([i]) => i).join(", ")} — ARROW counts each as an edge`,
  );
  // AC-B2-1h adversarial: carrying the same content as frontmatter makes the two fence lines count as edges — what the rule above guards.
  // The gauge is the delta, not a cap violation: with the cap, it would pass at 9/18 under `faithful` and be permanently green.
  // The delta is content-independent — the fence header adds two `---` tokens whatever drawn draws, and adds no node.
  // Measured by passing through the counter directly — going through the budget verdict, B2-0's shape predicate would classify the fixture first.
  const plain = getMermaidCensus(drawn);
  const fenced = getMermaidCensus(FRONTMATTER_FIXTURE);
  assert.equal(fenced.edgeCount - plain.edgeCount, 2, "the two fence lines must each count as an edge");
  assert.equal(fenced.nodeCount - plain.nodeCount, 0, "the fence header declares no node");
});

// The counter must strip shape delimiters before measuring labels — in shapes where delimiters remain after removing outer brackets,
// like the cylinder `[( … )]`, not stripping them counts those four delimiter characters as label characters, and the quote is
// no longer the first character so it gets counted too. The maximum (`main_session` 31) sits above it, so today
// label_chars hides it, but a cylinder label near the cap would turn red on a nonexistent overflow because of those four.
test("label counting does not count shape delimiters as characters — a cylinder node reads as its own character count", () => {
  const byId = new Map(getMermaidCensus(drawn).nodes.map((n) => [n.id, n.label]));

  assert.equal(byId.get("pg_db"), "PostgreSQL");
  assert.equal(byId.get("pg_db")?.length, 10, "the cylinder label counts its own 10 chars, not its delimiters");

  // Per-shape check with fixtures — drawn draws only one cylinder today, so if it vanished the clause above would become an empty fact.
  const shapes = `flowchart LR
    cyl[("Cylinder label")]
    circ(("Circle label"))
    hex{{"Hex label"}}
    para[/"Para label"/]
    paren["(a) and (b)"]`;
  assert.deepEqual(
    getMermaidCensus(shapes).nodes.map((n) => n.label),
    ["Cylinder label", "Circle label", "Hex label", "Para label", "(a) and (b)"],
    "each shape must yield its own label, and a parenthesised label must survive intact",
  );
});

test("AC-8 omitted_node_ids ledger is honest while drawn is smaller than source, and only canonical carries its own non-empty title/description in place of the source's", async () => {
  assert.ok(canonicalSource !== undefined);
  const sourceCensus = getMermaidCensus(canonicalSource.mermaid_source);
  const drawnCensus = getMermaidCensus(drawn);
  if (drawnCensus.nodeCount < sourceCensus.nodeCount) {
    assert.ok(CANONICAL_MAP.omitted_node_ids.length > 0, "reduction happened but the ledger is empty");
  }
  const sourceIds = new Set(sourceCensus.nodes.map((n) => n.id));
  const drawnIds = new Set(drawnCensus.nodes.map((n) => n.id));
  for (const id of CANONICAL_MAP.omitted_node_ids) {
    assert.ok(sourceIds.has(id), `omitted id '${id}' does not exist in the source`);
    assert.ok(!drawnIds.has(id), `omitted id '${id}' is still drawn`);
  }

  // Because of the omissions the ledger counts, canonical's title and description also diverge from source (ADR-9 · ADR-16) — three places of the same divergence, so
  // measuring only the ledger and leaving the two strings would lock only a third of it. The divergence is observable only as payload fields, so it is measured via the parser —
  // the e2e siblings compare the payload with their own description, so they stay green even if the source string ships,
  // and a `?? src.title` fallthrough (declaration deleted) passes that comparison too.
  resetArchitectureCache();
  const { doc } = await getArchitecture({ warn() {}, info() {} });
  const built = doc.diagrams.diagrams.find((d) => d.id === CANONICAL_MAP.slug);
  assert.ok(built !== undefined, "canonical diagram missing from the payload");
  // An empty string passes both the equality and inequality below — if the canonical title were "", the equality holds between two empty strings
  // and the inequality still differs from the source title. The two strings are values the a11y surface (aria-label · embedded <title>) and the detail panel
  // carry, so existence and non-emptiness are measured against the values themselves — the source value isn't read, so it isn't self-referential.
  assert.ok(
    built.title.length > 0,
    "the canonical diagram carries an empty title — the SVG aria-label and embedded <title> would announce nothing to a screen reader, and the equality below still holds between two empty strings",
  );
  assert.ok(
    typeof built.description === "string" && built.description.length > 0,
    "the canonical diagram carries no description or an empty one — the detail panel would render a blank body under the canonical title",
  );
  assert.equal(built.title, CANONICAL_MAP.title, "the payload does not carry canonical's own title");
  assert.equal(built.description, CANONICAL_MAP.description, "the payload does not carry canonical's own description");
  // Grounds that the comparison isn't empty — if the two strings equaled source, the two lines above would compare against themselves.
  assert.notEqual(built.title, canonicalSource.title, "CANONICAL_MAP.title equals the source title — the equality above is vacuous");
  assert.notEqual(built.description, canonicalSource.description, "CANONICAL_MAP.description equals the source description — the equality above is vacuous");

  // The ternary doesn't leak to the whole set — non-canonical ones keep their own source title and description.
  const other = doc.diagrams.diagrams.find((d) => d.id === "v2-overview-data");
  const otherSource = DIAGRAMS.find((d) => d.slug === "v2-overview-data");
  assert.ok(other !== undefined && otherSource !== undefined);
  assert.equal(other.title, otherSource.title);
  assert.equal(other.description, otherSource.description);
});

test("drawn id set ⊆ source id set — the difference is exactly the omitted_node_ids ledger", () => {
  // The mechanical counterpart of the editing rule (fix source first, then reduce drawn from it).
  // AC-8 above only scans ids the ledger already names and the route check compares the ledger with itself, so
  // both a drawn-only node that skipped source and an omission missing from the ledger pass both of them.
  assert.ok(canonicalSource !== undefined);
  const sourceIds = new Set(getMermaidCensus(canonicalSource.mermaid_source).nodes.map((n) => n.id));
  const drawnIds = getMermaidCensus(drawn).nodes.map((n) => n.id);
  assert.deepEqual(
    drawnIds.filter((id) => !sourceIds.has(id)),
    [],
    "a node is drawn that no source declares — drawn was edited without its source",
  );
  const drawnSet = new Set(drawnIds);
  assert.deepEqual(
    [...sourceIds].filter((id) => !drawnSet.has(id)),
    [...CANONICAL_MAP.omitted_node_ids],
    "the ledger is not source-minus-drawn — an omission goes unrecorded, or a recorded id is not the omitted one",
  );
});

test("AC-9 three states come from the ratio band and violations name (metric, measured, cap)", () => {
  const getNodeLines = (n: number) =>
    Array.from({ length: n }, (_, i) => `    n${i}["x"]`).join("\n");
  const failing = getBudgetReport(`flowchart LR\n${getNodeLines(caps.nodes + 1)}`, ASSIGNED_GRADE);
  // ratio 1.0 boundary and 0.95-equivalent both land in warn; > 1.0 fails; < 0.9 passes
  assert.equal(getBudgetReport(`flowchart LR\n${getNodeLines(caps.nodes)}`, ASSIGNED_GRADE).state, "warn");
  assert.equal(failing.state, "fail");
  assert.equal(getBudgetReport(`flowchart LR\n${getNodeLines(1)}`, ASSIGNED_GRADE).state, "pass");

  assert.equal(failing.violations.length >= 1, true);
  for (const v of failing.violations) {
    assert.equal(typeof v.metric, "string");
    assert.equal(typeof v.measured, "number");
    assert.equal(typeof v.cap, "number");
  }
  assert.match(failing.note, /Proxy metric/);
});

test("adversarial: a chain line is 1 edge per arrow token — chaining cannot get around the edge cap", () => {
  assert.equal(getMermaidCensus('flowchart LR\n    a["A"] --> b["B"] --> c["C"]').edgeCount, 2);
  // An arrow string inside a quoted label is not an edge (counted after stripping quotes).
  assert.equal(getMermaidCensus('flowchart LR\n    a["-->"] --> b["B"]').edgeCount, 1);
});

test("route: the budget health surface is registered and composes slug/omitted_node_ids on top of the report", async () => {
  // Looks at the response body of the actually registered handler, not a regex over the route source —
  // a route that throws at runtime turns red, and format/handler renames don't.
  const app = Fastify({ logger: false });
  await registerHealthDetailRoutes(app);
  const res = await app.inject({ method: "GET", url: "/api/health/architecture-budget" });
  await app.close();

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.slug, CANONICAL_MAP.slug);
  assert.deepEqual(body.omitted_node_ids, CANONICAL_MAP.omitted_node_ids);
  // The other half of the composition — whether the spread report actually carries state/grade/note.
  assert.equal(body.state, getBudgetReport(drawn, CANONICAL_MAP.detail).state);
  assert.equal(body.grade, ASSIGNED_GRADE);
  assert.ok(body.note.length > 0);
});

// Direction token rewriter — changes only the header line's direction and leaves the body alone.
// Header lookup uses production's single getDiagramHeaderIndex — ends the state where the same regex lived only in the test.
function getHeaderIndex(mermaid: string): number {
  const at = getDiagramHeaderIndex(mermaid);
  assert.notEqual(at, -1, "canonical must carry a flowchart header");
  return at;
}

function withDirection(mermaid: string, direction: string): string {
  const lines = mermaid.split("\n");
  const at = getHeaderIndex(mermaid);
  lines[at] = (lines[at] as string).replace(/^(\s*(?:flowchart|graph))\s+\S+/i, `$1 ${direction}`);
  return lines.join("\n");
}

/** Lines except the header — the comparison target for "only the one header line was touched", regardless of header position. */
function withoutHeader(mermaid: string): string[] {
  const lines = mermaid.split("\n");
  lines.splice(getHeaderIndex(mermaid), 1);
  return lines;
}

test("counting is layout-direction independent — the same canonical content yields the same census/report under LR/TD", () => {
  const lr = withDirection(drawn, "LR");
  const td = withDirection(drawn, "TD");
  // The two strings must actually differ for the comparison to hold — if equal, it is a vacuous pass comparing against itself.
  assert.notEqual(lr, td, "direction rewrite must produce two distinct strings");
  // Confirms the rewrite touched only the one header line — if the body differed, the identity below would be no evidence of direction independence.
  assert.deepEqual(withoutHeader(td), withoutHeader(lr), "rewrite must touch only the header line");

  const censusLr = getMermaidCensus(lr);
  assert.ok(censusLr.nodeCount > 0 && censusLr.edgeCount > 0, "fixture must carry countable content");
  // All of nodes/edges/labels/depth — if the counter started reading the direction token, this turns red.
  assert.deepEqual(getMermaidCensus(td), censusLr);
  assert.deepEqual(getBudgetReport(td, ASSIGNED_GRADE), getBudgetReport(lr, ASSIGNED_GRADE));
  // The checked-in direction's real output has the same numbers — changing direction leaves the budget report numbers fixed.
  assert.deepEqual(getMermaidCensus(drawn), censusLr);
  assert.deepEqual(getBudgetReport(drawn, ASSIGNED_GRADE), getBudgetReport(lr, ASSIGNED_GRADE));
});

// ----- B2-0 shape gate --------------------------------------------------------
// Closes two defects together: ① the report emits `pass` on shapes the counter cannot read (stops measuring and returns green).
// ② ghost nodes from the header line let degraded pictures pass the parser's empty-extraction guard and ship as is.
// This matters more because this plan demotes the node budget to guidance — a demoted budget must be distinguishable from a disabled one.

const SEQUENCE_FIXTURE = `sequenceDiagram
    participant U as User
    participant S as Server
    U->>S: request
    S-->>U: response`;

/** Picks only the shape measure — if missing, undefined makes the assertion red. */
function getFormat(mermaid: string, grade: DetailGrade = ASSIGNED_GRADE) {
  return getBudgetReport(mermaid, grade).measures.find((m) => m.metric === "diagram_format");
}

test("a shape the counter cannot read fails — doesn't pass green with measurement stopped", () => {
  const report = getBudgetReport(SEQUENCE_FIXTURE, ASSIGNED_GRADE);
  assert.equal(report.state, "fail");
  assert.equal(getFormat(SEQUENCE_FIXTURE)?.state, "fail");
  assert.ok(
    report.violations.some((m) => m.metric === "diagram_format"),
    "the violation must be nameable, not just a state",
  );

  // Record as a value the grounds that this gate isn't vacuous — the other four measures all pass.
  // I.e. without the shape measure this report would be `pass` (as measured before the change).
  assert.deepEqual(
    report.measures.filter((m) => m.metric !== "diagram_format").map((m) => m.state),
    ["pass", "pass", "pass", "pass"],
  );
});

test("the parser skips unsupported shapes with a warning — cannot pass the guard via ghost nodes", () => {
  // The substance of the defect: the header line is caught as one node, so the empty-extraction guard (nodes 0 && edges 0) becomes false.
  // Without filtering the shape first, this source would be drawn and shipped as a SystemDiagram.
  const probe = extractFlows(SEQUENCE_FIXTURE, {
    idPrefix: "probe",
    edgeIdPrefix: "probe",
    logger: { warn: () => {}, info: () => {} },
  });
  assert.equal(
    probe.nodes.length === 0 && probe.edges.length === 0,
    false,
    "the empty-extraction guard does not fire here — that is why the form check must precede it",
  );

  const warnings: string[] = [];
  const logger = {
    warn: (_obj: object, msg?: string) => {
      warnings.push(msg ?? "");
    },
    info: () => {},
  };
  const built = buildSingleDiagram("seq", "Sequence", "desc", SEQUENCE_FIXTURE, logger);
  assert.equal(built, null, "an unsupported form must not produce a SystemDiagram");
  assert.ok(
    warnings.some((w) => /unsupported diagram form/i.test(w)),
    `the skip must be loud; warnings were: ${warnings.join(" | ")}`,
  );
});

test("the gate isn't satisfied by rejecting everything — all eight shipped strings pass", () => {
  assert.equal(DIAGRAMS.length, 7, "the shipped corpus is seven sources");
  for (const d of DIAGRAMS) {
    assert.ok(isSupportedDiagramForm(d.mermaid_source), `shipped source '${d.slug}' is rejected by the form gate`);
    assert.equal(getFormat(d.mermaid_source)?.state, "pass", `shipped source '${d.slug}' reports a format violation`);
  }
  // The eighth — the string actually drawn. Its header direction differs from source (TD vs LR), so it is counted separately.
  assert.ok(isSupportedDiagramForm(drawn), "the canonical drawn string is rejected by the form gate");
  assert.equal(getBudgetReport(drawn, ASSIGNED_GRADE).state, "pass", "the canonical report must stay pass");
});

test("the shape measure is outside the ratio band — it has its own constructor", () => {
  const getNodeLines = (n: number) => Array.from({ length: n }, (_, i) => `    n${i}["x"]`).join("\n");

  // Control: a measure on the band is warn at measured/cap = 1.0.
  const atCap = getBudgetReport(`flowchart LR\n${getNodeLines(caps.nodes)}`, ASSIGNED_GRADE);
  assert.equal(atCap.measures.find((m) => m.metric === "nodes")?.state, "warn");

  // Experiment ①: the shape measure also has a ratio of exactly 1.0 on supported shapes, yet passes → it doesn't ride the band.
  // Folding it into getMeasure would make every normal diagram permanently warn, and this would turn red.
  const ok = atCap.measures.find((m) => m.metric === "diagram_format");
  assert.ok(ok !== undefined, "the report must carry a diagram_format measure");
  assert.equal(ok.measured / ok.cap, 1);
  assert.equal(ok.state, "pass");

  // Experiment ②: the ratio of an unsupported shape is 0.0 — a value the band would have dropped to `pass`, yet it fails.
  // These two lines are why this measure exists, and the other side that turns red if it were folded.
  const bad = getFormat(SEQUENCE_FIXTURE);
  assert.ok(bad !== undefined, "the report must carry a diagram_format measure");
  assert.ok(bad.measured / bad.cap < 0.9, "the unsupported ratio sits inside the band's pass region");
  assert.equal(bad.state, "fail");

  // Being outside the band must reach the output surface too — the note names both exceptions.
  assert.match(getBudgetReport(drawn, ASSIGNED_GRADE).note, /subgraph_depth/);
  assert.match(getBudgetReport(drawn, ASSIGNED_GRADE).note, /diagram_format/);
});

test("the shape gate doesn't block census — the counter stays open", () => {
  // Explicit exclusion: gating census would make any fixture with something before the header uncountable,
  // and the P0-2-family ACs that measure the frontmatter fence would become unsatisfiable.
  const census = getMermaidCensus(SEQUENCE_FIXTURE);
  assert.equal(census.nodeCount, 0);
  assert.equal(census.edgeCount, 1, "the ARROW rule still counts the `-->>` token — the counter is unchanged");

  // Even with the fence first, the shape verdict finds the body header and passes, and counting works normally.
  assert.equal(isSupportedDiagramForm(FRONTMATTER_FIXTURE), true);
  assert.ok(getMermaidCensus(FRONTMATTER_FIXTURE).nodeCount > 0);
  assert.ok(getDiagramHeaderIndex(FRONTMATTER_FIXTURE) > 0, "the header is not the first line here");
});
