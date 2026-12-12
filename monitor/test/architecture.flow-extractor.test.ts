// flow-extractor unit tests — split-label edge syntax (the `A -- "l" --> B` family) + hyphen node-id + parse-drift observability.
// Runner: npx tsx --test test/architecture.flow-extractor.test.ts
// No DB dependency — pure parser unit test + SoT (DIAGRAMS) parity check.

import test from "node:test";
import assert from "node:assert/strict";

import {
  extractFlows,
  inferFlowNodeType,
  type ExtractedFlow,
} from "../src/server/architecture/flow-extractor.js";
import { CANONICAL_MAP, DIAGRAMS } from "../src/server/architecture/diagrams-source.js";
import { getDiagramHeaderIndex } from "../src/server/architecture/content-budget.js";
import {
  getArchitecture,
  resetArchitectureCache,
  roleForSyntheticSubgraph,
} from "../src/server/architecture/parser.js";

const silentLogger = { warn() {}, info() {} };

function extract(mermaidSource: string): ExtractedFlow {
  return extractFlows(mermaidSource, {
    idPrefix: "t",
    edgeIdPrefix: "t",
    logger: silentLogger,
  });
}

// Exactly 1 closing token per semantic edge: solid (compact `-->` · split `-- l -->`) → `-->`,
// dotted (compact `-.->` · split `-. l .->`) → `.->`, thick → `==>`. Skip ops (~~~/--o/--x) are not included.
function countSourceArrows(mermaidSource: string): number {
  return (
    (mermaidSource.match(/-->/g) ?? []).length +
    (mermaidSource.match(/\.->/g) ?? []).length +
    (mermaidSource.match(/==>/g) ?? []).length
  );
}

test("split-label solid: A -- \"label\" --> B → 1 edge + label preserved", () => {
  const out = extract('flowchart LR\n    A -- "위임 (CID)" --> B');
  assert.equal(out.edges.length, 1);
  const edge = out.edges[0];
  assert.ok(edge !== undefined);
  assert.equal(edge.from, "t.A");
  assert.equal(edge.to, "t.B");
  assert.equal(edge.label, "위임 (CID)");
  assert.equal(edge.style, undefined);
  assert.equal(edge.condition, undefined);
});

test("split-label dotted: A -. \"label\" .-> B → dashed + condition", () => {
  const out = extract('flowchart LR\n    A -. "격리 신호" .-> B');
  assert.equal(out.edges.length, 1);
  const edge = out.edges[0];
  assert.ok(edge !== undefined);
  assert.equal(edge.style, "dashed");
  assert.equal(edge.label, "격리 신호");
  assert.equal(edge.condition, "격리 신호");
});

test("split-label thick: A == \"label\" ==> B → data_flow", () => {
  const out = extract('flowchart LR\n    A == "payload" ==> B');
  assert.equal(out.edges.length, 1);
  const edge = out.edges[0];
  assert.ok(edge !== undefined);
  assert.equal(edge.edge_type, "data_flow");
  assert.equal(edge.label, "payload");
});

test("split-label unquoted: A -- handoff --> B → label preserved", () => {
  const out = extract("flowchart LR\n    A -- handoff --> B");
  assert.equal(out.edges.length, 1);
  const edge = out.edges[0];
  assert.ok(edge !== undefined);
  assert.equal(edge.label, "handoff");
});

test("split-label hyphen inside label: -- \"2-tier update\" --> parses", () => {
  const out = extract('flowchart LR\n    from_improvement -- "2-tier (auto/safety) 지침 갱신" --> agents');
  assert.equal(out.edges.length, 1);
  const edge = out.edges[0];
  assert.ok(edge !== undefined);
  assert.equal(edge.label, "2-tier (auto/safety) 지침 갱신");
});

test("chained: A -- \"x\" --> B --> C → 2 edges", () => {
  const out = extract('flowchart LR\n    A -- "코드" --> B --> C');
  assert.equal(out.edges.length, 2);
  assert.equal(out.edges[0]?.to, "t.B");
  assert.equal(out.edges[1]?.from, "t.B");
  assert.equal(out.edges[1]?.to, "t.C");
});

