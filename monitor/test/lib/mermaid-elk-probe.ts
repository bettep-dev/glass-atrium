// Shared ELK-proof probes for the mermaid layout work (shared judging tools of the layout plan).
// Three tools, each closing one hole the others leave open: a dagre control (a layout
// claim is empty without one), an orthogonality verdict over a flat coordinate
// sequence plus its positive counterpart that counts the control's diagonals (the axis rule),
// and a console watch whose zero-count only means something while the page carries
// logLevel <= 3.

import assert from "node:assert/strict";

import type { Page } from "playwright";

export interface Point {
	x: number;
	y: number;
}

export interface RenderProbe {
	// Label → node translation origin. DOM ids get a counter per render, so keys wouldn't match the control.
	nodes: Record<string, Point>;
	links: string[];
}

// Original text: `Layout algorithm <x> is not registered. Using <y> as fallback.`
const FALLBACK_MARKERS = ["Layout algorithm", "not registered"] as const;

// At mermaid's default logLevel 5 (fatal), log.warn is rebound to a no-op and the warning doesn't appear.
const WARN_LOG_LEVEL = 3;

// ADR-3 axis-alignment tolerance.
const AXIS_TOLERANCE = 0.5;

export interface FallbackWatch {
	readonly messages: string[];
	clear(): void;
}

/** Tool 3 — collects only fallback warnings during rendering. Other warns (config deprecation etc.) are dropped by string mismatch. */
export function createFallbackWatch(page: Page): FallbackWatch {
	const messages: string[] = [];
	page.on("console", (message) => {
		const text = message.text();
		if (FALLBACK_MARKERS.every((marker) => text.includes(marker))) messages.push(text);
	});
	return {
		messages,
		clear() {
			messages.length = 0;
		},
	};
}

/** Tool 3's premise — if this doesn't pass, "0 warnings" is vacuous. */
export async function assertFallbackWarningVisible(page: Page): Promise<void> {
	const level = await page.evaluate(() => {
		const w = window as never as {
			mermaid?: { mermaidAPI?: { getConfig(): { logLevel?: unknown } } };
		};
		return w.mermaid?.mermaidAPI?.getConfig().logLevel ?? null;
	});
	assert.ok(
		level !== null && Number(level) <= WARN_LOG_LEVEL,
		`page initialize() must carry logLevel <= ${WARN_LOG_LEVEL} (measured ${String(level)}) — above it mermaid rebinds log.warn to a no-op, so a zero fallback-warning count proves nothing`,
	);
}

/** Gathers node origins + edge paths under the root selector. Labels are the coordinate keys, so uniqueness is checked too. */
export async function getProbe(page: Page, root: string, context: string): Promise<RenderProbe> {
	const probe = await page.evaluate((selector: string) => {
		const host = document.querySelector(selector);
		if (host === null) return null;
		const nodes: Record<string, Point> = {};
		const labels: string[] = [];
		for (const el of Array.from(host.querySelectorAll("g.node"))) {
			const label = (el.textContent || "").trim();
			labels.push(label);
			const matrix = (el as SVGGraphicsElement).transform.baseVal.consolidate()?.matrix;
			nodes[label] = { x: matrix ? matrix.e : Number.NaN, y: matrix ? matrix.f : Number.NaN };
		}
		const links = Array.from(host.querySelectorAll("path.flowchart-link")).map(
			(path) => path.getAttribute("d") || "",
		);
		return { nodes, labels, links };
	}, root);

	assert.ok(probe, `${context}: nothing matched ${root} — the probe would be empty`);
	assert.ok(probe.labels.length > 0, `${context}: rendered no g.node — the probe would be empty`);
	assert.equal(
		new Set(probe.labels).size,
		probe.labels.length,
		`${context}: node labels ${probe.labels.join(", ")} are not unique — the coordinate map would silently collapse`,
	);
	return { nodes: probe.nodes, links: probe.links };
}

/** Renders the source in the page, attaches it to a dedicated host, then measures that host. */
export async function getRenderProbe(page: Page, id: string, source: string): Promise<RenderProbe> {
	const hostId = `probe-host-${id}`;
	await page.evaluate(
		async (args: { id: string; hostId: string; source: string }) => {
			const w = window as never as {
				mermaid: { render(id: string, text: string): Promise<{ svg: string }> };
			};
			const { svg } = await w.mermaid.render(args.id, args.source);
			const host = document.createElement("div");
			host.id = args.hostId;
			host.innerHTML = svg;
			document.body.appendChild(host);
		},
		{ id, hostId, source },
	);
	return await getProbe(page, `#${hostId}`, id);
}

