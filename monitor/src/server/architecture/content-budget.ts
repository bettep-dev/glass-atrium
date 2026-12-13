// Single SoT for the content budget — takes one mermaid string, counts it (one set of counting rules) and compares it with the tier caps.
// The budget test (architecture.budget) and the health surface call the same function → the counting rules and cap table don't exist in two places.

export type DetailGrade = "faithful" | "balanced" | "simplified";

export interface MermaidNode {
	id: string;
	// Label string after removing markup (quotes · HTML tags · shape delimiters).
	label: string;
}

export interface MermaidCensus {
	nodes: MermaidNode[];
	nodeCount: number;
	edgeCount: number;
	maxSubgraphDepth: number;
}

const OPENERS: Readonly<Record<string, string>> = { "[": "]", "(": ")", "{": "}" };
// Arrow tokens left after erasing quoted spans inside labels — 1 token = 1 edge (a chained line `A --> B --> C` is 2 edges).
const ARROW = /-->|\.->|--[->]|===?>|---/g;
const NODE_DEF = /(^|[\s;])([A-Za-z0-9_-]+)([[({])/g;

/** Read from the opener position to the matching closer and return the raw label and end position. */
function getBracketSpan(line: string, openIdx: number): { text: string; end: number } {
	const open = line[openIdx] as string;
	const close = OPENERS[open] as string;
	let depth = 0;
	for (let i = openIdx; i < line.length; i += 1) {
		if (line[i] === open) depth += 1;
		else if (line[i] === close) {
			depth -= 1;
			if (depth === 0) return { text: line.slice(openIdx + 1, i), end: i };
		}
	}
	return { text: line.slice(openIdx + 1), end: line.length };
}

// Symmetric delimiters — the opening and closing characters are the same, so the OPENERS table can't pair them.
const SYMMETRIC_DELIMITERS = new Set(["/", "\\"]);

/** Is the remaining shape delimiter a pair that wraps the whole label — avoids mistaking parentheses inside the label for delimiters. */
function isWrappingShapePair(text: string): boolean {
	const first = text[0] as string;
	const last = text[text.length - 1] as string;
	if (SYMMETRIC_DELIMITERS.has(first)) return first === last;

	const close = OPENERS[first];
	if (close === undefined || last !== close) return false;
	// It is a wrapping pair only if the opener's partner is the last character — `(a) and (b)` is filtered out here.
	return getBracketSpan(text, 0).end === text.length - 1;
}

/** Remove markup — shape delimiters, wrapping quotes, HTML tags. Whitespace counts as label characters. */
function getLabelText(raw: string): string {
	let text = raw.trim();

	// Some forms still have a delimiter after removing one outer bracket layer — cylinder `[( … )]` · circle `(( … ))` ·
	// hexagon `{{ … }}` · parallelogram `[/ … /]`. Unless stripped first, that delimiter is counted as label characters,
	// and the quotes are no longer the first character, so they aren't stripped either.
	while (text.length >= 2 && isWrappingShapePair(text)) text = text.slice(1, -1).trim();

	if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
	return text.replace(/<[^>]*>/g, "").trim();
}

// The only syntax where the counting rules hold — node = shape opener declaration, edge = arrow token.
// There is no guarantee the header is the first line: a one-line %%{init}%% directive or a frontmatter fence can precede it, so it is searched line by line.
const DIAGRAM_HEADER = /^\s*(?:flowchart|graph)\s+\S+/i;

/** Index of the header line — -1 if absent. Shape detection and direction rewriting share this one definition. */
export function getDiagramHeaderIndex(mermaid: string): number {
	return mermaid.split("\n").findIndex((line) => DIAGRAM_HEADER.test(line));
}

/**
 * Is this a form the counter can read — filters out header-less forms like `sequenceDiagram`.
 * The only consumers are the budget report and parser entry. getMermaidCensus intentionally doesn't go through this gate:
 * blocking the count itself would make any fixture with something before the header uncountable, losing the counter's observability.
 */
export function isSupportedDiagramForm(mermaid: string): boolean {
	return getDiagramHeaderIndex(mermaid) !== -1;
}

/**
 * Counting rules (single path) — applied identically to any mermaid string.
 * node = 1 declaration accompanied by a shape opener (excludes `subgraph` zone declarations and edge-only references · duplicate ids count once).
 * edge = number of arrow tokens left after removing quoted spans (not line count — chained lines supported by the extractor can't get around the cap).
 */
export function getMermaidCensus(mermaid: string): MermaidCensus {
	const byId = new Map<string, MermaidNode>();
	let edgeCount = 0;
	let depth = 0;
	let maxSubgraphDepth = 0;

	for (const rawLine of mermaid.split("\n")) {
		const line = rawLine.trim();
		if (line === "") continue;
		if (line.startsWith("subgraph")) {
			depth += 1;
			if (depth > maxSubgraphDepth) maxSubgraphDepth = depth;
			continue;
		}
		if (line === "end") {
			depth = Math.max(0, depth - 1);
			continue;
		}
		edgeCount += (line.replace(/"[^"]*"/g, "").match(ARROW) ?? []).length;

		NODE_DEF.lastIndex = 0;
		let match = NODE_DEF.exec(line);
		while (match !== null) {
			const id = match[2] as string;
			const openIdx = match.index + match[1].length + id.length;
			const span = getBracketSpan(line, openIdx);
			const inner = span.text;
			if (!byId.has(id)) {
				byId.set(id, { id, label: getLabelText(inner) });
			}
			NODE_DEF.lastIndex = span.end;
			match = NODE_DEF.exec(line);
		}
	}

	const nodes = [...byId.values()];
	return {
		nodes,
		nodeCount: nodes.length,
		edgeCount,
		maxSubgraphDepth,
	};
}

export interface BudgetCaps {
	nodes: number;
	edges: number;
	labelChars: number;
	subgraphDepth: number;
}

// Per-tier caps — derived from the T2 census (median over 7 pieces: nodes 14 · edges 18 · longest label 50).
// The only row consumed today is the faithful one assigned to the canonical map; the other two rows are only declared (not enforced).
// Reason for the faithful reassignment (ADR-15) — the settled flow failed under balanced (9/6) with edges 7/6, so the assignment was moved.
// The row values are unchanged: widening a corpus-derived cap to fit the picture and moving the assignment to an already declared row are different acts.
// Basis for balanced — satisfies both (a) smaller than the canonical source count (nodes 12 · edges 9 · label 69) and (b) at or below the corpus median.
export const BUDGET_CAPS: Readonly<Record<DetailGrade, BudgetCaps>> = {
	faithful: { nodes: 14, edges: 18, labelChars: 50, subgraphDepth: 1 },
	balanced: { nodes: 9, edges: 6, labelChars: 45, subgraphDepth: 1 },
	simplified: { nodes: 6, edges: 5, labelChars: 35, subgraphDepth: 1 },
};

// Literal list of node ids allowed an exception to the label cap — empty means no exceptions.
export const LABEL_CAP_EXEMPT_NODE_IDS: readonly string[] = [];

export type BudgetState = "pass" | "warn" | "fail";

export interface BudgetMeasure {
	// Violation naming unit = a (metric name, measured value, cap) 3-tuple.
	metric: string;
	measured: number;
	cap: number;
	state: BudgetState;
}

export interface BudgetReport {
	state: BudgetState;
	grade: DetailGrade;
	measures: BudgetMeasure[];
	violations: BudgetMeasure[];
	// That the budget is a proxy metric — must ride along on the output surface so it isn't trusted beyond its coverage.
	note: string;
}

const PROXY_NOTE =
	"Proxy metric: node/edge/label counts are the upstream lever of legibility, not legibility itself " +
	"(on-screen readability is judged by human review). The omitted_node_ids ledger is checked for " +
	"existence/absence of each listed id, never for completeness of the list. Two measures are invariants " +
	"rather than volume metrics and are judged directly, outside the ratio band: subgraph_depth (measured > " +
	"cap alone, so depth equal to the cap stays pass) and diagram_format (a form the counter cannot read " +
	"fails outright, because every other measure on such a string is meaningless rather than green).";

/** Ratio band — ratio > 1.0 fail · 0.9 ≤ ratio ≤ 1.0 warn · ratio < 0.9 pass. */
function getRatioState(ratio: number): BudgetState {
	if (ratio > 1) return "fail";
	if (ratio >= 0.9) return "warn";
	return "pass";
}

function getMeasure(metric: string, measured: number, cap: number): BudgetMeasure {
	return { metric, measured, cap, state: getRatioState(measured / cap) };
}

// subgraph depth is a regression-lock invariant, not volume — putting it in the ratio band would make a normal value equal to the cap a permanent warn.
function getDepthMeasure(measured: number, cap: number): BudgetMeasure {
	return { metric: "subgraph_depth", measured, cap, state: measured > cap ? "fail" : "pass" };
}

// The form is a precondition of counting, not volume — putting it in the ratio band flips both verdicts:
// supported forms have measured/cap = 1/1 = 1.0 and become a permanent warn, while unsupported forms are 0/1 = 0 and fall to pass.
// The latter is why this metric exists — the defect of a picture the counter couldn't read a single character of going out green.
function getFormatMeasure(supported: boolean): BudgetMeasure {
	return { metric: "diagram_format", measured: supported ? 1 : 0, cap: 1, state: supported ? "pass" : "fail" };
}

const STATE_RANK: Readonly<Record<BudgetState, number>> = { pass: 0, warn: 1, fail: 2 };

/** Judge one drawn string against its tier's cap row. */
export function getBudgetReport(mermaid: string, grade: DetailGrade): BudgetReport {
	const caps = BUDGET_CAPS[grade];
	const census = getMermaidCensus(mermaid);
	const labelChars = census.nodes
		.filter((n) => !LABEL_CAP_EXEMPT_NODE_IDS.includes(n.id))
		.reduce((max, n) => Math.max(max, n.label.length), 0);

	const measures = [
		getFormatMeasure(isSupportedDiagramForm(mermaid)),
		getMeasure("nodes", census.nodeCount, caps.nodes),
		getMeasure("edges", census.edgeCount, caps.edges),
		getMeasure("label_chars", labelChars, caps.labelChars),
		getDepthMeasure(census.maxSubgraphDepth, caps.subgraphDepth),
	];
	const state = measures.reduce<BudgetState>(
		(worst, m) => (STATE_RANK[m.state] > STATE_RANK[worst] ? m.state : worst),
		"pass",
	);
	return { state, grade, measures, violations: measures.filter((m) => m.state !== "pass"), note: PROXY_NOTE };
}