test("hyphen node-id: extracted from both node defs and edges", () => {
  const out = extract(
    "flowchart LR\n" +
      "    design-designer[design-designer · HTML Co-Emission]\n" +
      '    design-designer -. "자문 verdict" .-> intel-reporter',
  );
  const byId = new Map(out.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get("design-designer")?.label, "design-designer · HTML Co-Emission");
  assert.ok(byId.has("intel-reporter"));
  assert.equal(out.edges.length, 1);
  assert.equal(out.edges[0]?.from, "t.design-designer");
  assert.equal(out.edges[0]?.to, "t.intel-reporter");
});

test("compact regression: pipe label + spaceless edge kept", () => {
  const piped = extract("flowchart LR\n    request_branch -->|HTML 명시| exposed_html");
  assert.equal(piped.edges.length, 1);
  assert.equal(piped.edges[0]?.label, "HTML 명시");

  // Spaceless `A-->B` — whether the hyphen-id extension makes the bare id eat the op.
  const compactNoSpace = extract("flowchart LR\n    A-->B");
  assert.equal(compactNoSpace.edges.length, 1);
  assert.equal(compactNoSpace.edges[0]?.from, "t.A");
  assert.equal(compactNoSpace.edges[0]?.to, "t.B");
});

test("skip op (--o/--x/~~~): no semantic edge created + unmappedLabels record kept", () => {
  const out = extract("flowchart LR\n    A --o B\n    C --x D\n    E ~~~ F");
  assert.equal(out.edges.length, 0);
  const skipped = out.unmappedLabels.filter((l) => l.startsWith("edge-op-skipped:"));
  assert.equal(skipped.length, 3);
});

test("observability: unrecognized line → line-not-recognized recorded in unmappedLabels", () => {
  const out = extract("flowchart LR\n    ???");
  assert.ok(
    out.unmappedLabels.some((l) => l === "line-not-recognized: ???"),
    `unmappedLabels=${JSON.stringify(out.unmappedLabels)}`,
  );
});

test("containment guard: child --> own-subgraph edge excluded + cross-boundary edge kept", () => {
  const out = extract(
    "flowchart LR\n" +
      '    subgraph daemon["Scheduled background jobs (daemons)"]\n' +
      "        autoagent_d[Self-improvement daemon]\n" +
      "    end\n" +
      "    daemon --> orch\n" +
      "    autoagent_d --> daemon",
  );
  // containment edge (autoagent_d --> its own container daemon) excluded, cross-boundary daemon --> orch kept.
  assert.equal(out.edges.length, 1);
  assert.equal(out.edges[0]?.from, "t.daemon");
  assert.equal(out.edges[0]?.to, "t.orch");
  assert.ok(
    !out.edges.some((e) => e.from === "t.autoagent_d" && e.to === "t.daemon"),
    "containment edge remained and leaked as a bare id",
  );
});

test("containment guard: subgraph human label + membership parsed", () => {
  const out = extract(
    "flowchart LR\n" +
      '    subgraph daemon["Scheduled background jobs (daemons)"]\n' +
      "        autoagent_d[Self-improvement daemon]\n" +
      "    end\n" +
      "    autoagent_d --> daemon",
  );
  const daemonSg = out.subgraphs.find((sg) => sg.id === "daemon");
  assert.ok(daemonSg !== undefined);
  assert.equal(daemonSg.label, "Scheduled background jobs (daemons)");
  assert.ok(daemonSg.members.includes("autoagent_d"));
});