/** Tool 1 — the control. If coordinates were equal, it would be indistinguishable from an ELK request quietly falling back to dagre. */
export function assertLayoutsDiffer(elk: RenderProbe, dagre: RenderProbe): void {
	assert.deepStrictEqual(
		Object.keys(elk.nodes).sort(),
		Object.keys(dagre.nodes).sort(),
		"control must render the same node set as the ELK run",
	);
	assert.notDeepStrictEqual(
		elk.nodes,
		dagre.nodes,
		`elk and dagre produced identical node coordinates ${JSON.stringify(elk.nodes)} — the layout request never reached ELK`,
	);
}

/** Operand count per command — also the only list of commands the verdict is defined for. */
const FLAT_COMMANDS: Record<string, number> = { M: 2, L: 2, Q: 4 };
const CURVE_COMMANDS: Record<string, number> = { M: 2, L: 2, Q: 4, C: 6, S: 4 };

/** path `d` → sequence of coordinate pairs. Commands outside the allow list throw rather than passing silently. */
function readPathPoints(d: string, allowed: Record<string, number>): Point[] {
	const points: Point[] = [];
	for (const group of d.match(/[A-Za-z][^A-Za-z]*/g) ?? []) {
		const command = group[0];
		const operands = allowed[command];
		if (operands === undefined) {
			throw new Error(
				`unsupported path command '${command}' in "${d}" — this verdict is defined over ${Object.keys(allowed).join("/")} only`,
			);
		}
		const nums = (group.slice(1).match(/-?\d*\.?\d+/g) ?? []).map(Number);
		assert.equal(
			nums.length,
			operands,
			`${command} takes ${operands} operands, got ${nums.length} in "${d}"`,
		);
		for (let i = 0; i + 1 < nums.length; i += 2) points.push({ x: nums[i], y: nums[i + 1] });
	}
	return points;
}

/**
 * path `d` to a flat coordinate sequence (ADR-3).
 * Q carries both the control point (=corner vertex) and the end point (=start of the next line) in order.
 * The verdict is undefined for commands outside M/L/Q, so they throw rather than pass silently.
 */
export function getFlatPoints(d: string): Point[] {
	return readPathPoints(d, FLAT_COMMANDS);
}

/**
 * Coordinate sequence including curve control points — an extension putting dagre's C/S on the same axis rule.
 * C is (control1, control2, end), S is (control2, end) — if a control point leaves the axis, the adjacent pair reads as diagonal.
 * Commands outside M/L/Q/C/S throw here too: so that "couldn't read" isn't counted as "diagonal".
 */
export function getControlPolygon(d: string): Point[] {
	return readPathPoints(d, CURVE_COMMANDS);
}

/** Start indices of adjacent pairs violating axis alignment. The first/last segments are exceptions due to marker offsets (ADR-3). */
export function findNonOrthogonalPairs(points: Point[]): number[] {
	const offending: number[] = [];
	for (let i = 0; i + 1 < points.length; i += 1) {
		if (i === 0 || i + 2 === points.length) continue;
		const dx = Math.abs(points[i + 1].x - points[i].x);
		const dy = Math.abs(points[i + 1].y - points[i].y);
		if (dx >= AXIS_TOLERANCE && dy >= AXIS_TOLERANCE) offending.push(i);
	}
	return offending;
}

/** Violating pairs → one readable line. Kept in one place so the two verdicts below report in the same format. */
function describeNonOrthogonalPairs(points: Point[], index: number): string[] {
	return findNonOrthogonalPairs(points).map(
		(pair) =>
			`link[${index}] pair ${pair}: ${JSON.stringify(points[pair])} -> ${JSON.stringify(points[pair + 1])}`,
	);
}

/** Tool 2 — orthogonality verdict over all edges. Commands outside M/L/Q surface as a throw, not a pass. */
export function assertOrthogonalLinks(links: string[], context: string): void {
	assert.ok(
		links.length > 0,
		`${context}: no flowchart-link path to judge — the orthogonality verdict would be vacuous`,
	);
	const violations = links.flatMap((d, index) =>
		describeNonOrthogonalPairs(getFlatPoints(d), index),
	);
	assert.deepStrictEqual(violations, [], `${context}: diagonal edge segments present`);
}

/**
 * Tool 2b — the positive form of the same axis rule. Counts and returns diagonal segments (curve control points included).
 * The control must be established as "has diagonals", not "failed the verdict".
 * Counting a parse failure as a verdict failure would let a render with no diagonals at all serve as the control.
 */
export function findDiagonalSegments(links: string[], context: string): string[] {
	assert.ok(
		links.length > 0,
		`${context}: no flowchart-link path to judge — the diagonal count would be vacuous`,
	);
	return links.flatMap((d, index) => describeNonOrthogonalPairs(getControlPolygon(d), index));
}
