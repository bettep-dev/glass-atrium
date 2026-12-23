// PART_NODE_BINDINGS unit test — the governing gauge matching the health part roster against the drawn map.
// Turns red if one part is added or one node goes missing: coverage guards the volume in place of a budget.
// Runner: npx tsx --test test/architecture.health-binding.test.ts

import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "../src/generated/prisma/client.js";

import {
	CANONICAL_MAP,
	DAEMON_NODE_BINDINGS,
	PART_NODE_BINDINGS,
} from "../src/server/architecture/diagrams-source.js";
import { getMermaidCensus } from "../src/server/architecture/content-budget.js";
import {
	getLiveOverlay,
	resetOverlayCache,
	type OverlayLogger,
} from "../src/server/architecture/live-overlay.js";

interface HealthCardDef {
	id: string;
	kind: string;
	daemonName?: string;
}
interface HealthModelApi {
	HEALTH_CARD_DEFS: HealthCardDef[];
}

// health-model.js reads window.UI at call time and registers itself on window — stub first.
// (Same as in architecture.daemon-binding.test.ts. Rewriting the roster here would make the gauge measure a copy.)
(globalThis as { window?: unknown }).window = { UI: {} };
await import("../public/src/data/health-model.js");
const registeredHealthModel = (globalThis as { window?: { HealthModel?: HealthModelApi } }).window
	?.HealthModel;
assert.ok(registeredHealthModel, "health-model.js must register window.HealthModel");
const HealthModel: HealthModelApi = registeredHealthModel;

// The node set of the single drawn view — the counting unit of coverage (not the payload node set: zone ids are
// registered as payload nodes, so only that path has the route of mistaking a zone for a part node).
const DRAWN_NODE_IDS = new Set(
	getMermaidCensus(CANONICAL_MAP.mermaid_drawn).nodes.map((node) => node.id),
);

function getDrawnProjection(nodeIds: readonly string[]): string[] {
	return nodeIds.filter((nodeId) => DRAWN_NODE_IDS.has(nodeId));
}

test("AC-B2-2a every bound part node id is drawn", () => {
	for (const [partId, nodeIds] of Object.entries(PART_NODE_BINDINGS)) {
		for (const nodeId of nodeIds) {
			assert.ok(
				DRAWN_NODE_IDS.has(nodeId),
				`part '${partId}' binds node id '${nodeId}' which the canonical map does not draw`,
			);
		}
	}
});

test("AC-B2-2b the binding table covers the health part roster, every part non-empty", () => {
	const partIds = HealthModel.HEALTH_CARD_DEFS.map((def) => def.id);
	assert.deepStrictEqual(
		Object.keys(PART_NODE_BINDINGS).sort(),
		[...partIds].sort(),
		"PART_NODE_BINDINGS keys must mirror HEALTH_CARD_DEFS ids",
	);
	for (const partId of partIds) {
		assert.ok(
			(PART_NODE_BINDINGS[partId] ?? []).length >= 1,
			`part '${partId}' has no drawn node — an empty list is a coverage failure, not a declaration`,
		);
	}
});

test("AC-B2-2c the live overlay carries the server table as part_bindings", async () => {
	const degraded: string[] = [];
	const logger: OverlayLogger = {
		warn: (obj: object) => degraded.push(String((obj as { signal?: string }).signal)),
		info: () => {},
	};
	// Degrades every PG signal — what is measured is transport, not the daemon verdict.
	resetOverlayCache();
	const overlay = await getLiveOverlay({} as unknown as PrismaClient, logger);
	resetOverlayCache();

	assert.deepStrictEqual(overlay.part_bindings, PART_NODE_BINDINGS);
});

test("AC-B2-2d daemon parts carry the drawn projection of the daemon binding table", () => {
	const daemonDefs = HealthModel.HEALTH_CARD_DEFS.filter((def) => def.kind === "daemon");
	assert.ok(daemonDefs.length >= 1, "the roster must carry a daemon part — an empty loop measures nothing");

	for (const def of daemonDefs) {
		const daemonName = def.daemonName as string;
		const projection = getDrawnProjection(DAEMON_NODE_BINDINGS[daemonName] ?? []);
		// Vacuity guard — if both sides are empty together, the equality measures nothing (ADR-19 residual risk).
		assert.ok(
			projection.length >= 1,
			`daemon '${daemonName}' projects to no drawn node — the equality below would be vacuous`,
		);
		assert.deepStrictEqual(
			[...(PART_NODE_BINDINGS[def.id] ?? [])],
			projection,
			`part '${def.id}' must carry the drawn projection of DAEMON_NODE_BINDINGS['${daemonName}']`,
		);
	}
});

test("the health roster carries one daemon card per daemon the live overlay reports, and no other", async () => {
	const logger: OverlayLogger = { warn: () => {}, info: () => {} };
	resetOverlayCache();
	const overlay = await getLiveOverlay({} as unknown as PrismaClient, logger);
	resetOverlayCache();

	const reported = overlay.daemons.map((daemon) => daemon.daemon_name).sort();
	const carded = HealthModel.HEALTH_CARD_DEFS.filter((def) => def.kind === "daemon")
		.map((def) => def.daemonName)
		.sort();
	assert.ok(reported.length >= 1, "the overlay must report a daemon — an empty pair of sets is vacuous");
	assert.deepStrictEqual(
		carded,
		reported,
		"a card with no overlay row reads 'No data' forever; an overlay row with no card is never shown",
	);
});