test("container-endpoint label backfill: bare container id endpoints in the real DIAGRAMS → human labels", () => {
  // The subgraph-id endpoint of a cross-subgraph edge (e.g. `daemon --> orch`) is registered as a bare-fallback node,
  // so after backfill the connection row must show the subgraph's human label instead of the bare id.
  const entry = DIAGRAMS.find((d) => d.slug === "v2-overview-entry");
  assert.ok(entry !== undefined);
  const out = extract(entry.mermaid_source);
  const byId = new Map(out.nodes.map((n) => [n.id, n]));

  // orch is a subgraph container referenced as an endpoint in `repo --> orch` etc. — must not be a bare "orch".
  assert.equal(byId.get("orch")?.label, "Orchestrator (main session)");
  assert.equal(byId.get("daemon")?.label, "Scheduled background jobs (daemons)");
  assert.equal(byId.get("agents")?.label, "Specialist agents");
  assert.equal(byId.get("hooks")?.label, "Safety checks & tracking");

  // No node has a bare label that fell back to a subgraph id.
  const subgraphIds = new Set(out.subgraphs.map((sg) => sg.id));
  const bareContainerNodes = out.nodes.filter(
    (n) => subgraphIds.has(n.id) && n.label === n.id,
  );
  assert.deepEqual(
    bareContainerNodes.map((n) => n.id),
    [],
    "a bare container-id label remains after backfill",
  );
});

// ADR-20 — pin the drawn label strings themselves. This place was empty, so while the `<br/>` put into the reduced version
// went out to the detail panel's name and Layer fields as `Self-improvement · daemon`, no test
// turned red: the counter counts only characters after stripping tags, the render harness looks at the SVG's textContent,
// and the clauses above look only at the source — there was no gauge looking at drawn's 'parsed labels'.
//
// The gauge is equivalence with the source, not a literal list: `<br/>` is a soft-wrap inserted between words to narrow
// the drawn width, so once folded the reduced version must be the very string the source declared. Rewriting literals here
// would mean fixing both copies every time the reduced version changes, and if both were wrong together it would be green.
test("ADR-20 the drawn map's node labels read exactly as the source declares them", () => {
  const drawn = extract(CANONICAL_MAP.mermaid_drawn);
  const entry = DIAGRAMS.find((d) => d.slug === CANONICAL_MAP.slug);
  assert.ok(entry, `fixture precondition: source entry for slug '${CANONICAL_MAP.slug}' must exist`);
  const source = extract(entry.mermaid_source);

  // Vacuity guard — this clause measures something only if the reduced version really contains soft-wraps.
  // The day the line breaks disappear, this assertion turns red to announce "this test no longer measures anything".
  assert.match(
    CANONICAL_MAP.mermaid_drawn,
    /<br\s*\/?>/i,
    "the drawn source must still carry a soft wrap, or the equality below is vacuous",
  );

  const sourceLabels = new Map<string, string>([
    ...source.nodes.map((n): [string, string] => [n.id, n.label]),
  ]);

  const divergent: string[] = [];
  // An endpoint node referenced by zone id inherits the zone title — zone titles are measured by the one-word clause below
  const zoneIds = new Set(drawn.subgraphs.map((g) => g.id));
  const drawnNodes = drawn.nodes.filter((n) => !zoneIds.has(n.id));
  for (const drawnLabelled of drawnNodes.map((n) => ({ id: n.id, label: n.label }))) {
    const expected = sourceLabels.get(drawnLabelled.id);
    // drawn id set ⊆ source id set is guarded by architecture.budget.test.ts's subset lock (the difference is exactly the ledger).
    // Here only matched pairs are compared — if none are found, the count clause below turns red.
    if (expected === undefined) continue;
    if (expected !== drawnLabelled.label)
      divergent.push(`${drawnLabelled.id}: drawn ${JSON.stringify(drawnLabelled.label)} vs source ${JSON.stringify(expected)}`);
  }

  const matched = drawnNodes.filter((x) => sourceLabels.has(x.id)).length;
  assert.ok(matched > 0, "fixture precondition: the drawn ids must overlap the source ids, or nothing was compared");
  assert.deepEqual(
    divergent,
    [],
    `a soft wrap must fold back to the source's own string — the panel renders these verbatim as the node NAME and the Layer pill: ${divergent.join(" · ")}`,
  );
});

// Zone titles are one-word display names — with two or more words, the width-bound map stacks one word per line.
// The source's full phrase is carried by the screen as the zone's tooltip/accessible name (architecture.map-fit.e2e measures that pairing).
test("the drawn map's zone titles are one word each", () => {
  const zones = extract(CANONICAL_MAP.mermaid_drawn).subgraphs;
  assert.ok(zones.length > 0, "fixture precondition: the drawn map must declare zones");
  assert.deepEqual(
    zones.filter((g) => /\s/.test(g.label.trim())).map((g) => `${g.id}: ${g.label}`),
    [],
    "a multi-word zone title on the drawn map",
  );
});

// The other half of the same defect — edge labels didn't go through sanitize, so raw markup went out as is to the API response
// and unmapped_labels. FlowList draws `f.label` as text, so the path reaches the screen.
test("ADR-20 no drawn label reaches the payload carrying raw markup", () => {
  const drawn = extract(CANONICAL_MAP.mermaid_drawn);

  const carriers = [
    ...drawn.nodes.map((n) => ({ where: `node ${n.id}`, text: n.label })),
    ...drawn.subgraphs.map((g) => ({ where: `subgraph ${g.id}`, text: g.label })),
    ...drawn.edges.map((e) => ({ where: `edge ${e.id}`, text: e.label ?? "" })),
    ...drawn.unmappedLabels.map((u, i) => ({ where: `unmapped[${i}]`, text: u })),
  ];

  // There must be at least one edge label for that clause to measure anything — otherwise it is vacuous.
  assert.ok(
    drawn.edges.some((e) => (e.label ?? "") !== ""),
    "fixture precondition: the drawn map must carry at least one labelled edge",
  );

  const raw = carriers.filter((c) => /<br\s*\/?>/i.test(c.text));
  assert.deepEqual(
    raw.map((c) => `${c.where}: ${JSON.stringify(c.text)}`),
    [],
    "a label carrying markup was served to the API — node and subgraph labels are sanitized, and edge labels must be too",
  );
});

test("containment guard: container-as-source containment also excluded (from-side)", () => {
  const out = extract(
    "flowchart LR\n" +
      '    subgraph grp["Group"]\n' +
      "        child[Child]\n" +
      "    end\n" +
      "    grp --> child",
  );
  assert.equal(out.edges.length, 0);
});

test("SoT parity: parsed edge count per diagram == source arrow count", () => {
  for (const diagram of DIAGRAMS) {
    const out = extract(diagram.mermaid_source);
    const arrows = countSourceArrows(diagram.mermaid_source);
    assert.equal(
      out.edges.length,
      arrows,
      `${diagram.slug}: parsed=${out.edges.length} arrows=${arrows}`,
    );
  }
});

test("SoT parity: no parse drift (0 line-not-recognized / edge-line-*)", () => {
  for (const diagram of DIAGRAMS) {
    const out = extract(diagram.mermaid_source);
    const drift = out.unmappedLabels.filter(
      (l) => l.startsWith("line-not-recognized:") || l.startsWith("edge-line-"),
    );
    assert.deepEqual(drift, [], diagram.slug);
  }
});

// Classification parity oracle — labels are coupled to the LABEL_RULES/NODE_TYPE_RULES/roleForSyntheticSubgraph keywords:
// if a label wording change touches a keyword substring, edge_type/node type/layer role are silently reclassified
// (deriveEdgeType keyword misses only flow into unmappedLabels and aren't caught by the drift test → pinning the histogram is the regression net).
// When intentionally changing labels/keywords, update the expected values below in the same change.
const CLASSIFICATION_ORACLE: Record<
  string,
  { edges: Record<string, number>; nodes: Record<string, number>; roles: Record<string, number> }
> = {
  // For the canonical map the payload carries drawn — only this oracle row measures drawn; the other six measure the source.
  // Values after drawn became the command flow (ADR-6): `repo` dropped, so one fewer store; the data zone + `pg_db` came in,
  // so two more stores (the zone id is referenced as an edge endpoint, so it is registered as a node too), and `saves results` is classified data_flow.
  // After B2-1 added the export step (ADR-14): `doc_export` stands up one external (ADR-17's classification rule),
  // the export zone id is referenced as an edge endpoint, adding one agent node and one execution layer.
  // `content` in `renders stored content` is an existing data_flow keyword, so it becomes the second data_flow.
  "v2-overview-entry": {
    edges: { control_flow: 5, data_flow: 2 },
    nodes: { agent: 7, daemon: 3, hook: 2, store: 2, external: 1 },
    roles: { data: 1, execution: 5, orchestration: 2 },
  },
  "v2-overview-data": {
    edges: { control_flow: 17, data_flow: 1 },
    // The data container endpoint label is backfilled to "…glass_atrium DB" → classified store via the "DB" keyword (not agent).
    nodes: { agent: 11, gateway: 2, hook: 1, store: 3 },
    roles: { data: 1, execution: 3, feedback: 2, monitoring: 1 },
  },
  "v2-hooks": {
    edges: { control_flow: 13, reads_from: 1 },
    nodes: { agent: 8, gateway: 3, store: 1 },
    roles: { execution: 3 },
  },
  "v2-loops-learn": {
    edges: { control_flow: 13 },
    nodes: { agent: 10, gateway: 1 },
    roles: { execution: 2, feedback: 2, gateway: 1 },
  },
  "v2-loops-autoagent": {
    edges: { control_flow: 11 },
    nodes: { agent: 8, daemon: 1, gateway: 1, store: 1 },
    roles: { execution: 4 },
  },
  "v2-team-orchestration": {
    edges: { control_flow: 20, data_flow: 1, escalates_to: 1, reads_from: 1 },
    nodes: { agent: 13, gateway: 2, hook: 1, store: 1 },
    roles: { execution: 1, orchestration: 3 },
  },
  "v2-team-docs": {
    edges: { control_flow: 13, data_flow: 3, reads_from: 1 },
    nodes: { agent: 12, store: 2 },
    roles: { data: 1, execution: 3, orchestration: 1 },
  },
};

function histogram(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of [...values].sort()) {
    out[value] = (out[value] ?? 0) + 1;
  }
  return out;
}

test("SoT parity: edge_type/node type/layer role histogram per diagram == oracle", async () => {
  resetArchitectureCache();
  const { doc } = await getArchitecture(silentLogger);
  assert.equal(doc.diagrams.diagrams.length, Object.keys(CLASSIFICATION_ORACLE).length);
  for (const diagram of doc.diagrams.diagrams) {
    const expected = CLASSIFICATION_ORACLE[diagram.id];
    assert.ok(expected !== undefined, `oracle missing diagram: ${diagram.id}`);
    assert.deepEqual(
      histogram(diagram.flows.map((f) => f.edge_type)),
      expected.edges,
      `${diagram.id}: edge_type histogram drift`,
    );
    assert.deepEqual(
      histogram(diagram.layers.flatMap((l) => (l.nodes ?? []).map((n) => n.type))),
      expected.nodes,
      `${diagram.id}: node type histogram drift`,
    );
    assert.deepEqual(
      histogram(diagram.layers.map((l) => l.role)),
      expected.roles,
      `${diagram.id}: layer role histogram drift`,
    );
  }
});

// Source measurement for the canonical slug — the payload oracle row above measures drawn, so
// the reclassification watch on mermaid_source labels/keywords was empty. This row fills that gap.
// Carries all three axes — measuring only edges would leave canonical mermaid_source node type/layer role reclassification unmeasured.
const CANONICAL_SOURCE_ORACLE: {
  edges: Record<string, number>;
  nodes: Record<string, number>;
  roles: Record<string, number>;
} = {
  // After the ADR-7 absorption: the `to_data` boundary node was replaced by the data zone + `pg_db`, so one fewer agent and two more stores;
  // the zone label's `DB` keyword calls store and the zone title's `Data` calls the data role. Edges only changed destination, so unchanged.
  // After B2-1's export step (ADR-14): `doc_export` stands up an external and the export zone id is referenced as an endpoint,
  // adding one agent and one execution role. `renders stored content` is the second data_flow.
  edges: { control_flow: 6, data_flow: 2, writes_to: 1 },
  nodes: { agent: 8, daemon: 3, external: 1, gateway: 1, hook: 2, store: 3 },
  roles: { data: 1, execution: 4, orchestration: 2 },
};

test("canonical mermaid_source edge_type/node type/layer role histogram == source oracle", () => {
  const src = DIAGRAMS.find((d) => d.slug === "v2-overview-entry");
  assert.ok(src !== undefined);
  const out = extract(src.mermaid_source);
  assert.deepEqual(histogram(out.edges.map((e) => e.edge_type)), CANONICAL_SOURCE_ORACLE.edges);
  assert.deepEqual(histogram(out.nodes.map((n) => inferFlowNodeType(n))), CANONICAL_SOURCE_ORACLE.nodes);
  assert.deepEqual(
    histogram(out.subgraphs.map((s) => roleForSyntheticSubgraph(s.label))),
    CANONICAL_SOURCE_ORACLE.roles,
  );
});

test("`doc_export` is classified external and that rule reclassifies no other node", () => {
  // The node type goes out as the payload's FlowNode.type — a wrong classification carries a false type.
  // Without the rule `doc_export` hits no keyword and becomes `agent` via the shape fallback (ADR-17).
  const drawnNodes = extract(CANONICAL_MAP.mermaid_drawn).nodes;
  const exported = drawnNodes.find((n) => n.id.endsWith("doc_export"));
  assert.ok(exported !== undefined, "the drawn flow declares no `doc_export` node");
  assert.equal(inferFlowNodeType(exported), "external");

  // Record the no-impact as a value — the rule fires only on keyword hits, so if the hit set is only `doc_export`,
  // the rule is structurally a no-op for everyone else. If a `browser`-like label newly enters the shipped source, this turns red.
  const KEYWORDS = ["chromium", "headless", "browser"];
  const hits: string[] = [];
  let total = 0;
  for (const [name, mermaid] of [
    ...DIAGRAMS.map((d) => [d.slug, d.mermaid_source] as const),
    ["drawn", CANONICAL_MAP.mermaid_drawn] as const,
  ]) {
    for (const node of extract(mermaid).nodes) {
      total += 1;
      const haystack = `${node.id} ${node.label}`.toLowerCase();
      if (KEYWORDS.some((k) => haystack.includes(k))) hits.push(`${name}:${node.id}`);
    }
  }
  assert.ok(total > 100, `the sweep must actually cover the corpus; it saw ${total} nodes`);
  assert.deepEqual(hits, ["v2-overview-entry:doc_export", "drawn:doc_export"]);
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

test("direction-independent: canonical drawn yields identical nodes/edges/subgraphs/unmapped under LR/TD", () => {
  const drawn = CANONICAL_MAP.mermaid_drawn;
  const lr = withDirection(drawn, "LR");
  const td = withDirection(drawn, "TD");
  assert.notEqual(lr, td, "direction rewrite must produce two distinct strings");
  assert.deepEqual(withoutHeader(td), withoutHeader(lr), "rewrite must touch only the header line");

  const fromLr = extract(lr);
  const fromTd = extract(td);
  // Vacuous-pass guard — concluding that two empty extractions are equal is no evidence of direction independence.
  assert.ok(fromLr.nodes.length > 0 && fromLr.edges.length > 0, "canonical must extract nodes and edges");
  assert.deepEqual(fromTd.nodes, fromLr.nodes);
  assert.deepEqual(fromTd.edges, fromLr.edges);
  assert.deepEqual(fromTd.subgraphs, fromLr.subgraphs);
  assert.deepEqual(fromTd.unmappedLabels, fromLr.unmappedLabels);
  // The checked-in direction's real output is the same extraction too — the graph structure is fixed whatever the header direction.
  assert.deepEqual(extract(drawn).edges, fromLr.edges);
});
