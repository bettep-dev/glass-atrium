// E2E chromium MERGED-SURFACE harness for the system map (screens/architecture.jsx).
// Runner: npx tsx --test test/architecture.merged-surface.e2e.test.ts
//
// Multi-fixture by construction: the live payload is injectable per test case via
// openMap(getLiveFixture(overrides)), so a single file can assert both halves of a
// two-state claim. A single frozen fixture cannot. Every ArchitectureLiveResponse
// field is overridable — writers takes an ARRAY of writer objects
// ({ writer_name, dual_write_active, recent_failures_24h }), not a scalar flag.
//
// App: stripped Fastify (fastify-static + two hand-registered routes) on an
// ephemeral port. registerArchitectureRoutes is NOT called — it stands up the real
// /live handler (Prisma + home-directory reads), which would redden this
// harness on daemon/settings state and would collide with the fixture route.
// Browser: Playwright chromium headless, NO mocking.
//
// Page-level network prerequisite: the page pulls React + mermaid from CDN, so the
// run REQUIRES outbound network and an installed chromium. An unmet prerequisite
// fails RED (asserted in openMap) — no skip guard absorbs it.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import { getArchitecture } from "../src/server/architecture/parser.js";
import {
	CANONICAL_MAP,
	DAEMON_NODE_BINDINGS,
	PART_NODE_BINDINGS,
} from "../src/server/architecture/diagrams-source.js";
import type {
	ArchitectureLiveResponse,
	DaemonLiveStatus,
	WriterLiveStatus,
} from "../src/server/types/architecture.js";
import type {
	ImprovementLearningLogRow,
	ImprovementProposalRow,
} from "../src/server/types/improvement.js";
import type {
	DaemonStatusCard,
	HealthDaemonPayloadResponse,
	HealthDaemonsResponse,
	HealthHookChainResponse,
	HealthHookFailuresResponse,
	HookFailureEntry,
} from "../src/server/types/health-detail.js";
import {
	assertFallbackWarningVisible,
	assertLayoutsDiffer,
	assertOrthogonalLinks,
	createFallbackWatch,
	findDiagonalSegments,
	getProbe,
	getRenderProbe,
	type FallbackWatch,
	type RenderProbe,
} from "./lib/mermaid-elk-probe.js";
import { compositeOver, contrastRatio, parseColor, type Rgba } from "./lib/wcag-contrast.js";
import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");

// The canonical map id the screen picks — pairs with the same constant in screens/architecture.jsx.
const CANONICAL_DIAGRAM_ID = "v2-overview-entry";

// Default daemon that powers the ring condition — the value must be a real key of DAEMON_NODE_BINDINGS.
// If it isn't a key, node_ids is empty and the fixture premise collapses.
const BOUND_DAEMON = "autoagent";

// Upper bound (px) on a visually hidden node's render box — the 1px/clip technique passes, a prose block exceeds it.
const HIDDEN_BOX_MAX_PX = 2;

type LiveOverrides = Partial<ArchitectureLiveResponse>;

function getLiveFixture(overrides: LiveOverrides = {}): ArchitectureLiveResponse {
	const nodeIds = [...(DAEMON_NODE_BINDINGS[BOUND_DAEMON] ?? [])];
	assert.ok(
		nodeIds.length > 0,
		`fixture precondition: ${BOUND_DAEMON} must carry node bindings`,
	);
	return {
		computed_at: new Date().toISOString(),
		daemons: [
			{
				daemon_name: BOUND_DAEMON,
				// "critical" is not a DAEMON_STATUS_TONE key, so the tone resolves through the
				// `info` fallback and the pill text reads "critical" — ui.jsx `daemonStatusLabel`
				// is `{ tone: 'info', label: status || '—' }`. A later T7/T8 assertion on the strip
				// text inherits `critical`, not an em dash.
				effective_status: "critical",
				switched_off: false,
				last_run_at: null,
				staleness_minutes: 999,
				node_ids: nodeIds,
				expected_cadence_minutes: 60,
			},
		],
		writers: [],
		recent_activity: {
			cost_events_last_hour: 0,
			agent_events_last_hour: 0,
			last_outcome_at: null,
		},
		governance: { absent: [], sourceMissing: false },
		// Exactly the table the server actually ships — this harness's default payload must be modeled on the /live response.
		// With `{}`, AC-B2-3d, which measures the part rings, passes vacuously for lack of bindings. Since it comes after overrides,
		// individual cases can still overwrite it with a different table (or an empty one).
		part_bindings: PART_NODE_BINDINGS,
		...overrides,
	};
}

/**
 * Self-improvement queue fixtures — the map no longer reads these two, but the route must still have a body to answer with (AC-B2-6c).
 * The full response types require dozens of fields, so Pick binds only the read contract.
 * A renamed field is caught at compile time.
 */
type ProposalStub = Pick<ImprovementProposalRow, "id" | "status">;
type PatternStub = Pick<
	ImprovementLearningLogRow,
	"pattern_signature" | "frequency" | "last_updated"
>;

interface QueueFixture {
	improvement: { proposals: ProposalStub[]; actionable_proposals: ProposalStub[] };
	learningLog: { patterns: PatternStub[] };
}

function getQueueFixture(overrides: Partial<QueueFixture> = {}): QueueFixture {
	return {
		improvement: { proposals: [], actionable_proposals: [] },
		learningLog: { patterns: [] },
		...overrides,
	};
}

// ── health fixtures (T7: the five responses absorbed by the map) ───────────────────────────────
// Holds only the fields the screen actually reads, but bound by types — if the server contract moves, compilation catches it.
// The /api/health response type is locked inside the route file, so only the read contract is re-bound here.
type PgHealthStub = { status: "ok" | "degraded"; db: "open" | "closed"; browser: "ok" | "failed" | "unprobed" };
type DaemonCardStub = Pick<DaemonStatusCard, "daemon_name" | "effective_status" | "last_run_at">;

// health store that can be cut off with a 500 — the payload already has its own handle (payloadFails).
type HealthStore = "health" | "daemons" | "hookChain" | "hookFailures";

interface HealthFixture {
	daemons: DaemonCardStub[];
	pg: PgHealthStub;
	// Includes source_* too — T11's global block states "which file this configuration came from".
	hookChain: Pick<HealthHookChainResponse, "events" | "source_path" | "source_mtime">;
	payload: Pick<HealthDaemonPayloadResponse, "entries">;
	// Ships the in-window list (failures) and the out-of-window last record (last_failure_ts) separately — what T12c measures is
	// exactly that the two are different facts; folding them into one value leaves no place to set up the empty-window case.
	hookFailures: Pick<
		HealthHookFailuresResponse,
		"count_24h" | "unretried_count_24h" | "failures" | "error_kind_breakdown" | "last_failure_ts"
	>;
	// Cut the payload response with a 500 — makes the screen fetch a rejection, not an abort.
	// Two handles plant unreadable and late separately, so they aren't folded into one: with a single value
	// there would be no place to set up the "a cut response reads as loading" defect.
	payloadFails: boolean;
	// Delay the payload response by this much — the place to measure whether a response not yet arrived really reads as loading.
	payloadDelayMs: number;
	// Stores to cut with a 500 — to measure that the table doesn't dress up an unreadable response as a verdict (AC-B2-6f) and
	// names the cut store (AC-B2-6b), each must be cuttable on its own.
	failedStores: HealthStore[];
}

const HEALTH = {
	// daemon card names in HEALTH_CARD_DEFS — both daemons on the roster.
	OK_DAEMONS: ["autoagent", "wiki"],
	// Size of the parts roster — 5 HEALTH_CARD_DEFS entries (PG · Chromium · daemon×2 · hook chain).
	// This measures whether the table's row count follows the roster, so it is a fact of the roster, not the screen.
	EXPECTED_TOTAL: 5,
	// Payload item count — the map shows only the arrival count on one line (expanding dates/reasons belongs to the drilldown).
	PAYLOAD_ENTRIES: 3,
	// One tick of the screen's HEALTH_POLL_MS (60s) + round-trip slack. The constant isn't exported, so the harness only holds an upper bound.
	POLL_WAIT_MS: 100_000,
	// part whose verdict rides the same health response as DAEMON_PART_ID, with no live daemon bound to it
	WITNESS_PART_ID: "glass-atrium-wiki-curator",
} as const;

// Last run time the response reports — only daemons on the roster get this value; other parts have no runs to report.
const DAEMON_RUN_TS = "2026-08-20T09:10:11.000Z";

// hook-failures response with no failures at all — the default fixture and T12c's window fixture start from the same floor.
// Why a function: the two arrays are created fresh per case (with a shared reference, one case's mutation leaks into the next).
function getEmptyHookFailures(): HealthFixture["hookFailures"] {
	return {
		count_24h: 0,
		unretried_count_24h: 0,
		failures: [],
		error_kind_breakdown: [],
		last_failure_ts: null,
	};
}

function getHealthFixture(overrides: Partial<HealthFixture> = {}): HealthFixture {
	return {
		daemons: HEALTH.OK_DAEMONS.map((daemon_name) => ({
			daemon_name,
			effective_status: "ok",
			last_run_at: DAEMON_RUN_TS,
		})),
		pg: { status: "ok", db: "open", browser: "ok" },
		hookChain: {
			events: [{ event: "PreToolUse", groups: [] }],
			source_path: "/fixture/.claude/settings.json",
			source_mtime: "2026-08-20T04:05:06.000Z",
		},
		payload: {
			entries: Array.from({ length: HEALTH.PAYLOAD_ENTRIES }, (_v, i) => ({
				run_date: `2026-08-${String(20 + i).padStart(2, "0")}`,
				daemon_name: "autoagent",
				payload: {},
				payload_size_bytes: 128,
				summary: { verdict: "ok" as const, error_signatures: [] },
			})),
		},
		hookFailures: getEmptyHookFailures(),
		payloadFails: false,
		payloadDelayMs: 0,
		failedStores: [],
		...overrides,
	};
}

// Whitespace normalization — folds runs of spaces/newlines into one space and trims both ends (precondition for length comparison).
function getNormalized(s: string): string {
	return (s || "").replace(/\s+/g, " ").trim();
}

let app: FastifyInstance;
let serverUrl: string;
let browser: Browser;
let page: Page;
let expectedDescription: string;
let selectors: { canvas: string; tabControl: string; desc: string };

// Mutable fixture the live route reads at request time — openMap swaps it per case.
let liveFixture: ArchitectureLiveResponse;
let queueFixture: QueueFixture;
let healthFixture: HealthFixture;

// Request 'counts' for the two self-improvement paths — a gauge that measures 0, so it must be a number, not a set.
// (a set reports 'never came' and 'came then removed' with the same size)
const queueCounts = new Map<string, number>();

function recordQueueHit(path: string): void {
	queueCounts.set(path, (queueCounts.get(path) || 0) + 1);
}

// health paths the map actually requested — recorded by the route handlers themselves.
// Absorption completeness (five responses) is measured by a browser round trip, not a source grep.
const healthHits = new Set<string>();

// Per-path request 'counts' — a set can't tell one arrival from four.
// Whether a single drilldown refetches all five responses shows only in that difference.
const healthCounts = new Map<string, number>();

function recordHealthHit(path: string): void {
	healthHits.add(path);
	healthCounts.set(path, (healthCounts.get(path) || 0) + 1);
}

// Snapshot of the counts right now — comparing before and after a click needs a snapshot, not the live Map.
function getHealthCounts(): Record<string, number> {
	return Object.fromEntries(healthCounts);
}

// Fallback warning watcher — must attach before the first render to not miss initial warnings, so it attaches right after page creation.
let elkWatch: FallbackWatch;

// Plant the per-case live fixture and rebuild the screen. Going through about:blank prevents the case where revisiting the same URL
// is absorbed as same-document and no refetch happens.
async function openMap(
	live: ArchitectureLiveResponse,
	queue: QueueFixture = getQueueFixture(),
	health: HealthFixture = getHealthFixture(),
): Promise<void> {
	liveFixture = live;
	queueFixture = queue;
	healthFixture = health;
	healthHits.clear();
	healthCounts.clear();
	queueCounts.clear();
	await page.goto("about:blank");
	await openPage(page, `${serverUrl}/#architecture`);
	const runtimeReady = await page
		.waitForFunction(
			() => {
				const w = window as never as { mermaid?: unknown; React?: unknown };
				return Boolean(w.mermaid && w.React);
			},
			null,
			{ timeout: 30_000 },
		)
		.then(
			() => true,
			() => false,
		);
	assert.equal(
		runtimeReady,
		true,
		"page-level network prerequisite unmet — React/mermaid CDN runtime did not load",
	);

	selectors = await page.evaluate(
		() =>
			(
				window as never as {
					ARCH_SELECTORS: { canvas: string; tabControl: string; desc: string };
				}
			).ARCH_SELECTORS,
	);
	assert.ok(
		selectors && selectors.canvas && selectors.tabControl && selectors.desc,
		"screen must expose window.ARCH_SELECTORS (canvas + tabControl + desc SoT)",
	);

	// svg insertion and node-id stamping are separate commits — a starved CPU lets a probe land between them
	await page.waitForSelector(`${selectors.canvas} svg g.node[data-arch-node-id]`, {
		timeout: 30_000,
	});
}

// For cases that only swap the health fixture — drops the argument slot that rewrites the queue to its default.
// What a case changes stays on its single call line.
async function openMapWithHealth(health: HealthFixture): Promise<void> {
	await openMap(getLiveFixture(), getQueueFixture(), health);
}

// Normalized innerText of one selector node — surfaces where the label and value sit in one node are read through this function.
// page.evaluate serializes the function, so it can't call outside helpers inside the browser:
// keep one reading place so the normalization expression isn't rewritten per case.
async function getNodeText(selector: string): Promise<string> {
	return await page.evaluate((sel) => {
		const el = document.querySelector(sel);
		return el ? (el as HTMLElement).innerText.replace(/\s+/g, " ").trim() : "";
	}, selector);
}

// Actually trace the aria-describedby target starting from the SVG — if the harness rewrote
// the id constant, it would stay green even with the wiring cut.
async function getDescProbe() {
	return await page.evaluate((canvas) => {
		const svgEl = document.querySelector(`${canvas} svg`);
		const id = svgEl?.getAttribute("aria-describedby") || "";
		const target = id ? document.getElementById(id) : null;
		if (!target) return { id, found: false, text: "", width: -1, height: -1 };

		const rect = target.getBoundingClientRect();
		return {
			id,
			found: true,
			text: target.innerText,
			width: rect.width,
			height: rect.height,
		};
	}, selectors.canvas);
}

before(async () => {
	// Created inside the route handler, a premise violation turns into a 500 and the test passes green — created once in before.
	liveFixture = getLiveFixture();
	queueFixture = getQueueFixture();
	healthFixture = getHealthFixture();
	app = Fastify({ logger: false });
	await app.register(fastifyStatic, {
		root: PUBLIC_ROOT,
		prefix: "/",
		index: ["index.html"],
	});
	// Register the diagrams route by hand — not imitating the private handleDiagrams, but
	// using the same exported entry point that handler uses.
	app.get("/api/architecture/diagrams", async (request: FastifyRequest) => {
		const { doc } = await getArchitecture(request.log);
		return doc.diagrams;
	});
	app.get("/api/architecture/live", async () => liveFixture);
	// The two self-improvement stores — the map no longer reads them, but the routes remain.
	// That a request 'did not happen' can only be counted when there is a place that answers (AC-B2-6c).
	app.get("/api/improvement", async () => {
		recordQueueHit("/api/improvement");
		return queueFixture.improvement;
	});
	app.get("/api/improvement/learning-log", async () => {
		recordQueueHit("/api/improvement/learning-log");
		return queueFixture.learningLog;
	});
	// The 5 health responses — paths the screen reads directly since the map absorbed them (ADR-B1 R2).
	// The real health routes hold PG·chromium probes and would tie this harness to the host's state, so
	// they only serve fixtures, the same way as the live route.
	app.get("/api/health", async (_req: FastifyRequest, reply: FastifyReply) => {
		recordHealthHit("/api/health");
		if (healthFixture.failedStores.includes("health"))
			return reply.code(500).send({ error: "health fixture failure" });
		return { ...healthFixture.pg, version: "test", timezone: "UTC" };
	});
	app.get("/api/health/daemons", async (_req: FastifyRequest, reply: FastifyReply) => {
		recordHealthHit("/api/health/daemons");
		if (healthFixture.failedStores.includes("daemons"))
			return reply.code(500).send({ error: "health fixture failure" });
		return { daemons: healthFixture.daemons as DaemonStatusCard[], timezone: "UTC" } satisfies Partial<HealthDaemonsResponse>;
	});
	app.get("/api/health/hook-chain", async (_req: FastifyRequest, reply: FastifyReply) => {
		recordHealthHit("/api/health/hook-chain");
		if (healthFixture.failedStores.includes("hookChain"))
			return reply.code(500).send({ error: "health fixture failure" });
		return healthFixture.hookChain;
	});
	app.get(
		"/api/health/daemon-payload",
		async (request: FastifyRequest, reply: FastifyReply) => {
			const daemon = (request.query as { daemon?: string } | undefined)?.daemon || "";
			// Record the query string too — whether the selected daemon goes out in the URL is the premise of the T9c drilldown.
			recordHealthHit(`/api/health/daemon-payload?daemon=${daemon}`);

			// Rejection and delay are served separately — to measure whether the screen calls 'unreadable' and 'not yet arrived'
			// by different sentences, each must be plantable on its own.
			if (healthFixture.payloadFails)
				return reply.code(500).send({ error: "payload fixture failure" });

			if (healthFixture.payloadDelayMs > 0)
				await new Promise((resolve) => setTimeout(resolve, healthFixture.payloadDelayMs));

			return { daemon, ...healthFixture.payload, timezone: "UTC" };
		},
	);
	app.get("/api/health/hook-failures", async (_req: FastifyRequest, reply: FastifyReply) => {
		recordHealthHit("/api/health/hook-failures");
		if (healthFixture.failedStores.includes("hookFailures"))
			return reply.code(500).send({ error: "health fixture failure" });
		return { ...healthFixture.hookFailures, days: HOOK_FAIL_WINDOW_DAYS, timezone: "UTC" };
	});
	// pricing advisory — every model priced, so the advisory adds one quiet line and no verdict
	app.get("/api/health/unpriced-models", async () => {
		recordHealthHit("/api/health/unpriced-models");
		return {
			days: HOOK_FAIL_WINDOW_DAYS,
			limit: 50,
			roster_available: true,
			models: [],
			model_count: 0,
			timezone: "UTC",
		};
	});
	await app.ready();
	serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });

	// Call the same producer directly instead of a route round trip — the same entry point the route above uses.
	const { doc } = await getArchitecture(app.log);
	const canonical =
		doc.diagrams.diagrams.find((d) => d.id === CANONICAL_DIAGRAM_ID) ??
		doc.diagrams.diagrams[0];
	assert.ok(canonical, "diagrams payload must carry the canonical entry");
	expectedDescription = getNormalized(canonical.description || "");

	browser = await chromium.launch({ headless: true });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	elkWatch = createFallbackWatch(page);
});

after(async () => {
	await browser?.close();
	await app?.close();
});

test("AC-T15 aria-describedby target holds the full description", async () => {
	await openMap(getLiveFixture());
	const probe = await getDescProbe();

	assert.ok(probe.id, "rendered svg must carry aria-describedby");
	assert.equal(probe.found, true, `aria-describedby target #${probe.id} must exist in the document`);
	assert.ok(expectedDescription.length > 0, "payload description must be non-empty");
	assert.equal(
		getNormalized(probe.text),
		expectedDescription,
		`target #${probe.id} must expose the payload description verbatim`,
	);
});

test("AC-T15 description node is visually hidden yet still rendered", async () => {
	await openMap(getLiveFixture());
	const probe = await getDescProbe();

	// Removing it from the render tree loses the innerText measurement — hide it off-screen/1px/clip but keep it rendered.
	assert.ok(
		probe.width >= 0 && probe.width <= HIDDEN_BOX_MAX_PX,
		`target #${probe.id} width ${probe.width}px must be visually hidden (<= ${HIDDEN_BOX_MAX_PX}px)`,
	);
	assert.ok(
		probe.height >= 0 && probe.height <= HIDDEN_BOX_MAX_PX,
		`target #${probe.id} height ${probe.height}px must be visually hidden (<= ${HIDDEN_BOX_MAX_PX}px)`,
	);
	assert.ok(
		getNormalized(probe.text).length > 0,
		`target #${probe.id} must stay rendered — innerText is empty, so the node left the render tree`,
	);
});

// The three places the prose section used to name itself — section class · accessibility label · the visible heading text.
// Counting only one place stays green even if the other two remain.
const PROSE_SECTION_SELECTOR = ".arch-prose";
const PROSE_HEADING = "About this diagram";

test("AC-T17 the map renders no About this diagram prose section", async () => {
	await openMap(getLiveFixture());

	const probe = await page.evaluate(
		({ selector, heading }) => ({
			sections: document.querySelectorAll(selector).length,
			labelled: document.querySelectorAll(`[aria-label="${heading}"]`).length,
			// Count case-insensitively — innerText reflects text-transform, so an uppercase heading doesn't match the source literal.
			headings:
				(document.body.innerText || "").toUpperCase().split(heading.toUpperCase()).length - 1,
		}),
		{ selector: PROSE_SECTION_SELECTOR, heading: PROSE_HEADING },
	);

	assert.deepEqual(
		probe,
		{ sections: 0, labelled: 0, headings: 0 },
		`prose section must be gone from all three of its surfaces — ${PROSE_SECTION_SELECTOR}, aria-label="${PROSE_HEADING}" and the visible heading text`,
	);

	// Second clause of AC-T17 — the full description must stay in T15's hidden container.
	// Removing the description along with the prose would cut aria-describedby and break AC-11.
	const desc = await getDescProbe();

	assert.equal(desc.found, true, `aria-describedby target #${desc.id} must survive the prose removal`);
	assert.equal(
		getNormalized(desc.text),
		expectedDescription,
		`target #${desc.id} must still expose the payload description verbatim`,
	);
});

// Surface selectors of the removed interactive legend — if any remain, that UI is alive.
// The caption's static swatch legend (.arch-legend-item) is current and out of scope.
const LEGEND_SELECTORS = [
	".arch-legend-details",
	".arch-legend-grid",
	".arch-legend-swatch-box",
	".arch-legend-swatch-line",
];

// Classes the per-category dimming left on nodes — the canvas's legend-focus, the target node's legend-hit.
const NODE_DIM_SELECTOR = ".legend-focus, .legend-hit";

test("the map renders no surface of the retired interactive legend", async () => {
	await openMap(getLiveFixture());

	const present = await page.evaluate(
		(selectors) =>
			selectors
				.map((sel) => [sel, document.querySelectorAll(sel).length] as const)
				.filter(([, count]) => count > 0),
		LEGEND_SELECTORS,
	);

	assert.deepEqual(
		present.map(([sel]) => sel),
		[],
		`retired legend surface still rendered: ${present.map(([s, c]) => `${s}×${c}`).join(", ")}`,
	);
});

test("AC-T19 no interaction attaches the node-dim classes", async () => {
	await openMap(getLiveFixture());

	// Even with details closed the children are in the DOM, so a DOM click reaches them — going around Playwright's
	// visibility requirement is what actually measures "through any interaction".
	const clicked = await page.evaluate(() => {
		const root = document.querySelector(".arch-page");
		if (!root) return -1;
		const targets = Array.from(
			root.querySelectorAll<HTMLElement>("button, summary, [aria-pressed]"),
		);
		for (const el of targets) el.click();
		return targets.length;
	});
	assert.ok(clicked > 0, "map body must expose clickable controls — 0 clicks measures nothing");

	// Dimming goes through React state → effect, so it isn't there yet in the frame right after the click.
	await page.waitForTimeout(500);
	const dimmed = await page.evaluate(
		(sel) => document.querySelectorAll(sel).length,
		NODE_DIM_SELECTOR,
	);
	assert.equal(dimmed, 0, `${clicked} clicks left ${dimmed} element(s) carrying ${NODE_DIM_SELECTOR}`);
});

// The exact labels the always-on chips used to render — based on the default fixture (empty writers array · recent activity 0).
// Bare words (cost/agent/outcome) collide with diagram node labels (diagrams-source's
// outcome_block etc.), so the value is attached too. The container class isn't counted — the line the chips lived on
// is itself gone from the screen, so a class can't tell its absence.
const CHIP_LABELS = ["Writer 0/0", "cost 0", "agent 0", "outcome \u2014"];

// Real roster names — the same element shape composeWriters (live-overlay.ts:383-387) emits.
// A marker scan failure also falls to dual_write_active:false, so the alert must show at that default too.
const OFF_WRITER = "outcome-record";
const ON_WRITER = "cost-tracker";

function getWriter(name: string, dualWriteActive: boolean): WriterLiveStatus {
	return {
		writer_name: name,
		dual_write_active: dualWriteActive,
		recent_failures_24h: 0,
	};
}

// Absence list that powers the governance banner — the badge carries names, so countAlertsNaming can measure it.
function getGovernance(absentDoc: string): ArchitectureLiveResponse["governance"] {
	return { absent: [absentDoc], sourceMissing: false };
}

// Count only alerts with the name in their body — the tree already has several role=alert, so the total measures nothing.
async function countAlertsNaming(needle: string): Promise<number> {
	return await page.evaluate(
		(key) =>
			Array.from(document.querySelectorAll('[role="alert"]')).filter((el) =>
				(el.textContent || "").includes(key),
			).length,
		needle,
	);
}

test("AC-T18(a) the ready map renders no live chips", async () => {
	await openMap(getLiveFixture());

	// Two facts bound in one assertion — set up separately, the second leg goes unmeasured when the first assertion fails.
	const found = await page.evaluate((labels) => {
		const text = document.body.innerText || "";
		return {
			chips: document.querySelectorAll(".arch-live-chip").length,
			labels: labels.filter((label) => text.includes(label)),
		};
	}, CHIP_LABELS);

	assert.deepEqual(
		found,
		{ chips: 0, labels: [] },
		"live chip surface still rendered on the ready map",
	);
});

test("AC-T18(b) an inactive writer raises exactly one alert naming it", async () => {
	await openMap(
		getLiveFixture({
			writers: [getWriter(OFF_WRITER, false), getWriter(ON_WRITER, true)],
		}),
	);

	assert.equal(
		await countAlertsNaming(OFF_WRITER),
		1,
		`inactive ${OFF_WRITER} must be named by exactly one alert`,
	);
	// If it named the healthy writer too, the alert would have reverted to an always-on chip.
	assert.equal(
		await countAlertsNaming(ON_WRITER),
		0,
		`active ${ON_WRITER} must not be named by any alert`,
	);
});

test("AC-T18(b) no writer alert exists while dual-write is active", async () => {
	await openMap(
		getLiveFixture({
			writers: [getWriter(OFF_WRITER, true), getWriter(ON_WRITER, true)],
		}),
	);
	assert.equal(
		await countAlertsNaming(OFF_WRITER),
		0,
		`all-active roster must raise no alert naming ${OFF_WRITER}`,
	);

	await openMap(getLiveFixture({ writers: [] }));
	assert.equal(
		await countAlertsNaming(OFF_WRITER),
		0,
		`empty roster must raise no alert naming ${OFF_WRITER}`,
	);
});

// Lock that the new alert didn't push out the existing banner — measured with a fixture where both show at once.
// An invariant leg that is green today and turns red only if displacement happens.
test("AC-T18(c) the governance banner survives beside the writer alert", async () => {
	const absentDoc = "T18_ABSENT_DOC.md";

	await openMap(
		getLiveFixture({
			governance: getGovernance(absentDoc),
			writers: [getWriter(OFF_WRITER, false)],
		}),
	);

	assert.equal(
		await countAlertsNaming(absentDoc),
		1,
		`writer alert must not displace the governance banner naming ${absentDoc}`,
	);
});

/**
 * AC-T5 — the status ring attaches only to the fault daemon's bound nodes (ADR-4's fault-only rollback).
 * Here we measure which node lit up; the count comparison of the 3 literal tones belongs to T6 in render-structure.
 * Why a control daemon is planted too: a single fault alone can't show that the ring didn't leak outside its own node.
 */
const RING_CRIT_CLASS = "arch-node-live-crit";
const RING_OK_CLASS = "arch-node-live-ok";
const RING_WARN_CLASS = "arch-node-live-warn";
const OK_DAEMON = "wiki";

// Where the daemon source and the part source meet on the same node — HEALTH_CARD_DEFS's autoagent card id.
const DAEMON_PART_ID = "daemon-cycle";

// The three parts outside the two daemons (PG · Chromium export · hook chain) → the zones that report their verdict instead.
// The screen doesn't hold these pairs as literals — it multiplies the drawn source's subgraph membership by part_bindings
// to derive "zones holding exactly one health node". The literals here pin what that derivation yields today;
// set equality (whether those three are all) is measured separately by AC-B2-3f.
const ZONE_REPRESENTED_PART_ZONE: Readonly<Record<string, string>> = {
	pg: "data",
	browser: "export",
	"hook-chain": "hooks",
};

// Zone ring class — a different prefix from the node-side `arch-node-live-` (so the counting legs don't mix).
const ZONE_RING_OK_CLASS = "arch-zone-live-ok";
const ZONE_RING_CRIT_CLASS = "arch-zone-live-crit";

// Path used to measure polling re-arrival — the PG·Chromium verdicts come from the same response.
const PG_HEALTH_PATH = "/api/health";

// The canvas SVG's element id — mermaid makes a new one per render, so it indicates whether a re-render happened.
async function getCanvasSvgId(): Promise<string> {
	return await page.evaluate((canvas) => {
		const svgEl = document.querySelector(`${canvas} svg`);
		return svgEl?.getAttribute("id") || "";
	}, selectors.canvas);
}

// Wait until the cumulative request count for the path reaches the target — the evidence that a polling tick actually went out.
async function waitForHealthPoll(path: string, target: number): Promise<boolean> {
	const deadline = Date.now() + HEALTH.POLL_WAIT_MS;
	while (Date.now() < deadline) {
		if ((getHealthCounts()[path] || 0) >= target) return true;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return false;
}

function getDaemon(name: string, effectiveStatus: string): DaemonLiveStatus {
	const nodeIds = [...(DAEMON_NODE_BINDINGS[name] ?? [])];
	assert.ok(
		nodeIds.length > 0,
		`fixture precondition: ${name} must carry node bindings`,
	);
	return {
		daemon_name: name,
		effective_status: effectiveStatus,
		switched_off: false,
		last_run_at: null,
		staleness_minutes: null,
		node_ids: nodeIds,
		expected_cadence_minutes: 60,
	};
}

// Drawn nodes bound to the given daemon — the canvas is only the one canonical map, so
// not every bound id is rendered. Writing the expected value as a constant would silently drift with map reductions.
function getRenderedBound(rendered: string[], daemonName: string): string[] {
	const bound = new Set(DAEMON_NODE_BINDINGS[daemonName] ?? []);
	return rendered.filter((id) => bound.has(id.slice(id.lastIndexOf(".") + 1)));
}

interface RingProbe {
	rendered: string[];
	ringed: string[];
	ringClasses: string[];
	// List of ring classes a single node actually carries — totals alone can't tell which node has which tone.
	// The only leg that measures the worst-first result where the two sources hit the same node (autoagent_d).
	classByNode: Record<string, string[]>;
	hasCanvas: boolean;
}

async function getRingProbe(): Promise<RingProbe> {
	return await page.evaluate((canvas) => {
		const hasCanvas = Boolean(document.querySelector(`${canvas} svg`));
		const rendered: string[] = [];
		const ringed: string[] = [];
		const ringClasses: string[] = [];
		const classByNode: Record<string, string[]> = {};

		for (const el of Array.from(document.querySelectorAll(`${canvas} g.node`))) {
			const nodeId = el.getAttribute("data-arch-node-id");
			if (nodeId) rendered.push(nodeId);

			// Read by prefix — this leg also catches a revival under a renamed tone.
			const hits = (el.getAttribute("class") || "")
				.split(/\s+/)
				.filter((c) => c.startsWith("arch-node-live-"));
			if (nodeId) classByNode[nodeId] = hits;
			if (hits.length === 0) continue;

			ringed.push(nodeId || "(unmatched node)");
			ringClasses.push(...hits);
		}
		return { rendered, ringed, ringClasses, classByNode, hasCanvas };
	}, selectors.canvas);
}

// precondition-message tail — tells a missing canvas apart from a probe taken before stamping
function getProbeState(probe: RingProbe): string {
	return `canvas svg ${probe.hasCanvas ? "present" : "absent"}, ${probe.rendered.length} stamped node(s)`;
}

// Part bindings this canvas actually drew — the part version of the daemon-side getRenderedBound.
function getRenderedPart(rendered: string[], partId: string): string[] {
	const bound = new Set(PART_NODE_BINDINGS[partId] ?? []);
	return rendered.filter((id) => bound.has(id.slice(id.lastIndexOf(".") + 1)));
}

interface ZoneRingProbe {
	// zone id → list of zone ring classes that zone g carries. Includes every zone (unlit zones get an empty array) —
	// holding only the zones that should light can't measure "the wrong zone lit up".
	zoneClasses: Record<string, string[]>;
	// Computed stroke of the zone ring rect — measures whether it is actually drawn in that color, not whether the class is attached.
	zoneStroke: Record<string, string>;
}

// The zone id is taken from the segment after the last '-' of the cluster element id. The screen side uses a different method that
// matches suffixes against the list of known zone ids, so if the two derivations diverge this turns red first.
async function getZoneRingProbe(): Promise<ZoneRingProbe> {
	return await page.evaluate((canvas) => {
		const zoneClasses: Record<string, string[]> = {};
		const zoneStroke: Record<string, string> = {};

		for (const el of Array.from(document.querySelectorAll(`${canvas} g.cluster`))) {
			const zoneId = (el.id || "").slice((el.id || "").lastIndexOf("-") + 1);
			if (!zoneId) continue;

			zoneClasses[zoneId] = (el.getAttribute("class") || "")
				.split(/\s+/)
				.filter((c) => c.startsWith("arch-zone-live-"));
			const ring = el.querySelector(":scope > rect.arch-ring-state");
			zoneStroke[zoneId] = ring ? getComputedStyle(ring).stroke : "(no ring rect)";
		}
		return { zoneClasses, zoneStroke };
	}, selectors.canvas);
}

// Whether a zone carries exactly this one class + is actually drawn in that color.
// The color is read from the token and compared — writing a literal would diverge from the screen when the token changes.
async function assertZoneRing(
	probe: ZoneRingProbe,
	zoneId: string,
	expectedClass: string,
	token: string,
): Promise<void> {
	assert.ok(
		Object.hasOwn(probe.zoneClasses, zoneId),
		`fixture precondition: the canvas draws no zone '${zoneId}' — the assertion below would be vacuous`,
	);
	assert.ok(
		!Object.keys(probe.zoneClasses).some((id) => id.startsWith("map_row") || id.startsWith("map_col")),
		`probe precondition: a layout frame of the map was read as a zone — probed: ${Object.keys(probe.zoneClasses).join(", ")}`,
	);
	assert.deepEqual(
		probe.zoneClasses[zoneId],
		[expectedClass],
		`zone '${zoneId}' must carry exactly ${expectedClass}`,
	);

	const colour = await getTokenColour(token);
	assert.equal(
		probe.zoneStroke[zoneId],
		colour,
		`zone '${zoneId}' must draw its ring in the ${token} the screen declares (${colour}) — a class with no paint is not a visible verdict`,
	);
}

/**
 * ok zone — carries the verdict class but draws no border (39731 S2 ring rule).
 * Measuring class and drawing together separates 'class disappeared' from 'not drawn': measuring only the first, a map whose verdicts
 * are cut off entirely is green; measuring only the second, a regression where the ring rule erased the verdict itself slips by.
 */
async function assertZoneUnringed(
	probe: ZoneRingProbe,
	zoneId: string,
	expectedClass: string,
): Promise<void> {
	assert.ok(
		Object.hasOwn(probe.zoneClasses, zoneId),
		`fixture precondition: the canvas draws no zone '${zoneId}' — the assertion below would be vacuous`,
	);
	assert.deepEqual(
		probe.zoneClasses[zoneId],
		[expectedClass],
		`zone '${zoneId}' must carry exactly ${expectedClass}`,
	);

	const display = await page.evaluate(
		(args) => {
			const el = document.querySelector(
				`${args.canvas} svg .${args.cls} > rect.arch-ring-state`,
			);
			return el ? getComputedStyle(el).display : "<no ring rect>";
		},
		{ canvas: selectors.canvas, cls: expectedClass },
	);
	assert.equal(
		display,
		"none",
		`zone '${zoneId}' must stay unringed — a painted ok verdict rings every healthy part, and then the ring marks nothing`,
	);
}

// The node a zone represents must not keep a ring — the same verdict would read twice.
function assertNodeUnringed(probe: RingProbe, partId: string, zoneId: string): void {
	const nodes = getRenderedPart(probe.rendered, partId);
	assert.ok(
		nodes.length > 0,
		`fixture precondition: none of part '${partId}' bound ids is drawn (${getProbeState(probe)}) — the assertion below would be vacuous`,
	);
	for (const nodeId of nodes) {
		assert.deepEqual(
			probe.classByNode[nodeId],
			[],
			`${nodeId} is represented by zone '${zoneId}' — the same verdict must not also ring the node`,
		);
	}
}

// Wait until the zone ring carries the expected class — absorbs only the gap between response arrival and DOM update (zone version of the part ring wait).
async function waitForZoneRing(zoneId: string, expected: string): Promise<ZoneRingProbe> {
	const deadline = Date.now() + 10_000;
	let probe = await getZoneRingProbe();
	while (Date.now() < deadline) {
		if ((probe.zoneClasses[zoneId] || []).includes(expected)) return probe;
		await new Promise((resolve) => setTimeout(resolve, 200));
		probe = await getZoneRingProbe();
	}
	return probe;
}

// Whether every drawn node of one part carries exactly this one class — measures the premise (drawn) together.
// Without the premise, "no mismatch because there are no nodes" slips by green.
function assertPartRing(probe: RingProbe, partId: string, expected: string): void {
	const nodes = getRenderedPart(probe.rendered, partId);
	assert.ok(
		nodes.length > 0,
		`fixture precondition: none of part '${partId}' bound ids (${(PART_NODE_BINDINGS[partId] ?? []).join(", ")}) is drawn (${getProbeState(probe)}) — the ring assertion below would be vacuous`,
	);
	for (const nodeId of nodes) {
		assert.deepEqual(
			probe.classByNode[nodeId],
			[expected],
			`part '${partId}' node ${nodeId} must carry exactly ${expected}`,
		);
	}
}

// part counterpart of waitForZoneRing — on timeout returns the last probe and leaves the verdict to the caller
async function waitForPartRing(partId: string, expected: string): Promise<RingProbe> {
	const deadline = Date.now() + 10_000;
	let probe = await getRingProbe();
	while (Date.now() < deadline) {
		const nodes = getRenderedPart(probe.rendered, partId);
		if (nodes.length > 0 && nodes.every((id) => (probe.classByNode[id] || []).includes(expected)))
			return probe;
		await new Promise((resolve) => setTimeout(resolve, 200));
		probe = await getRingProbe();
	}
	return probe;
}

test("AC-T5 a fault verdict lights that daemon's bound nodes and no others", async () => {
	await openMap(
		getLiveFixture({
			daemons: [getDaemon(BOUND_DAEMON, "stale"), getDaemon(OK_DAEMON, "ok")],
		}),
	);
	const probe = await waitForPartRing(DAEMON_PART_ID, RING_CRIT_CLASS);
	const faultNodes = getRenderedBound(probe.rendered, BOUND_DAEMON);

	assert.ok(
		faultNodes.length > 0,
		`canonical map must render at least one ${BOUND_DAEMON} node`,
	);
	assert.ok(
		getRenderedBound(probe.rendered, OK_DAEMON).length > 0,
		`canonical map must render at least one ${OK_DAEMON} node — the ok leg is vacuous without it`,
	);
	// A healthy verdict also lights a ring, so 'all lit nodes' is not the defect set.
	// The place that measures leakage is the set of nodes carrying the crit class.
	const critNodes = probe.ringed.filter((id) =>
		(probe.classByNode[id] || []).includes(RING_CRIT_CLASS),
	);
	assert.deepEqual(
		critNodes.slice().sort(),
		faultNodes.slice().sort(),
		"the crit ring must land on exactly the fault daemon's rendered bound nodes",
	);
});

/**
 * AC-B2-3b — a fault verdict isn't covered by the healthy part verdict on the same node (worst-first).
 * The only kind of node where the two sources actually overlap — /live reports autoagent as stale while the health roster reports the same daemon as ok.
 * If the overlap is empty the assertion becomes vacuous, so it is measured first.
 */
test("AC-B2-3b a fault daemon verdict outranks the healthy part verdict on the same node", async () => {
	const health = getHealthFixture();
	assert.ok(
		health.daemons.some((d) => d.daemon_name === BOUND_DAEMON && d.effective_status === "ok"),
		`fixture precondition: the health roster must call ${BOUND_DAEMON} healthy — otherwise no ok verdict competes for the node`,
	);

	// Control — empty the daemon roster, leaving only part verdicts.
	// The overlapping node must light ok here for the crit below to mean 'won the race'.
	// With no part verdict at all the assertion becomes vacuous.
	await openMap(getLiveFixture({ daemons: [] }), getQueueFixture(), health);
	assertPartRing(await waitForPartRing(DAEMON_PART_ID, RING_OK_CLASS), DAEMON_PART_ID, RING_OK_CLASS);

	await openMap(
		getLiveFixture({ daemons: [getDaemon(BOUND_DAEMON, "stale")] }),
		getQueueFixture(),
		health,
	);
	// guard: crit and ok land in one render only while buildRingToneByNodeId gates daemon tones on daemonState
	assertPartRing(
		await waitForPartRing(HEALTH.WITNESS_PART_ID, RING_OK_CLASS),
		HEALTH.WITNESS_PART_ID,
		RING_OK_CLASS,
	);
	const probe = await waitForPartRing(DAEMON_PART_ID, RING_CRIT_CLASS);

	const daemonNodes = new Set(getRenderedBound(probe.rendered, BOUND_DAEMON));
	const contested = getRenderedPart(probe.rendered, DAEMON_PART_ID).filter((id) =>
		daemonNodes.has(id),
	);
	assert.ok(
		contested.length > 0,
		`fixture precondition: no drawn node is bound by both ${BOUND_DAEMON} and part '${DAEMON_PART_ID}' — nothing competes, so the assertion below is vacuous`,
	);

	for (const nodeId of contested) {
		assert.deepEqual(
			probe.classByNode[nodeId],
			[RING_CRIT_CLASS],
			`${nodeId} carries both a fault daemon verdict and a healthy part verdict — only the worst may be painted`,
		);
	}
});

/**
 * AC-B2-3d — a part verdict lights its own place. The three parts outside the two daemons (PG · Chromium export · hook chain)
 * would stay forever without a verdict if this path didn't exist.
 * Each of those three is in a zone holding exactly one health node, so the verdict hangs on the zone box, not the node —
 * so we measure together that the zone lit and the node didn't. Measuring only the first lets a regression where the verdict reads twice slip by.
 */
test("AC-B2-3d healthy part verdicts light the zone that represents them", async () => {
	await openMapWithHealth(getHealthFixture());
	for (const zoneId of Object.values(ZONE_REPRESENTED_PART_ZONE))
		await waitForZoneRing(zoneId, ZONE_RING_OK_CLASS);
	const nodeProbe = await getRingProbe();
	const zoneProbe = await getZoneRingProbe();

	for (const [partId, zoneId] of Object.entries(ZONE_REPRESENTED_PART_ZONE)) {
		await assertZoneUnringed(zoneProbe, zoneId, ZONE_RING_OK_CLASS);
		assertNodeUnringed(nodeProbe, partId, zoneId);
	}
});

test("AC-B2-3d an unreachable PG and a failed export probe light their zones crit", async () => {
	await openMapWithHealth(
		getHealthFixture({ pg: { status: "degraded", db: "closed", browser: "failed" } }),
	);
	await waitForZoneRing(ZONE_REPRESENTED_PART_ZONE.pg, ZONE_RING_CRIT_CLASS);
	const zoneProbe = await waitForZoneRing(ZONE_REPRESENTED_PART_ZONE.browser, ZONE_RING_CRIT_CLASS);

	await assertZoneRing(zoneProbe, ZONE_REPRESENTED_PART_ZONE.pg, ZONE_RING_CRIT_CLASS, "--crit");
	await assertZoneRing(
		zoneProbe,
		ZONE_REPRESENTED_PART_ZONE.browser,
		ZONE_RING_CRIT_CLASS,
		"--crit",
	);
});

/**
 * AC-B2-3f — the places where a zone reports a verdict instead are exactly three today.
 * The screen doesn't hold the three names; it derives them from the source's subgraph membership × part_bindings, so if zones split or
 * part bindings move, the derived result shifts silently — that shift is caught here.
 * The daemon zone being absent is half of this assertion: a zone holding three health nodes must give a different verdict per node,
 * so folding it into one zone would mash those three verdicts into one.
 */
test("AC-B2-3f exactly the zones with a single health node carry the verdict", async () => {
	await openMapWithHealth(getHealthFixture());
	for (const zoneId of Object.values(ZONE_REPRESENTED_PART_ZONE))
		await waitForZoneRing(zoneId, ZONE_RING_OK_CLASS);
	const zoneProbe = await getZoneRingProbe();

	const lit = Object.entries(zoneProbe.zoneClasses)
		.filter(([, classes]) => classes.length > 0)
		.map(([zoneId]) => zoneId)
		.sort();
	assert.deepEqual(
		lit,
		[...new Set(Object.values(ZONE_REPRESENTED_PART_ZONE))].sort(),
		"the screen derives zone representation from subgraph membership x part_bindings — the derived set moved",
	);

	// The daemon zone is where three nodes each give their own verdict — if the zone lights, those three have been folded into one.
	const daemonNodes = getRenderedBound((await getRingProbe()).rendered, BOUND_DAEMON);
	assert.ok(
		daemonNodes.length > 0,
		`fixture precondition: the map must draw ${BOUND_DAEMON} nodes — the daemon-zone leg is vacuous without them`,
	);
});

/**
 * AC-B2-3e — the ring updates when only the health poll arrives and the canvas isn't re-rendered.
 * Actually waits for one poll tick (HEALTH_POLL_MS).
 * Substituting a manual Refresh would bring the live response back too and change the daemon source's reference.
 * Then it would be green even if the part tone weren't in the effect deps, and the measurement would vanish.
 * SVG node identity is measured too — if a re-render sneaks in, the 'without re-render' premise itself collapses.
 */
test("AC-B2-3e a health poll with no canvas re-render repaints the zone ring", async () => {
	const pgZone = ZONE_REPRESENTED_PART_ZONE.pg;
	await openMapWithHealth(getHealthFixture());
	await assertZoneUnringed(await waitForZoneRing(pgZone, ZONE_RING_OK_CLASS), pgZone, ZONE_RING_OK_CLASS);

	const svgIdBefore = await getCanvasSvgId();
	const pollsBefore = getHealthCounts()[PG_HEALTH_PATH] || 0;

	// The route reads this module variable per request, so only the response is swapped without rebuilding the screen.
	healthFixture = getHealthFixture({ pg: { status: "degraded", db: "closed", browser: "ok" } });
	assert.equal(
		await waitForHealthPoll(PG_HEALTH_PATH, pollsBefore + 1),
		true,
		`the 60s health poll must re-request ${PG_HEALTH_PATH} — without a second arrival the repaint is untested`,
	);

	const probe = await waitForZoneRing(pgZone, ZONE_RING_CRIT_CLASS);
	assert.equal(
		await getCanvasSvgId(),
		svgIdBefore,
		"the canvas must not have re-rendered — a re-render repaints the ring for the wrong reason",
	);
	await assertZoneRing(probe, pgZone, ZONE_RING_CRIT_CLASS, "--crit");
});

// Lock that the ring didn't push out the existing alerts — measured with a fixture where all three show at once.
test("AC-T5 the ring displaces neither the governance banner nor the writer alert", async () => {
	const absentDoc = "T5_ABSENT_DOC.md";

	await openMap(
		getLiveFixture({
			daemons: [getDaemon(BOUND_DAEMON, "stale")],
			governance: getGovernance(absentDoc),
			writers: [getWriter(OFF_WRITER, false)],
		}),
	);

	// the healthy part ring also lights nodes — only the crit ring proves the fault ring is on screen
	const probe = await waitForPartRing(DAEMON_PART_ID, RING_CRIT_CLASS);
	const faultNodes = getRenderedBound(probe.rendered, BOUND_DAEMON);
	assert.ok(
		faultNodes.length > 0 &&
			faultNodes.every((id) => (probe.classByNode[id] || []).includes(RING_CRIT_CLASS)),
		`fault fixture must crit-ring every drawn ${BOUND_DAEMON} node (${getProbeState(probe)}) — otherwise the two legs below prove nothing`,
	);
	assert.equal(
		await countAlertsNaming(absentDoc),
		1,
		`governance banner naming ${absentDoc} must survive beside the ring`,
	);
	assert.equal(
		await countAlertsNaming(OFF_WRITER),
		1,
		`writer alert naming ${OFF_WRITER} must survive beside the ring`,
	);
});


// ── P0-2 ELK proof (clauded-docs/26410 §7) ──────────────────────────────────────
// The point is to measure the canvas the screen actually drew — re-rendering the same source on the side
// can't tell whether the directive passed through the screen path.

function getCanvasProbe(): Promise<RenderProbe> {
	return getProbe(page, selectors.canvas, "canonical map canvas");
}

// Control — the same source with just one layout opt-out directive line prepended. Theme·spacing·labels come unchanged
// from the shared config (the directive deep-merges with the config), so the only remaining difference is the layout engine
// (losing the theme too would change node sizes and make the coordinate difference vacuous).
function getLayoutControl(id: string, layout: string): Promise<RenderProbe> {
	assert.equal(
		CANONICAL_MAP.mermaid_drawn.includes("%%{init"),
		false,
		"canonical mermaid_drawn must carry no %%{init}%% directive — the layout comes from the shared config",
	);
	return getRenderProbe(page, id, `%%{init: {"layout": "${layout}"}}%%\n${CANONICAL_MAP.mermaid_drawn}`);
}

test("P0-2 the map canvas is laid out by ELK, not by the silent dagre fallback", async () => {
	await openMap(getLiveFixture());
	// Premise first — if logLevel goes above 3, every warning assertion below becomes vacuous.
	await assertFallbackWarningVisible(page);

	const canvas = await getCanvasProbe();
	const control = await getLayoutControl("d52-layout-control", "dagre");

	assertLayoutsDiffer(canvas, control);
});

test("P0-2 every canvas edge is axis-aligned while the dagre control is not", async () => {
	await openMap(getLiveFixture());
	const canvas = await getCanvasProbe();

	// the three edges the screen draws — two bus edges into Orchestrator, the bypass right of the spine — are canvas links too, so the check covers them
	const screenLinkCount = await page.evaluate((sel) => document.querySelectorAll(`${sel} path.flowchart-link[id$="_screen"]`).length, selectors.canvas);
	assert.equal(screenLinkCount, 3, "the map's three screen-drawn edges are drawn as canvas links");
	assertOrthogonalLinks(canvas.links, "canonical map canvas");

	// The control must positively establish that it really has diagonals.
	// Counting a parse failure as "not orthogonal" would go green merely because dagre draws C, indistinguishable from 0 diagonals.
	const control = await getLayoutControl("d52-orthogonality-control", "dagre");
	const controlDiagonals = findDiagonalSegments(control.links, "layout control");
	assert.ok(
		controlDiagonals.length > 0,
		`the dagre control drew no diagonal segment — the verdict discriminates nothing (links: ${control.links.join(" | ")})`,
	);
	// Run the same rule on the canvas and get the opposite verdict — locks that the control's diagonals aren't an artifact of the rule.
	assert.deepStrictEqual(
		findDiagonalSegments(canvas.links, "canonical map canvas"),
		[],
		`canvas carries diagonal segments under the same rule that counted ${controlDiagonals.length} in the dagre control`,
	);
});

test("P0-2 the canvas logs no layout fallback, and this harness would catch one", async () => {
	await openMap(getLiveFixture());
	assert.deepStrictEqual(
		elkWatch.messages,
		[],
		"mermaid logged a layout fallback — the map rendered on dagre while asking for ELK",
	);

	// Falsify the watcher — without measuring that it really catches things in this harness, the 0 above is green even if the string never matches.
	await getLayoutControl("d52-unregistered-control", "no-such-layout");
	assert.ok(
		elkWatch.messages.length > 0,
		"an unregistered layout produced no captured warning — the watch certifies nothing",
	);
	elkWatch.clear();
});

// The vendor bundle carries a whole second mermaid runtime (mermaid.core 11.17.0, startOnLoad true by default) —
// evidenced by the sidecar's embedded list and the version string inside the bundle. Static reading can't tell whether that copy's load hook
// actually fires, so it is decided by observation with the screen up.
//
// Measured (values taken in this harness): after the plugin's lazily imported render chunk is evaluated, artificially re-firing load
// makes a planted <div class="mermaid"> actually render. The CDN instance's contentLoaded is never called then
// (wrapped and confirmed 0 calls), so the one drawing is the embedded copy. The only reason it is quiet on the production path is ordering:
// that chunk is evaluated during the first ELK layout, and the document's only natural load passes before that. So the test below
// measures the production lifecycle as is, without firing artificial events.
// Once Phase 1 makes this bundle lazy-loaded, the copy itself disappears on diagram-free paths — that is the structural
// guarantee; until then this observation is the only evidence.
test("P0-2 the embedded second mermaid runtime owns no global and renders nothing", async () => {
	await openMap(getLiveFixture());

	const probe = await page.evaluate(async () => {
		const w = window as never as {
			mermaid: {
				initialize: (config: unknown) => void;
				contentLoaded: () => Promise<void> | void;
				mermaidAPI?: { getConfig?: () => Record<string, unknown> };
			};
			__esbuild_esm_mermaid_nm?: { mermaid?: unknown };
		};

		const config = w.mermaid.mermaidAPI?.getConfig?.() ?? {};
		const observed = {
			elkGlobals: Object.keys(window).filter((key) => /layoutelk/i.test(key)),
			embeddedIsPageMermaid: w.__esbuild_esm_mermaid_nm?.mermaid === w.mermaid,
			securityLevel: config.securityLevel ?? null,
			startOnLoad: config.startOnLoad ?? null,
			autoRendered: document.querySelectorAll(".mermaid[data-processed]").length,
		};

		// Falsify the detector — trigger one real auto-render and check the same selector catches it. Without this the 0 above
		// is green even if the selector never matches. data-processed is stamped by the same render path whichever copy draws.
		const planted = document.createElement("div");
		planted.className = "mermaid";
		planted.textContent = "graph TD; Z-->Y";
		document.body.appendChild(planted);
		w.mermaid.initialize({ startOnLoad: true });
		await w.mermaid.contentLoaded();
		await new Promise((resolve) => setTimeout(resolve, 800));

		return {
			...observed,
			detectorCatches: document.querySelectorAll(".mermaid[data-processed]").length,
		};
	});

	// Only one global, the plugin — esbuild --global-name must plant exactly one name.
	assert.deepStrictEqual(
		probe.elkGlobals,
		["mermaidLayoutElk"],
		`expected exactly one ELK plugin global, got: ${probe.elkGlobals.join(", ")}`,
	);
	// The page's mermaid is the CDN instance index.html configured. The CDN UMD doesn't expose a version string
	// (window.mermaid.version is undefined), so the version can't tell them apart — instead measure that the config values are index.html's,
	// and lock that it isn't the same object as the embedded namespace.
	assert.equal(probe.embeddedIsPageMermaid, false, "the embedded mermaid copy became window.mermaid");
	assert.equal(probe.securityLevel, "antiscript", "window.mermaid does not carry the config index.html initialized");
	assert.equal(probe.startOnLoad, false, "window.mermaid does not carry the config index.html initialized");
	// In the production lifecycle, the embedded copy's startOnLoad path draws nothing.
	assert.equal(
		probe.autoRendered,
		0,
		"something auto-rendered a .mermaid element on the map route — the embedded copy's startOnLoad hook fired",
	);
	assert.ok(
		probe.detectorCatches > 0,
		"a deliberate auto-render was not caught by the same selector — the zero above certifies nothing",
	);
});

// ── P0-2 fix: three-tone separation · rounded corners · label clipping (3 user verdicts) ──────────
// Color verdicts use relative-luminance contrast, not string comparison — "the values differ" is satisfied by a 1-unit
// difference, so it can't refute the "three indistinguishable blacks" the user saw.

// node fill : zone fill — the minimum step for boxes to look raised above the zone.
const ZONE_TONE_MIN = 1.3;
// node stroke : its own fill — the minimum step for the border to look separate from the face.
const EDGE_TONE_MIN = 1.5;
// zone stroke : canvas — separating the zone from the canvas is the border's job (per doctrine, faces 2%, lines 10%).
const ZONE_EDGE_TONE_MIN = 1.5;
// zone fill : canvas — faces must be subtle, so slightly above "different"; the step requirement sits on the stroke side.
const ZONE_FILL_TONE_MIN = 1.05;
// Lower bound of the upstream doctrine r=8.
const CORNER_RADIUS_MIN = 6;
// Label overflow tolerance (px).
const LABEL_OVERFLOW_TOLERANCE = 0.5;
// zone rect top → title top, title bottom → first node top (SVG user units).
const TITLE_TOP_MIN = 6;
const TITLE_GAP_MIN = 12;

interface ProbeRect {
	top: number;
	right: number;
	bottom: number;
	left: number;
	width: number;
	height: number;
}

interface NodeVisual {
	text: string;
	fill: string;
	stroke: string;
	rxAttr: string | null;
	rxComputed: string;
	foRect: ProbeRect | null;
	foAttrWidth: number;
	labelRangeRect: ProbeRect | null;
	fontSize: string;
	fontWeight: string;
	fontFamily: string;
	// Zoom actually applied to this element. The root <svg>'s CTM comes out as 1 — svg-pan-zoom uses
	// an inner <g> transform instead of viewBox, so the zoom is read only from the element's own screen CTM.
	scale: number;
}

interface ClusterVisual {
	text: string;
	fill: string;
	stroke: string;
	rxAttr: string | null;
	rxComputed: string;
	rectBox: ProbeRect | null;
	labelBox: ProbeRect | null;
	isTitleShown: boolean;
	firstNodeTop: number | null;
	scale: number;
}

interface VisualProbe {
	canvasBg: string;
	nodes: NodeVisual[];
	clusters: ClusterVisual[];
}

// Collect colors·corners·label boxes in one pass from the single canvas the screen actually drew.
// No named functions inside the page — the __name symbol injected by the bundler's keepNames
// doesn't exist in the page, so evaluate dies entirely.
async function getVisualProbe(): Promise<VisualProbe> {
	return await page.evaluate((canvas) => {
		const root = document.querySelector(canvas) as HTMLElement;
		const svg = root.querySelector("svg") as SVGSVGElement;
		const nodeEls = Array.from(svg.querySelectorAll("g.node"));
		const nodes = nodeEls.map((g) => {
			const rect = g.querySelector("rect") as SVGRectElement | null;
			const fo = g.querySelector("foreignObject") as SVGForeignObjectElement | null;
			const label = g.querySelector(".nodeLabel") as HTMLElement | null;
			let labelRangeRect: DOMRect | null = null;
			if (label) {
				const range = document.createRange();
				range.selectNodeContents(label);
				labelRangeRect = range.getBoundingClientRect();
			}
			const rcs = rect ? (getComputedStyle(rect) as unknown as Record<string, string>) : null;
			const lcs = label ? getComputedStyle(label) : null;
			return {
				text: (g.textContent || "").trim(),
				fill: rcs ? rcs.fill : "",
				stroke: rcs ? rcs.stroke : "",
				rxAttr: rect ? rect.getAttribute("rx") : null,
				rxComputed: rcs ? rcs.rx : "",
				foRect: fo ? (fo.getBoundingClientRect().toJSON() as ProbeRect) : null,
				foAttrWidth: fo ? Number(fo.getAttribute("width")) : Number.NaN,
				labelRangeRect: labelRangeRect ? (labelRangeRect.toJSON() as ProbeRect) : null,
				fontSize: lcs ? lcs.fontSize : "",
				fontWeight: lcs ? lcs.fontWeight : "",
				fontFamily: lcs ? lcs.fontFamily : "",
				scale: fo ? (fo.getScreenCTM()?.a ?? Number.NaN) : Number.NaN,
			};
		});
		const nodeBoxes = nodeEls
			.map((g) => (g.querySelector("rect") as SVGRectElement | null)?.getBoundingClientRect())
			.filter((box): box is DOMRect => box !== undefined);
		const clusters = Array.from(svg.querySelectorAll("g.cluster")).map((g) => {
			const rect = g.querySelector("rect") as SVGRectElement | null;
			const label = g.querySelector("foreignObject") as SVGForeignObjectElement | null;
			const rcs = rect ? (getComputedStyle(rect) as unknown as Record<string, string>) : null;
			const box = rect ? rect.getBoundingClientRect() : null;
			// Zones are siblings of nodes, not DOM ancestors, so containment is decided only by geometry.
			let firstNodeTop: number | null = null;
			if (box) {
				for (const nb of nodeBoxes) {
					if (nb.left >= box.left && nb.right <= box.right && nb.top >= box.top && nb.bottom <= box.bottom) {
						if (firstNodeTop === null || nb.top < firstNodeTop) firstNodeTop = nb.top;
					}
				}
			}
			return {
				text: (g.textContent || "").trim(),
				fill: rcs ? rcs.fill : "",
				stroke: rcs ? rcs.stroke : "",
				rxAttr: rect ? rect.getAttribute("rx") : null,
				rxComputed: rcs ? rcs.rx : "",
				rectBox: box ? (box.toJSON() as ProbeRect) : null,
				labelBox: label ? (label.getBoundingClientRect().toJSON() as ProbeRect) : null,
				// a dropped title collapses to a 0×0 box at the origin, so its clearance is not measurable
				isTitleShown: label ? getComputedStyle(label.closest(".cluster-label") || label).display !== "none" : false,
				firstNodeTop,
				scale: rect ? (rect.getScreenCTM()?.a ?? Number.NaN) : Number.NaN,
			};
		});
		return {
			canvasBg: getComputedStyle(root).backgroundColor,
			nodes,
			clusters,
		};
	}, selectors.canvas);
}

function toKey(c: Rgba): string {
	return `${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)}`;
}

/** rx can be set as an attribute or as a CSS geometry property, so read both and use the larger. */
function readEffectiveRadius(rxAttr: string | null, rxComputed: string): number {
	const fromAttr = rxAttr === null ? 0 : Number.parseFloat(rxAttr);
	const fromCss = Number.parseFloat(rxComputed);
	return Math.max(Number.isFinite(fromAttr) ? fromAttr : 0, Number.isFinite(fromCss) ? fromCss : 0);
}

test("P0-2-fix the canvas, its zones and its boxes read as three separate tones", async () => {
	await openMap(getLiveFixture());
	const probe = await getVisualProbe();
	assert.ok(probe.nodes.length > 0 && probe.clusters.length > 0, "probe found no nodes or zones");

	const canvas = parseColor(probe.canvasBg);
	const clusterFills = probe.clusters.map((c) => parseColor(c.fill));
	const clusterKeys = new Set(clusterFills.map(toKey));

	// The zone face only needs to be distinguishable from the canvas — requiring a step here would brighten a face that should be subtle.
	const dimZoneFills = probe.clusters
		.map((c) => ({ text: c.text, fill: c.fill, ratio: contrastRatio(parseColor(c.fill), canvas) }))
		.filter((t) => t.ratio < ZONE_FILL_TONE_MIN);
	assert.deepStrictEqual(
		dimZoneFills.map((t) => `${t.text} (${t.fill}) ${t.ratio.toFixed(3)}`),
		[],
		`zone fill vs the canvas ${probe.canvasBg} below ${ZONE_FILL_TONE_MIN} — the zone surface is invisible`,
	);

	// The border carries the step separating the zone from the canvas. A translucent stroke can speak of contrast only after compositing over the canvas.
	const dimZoneEdges = probe.clusters
		.map((c) => {
			const stroke = compositeOver(parseColor(c.stroke), canvas);
			return { text: c.text, stroke: c.stroke, ratio: contrastRatio(stroke, canvas) };
		})
		.filter((t) => t.ratio < ZONE_EDGE_TONE_MIN);
	assert.deepStrictEqual(
		dimZoneEdges.map((t) => `${t.text} (${t.stroke}) ${t.ratio.toFixed(3)}`),
		[],
		`zone stroke vs the canvas ${probe.canvasBg} below ${ZONE_EDGE_TONE_MIN}`,
	);

	const nodeKeys = new Set(probe.nodes.map((n) => toKey(parseColor(n.fill))));
	const collision = [...nodeKeys].filter((k) => clusterKeys.has(k));
	assert.deepStrictEqual(
		collision,
		[],
		`node fill(s) ${collision.join(" | ")} are identical to a zone fill — those boxes have no box`,
	);
	assert.equal(
		nodeKeys.has(toKey(canvas)),
		false,
		`a node fill equals the canvas ${probe.canvasBg}`,
	);

	const zoneTone = probe.nodes.map((n) => {
		const fill = parseColor(n.fill);
		const worst = Math.min(...clusterFills.map((z) => contrastRatio(fill, z)));
		return { label: n.text, fill: n.fill, ratio: worst };
	});
	const dimBoxes = zoneTone.filter((t) => t.ratio < ZONE_TONE_MIN);
	assert.deepStrictEqual(
		dimBoxes.map((t) => `${t.label} (${t.fill}) ${t.ratio.toFixed(3)}`),
		[],
		`node fill vs zone fill below ${ZONE_TONE_MIN}`,
	);

	const edgeTone = probe.nodes.map((n) => {
		const fill = parseColor(n.fill);
		const stroke = compositeOver(parseColor(n.stroke), fill);
		return { label: n.text, stroke: n.stroke, ratio: contrastRatio(stroke, fill) };
	});
	const dimEdges = edgeTone.filter((t) => t.ratio < EDGE_TONE_MIN);
	assert.deepStrictEqual(
		dimEdges.map((t) => `${t.label} (${t.stroke}) ${t.ratio.toFixed(3)}`),
		[],
		`node stroke vs its own fill below ${EDGE_TONE_MIN}`,
	);
});

test("P0-2-fix every box and every zone is drawn with rounded corners", async () => {
	await openMap(getLiveFixture());
	const probe = await getVisualProbe();

	const square = [
		...probe.nodes.map((n) => ({
			what: `node ${n.text}`,
			r: readEffectiveRadius(n.rxAttr, n.rxComputed),
		})),
		...probe.clusters.map((c) => ({
			what: `zone ${c.text}`,
			r: readEffectiveRadius(c.rxAttr, c.rxComputed),
		})),
	].filter((x) => x.r < CORNER_RADIUS_MIN);

	assert.deepStrictEqual(
		square.map((x) => `${x.what} r=${x.r}`),
		[],
		`rect corner radius below ${CORNER_RADIUS_MIN}px`,
	);
});

test("P0-2-fix no node label overruns the box mermaid sized for it", async () => {
	await openMap(getLiveFixture());
	const probe = await getVisualProbe();

	// The span's own bbox doesn't report overflow (it reports fitted to the box) — measure the actual glyph run with a Range.
	// Guard against triviality — if the foreignObject were a box that grows to its content, the comparison below would be a tautology.
	const overrun = probe.nodes
		.map((n) => {
			const fo = n.foRect;
			const run = n.labelRangeRect;
			assert.ok(fo && run, `node ${n.text} rendered no foreignObject/label`);
			assert.ok(
				Math.abs(fo.width - n.foAttrWidth * n.scale) < 1,
				`node ${n.text}: foreignObject box ${fo.width.toFixed(2)}px does not match its declared width ${n.foAttrWidth} x scale ${n.scale.toFixed(4)} — the containment check would be vacuous`,
			);
			return { label: n.text, right: run.right - fo.right, bottom: run.bottom - fo.bottom };
		})
		.filter((o) => o.right > LABEL_OVERFLOW_TOLERANCE || o.bottom > LABEL_OVERFLOW_TOLERANCE);

	assert.deepStrictEqual(
		overrun.map((o) => `${o.label} right+${o.right.toFixed(2)}px bottom+${o.bottom.toFixed(2)}px`),
		[],
		"label glyph run overflows its foreignObject — the last glyph is cut",
	);
});

test("P0-2-fix labels render in the same font mermaid measured them with", async () => {
	await openMap(getLiveFixture());
	const probe = await getVisualProbe();

	// Measured condition — rendering the same source outside the canvas CSS (document.body) yields labels with only mermaid's own
	// styles applied. That is the font mermaid measured the box size with.
	// the canvas renders with its map-only label override → the baseline must too, or the parity is against another font
	const directive = await page.evaluate(
		() => (window as never as { ARCH_MAP_LABEL_DIRECTIVE?: string }).ARCH_MAP_LABEL_DIRECTIVE ?? "",
	);
	assert.ok(directive.startsWith("%%{init"), "the screen no longer exposes its label directive");
	await getRenderProbe(page, "d52-font-baseline", directive + CANONICAL_MAP.mermaid_drawn);
	const baseline = await page.evaluate(() => {
		const label = document.querySelector("#probe-host-d52-font-baseline .nodeLabel") as HTMLElement | null;
		if (!label) return null;
		const cs = getComputedStyle(label);
		return { fontSize: cs.fontSize, fontWeight: cs.fontWeight, fontFamily: cs.fontFamily };
	});
	assert.ok(baseline, "baseline render produced no .nodeLabel — the parity claim would be empty");

	const mismatched = probe.nodes.filter(
		(n) =>
			n.fontSize !== baseline.fontSize ||
			n.fontWeight !== baseline.fontWeight ||
			n.fontFamily !== baseline.fontFamily,
	);

	assert.deepStrictEqual(
		mismatched.map((m) => `${m.text}: ${m.fontWeight} ${m.fontSize} ${m.fontFamily}`),
		[],
		`canvas labels render in a different font than mermaid measured with (${baseline.fontWeight} ${baseline.fontSize} ${baseline.fontFamily}) — a wider run than the box it sized`,
	);
});

test("every shown zone title clears the zone edge and the first box below", async () => {
	await openMap(getLiveFixture());
	const probe = await getVisualProbe();
	const titled = probe.clusters.filter((c) => c.isTitleShown);

	assert.ok(titled.length > 0, "no zone shows its title — the clearance claim is empty");

	// Margins are a claim independent of zoom, so judge in user units and only record screen px.
	const crowded = titled
		.map((c) => {
			const rect = c.rectBox;
			const title = c.labelBox;
			assert.ok(rect && title, `zone ${c.text} rendered no rect/title`);
			assert.ok(c.firstNodeTop !== null, `zone ${c.text} encloses no node — the gap claim is empty`);
			return {
				zone: c.text,
				top: (title.top - rect.top) / c.scale,
				gap: (c.firstNodeTop - title.bottom) / c.scale,
			};
		})
		.filter((c) => c.top < TITLE_TOP_MIN || c.gap < TITLE_GAP_MIN);

	assert.deepStrictEqual(
		crowded.map((c) => `${c.zone} top+${c.top.toFixed(2)} gap+${c.gap.toFixed(2)}`),
		[],
		`zone title must sit >= ${TITLE_TOP_MIN} below the zone edge and >= ${TITLE_GAP_MIN} above the first box (user units)`,
	);
});

// --- T7: the map absorbs the five health responses -------------------------

// The five paths the map absorbed. The payload is measured down to the query string — the selected daemon must go out in the URL
// for T9c to attach the drilldown there.
const ABSORBED_HEALTH_PATHS = [
	"/api/health",
	"/api/health/daemons",
	"/api/health/hook-chain",
	"/api/health/daemon-payload?daemon=autoagent",
	"/api/health/hook-failures",
	"/api/health/unpriced-models",
];

test("the map requests every health response it absorbed", async () => {
	await openMap(getLiveFixture());
	await waitForPartVerdict("pg");
	// The anchor stands on four verdicts, so the payload round trip may not be done yet — wait with a deadline.
	// Exceeding the deadline turns red as an absorption omission (no silent pass).
	const deadline = Date.now() + 10_000;
	while (healthHits.size < ABSORBED_HEALTH_PATHS.length && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}

	assert.deepEqual(
		ABSORBED_HEALTH_PATHS.filter((path) => !healthHits.has(path)),
		[],
		"every health response health.jsx read must now be requested by the map itself",
	);
});

// --- B2-6a: the two always-on strips above the map are gone ----------------

// Boxes standing in front of the canvas — measured by position, not name. Why not measure by dead class names is
// the same as AC-B2-5c: those names belong to the ledger, and writing them here again makes the ledger see them outside its own file.
// Class names are returned as values to leave in the message what is standing there when it's red.
async function getPreCanvasBoxes(): Promise<string[]> {
	return await page.evaluate(() => {
		const surface = document.querySelector(".arch-page");
		const main = document.querySelector(".arch-main");
		if (!surface || !main) return ["<the map surface did not render>"];

		const boxes: string[] = [];
		for (const el of [...surface.children]) {
			if (el === main || el.contains(main)) break;
			boxes.push(el.className || el.tagName.toLowerCase());
		}
		return boxes;
	});
}

test("AC-B2-6a no always-on fact strip stands between the page top and the map", async () => {
	await openMap(getLiveFixture());
	await waitForPartVerdict("pg");

	assert.deepEqual(
		await getPreCanvasBoxes(),
		[],
		"a strip is standing above the map again — the map's own surfaces are the canvas and the table under it",
	);

	// Falsify that the gauge really sees that place — planting one banner must be caught by the same gauge.
	// Without it, the empty read above could be the product of 'a probe that sees nothing'.
	await openMap(getLiveFixture({ governance: getGovernance("B2_6A_ABSENT_DOC.md") }));
	await waitForPartVerdict("pg");

	assert.equal(
		(await getPreCanvasBoxes()).length,
		1,
		"the probe must catch a box that really does stand above the map, or its empty reading proves nothing",
	);
});

// Snapshot of the request counts of the two self-improvement paths — the comparison is tied to a moment only with a snapshot, not the live Map.
function getQueueCounts(): Record<string, number> {
	return Object.fromEntries(queueCounts);
}

test("AC-B2-6c the map requests neither self-improvement store", async () => {
	await openMap(getLiveFixture());
	// Wait for the verdicts to fill — the rows appear at mount time and can't be the anchor, and 'the request did not
	// happen' becomes a fact rather than a timing issue only after all mount effects have had the chance to fire.
	await waitForPartVerdict("pg");

	assert.deepEqual(
		getQueueCounts(),
		{},
		"the map must read neither self-improvement store — the queue strip's fetch is gone with the strip",
	);

	// Whether the gauge is alive — a 0 on a counter that doesn't count proves nothing.
	await page.evaluate(() => fetch("/api/improvement").then(() => undefined));

	const deadline = Date.now() + 10_000;
	while (!queueCounts.has("/api/improvement") && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}

	assert.deepEqual(
		getQueueCounts(),
		{ "/api/improvement": 1 },
		"the counter must catch a request that really was made, or the zero above is vacuous",
	);
});

// AC-B2-5c: the screen-wide detail block below the map is gone — with the table removed too, the only thing left to expand is node detail.
// Measured by position, not name: a global block that comes back under a different class is still detail outside the panel, so it turns red.
// Why not measure with dead tokens — those names belong to the ledger (architecture.removal-ledger.static.test.ts),
// and writing them here again makes the ledger see them outside its file and turn red.
test("AC-B2-5c the hook detail exists only inside the node panel", async () => {
	await openMapWithHealth(getHookChainFixture());
	await page.waitForSelector("svg g.node[data-arch-node-id]", { timeout: 30_000 });

	// Before pressing a node — the hook configuration must be nowhere on screen. The map is not a config dump.
	// A clause that only counts controls can't see screen-wide detail that comes back always expanded without controls (such a block
	// has 0 controls and passes green) — so the content itself is measured by position.
	assert.equal(
		await page.evaluate(() => document.querySelectorAll(".arch-hook-chain, .arch-hook-fails").length),
		0,
		"the map must render no hook configuration before a node is opened — a block standing there is the screen-wide detail returning",
	);

	await openHookHealth(HOOK_FIXTURE_EVENTS[0].groups[0].hooks[0].command);

	const detail = await page.evaluate(() => {
		const all = [...document.querySelectorAll(".arch-hook-chain, .arch-hook-fails")];
		return {
			total: all.length,
			inPanel: all.filter((el) => el.closest("[data-node-health]")).length,
		};
	});
	assert.ok(detail.total > 0, "fixture precondition: the opened hook part must render the hook detail");
	assert.equal(
		detail.total,
		detail.inPanel,
		"hook detail outside the node panel is a screen-wide block returning under the map — with a control of its own or without one",
	);

	// Closing the panel must also take the detail out of the tree — leaving it hidden leaves an empty region in the accessibility tree.
	await closePanel();
	assert.equal(
		await page.evaluate(() => document.querySelectorAll(".arch-hook-chain, .arch-hook-fails").length),
		0,
		"closing the panel must take the detail out of the tree, not merely restyle it",
	);
});

// --- T11: the hook chain configuration in the hook row's expansion ---------

// hook part — the id in the roster (HEALTH_CARD_DEFS), and the panel's detail region is keyed by that id.
const HOOK_ROW_ID = "hook-chain";

// Hook configuration fixture — values the screen can't make up. 2 events · 2 matchers · 3 hooks.
const HOOK_FIXTURE_EVENTS: HealthHookChainResponse["events"] = [
	{
		event: "PreToolUse",
		groups: [
			{
				matcher: "Write|Edit",
				hooks: [
					{ command: "hooks/validate-secret-scan.sh", type: "command", timeout: 5 },
					{ command: "hooks/enforce-delegation.sh", type: "command", timeout: null },
				],
			},
			{
				matcher: "Bash",
				hooks: [{ command: "hooks/advisory-raw-store-read.sh", type: "command", timeout: 3 }],
			},
		],
	},
	{ event: "SubagentStop", groups: [] },
];

const HOOK_FIXTURE_SOURCE = "/Users/fixture/.claude/settings.json";

function getHookChainFixture(): HealthFixture {
	return getHealthFixture({
		hookChain: {
			events: HOOK_FIXTURE_EVENTS,
			source_path: HOOK_FIXTURE_SOURCE,
			source_mtime: "2026-08-20T04:05:06.000Z",
		},
	});
}

async function getHookRowText(): Promise<string> {
	return await getNodeText(`[data-health-detail="${HOOK_ROW_ID}"]`);
}

// Open the hook part's node and return the detail region text. It fills only after the response round trip, so wait
// with a deadline — on timeout, return the last text read as is so the message records what the assertion saw.
async function openHookHealth(needle: string): Promise<string> {
	await openPartHealth(HOOK_ROW_ID);

	const deadline = Date.now() + 15_000;
	let text = "";
	while (Date.now() < deadline) {
		// each hook event starts collapsed — open them so the whole served configuration is on screen
		await page.evaluate(() => {
			for (const details of document.querySelectorAll<HTMLDetailsElement>(".arch-hook-chain details")) details.open = true;
		});
		text = await getHookRowText();
		if (text.includes(needle)) return text;
		await new Promise((r) => setTimeout(r, 50));
	}
	return text;
}

// The clause that measured collapse/expand disappeared along with what it collapsed — the panel is already narrowed to one node, so there is
// nothing to compare collapsed. The contract left in its place is 'opening brings the full configuration the server gave', and 'before opening
// it is nowhere' is measured by position by AC-B2-5c.
test("T11 opening the hook part renders the whole configuration it was served", async () => {
	await openMapWithHealth(getHookChainFixture());

	const expanded = await openHookHealth(HOOK_FIXTURE_EVENTS[0].groups[0].hooks[0].command);
	for (const group of HOOK_FIXTURE_EVENTS[0].groups) {
		assert.ok(expanded.includes(group.matcher), `the detail must name the ${group.matcher} matcher`);
		for (const hook of group.hooks) {
			assert.ok(expanded.includes(hook.command), `the detail must name ${hook.command}`);
		}
	}
	assert.ok(expanded.includes("PreToolUse"), "the detail must name the event the hooks fire on");
	assert.ok(
		expanded.includes(HOOK_FIXTURE_SOURCE),
		"the detail must name the file the configuration was read from",
	);
});

// the hook tree reads on two left edges: the settings path with every event chevron, then each event's name with its matchers and commands
test("the hook configuration starts each child on its event's name, one disclosure inset past the chevrons", async () => {
	await openMapWithHealth(getHookChainFixture());
	await openHookHealth(HOOK_FIXTURE_EVENTS[0].groups[0].hooks[0].command);

	// one inline body — tsx wraps a named inner function in __name, which the browser lacks
	const edges = await page.evaluate(() => {
		const chain = document.querySelector(".arch-hook-chain") as Element;
		const summaries = [...chain.querySelectorAll(".arch-hook-event > details > summary")];
		return Object.fromEntries(
			Object.entries({
				path: [chain.querySelector(".arch-hook-head > *")],
				chevrons: summaries.map((summary) => summary.firstElementChild),
				names: summaries.map((summary) => summary.lastElementChild),
				children: [...chain.querySelectorAll(".arch-hook-group > :first-child, .arch-hook-list > li")],
			}).map(([key, els]) => [key, els.map((el) => Math.round((el as Element).getBoundingClientRect().left))]),
		) as Record<"path" | "chevrons" | "names" | "children", number[]>;
	});
	const [outer] = edges.path;
	const [inner] = edges.names;

	assert.ok(edges.children.length > 0, "precondition: an opened event lists its matchers and commands");
	assert.deepEqual([...new Set(edges.chevrons)], [outer], "every event chevron starts on the settings path's edge");
	assert.deepEqual([...new Set([...edges.names, ...edges.children])], [inner], "event names, matchers and commands share one edge");
	assert.equal(inner - outer, 18, "the inner edge sits one chevron and its gap past the outer edge");
});

// AC-B2-5a: one detail region shows configuration and failure history together — if the two halves that settle one hook report
// were scattered over two places on screen, the operator would have to match them by hand.
// Measure the two facts inside one region: the contract is 'in the same place', not that each is somewhere.
test("AC-B2-5a the hook part detail carries the configuration and the failure log together", async () => {
	await openMapWithHealth(
		{
			...getHookChainFixture(),
			hookFailures: {
				...getEmptyHookFailures(),
				count_24h: 1,
				failures: [getHookFailureEntry()],
				last_failure_ts: FAIL_WINDOW_TS,
			},
		},
	);

	const text = await openHookHealth(FAIL_HOOK_NAME);

	const group = HOOK_FIXTURE_EVENTS[0].groups[0];
	assert.ok(text.includes(group.matcher), `one detail region must carry the matcher, but it read: ${text}`);
	assert.ok(
		text.includes(group.hooks[0].command),
		`one detail region must carry the hook the matcher fires, but it read: ${text}`,
	);
	assert.ok(text.includes(FAIL_HOOK_NAME), `one detail region must carry the failing hook, but it read: ${text}`);

	// A failure entry must be a machine value carrying the date — measured by that value, not the display sentence.
	const rowStamps = await page.evaluate(
		(id) =>
			[...document.querySelectorAll(`[data-health-detail="${id}"] [data-hook-fail-row] time`)].map(
				(el) => el.getAttribute("datetime") || "",
			),
		HOOK_ROW_ID,
	);
	assert.deepEqual(rowStamps, [FAIL_WINDOW_TS], "the same detail region must carry the dated failure entry");
});

// --- T8 · T9c: the daemon part detail carries its last failure ---------------

// Second daemon to move the drilldown to — must be a binding key or node_ids is empty.
const DRILLDOWN_DAEMON = "wiki";

// Values of the failure fixture — none of them can be made up by the screen (a placeholder turns red).
// Two reasons: a limit-exceeded signature repeated across several patches (count > 1) + a per-cycle doctor verdict.
const PAYLOAD_FAIL_DATE = "2026-08-22";
const PAYLOAD_OK_DATE = "2026-08-19";
const PAYLOAD_QUOTA_MESSAGE = "haiku classify failed: quota exceeded";
const PAYLOAD_QUOTA_COUNT = 4;
// Exactly the sentence health-detail.ts's getDoctorFailureMessage produces from the rc.
const PAYLOAD_DOCTOR_MESSAGE = "doctor verdict: fail (rc=1)";

// One failing cycle + one healthy cycle — the healthy cycle is counted only in the 'N/M runs clean' summary
// and shows that it doesn't appear in the list.
function getFailingPayload(): Pick<HealthDaemonPayloadResponse, "entries"> {
	return {
		entries: [
			{
				run_date: PAYLOAD_FAIL_DATE,
				daemon_name: BOUND_DAEMON,
				payload: {},
				payload_size_bytes: 512,
				summary: {
					verdict: "fail",
					error_signatures: [
						{ message: PAYLOAD_QUOTA_MESSAGE, count: PAYLOAD_QUOTA_COUNT },
						{ message: PAYLOAD_DOCTOR_MESSAGE, count: 1 },
					],
				},
			},
			{
				run_date: PAYLOAD_OK_DATE,
				daemon_name: BOUND_DAEMON,
				payload: {},
				payload_size_bytes: 256,
				summary: { verdict: "ok", error_signatures: [] },
			},
		],
	};
}

interface RowExpansionProbe {
	rowFound: boolean;
	regionFound: boolean;
	regionNames: string;
	regionInsidePart: boolean;
	regionText: string;
}

// daemon name → the part id carrying that daemon. The panel is per part and the fixtures speak in daemon names, so
// a place to translate between the two is needed. It is the same pairing as the roster (health-model.js), but rather than rewriting it here
// only the two the harness uses are pinned by name — deriving them would reread the implementation's rule and stay green whatever is counted.
const DAEMON_PART_BY_NAME: Record<string, string> = {
	autoagent: "daemon-cycle",
	wiki: "glass-atrium-wiki-curator",
};

/**
 * Start from the part entry and read the detail region inside it. In the table days this traced the expand control's aria-controls,
 * but the panel has nothing to collapse, so there is no control — instead measure that the region is 'inside' its part and carries its
 * daemon by name. Without measuring position and name together, a single region floating anywhere
 * would pass the assertion.
 */
async function getPanelDetailProbe(daemon: string): Promise<RowExpansionProbe> {
	return await page.evaluate((name) => {
		const row = document.querySelector(`[data-daemon-row="${name}"]`);
		const region = document.querySelector(`[data-daemon-detail="${name}"]`) as HTMLElement | null;
		return {
			rowFound: Boolean(row),
			regionFound: Boolean(region),
			regionNames: region?.getAttribute("data-daemon-detail") || "",
			regionInsidePart: Boolean(region && row && row.contains(region)),
			regionText: region ? region.innerText.replace(/\s+/g, " ").trim() : "",
		};
	}, daemon);
}

// part → open the node that lights that part to bring up the detail panel. Since the table was removed, every health assertion goes through this door:
// instead of a table laying out the whole roster on one screen, a part shows only in its node's panel. The pairs are taken from the server constant
// — if the harness rewrote part↔node, both copies would be wrong together and stay green even with misaligned bindings.
async function openPartHealth(partId: string): Promise<void> {
	const [nodeId] = PART_NODE_BINDINGS[partId] ?? [];
	assert.ok(nodeId, `fixture precondition: part '${partId}' binds no node, so no panel can carry it`);

	const selector = `svg g.node[data-arch-node-id$=".${nodeId}"]`;
	await page.waitForSelector(selector, { timeout: 30_000 });

	// Close · default view · press · wait for the entry are inside openNodePanel — binding up to the entry in one attempt
	// lets a missed press reach the retry.
	await openNodePanel(selector, `${nodeId}' for part '${partId}`, {
		confirm: `[data-health-row="${partId}"]`,
	});
}

// Measure where the node is drawn and press those coordinates directly — press once without the driver's scroll/retry,
// which also measures that the node is really drawn at that position.
// Every node press goes through this door — the double-click interval guard below must apply to every press.
async function clickNodeAt(selector: string, describe: string): Promise<void> {
	// First wait for the node to enter the tree. The re-push below fixes only 'the position shifted', not 'not there yet'
	// — if box is null, skip the re-push and go straight to the assertion. The path that swaps the canvas
	// (manual refresh) opens that window. Even at the deadline it isn't swallowed: the assertion below turns red saying what it saw,
	// so this wait doesn't turn a failure green.
	await page
		.waitForSelector(selector, { timeout: 15_000, state: "attached" })
		.catch(() => null);

	let box = await readNodeBox(selector);
	// If the position couldn't be found, re-push the default view once and measure again. The zoom can shift even between measuring and pressing
	// (under high load the default view settles late), so measuring ahead alone leaves a race.
	// If it's still outside after the re-push, that's a real defect, so the assertion below turns red — self-healing doesn't swallow failures.
	if (box && !box.inside) {
		await forceRefitCanvas();
		box = await readNodeBox(selector);
	}

	assert.ok(box, `fixture precondition: node '${describe}' and the canvas must both be in the tree`);
	assert.ok(
		box.inside,
		`node '${describe}' is drawn outside the pane, so no click can reach it — ` +
			`node ${box.node} · pane ${box.pane} · scale ${box.scale} · ${box.overlays} overlay(s) standing`,
	);

	await waitOutDoubleClickWindow(box.x, box.y);
	await page.mouse.click(box.x, box.y);
	lastNodeClick = { x: box.x, y: box.y, at: Date.now() };
}

/**
 * svg-pan-zoom 3.6.2 reads two mousedowns under 250ms and 10px apart as a double-click and zooms x2.6 at that point (Utils.isDblClick, not the browser click count).
 * Two parts bound to one node open it at the same coordinates ~20ms apart, so without this gap the second open zooms the map in.
 */
const DOUBLE_CLICK = { RADIUS_PX: 10, GAP_MS: 400 };
let lastNodeClick: { x: number; y: number; at: number } | null = null;

async function waitOutDoubleClickWindow(x: number, y: number): Promise<void> {
	if (!lastNodeClick) return;

	const distance = Math.hypot(x - lastNodeClick.x, y - lastNodeClick.y);
	const remaining = DOUBLE_CLICK.GAP_MS - (Date.now() - lastNodeClick.at);
	if (distance >= DOUBLE_CLICK.RADIUS_PX || remaining <= 0) return;

	await page.waitForTimeout(remaining);
}

async function readNodeBox(selector: string) {
	return await page.evaluate((sel) => {
		const el = document.querySelector(sel);
		const canvas = document.querySelector(".arch-mermaid-canvas");
		if (!el || !canvas) return null;
		const r = el.getBoundingClientRect();
		const c = canvas.getBoundingClientRect();
		const vp = canvas.querySelector(".svg-pan-zoom_viewport");
		const m = vp instanceof SVGGraphicsElement ? vp.getCTM() : null;
		return {
			x: r.left + r.width / 2,
			y: r.top + r.height / 2,
			inside:
				r.left >= c.left && r.right <= c.right && r.top >= c.top && r.bottom <= c.bottom,
			node: `${r.left.toFixed(0)},${r.top.toFixed(0)} ${r.width.toFixed(0)}x${r.height.toFixed(0)}`,
			pane: `${c.left.toFixed(0)},${c.top.toFixed(0)} ${c.width.toFixed(0)}x${c.height.toFixed(0)}`,
			scale: m ? m.a.toFixed(4) : "(no transform)",
			overlays: document.querySelectorAll(".detail-overlay").length,
		};
	}, selector);
}

// Put the map in the default view (overview). The node being drawn and the default view being applied are different moments, and openMap
// returns once the SVG appears, so measuring in between would measure positions at a different zoom.
// Instead of waiting for the default view to settle, press the screen's Reset control (canvas focus + `0` = resetView) to
// set it deterministically, then wait until that zoom lands in the CTM — the library applies it on the next frame.
// The harness doesn't write the transform matrix directly: then it would measure the position the harness chose, not where the product draws.
async function forceRefitCanvas(): Promise<void> {
	const canvas = page.locator(".arch-mermaid-canvas");
	if ((await canvas.count()) === 0) return;
	await canvas.focus();
	await page.keyboard.press("0");
	await page.waitForFunction(readCanvasFitted, FIT_SCALE_TOLERANCE, { timeout: 30_000 });
}

// CTM float noise around the stamped scale, same bound map-fit e2e waits on
const FIT_SCALE_TOLERANCE = 1e-3;

async function isCanvasFitted(): Promise<boolean> {
	return await page.evaluate(readCanvasFitted, FIT_SCALE_TOLERANCE);
}

// fitted = the CTM carries the default-view scale the product stamped — any zoomed state fails, whatever its scale
function readCanvasFitted(tolerance: number): boolean {
	const vp = document.querySelector(".arch-mermaid-canvas .svg-pan-zoom_viewport");
	const m = vp instanceof SVGGraphicsElement ? vp.getCTM() : null;
	const fitScale = Number(vp?.getAttribute("data-arch-fit-scale"));
	return Boolean(m && fitScale > 0 && Math.abs(m.a - fitScale) < tolerance);
}

async function waitForFittedCanvas(): Promise<void> {
	const canvas = page.locator(".arch-mermaid-canvas");
	if ((await canvas.count()) === 0) return;

	// Nothing to press before the transform matrix is attached — first wait for svg-pan-zoom to attach.
	await page.waitForFunction(
		() => {
			const vp = document.querySelector(".arch-mermaid-canvas .svg-pan-zoom_viewport");
			const m = vp instanceof SVGGraphicsElement ? vp.getCTM() : null;
			return Boolean(m && m.a > 0);
		},
		null,
		{ timeout: 30_000 },
	);

	// Leave it as is if already aligned — the clause iterating the five parts passes here ten times, and re-running
	// focus + key + polling each time pushed it past the deadline when running the full suite together (measured 30.5s).
	// A shift missed here is re-measured and re-pushed by clickNodeAt right before pressing.
	if (await isCanvasFitted()) return;

	// If Reset doesn't settle at the default view zoom, that itself is a defect, so forceRefitCanvas's wait turns red.
	await forceRefitCanvas();
}

async function closePanelIfOpen(): Promise<void> {
	if ((await page.locator(".detail-overlay").count()) === 0) return;
	await closePanel();
}

// The single door that presses a node to bring up the panel. Instead of growing the deadline per place, the act of opening itself
// is retried — a deadline running out means the press missed (the panel appears immediately on press, no round trip),
// and a missed press never brings up the panel however long you wait, so growing deadlines can't work in principle.
// Opening is idempotent — if open, close it, set the default view again, re-measure the position and press.
// The total deadline isn't increased: 5 + 10 + 15 = 30s, the same 30s this file used to wait at once.
// Why later attempts are longer — catch early misses quickly, and give a really slow machine one long final try.
const OPEN_PANEL_ATTEMPT_MS = [5_000, 10_000, 15_000];

interface OpenPanelOptions {
	// Places where the panel appearing isn't enough — wait for the element to read within the same attempt.
	// Putting it as a separate wait on the next line would keep the retry from reaching that element, so a recoverable miss
	// would harden into a timeout in that wait.
	confirm?: string;
}

// One line of the last observed state — the value that keeps the retry from swallowing failures. Without it the red spot
// only says 'none of the three came up' and loses what it saw.
async function readOpenPanelState(selector: string, confirm?: string): Promise<string> {
	const box = await readNodeBox(selector);
	const seen = await page.evaluate((sel) => {
		return {
			overlays: document.querySelectorAll(".detail-overlay").length,
			confirmFound: sel ? Boolean(document.querySelector(sel)) : null,
		};
	}, confirm || "");

	const place = box
		? `node ${box.node} · pane ${box.pane} · scale ${box.scale} · inside ${box.inside}`
		: "node or canvas absent from the tree";
	const target = confirm ? ` · '${confirm}' ${seen.confirmFound ? "found" : "absent"}` : "";
	return `${place} · ${seen.overlays} overlay(s) standing${target}`;
}

async function openNodePanel(
	selector: string,
	describe: string,
	options: OpenPanelOptions = {},
): Promise<number> {
	const { confirm } = options;

	// Wait here only once for the node to enter the tree — inside the attempt, one missing node would multiply
	// this deadline. The deadline and swallowing are the same as clickNodeAt already uses (15s; on timeout the assertion below speaks).
	await page.waitForSelector(selector, { timeout: 15_000, state: "attached" }).catch(() => null);

	let lastError = "";
	for (let attempt = 1; attempt <= OPEN_PANEL_ATTEMPT_MS.length; attempt += 1) {
		const deadline = Date.now() + OPEN_PANEL_ATTEMPT_MS[attempt - 1];

		try {
			// The drawer is modal, so while open its overlay intercepts clicks on the map — the operator too must close and
			// press again. The harness follows that order as is, and follows it again on each retry.
			await closePanelIfOpen();
			await waitForFittedCanvas();
			await clickNodeAt(selector, describe);

			// The drawer appears whichever node is pressed, so it is the anchor for 'opened' — only nodes carrying health
			// render the section, so the section appearing can't be the anchor.
			await page.waitForSelector(".detail-overlay", {
				timeout: Math.max(250, deadline - Date.now()),
			});
			if (confirm) {
				await page.waitForSelector(confirm, { timeout: Math.max(250, deadline - Date.now()) });
			}
		} catch (err) {
			lastError = err instanceof Error ? err.message.split("\n")[0] : String(err);
			continue;
		}

		// Not appearing on the first try is itself a signal — buried inside a green, the retry would be hiding a defect,
		// so record which attempt it came up on and the state at that time.
		if (attempt > 1) {
			process.stderr.write(
				`[open-retry] panel for '${describe}' opened only on attempt ${attempt}/` +
					`${OPEN_PANEL_ATTEMPT_MS.length} — ${await readOpenPanelState(selector, confirm)}\n`,
			);
		}
		return attempt;
	}

	const budgets = OPEN_PANEL_ATTEMPT_MS.map((ms) => `${ms / 1000}s`).join(" + ");
	assert.fail(
		`panel for '${describe}' did not stand after ${OPEN_PANEL_ATTEMPT_MS.length} attempts (${budgets}) — ` +
			`last state ${await readOpenPanelState(selector, confirm)} · last failure: ${lastError}`,
	);
}

// Open a daemon part's node — the place that used to wait for a row to appear in the removed table. The drilldown moves to that daemon
// when the panel opens (architecture.jsx handleSelectNode), so opening and drilling down are one action.
async function openDaemonHealth(daemonName: string): Promise<void> {
	const partId = DAEMON_PART_BY_NAME[daemonName];
	assert.ok(partId, `fixture precondition: no roster part carries daemon '${daemonName}'`);
	await openPartHealth(partId);
}

// Close the panel — each part has a different node, so what was read at once from the table is read here by iteration.
async function closePanel(): Promise<void> {
	await page.keyboard.press("Escape");
	// Wait for the overlay to disappear, not the health section — when a node without health is opened
	// there is no section at all, so waiting for detached would wait forever.
	// The deadline is 30s like the file's other element waits — in combined runs with the three browser suites going at once,
	// 15s failed once (map render + default view got that slow). It fails red, so the only risk is flakes, but
	// a flaky suite erodes the very signal these tests give.
	await page.waitForSelector(".detail-overlay", { state: "detached", timeout: 30_000 });
}

// Read one part from its node and close the panel.
async function readPart<T>(partId: string, read: () => Promise<T>): Promise<T> {
	await openPartHealth(partId);
	const value = await read();
	await closePanel();
	return value;
}

/**
 * Facts the table's four columns used to carry — name · verdict · last run · bindings. The columns are gone but the facts
 * must not go (that silent loss is this work's failure mode), so the place that measured the table's shape now
 * measures the facts' move. Only `nodes` changes form: the opened node is already stated by the act of opening, so only the
 * remaining bindings are named, and 1:1 parts have nothing to show, so it is an empty string.
 */
interface PartFacts {
	found: boolean;
	name: string;
	tone: string | null;
	status: string;
	lastRun: string;
	alsoLights: string;
	hasDetail: boolean;
	// Each daemon part has a recent-runs toggle — the drilled one is expanded, the other is a control that loads it.
	hasDrill: boolean;
	// The toggle's aria-expanded value — null if there is no toggle.
	drillExpanded: string | null;
	// The toggle's raw aria-controls — a closed toggle must have none (null).
	drillControls: string | null;
	// Whether aria-controls points to this row's own detail region, which really exists.
	drillControlsDetail: boolean;
}

async function getPartFacts(partId: string): Promise<PartFacts> {
	return await page.evaluate((id) => {
		const row = document.querySelector(`[data-health-row="${id}"]`);
		if (!row)
			return {
				found: false,
				name: "",
				tone: null,
				status: "",
				lastRun: "",
				alsoLights: "",
				hasDetail: false,
				hasDrill: false,
				drillExpanded: null,
				drillControls: null,
				drillControlsDetail: false,
			};

		// No header, so read by position — name · verdict · last run are in this order inside head.
		// No named function inside: the bundler injects a keepNames helper (`__name`), and
		// that helper doesn't exist in the page context, so evaluate throws entirely.
		const head = [...(row.querySelector(".arch-part-head")?.children || [])].map((el) =>
			(el.textContent || "").replace(/\s+/g, " ").trim(),
		);
		const also =
			[...row.children]
				.map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
				.find((t) => t.startsWith("Also lights:")) || "";
		const drill = row.querySelector(".arch-part-drill");
		const controls = drill ? drill.getAttribute("aria-controls") : null;
		const region = controls ? document.getElementById(controls) : null;

		return {
			found: true,
			name: head[0] || "",
			tone: row.getAttribute("data-health-tone"),
			status: head[1] || "",
			// A fact only daemon parts have — where it's absent, the right answer is that the cell doesn't exist at all.
			lastRun: (head[2] || "").replace(/^Last run\s*/, ""),
			alsoLights: also.replace(/^Also lights:\s*/, ""),
			hasDetail: Boolean(row.querySelector("[data-health-detail]")),
			hasDrill: Boolean(drill),
			drillExpanded: drill ? drill.getAttribute("aria-expanded") : null,
			drillControls: controls,
			drillControlsDetail: region !== null && region === row.querySelector("[data-health-detail]"),
		};
	}, partId);
}

// The detail region fills only after the payload round trip — wait with a deadline, and a timeout turns red.
async function waitForRegionText(daemon: string, needle: string): Promise<string> {
	const deadline = Date.now() + 15_000;
	let text = "";
	while (Date.now() < deadline) {
		text = (await getPanelDetailProbe(daemon)).regionText;
		if (text.includes(needle)) return text;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return text;
}

async function waitForHealthHit(path: string): Promise<boolean> {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		if (healthHits.has(path)) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return false;
}

test("AC-T8 a daemon part's detail stands open in the panel, named by the part it belongs to", async () => {
	await openMap(getLiveFixture());
	await openDaemonHealth(BOUND_DAEMON);

	const probe = await getPanelDetailProbe(BOUND_DAEMON);
	assert.equal(probe.rowFound, true, `the panel must carry an entry for ${BOUND_DAEMON}`);
	assert.equal(
		probe.regionFound,
		true,
		"the detail region must stand open — the panel is already scoped to one node, so there is nothing to collapse it against",
	);
	assert.equal(
		probe.regionNames,
		BOUND_DAEMON,
		`the region must name the daemon it belongs to — read "${probe.regionNames}"`,
	);
	assert.ok(
		probe.regionInsidePart,
		"the region must sit inside its own part entry — a region hanging outside it belongs to no part in particular",
	);
});

/**
 * This work's governing assertion — whether every fact the table's four columns carried is in the panel.
 * Once the table is gone, no currently running test turns red if some column silently drops out (the gauge that counted columns
 * disappeared with them). So the four facts are pinned by name and measured here:
 *   HEALTH → name · Status → verdict (attribute + text) · Last run → elapsed reading · Nodes → remaining bindings.
 * Only the fourth changes form (the opened node is left out, only the rest named) — the last clause below measures that rule itself.
 */
test("AC-T8 the panel entry carries every fact the table's four columns named", async () => {
	await openMap(getLiveFixture(), getQueueFixture(), getRanDaemonFixture(DAEMON_RUN_TS));
	await openDaemonHealth(BOUND_DAEMON);

	const facts = await getPartFacts(DAEMON_PART_BY_NAME[BOUND_DAEMON]);
	assert.equal(facts.found, true, "fixture precondition: the panel must carry the daemon part");
	assert.equal(facts.name, BOUND_DAEMON, `HEALTH column → the entry must name the part — read "${facts.name}"`);
	assert.ok(facts.tone, `Status column → the entry must carry the verdict as an attribute — read ${facts.tone}`);
	assert.ok(
		facts.status.length > 0 && facts.status !== "—",
		`Status column → the entry must state the verdict in words too — read "${facts.status}"`,
	);
	assert.match(
		facts.lastRun,
		/^\d+[smhd] ago$/,
		`Last run column → the entry must read the served instant as an elapsed time — read "${facts.lastRun}"`,
	);

	// Nodes column — the opened node left out, only the remaining bindings. autoagent has a single node, so there's nothing to show.
	assert.equal(
		facts.alsoLights,
		"",
		`Nodes column → a part bound to only the node you opened has no residual binding to name — read "${facts.alsoLights}"`,
	);
	await closePanel();

	// Falsifying direction — if the response carries more nodes, the rest must show by name. Without this clause
	// the empty string above can't tell 'empty by rule' from 'no cell at all'.
	await openMap(
		getLiveFixture({ part_bindings: { ...PART_NODE_BINDINGS, pg: ["pg_db", "injected_b"] } }),
	);
	await openPartHealth("pg");
	const spread = await getPartFacts("pg");
	assert.equal(
		spread.alsoLights,
		"injected_b",
		`Nodes column → the bindings other than the opened node must be named — read "${spread.alsoLights}"`,
	);
});

test("AC-T8 opening another node moves the panel to that node's parts alone", async () => {
	await openMap(getLiveFixture());
	await openDaemonHealth(BOUND_DAEMON);
	assert.equal(
		(await getPartFacts(DAEMON_PART_BY_NAME[BOUND_DAEMON])).found,
		true,
		"fixture precondition: the first node's part must stand",
	);

	// The drawer is modal, so it must be closed before opening another node — openPartHealth follows that order.
	await openPartHealth("hook-chain");
	assert.equal(
		(await getPartFacts(DAEMON_PART_BY_NAME[BOUND_DAEMON])).found,
		false,
		"the panel must carry only the opened node's parts — a part from the previous node is the panel keeping stale content",
	);
	assert.equal((await getPartFacts("hook-chain")).found, true, "the newly opened node's part must stand");
});

/**
 * ADR-20 — whether the status ring and the focus mark are actually visible on all nine nodes. The two use the same channel, so
 * one test measures both.
 *
 * This place was empty, so two defects slipped by green:
 *  ① mermaid stamps classDef as the shape's inline style and adds !important. Inline
 *     !important beats stylesheet !important, so stroke can't win
 *     (focal=main_session · security=hook_pipeline · external=user).
 *  ② the selector targeted only rect/polygon and missed pg_db, drawn as a cylinder (path).
 * As a result, two of the six that get verdicts (pg_db · hook_pipeline) never showed a status ring — the reason for removing the table
 * ("the map already shows status") was false for those two, and since focus is the only keyboard path to the health detail,
 * an invisible focus spot violates WCAG 2.4.7.
 *
 * The node list is taken from the DOM — if the harness rewrote the names, a newly added node wouldn't be measured.
 * And first pin that both causes really exist in the fixture (vacuity guard): there must be at least one shape with classDef inline
 * !important and at least one non-rect shape for this test to measure anything.
 */
interface RingProbeStyle {
	id: string;
	shapeTag: string;
	inlineImportant: boolean;
	// Computed values of the planted ring rect — measures whether that rect is actually drawn, not whether the class is attached.
	ringDisplay: string;
	ringStroke: string;
	// Corner radius (presentation attribute). 0 means a square ring — the outline-era regression has come back.
	ringRadius: number;
}

// Design token (`--accent` etc., `r g b` triple) to a computed color string — so the harness doesn't rewrite
// expected colors. When a token changes, the screen and the test follow together.
async function getTokenColour(token: string): Promise<string> {
	return await page.evaluate((name) => {
		const probe = document.createElement("span");
		probe.style.color = `rgb(var(${name}))`;
		document.body.appendChild(probe);
		const colour = getComputedStyle(probe).color;
		probe.remove();
		return colour;
	}, token);
}

// Apply status/focus to each node and read the ring rect at that moment.
// Values are copied into an object before removing the class — getComputedStyle is a live declaration, so reading after removal
// would measure the original state again (fooled by this once in practice).
async function readNodeRings(applyState: "focus" | "crit"): Promise<RingProbeStyle[]> {
	return await page.evaluate((mode) => {
		const out = [];
		for (const g of document.querySelectorAll("svg g.node[data-arch-node-id]")) {
			const el = g as SVGGElement;
			const shape = el.querySelector(
				":scope > :is(rect, polygon, path, circle, ellipse):not(.arch-ring)",
			) as SVGElement | null;
			for (const c of ["arch-node-live-ok", "arch-node-live-warn", "arch-node-live-crit"])
				el.classList.remove(c);
			if (mode === "focus") el.focus();
			else el.classList.add("arch-node-live-crit");

			const ring = el.querySelector(
				mode === "focus" ? ":scope > rect.arch-ring-focus" : ":scope > rect.arch-ring-state",
			) as SVGElement | null;
			const cs = ring ? getComputedStyle(ring) : null;
			out.push({
				id: el.getAttribute("data-arch-node-id") || "",
				shapeTag: shape ? shape.tagName : "(none)",
				// !important stamped inline by classDef — the mark of a channel stylesheets can't beat.
				inlineImportant: /!important/i.test(shape?.getAttribute("style") || ""),
				ringDisplay: cs ? cs.display : "(no ring rect)",
				ringStroke: cs ? cs.stroke : "(no ring rect)",
				ringRadius: ring ? Number.parseFloat(ring.getAttribute("rx") || "0") : 0,
			});

			if (mode === "focus") el.blur();
			else el.classList.remove("arch-node-live-crit");
		}
		return out;
	}, applyState);
}

test("ADR-20 every node shows its focus position, whatever classDef or shape it has", async () => {
	await openMap(getLiveFixture());
	await waitForFittedCanvas();

	// Establish keyboard modality first — programmatic focus() alone may not trigger :focus-visible in Chromium,
	// which would make this test ride on keys pressed by an earlier test, an order dependency.
	await page.keyboard.press("Tab");

	const focused = await readNodeRings("focus");
	assert.ok(focused.length > 0, "fixture precondition: the map must have imprinted nodes");
	assert.ok(
		focused.some((n) => n.inlineImportant),
		"fixture precondition: at least one node must carry a classDef inline !important, or this measures nothing",
	);
	assert.ok(
		focused.some((n) => n.shapeTag !== "rect"),
		"fixture precondition: at least one node must be drawn with a non-rect shape, or the shape half measures nothing",
	);

	const invisible = focused.filter((n) => n.ringDisplay !== "inline");
	assert.deepEqual(
		invisible.map((n) => `${n.id} (${n.shapeTag}${n.inlineImportant ? ", classDef !important" : ""})`),
		[],
		"a focused node with no visible marker is unreachable by sight — the keyboard is the only path to health detail",
	);

	// Measure down to the color, and that it is 'the color we set'. Measuring presence alone catches nothing: the moment a node
	// gets focus Chromium draws the UA default focus ring (`auto 5px rgb(0,95,204)`), so
	// even if our rule didn't apply at all, all nine pass uniformly as 'has a mark' (measured — the former
	// stroke rule was blocked by classDef inline !important on four nodes, and the UA ring was covering
	// that spot). So read the expected color from the token and compare — writing a literal would diverge when the token changes.
	const focusRing = await getTokenColour("--focus-ring");
	const wrongColour = focused.filter((n) => n.ringStroke !== focusRing);
	assert.deepEqual(
		wrongColour.map((n) => `${n.id}: ${n.ringStroke}`),
		[],
		`every node must mark focus in the focus-ring colour the screen declares (${focusRing}) — another colour is the browser's own ring standing in for a rule that did not apply`,
	);

	// Must be the same radius family as the status ring — mixing rounded and square marks on one screen would read as different meanings.
	const square = focused.filter((n) => !(n.ringRadius > 0));
	assert.deepEqual(
		square.map((n) => `${n.id}: rx=${n.ringRadius}`),
		[],
		"a focus marker with square corners is the outline-era regression — outline could not round, which is why the marker moved to an injected rect",
	);
});

test("ADR-20 every node can carry a state ring, whatever classDef or shape it has", async () => {
	await openMap(getLiveFixture());
	await waitForFittedCanvas();

	const unlit = await readNodeRings("crit");
	const missing = unlit.filter((n) => n.ringDisplay !== "inline");
	assert.deepEqual(
		missing.map((n) => `${n.id} (${n.shapeTag}${n.inlineImportant ? ", classDef !important" : ""})`),
		[],
		"a node whose verdict cannot be drawn breaks the reason the health table was removed — the map does not show its state",
	);

	// The verdict must also be 'the color we set' — measuring presence alone would pass with mermaid's classDef color (`.security>*`
	// stamps stroke and dashes with !important) standing in. And the verdict color and focus color must
	// differ: if they matched, the two couldn't be told apart.
	const crit = await getTokenColour("--crit");
	const wrongColour = unlit.filter((n) => n.ringStroke !== crit);
	assert.deepEqual(
		wrongColour.map((n) => `${n.id}: ${n.ringStroke}`),
		[],
		`every verdict must read in the crit token the screen declares (${crit}) — another colour is not this verdict`,
	);
	assert.notEqual(
		crit,
		await getTokenColour("--focus-ring"),
		"the verdict and the focus position must not read as the same colour",
	);

	const square = unlit.filter((n) => !(n.ringRadius > 0));
	assert.deepEqual(
		square.map((n) => `${n.id}: rx=${n.ringRadius}`),
		[],
		"a square state ring is the outline-era regression — outline squares the corners of every shape it wraps",
	);
});

// Falsifying case measuring that the detail is reachable by keyboard alone. Table rows were real buttons, reachable by tab —
// with the table removed the node became the only door, so if a node can't take focus, the health detail disappears entirely
// for operators without a mouse. That loss isn't caught by any field assertion.
test("AC-T8 the keyboard alone reaches a node and opens its health detail", async () => {
	await openMap(getLiveFixture());
	const [nodeId] = PART_NODE_BINDINGS["hook-chain"];
	const selector = `svg g.node[data-arch-node-id$=".${nodeId}"]`;
	await page.waitForSelector(selector, { timeout: 30_000 });

	const affordance = await page.evaluate((sel) => {
		const nodes = [...document.querySelectorAll("svg g.node[data-arch-node-id]")];
		const target = document.querySelector(sel);
		return {
			total: nodes.length,
			focusable: nodes.filter((n) => n.getAttribute("tabindex") === "0").length,
			roled: nodes.filter((n) => n.getAttribute("role") === "button").length,
			named: nodes.filter((n) => (n.getAttribute("aria-label") || "").trim().length > 0).length,
			targetName: target?.getAttribute("aria-label") || "",
		};
	}, selector);
	assert.ok(affordance.total > 0, "fixture precondition: the map must have imprinted nodes");
	assert.deepEqual(
		{ focusable: affordance.focusable, roled: affordance.roled, named: affordance.named },
		{ focusable: affordance.total, roled: affordance.total, named: affordance.total },
		`every imprinted node must be focusable, roled and named — read ${JSON.stringify(affordance)}`,
	);
	assert.ok(affordance.targetName.length > 0, "the node must carry an accessible name, not only a tab stop");

	await page.focus(selector);
	assert.equal(
		await page.evaluate((sel) => document.activeElement === document.querySelector(sel), selector),
		true,
		"the node must actually take focus — a tabindex the browser refuses is not a keyboard path",
	);

	await page.keyboard.press("Enter");
	await page.waitForSelector('[data-health-row="hook-chain"]', { timeout: 30_000 });
	assert.equal((await getPartFacts("hook-chain")).found, true, "Enter on a focused node must open its detail");

	await closePanel();
	await page.focus(selector);
	await page.keyboard.press(" ");
	await page.waitForSelector('[data-health-row="hook-chain"]', { timeout: 30_000 });
	assert.equal((await getPartFacts("hook-chain")).found, true, "Space must open it too");
});

test("the expanded region counts the clean runs and lists only the failed run with its date and reasons", async () => {
	await openMapWithHealth(getHealthFixture({ payload: getFailingPayload() }));
	await openDaemonHealth(BOUND_DAEMON);

	// a run list inside one window dates each run in the Day form MM-DD (§2.1)
	const [failDay, okDay] = [PAYLOAD_FAIL_DATE, PAYLOAD_OK_DATE].map((date) => date.slice(5));
	const text = await waitForRegionText(BOUND_DAEMON, failDay);
	assert.ok(
		text.includes(failDay) && !text.includes(PAYLOAD_FAIL_DATE),
		`the region must carry the failing run's date — read "${text}"`,
	);
	assert.ok(
		text.includes(PAYLOAD_QUOTA_MESSAGE),
		`the region must carry the reason the run failed — read "${text}"`,
	);
	assert.ok(
		text.includes(PAYLOAD_DOCTOR_MESSAGE),
		"a second signature in the same run must not be dropped",
	);
	// Measure the count notation too — searching for a bare number would go green if that spot happened to fall in some fixture date.
	assert.ok(
		text.includes(`×${PAYLOAD_QUOTA_COUNT}`),
		`a reason repeated across the cycle must carry its count, not read as a single event — read "${text}"`,
	);
	const { entries } = getFailingPayload();
	const cleanCount = entries.filter((entry) => entry.summary.verdict === "ok" && entry.summary.error_signatures.length === 0).length;
	const runLine = `${cleanCount} of ${entries.length} runs clean`;
	const row = await page.$eval(`[data-health-row="${DAEMON_PART_ID}"]`, (el) => el.textContent || "");
	assert.ok(row.includes(runLine), `the row must count the clean runs against every stored run — read "${row}"`);
	assert.ok(
		!text.includes(okDay),
		`a clean run is counted in the summary, never listed — the list names failures only — read "${text}"`,
	);
});

test("a daemon on schedule with a failed run reads one verdict in the drawer and in System parts", async () => {
	await openMapWithHealth(getHealthFixture({ payload: getFailingPayload() }));
	await openDaemonHealth(BOUND_DAEMON);
	await waitForRegionText(BOUND_DAEMON, "runs clean");

	const { entries } = getFailingPayload();
	const cleanCount = entries.filter((entry) => entry.summary.verdict === "ok" && entry.summary.error_signatures.length === 0).length;
	const runLine = `${cleanCount} of ${entries.length} runs clean`;
	const drawerRow = await page.$eval(`[data-health-row="${DAEMON_PART_ID}"]`, (el) => el.textContent || "");
	const partsRow = await page.$eval(`#arch-part-${DAEMON_PART_ID}`, (el) => el.textContent || "");
	for (const [where, text] of [["drawer", drawerRow], ["System parts", partsRow]]) {
		assert.ok(
			text.includes("Needs attention") && !text.includes("Healthy"),
			`the ${where} row reads Needs attention — read "${text}"`,
		);
		assert.strictEqual(text.split(runLine).length - 1, 1, `the ${where} row states the run line once — read "${text}"`);
	}
});

// the ring and the row carry the same one verdict, and a daemon's run leg outlives another daemon's drawer
test("a daemon on schedule with a failed run keeps its warn ring and row after another daemon's drawer opens", async () => {
	await openMap(
		getLiveFixture({ daemons: [getDaemon(BOUND_DAEMON, "ok"), getDaemon(DRILLDOWN_DAEMON, "ok")] }),
		getQueueFixture(),
		getHealthFixture({ payload: getFailingPayload() }),
	);
	await openDaemonHealth(BOUND_DAEMON);
	await waitForRegionText(BOUND_DAEMON, "runs clean");
	const readRow = () => page.$eval(`#arch-part-${DAEMON_PART_ID}`, (el) => el.textContent || "");
	assertPartRing(await waitForPartRing(DAEMON_PART_ID, RING_WARN_CLASS), DAEMON_PART_ID, RING_WARN_CLASS);
	assert.ok((await readRow()).includes("Needs attention"), "precondition: the failed run reads on the row");

	await openDaemonHealth(DRILLDOWN_DAEMON);
	await waitForRegionText(DRILLDOWN_DAEMON, "runs clean");

	assertPartRing(await getRingProbe(), DAEMON_PART_ID, RING_WARN_CLASS);
	const row = await readRow();
	assert.ok(row.includes("Needs attention") && !row.includes("Healthy"), `the row keeps its verdict — read "${row}"`);
});

// a run leg held from an earlier drill never outlives the overlay's report of a later run
test("a daemon no longer drilled drops its held failed runs once the overlay reports a later clean run", async () => {
	await openMap(
		getLiveFixture({ daemons: [getDaemon(BOUND_DAEMON, "ok"), getDaemon(DRILLDOWN_DAEMON, "ok")] }),
		getQueueFixture(),
		getHealthFixture({ payload: getFailingPayload() }),
	);
	await openDaemonHealth(BOUND_DAEMON);
	await waitForRegionText(BOUND_DAEMON, "runs clean");
	await openDaemonHealth(DRILLDOWN_DAEMON);
	await waitForRegionText(DRILLDOWN_DAEMON, "runs clean");
	await closePanel();
	assertPartRing(await waitForPartRing(DAEMON_PART_ID, RING_WARN_CLASS), DAEMON_PART_ID, RING_WARN_CLASS);

	const laterRunAt = new Date(Date.parse(DAEMON_RUN_TS) + 60 * 60_000).toISOString();
	const recovered = getHealthFixture();
	healthFixture = {
		...recovered,
		daemons: recovered.daemons.map((daemon) => (daemon.daemon_name === BOUND_DAEMON ? { ...daemon, last_run_at: laterRunAt } : daemon)),
	};
	await refreshMap();

	assertPartRing(await waitForPartRing(DAEMON_PART_ID, RING_OK_CLASS), DAEMON_PART_ID, RING_OK_CLASS);
	const row = await page.$eval(`#arch-part-${DAEMON_PART_ID}`, (el) => el.textContent || "");
	assert.ok(!row.includes("Needs attention") && !row.includes("runs clean"), `the row rests on the later run alone — read "${row}"`);
});

// a failed re-read of the drilled daemon's runs never carries the old rows over to a later run
test("the drilled daemon drops its held failed runs when the overlay reports a later run and the payload re-read fails", async () => {
	await openMap(
		getLiveFixture({ daemons: [getDaemon(BOUND_DAEMON, "ok")] }),
		getQueueFixture(),
		getHealthFixture({ payload: getFailingPayload() }),
	);
	await openDaemonHealth(BOUND_DAEMON);
	await waitForRegionText(BOUND_DAEMON, "runs clean");
	await closePanel();
	assertPartRing(await waitForPartRing(DAEMON_PART_ID, RING_WARN_CLASS), DAEMON_PART_ID, RING_WARN_CLASS);

	const laterRunAt = new Date(Date.parse(DAEMON_RUN_TS) + 60 * 60_000).toISOString();
	healthFixture = {
		...healthFixture,
		payloadFails: true,
		daemons: healthFixture.daemons.map((daemon) => (daemon.daemon_name === BOUND_DAEMON ? { ...daemon, last_run_at: laterRunAt } : daemon)),
	};
	await refreshMap();

	assertPartRing(await waitForPartRing(DAEMON_PART_ID, RING_OK_CLASS), DAEMON_PART_ID, RING_OK_CLASS);
	const row = await page.$eval(`#arch-part-${DAEMON_PART_ID}`, (el) => el.textContent || "");
	assert.ok(!row.includes("Needs attention") && !row.includes("runs clean"), `the row rests on the later run alone — read "${row}"`);
});

// Falsifying case measuring that the drilldown follows the opened node — a fixed-literal implementation turns red here.
test("AC-T9 opening a second daemon's node drills the payload request into THAT daemon", async () => {
	await openMap(
		getLiveFixture({
			daemons: [getDaemon(BOUND_DAEMON, "ok"), getDaemon(DRILLDOWN_DAEMON, "ok")],
		}),
	);
	await page.waitForSelector("svg g.node[data-arch-node-id]", { timeout: 30_000 });
	assert.equal(
		await waitForHealthHit(`/api/health/daemon-payload?daemon=${BOUND_DAEMON}`),
		true,
		"fixture precondition: the map drills into its default daemon on mount",
	);

	await openDaemonHealth(DRILLDOWN_DAEMON);
	assert.equal(
		await waitForHealthHit(`/api/health/daemon-payload?daemon=${DRILLDOWN_DAEMON}`),
		true,
		`opening ${DRILLDOWN_DAEMON}'s node must move the drilldown — a frozen literal keeps asking for ${BOUND_DAEMON}`,
	);
});

// The four responses carrying part verdicts — the drilldown must not touch them.
const TABLE_BACKING_PATHS = [
	"/api/health",
	"/api/health/daemons",
	"/api/health/hook-chain",
	"/api/health/hook-failures",
];

// An implementation that bundles the five responses in one effect with payloadDaemon in its deps turns red here:
// opening one node sends the four responses again, and until the round trip ends the PG·browser verdicts drop
// to empty cells — those four must not wobble with the drilldown. Now that opening a node is the drilldown
// (handleSelectNode), the risk this clause measures has only grown.
test("AC-T9 opening another daemon's node re-requests the payload alone", async () => {
	await openMap(
		getLiveFixture({
			daemons: [getDaemon(BOUND_DAEMON, "ok"), getDaemon(DRILLDOWN_DAEMON, "ok")],
		}),
	);
	await page.waitForSelector("svg g.node[data-arch-node-id]", { timeout: 30_000 });
	assert.equal(
		await waitForHealthHit(`/api/health/daemon-payload?daemon=${BOUND_DAEMON}`),
		true,
		"fixture precondition: the map drills into its default daemon on mount",
	);
	// Must count after the first round trip has fully settled — if the mount share leaks into the click share, nothing is measured.
	await page.waitForTimeout(500);

	const before = getHealthCounts();
	await openDaemonHealth(DRILLDOWN_DAEMON);
	assert.equal(
		await waitForHealthHit(`/api/health/daemon-payload?daemon=${DRILLDOWN_DAEMON}`),
		true,
		"fixture precondition: the drilldown moved to the row that was expanded",
	);
	// Give a defective implementation time to send the other four — without waiting, a race goes silently green.
	await page.waitForTimeout(500);

	const after = getHealthCounts();
	assert.deepEqual(
		TABLE_BACKING_PATHS.filter((path) => after[path] !== before[path]),
		[],
		"opening a node must not re-fire the four responses the part verdicts stand on",
	);
});

// Falsifying case measuring that the screen calls unreadable and not-yet-arrived responses differently — sibling blocks
// (HookChainDetail · HookFailureDetail) already do. An implementation folding both into one sentence leaves
// "Loading …" even for a cut response, so the operator can't decide whether to wait or fix.
test("AC-T9 an errored payload response says it could not be read, not that it is loading", async () => {
	await openMapWithHealth(getHealthFixture({ payloadFails: true }));
	await openDaemonHealth(BOUND_DAEMON);

	const text = await waitForRegionText(BOUND_DAEMON, "Couldn't read");
	assert.ok(
		text.includes("Couldn't read the recent runs"),
		`an errored payload response must name itself unreadable — read "${text}"`,
	);
	assert.ok(
		!text.includes("Loading recent runs"),
		`an unreadable response must not read as a slow one — read "${text}"`,
	);
});

// The opposite direction — a genuinely late response must still read as loading. An implementation whose error branch is too broad,
// calling even no-response 'unreadable', turns red here.
test("AC-T9 a payload response still on its way reads as loading, not as unreadable", async () => {
	await openMap(
		getLiveFixture({
			daemons: [getDaemon(BOUND_DAEMON, "ok"), getDaemon(DRILLDOWN_DAEMON, "ok")],
		}),
		getQueueFixture(),
		getHealthFixture({ payloadDelayMs: 5_000 }),
	);
	// Drill down to a daemon that hasn't gotten a response yet — the default daemon's mount share may already have settled.
	await openDaemonHealth(DRILLDOWN_DAEMON);

	const text = await waitForRegionText(DRILLDOWN_DAEMON, "Loading recent runs");
	assert.ok(
		text.includes(`Loading recent runs for ${DRILLDOWN_DAEMON}`),
		`a pending payload must read as loading — read "${text}"`,
	);
	assert.ok(
		!text.includes("Couldn't read"),
		`a slow response must not be reported as an unreadable one — read "${text}"`,
	);
});

// --- AC-B2-4: the health table stands on the part roster ---------------------

// Rows that must offer an expand control — the two daemons + Hooks (AC-B2-4d). Pinned by name rather than derived
// from the roster: deriving would reread the implementation's rule and stay green whatever is counted. If a part is added, this
// should turn red — a new part must declare for itself whether it has anything to expand.
const EXPANDABLE_PART_IDS = ["daemon-cycle", "glass-atrium-wiki-curator", "hook-chain"];

// Verdict anchor — waits for the tone to attach, not for the entry to 'appear'. Entries stand on the parts roster, so they're drawn
// the moment the panel opens even without a health response: waiting for appearance waits for the opening, not the verdict.
// The panel must come up first, so opening and waiting are one action here.
async function waitForPartVerdict(partId: string): Promise<void> {
	await openPartHealth(partId);
	await page.waitForSelector(`[data-health-row="${partId}"][data-health-tone]`, {
		timeout: 30_000,
	});
}

async function getPartTone(partId: string): Promise<string | null> {
	return await page.evaluate((id) => {
		const row = document.querySelector(`[data-health-row="${id}"]`);
		return row ? row.getAttribute("data-health-tone") : null;
	}, partId);
}

async function getPartRowText(partId: string): Promise<string> {
	return await getNodeText(`[data-health-row="${partId}"]`);
}

// Part ids the currently open panel shows.
async function getPartRowIds(): Promise<string[]> {
	return await page.evaluate(() =>
		[...document.querySelectorAll("[data-health-row]")].map(
			(row) => row.getAttribute("data-health-row") || "",
		),
	);
}

// Open every drawn node and collect the part ids that come out — the way to measure in panels the 'whole roster' the table laid out
// on one screen. The node list is taken from what the screen actually stamped: if the harness rewrote the pairs,
// both copies would be wrong together and stay green even if the map lost a part.
async function sweepPartIdsAcrossNodes(): Promise<string[]> {
	await page.waitForSelector("svg g.node[data-arch-node-id]", { timeout: 30_000 });
	const nodeIds: string[] = await page.evaluate(() =>
		[...document.querySelectorAll("svg g.node[data-arch-node-id]")].map(
			(el) => el.getAttribute("data-arch-node-id") || "",
		),
	);

	const seen: string[] = [];
	for (const nodeId of nodeIds) {
		// The drawer appearing is the anchor — only nodes carrying health render the section (not drawing an empty title is
		// the contract), so the section's appearance can't be waited on, and the drawer appears whichever node is pressed.
		// A fixed sleep would read a not-yet-open panel as 'no parts' on a slow machine and pass silently.
		await openNodePanel(`svg g.node[data-arch-node-id="${nodeId}"]`, nodeId);
		for (const id of await getPartRowIds()) if (!seen.includes(id)) seen.push(id);
		await closePanel();
	}
	return seen;
}

// Read the very roster the screen reads, inside the browser — if the harness rewrote the id list,
// both copies would be wrong together and stay green even if the table left the roster.
async function getRosterPartIds(): Promise<string[]> {
	return await page.evaluate(
		() =>
			(
				window as never as { HealthModel: { HEALTH_CARD_DEFS: { id: string }[] } }
			).HealthModel.HEALTH_CARD_DEFS.map((def) => def.id),
	);
}

// Take the first n entries off the roster — `HEALTH_CARD_DEFS` is exported by reference without freezing, so
// whether the row count follows the roster can be falsified. Each case reopens the page, so no need to restore.
async function spliceRoster(count: number): Promise<number> {
	return await page.evaluate((n) => {
		const defs = (
			window as never as { HealthModel: { HEALTH_CARD_DEFS: { id: string }[] } }
		).HealthModel.HEALTH_CARD_DEFS;
		defs.splice(0, n);
		return defs.length;
	}, count);
}

// Manual refresh — the four health responses go out again and new state objects arrive, so the table rereads the roster.
// Wait until the map comes back up after pressing. Without waiting the caller would measure mid-swap:
// when refreshTick rises, diagState stands as loading before the diagram response returns, and meanwhile
// DiagramBody puts up a skeleton instead, taking the canvas element itself out of the tree — in that window
// the canvas and stamped nodes are both 0 (measured: 85ms after the press). A measurement falling in that window isn't a shifted
// position but a missing element, so a re-push can't fix it.
// Why the wait anchor is the response: the skeleton swap happens immediately on press, so when the response arrives
// it is already past that window — no room to return early after seeing the old nodes.
async function refreshMap(): Promise<void> {
	const landed = page.waitForResponse(
		(response) => response.url().includes("/api/architecture/diagrams"),
		{ timeout: 30_000 },
	);
	await page.click('[aria-label="Refresh system map"]');
	await landed;

	// Even after the response arrives, there are no nodes until mermaid redraws — wait for the stamping.
	await page.waitForSelector(`${selectors.canvas} svg g.node[data-arch-node-id]`, {
		timeout: 30_000,
		state: "attached",
	});
}

// Wait with a deadline for the row count to reach the expected value — on timeout return the last count read as is
// so the assertion message records what it saw.
async function waitForRowCount(expected: number): Promise<number> {
	const deadline = Date.now() + 15_000;
	let count = -1;
	while (Date.now() < deadline) {
		count = (await getPartRowIds()).length;
		if (count === expected) return count;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return count;
}

// Daemon rows — the two of the three with expand controls, minus the hook row. Only these two take daemon responses as their source.
const DAEMON_PART_IDS = EXPANDABLE_PART_IDS.filter((id) => id !== "hook-chain");

// The two branches of verdict one entry gives — the tone attribute and the verdict text. Why read both: measuring only the attribute
// misses a verdict made up in text ('Healthy'), and measuring only the text doesn't exercise the anchor contract.
// The two daemons are bound to different nodes, so what was read at once from the table is read by node iteration.
async function getDaemonRowVerdicts(): Promise<{ id: string; tone: string | null; status: string }[]> {
	const out: { id: string; tone: string | null; status: string }[] = [];
	for (const id of DAEMON_PART_IDS) {
		const facts = await readPart(id, () => getPartFacts(id));
		out.push({
			id,
			// Distinguish an entry that never appeared from one without a verdict — folding both into null
			// would make a fixture collapse read as a defect.
			tone: facts.found ? facts.tone : "<the part did not render>",
			status: facts.found ? facts.status : "<the part did not render>",
		});
	}
	return out;
}

// Alert naming a cut health store — reads name·position·recovery control together.
// Measuring the three separately lets 'alert shown but no way to recover' or 'visible only after pressing a node' slip by green.
// The alert is now a row in the alert lane above the map — `onPage` measures that position.
async function getStoreAlerts(): Promise<
	{ text: string; onPage: boolean; inPanel: boolean; retries: number }[]
> {
	return await page.evaluate(() =>
		[...document.querySelectorAll('[role="alert"]')]
			.filter((el) => (el.textContent || "").includes("system health"))
			.map((el) => ({
				text: (el.textContent || "").replace(/\s+/g, " ").trim(),
				onPage: Boolean(el.closest(".arch-alarm-lane")),
				// Inside the panel it would be visible only after pressing a node — the fact that health couldn't be read at all
				// hiding behind a click is the defect this clause prevents.
				inPanel: Boolean(el.closest("[data-node-health]")),
				retries: el.querySelectorAll("button").length,
			})),
	);
}

test("AC-B2-6b a health store that failed is named by an alert standing on the page", async () => {
	await openMapWithHealth(getHealthFixture({ failedStores: ["health"] }));
	// A cut store's part gets no tone, so the verdict anchor can't be used — wait for the alert itself.
	// Absence is reported as a sentence by the assertion below (throwing here would turn the red reason into a timeout).
	await page.waitForSelector('.arch-alarm-lane [data-alarm="health-store"]', { timeout: 15_000 }).then(
		() => true,
		() => false,
	);

	const alerts = await getStoreAlerts();
	assert.equal(
		alerts.length,
		1,
		`a failed health store must raise exactly one alert — read ${alerts.length}`,
	);
	assert.deepEqual(
		{
			onPage: alerts[0].onPage,
			inPanel: alerts[0].inPanel,
			namesStore: alerts[0].text.includes("PostgreSQL"),
			retries: alerts[0].retries,
		},
		{ onPage: true, inPanel: false, namesStore: true, retries: 1 },
		`the alert must name the store that failed, stand on the page where no click is needed to find it, and carry a way back — read: "${alerts[0].text}"`,
	);

	// The failure surface doesn't leak into the success path — when all five answer there must be no alert.
	await openMap(getLiveFixture());
	await waitForPartVerdict("pg");
	assert.deepEqual(
		await getStoreAlerts(),
		[],
		"every store answered, so an alert here would call a live store dead",
	);
});

test("AC-B2-6f a daemon part with no response carries no verdict, never a fabricated one", async () => {
	await openMapWithHealth(getHealthFixture({ failedStores: ["daemons"] }));
	// Only the daemon response was cut, so the PG part gets a verdict — that anchor confirms the panel really came up.
	await waitForPartVerdict("pg");
	await closePanel();

	const unread = await getDaemonRowVerdicts();
	assert.deepEqual(
		unread.filter((row) => row.tone !== null || row.status !== "Not loaded"),
		[],
		"a daemon part whose response never arrived must carry no tone and read 'Not loaded' — a tone or a verdict word would be invented",
	);

	// Control — when responses arrive, the same two carry verdicts. Without it the clause above could be green 'because there were no entries'.
	await openMap(getLiveFixture());
	await waitForPartVerdict("daemon-cycle");
	await closePanel();

	const read = await getDaemonRowVerdicts();
	assert.deepEqual(
		read.filter((row) => row.tone === null),
		[],
		"the daemon parts must carry a tone once the response arrives, or the reading above measured absent entries",
	);
});

/**
 * The panel replaces the place where the table laid out the whole roster on one screen — but the panel shows only the opened node's parts.
 * So 'is the whole roster still reachable' is measured by node iteration, not one screen: opening every drawn node,
 * the union of the parts that come out must equal the roster. The moment some part hides behind an undrawn node this clause
 * turns red, and that situation itself is separately prevented by the binding gauge (architecture.health-binding AC-B2-2a/2b).
 */
test("AC-B2-4a every roster part is reachable by opening its node", async () => {
	await openMap(getLiveFixture());

	const roster = await getRosterPartIds();
	assert.equal(
		roster.length,
		HEALTH.EXPECTED_TOTAL,
		`fixture precondition: the shared roster must carry ${HEALTH.EXPECTED_TOTAL} parts`,
	);

	const reached = await sweepPartIdsAcrossNodes();
	assert.deepEqual(
		[...reached].sort(),
		[...roster].sort(),
		"opening every drawn node must reach every roster part — a part reachable nowhere is one the map no longer states",
	);

	assert.match(
		(await readPart("pg", () => getPartFacts("pg"))).name,
		/PostgreSQL/,
		"the PostgreSQL part must stand as an entry of its own, named",
	);
});

test("AC-B2-4b the entries follow the roster, and an empty roster leaves none", async () => {
	await openMap(getLiveFixture());
	await waitForPartVerdict("pg");
	assert.deepEqual(
		await getPartRowIds(),
		["pg"],
		"fixture precondition: the pg node carries exactly its own part",
	);
	await closePanel();

	// Take pg off the roster — even opening the same node, there is no part to show, so the section itself must not appear.
	await spliceRoster(1);
	await refreshMap();
	const [pgNode] = PART_NODE_BINDINGS.pg;
	// What this clause waits for is '0 entries', so a missed press also yields 0 and passes silently — openNodePanel
	// first pins that the drawer appeared, separating 'didn't open' from 'opened but empty'.
	await openNodePanel(`svg g.node[data-arch-node-id$=".${pgNode}"]`, pgNode);
	assert.equal(
		await waitForRowCount(0),
		0,
		"dropping a part must drop its entry — a surviving entry is the map stating a part its source no longer states",
	);
	assert.equal(
		await page.evaluate(() => document.querySelectorAll("[data-node-health]").length),
		0,
		"a node with no roster part left must render no health section at all — an empty heading claims a verdict is missing",
	);
});

test("AC-B2-4c an unreachable database turns the PostgreSQL entry, not only the strip", async () => {
	await openMapWithHealth(
		getHealthFixture({ pg: { status: "degraded", db: "closed", browser: "ok" } }),
	);
	await waitForPartVerdict("pg");

	assert.equal(
		await getPartTone("pg"),
		"crit",
		"an unreachable database must turn its own entry crit — a verdict that lives only in the strip dies with the strip",
	);
	// A verdict told by color alone can't be read in the same sentence by color-blind operators and the harness.
	const text = await getPartRowText("pg");
	assert.match(text, /PostgreSQL/, `the entry must name the part it judges — read "${text}"`);
	assert.match(text, /\bDown\b/, `the entry must state the verdict in words — read "${text}"`);
});

// The expand control disappeared along with what it collapsed — the remaining contract is 'only parts with something to read show detail',
// which is the promise that control originally kept (a place that opens an empty region lies that there is something to read).
// But when one node has two daemon parts, the drilldown response is for one daemon only, so one shows detail and
// the other shows a control to load it — both are 'something to read', so they are counted together. Instead,
// 'one detail at a time on the same node' is pinned separately by the last clause below.
test("only a part with something to show offers a detail or a way to load one", async () => {
	await openMap(getLiveFixture(), getQueueFixture(), getHookChainFixture());

	const offering: string[] = [];
	for (const partId of await getRosterPartIds()) {
		const facts = await readPart(partId, () => getPartFacts(partId));
		assert.equal(facts.found, true, `fixture precondition: part '${partId}' must stand in its node's panel`);
		if (facts.hasDetail || facts.hasDrill) offering.push(partId);
	}

	assert.ok(
		!offering.includes("browser"),
		"the Chromium export part opens onto nothing — a region or a control there promises a detail that does not exist",
	);
	assert.deepEqual(
		[...offering].sort(),
		[...EXPANDABLE_PART_IDS].sort(),
		"exactly the daemon parts and the hook chain part have something to show — nothing else does",
	);

	// Two daemon parts bound to one node — detail on one side only; toggles on both, but only the side that drew detail
	// is expanded. If both drew detail, one daemon's run list would read as the other's.
	// The roster's daemon parts have separate nodes, so the response's part_bindings binds the second to the first's node.
	const shared = ["daemon-cycle", "glass-atrium-wiki-curator"];
	const sharedBindings = { ...PART_NODE_BINDINGS, [shared[1]]: [...PART_NODE_BINDINGS[shared[0]]] };
	await openMap(getLiveFixture({ part_bindings: sharedBindings }), getQueueFixture(), getHookChainFixture());
	await openPartHealth(shared[0]);
	const both = [await getPartFacts(shared[0]), await getPartFacts(shared[1])];
	assert.deepEqual(
		both.map((f) => f.hasDetail),
		[true, false],
		"two daemon parts on one node must not both render a detail — the payload response carries one daemon",
	);
	assert.deepEqual(
		both.map((f) => f.drillExpanded),
		["true", "false"],
		"each daemon part carries its runs toggle, and only the part whose runs are shown reads expanded",
	);
	assert.deepEqual(
		both.map((f) => [f.drillControlsDetail, f.drillControls === null]),
		[[true, false], [false, true]],
		"an open toggle must name the runs region it controls; a closed one points at nothing",
	);

	// Pressing that control moves the drilldown and swaps the two roles.
	await page.click(`[data-health-row="${shared[1]}"] .arch-part-drill`);
	await page.waitForSelector(`[data-health-row="${shared[1]}"] [data-health-detail]`, { timeout: 30_000 });
	const swapped = [await getPartFacts(shared[0]), await getPartFacts(shared[1])];
	assert.deepEqual(
		swapped.map((f) => f.hasDetail),
		[false, true],
		"pressing the control must move the drilldown to that daemon, not add a second one",
	);
});

test("Hide on an open daemon part collapses its runs and reads collapsed", async () => {
	await openMap(getLiveFixture(), getQueueFixture(), getHookChainFixture());
	const partId = "daemon-cycle";
	await openPartHealth(partId);
	assert.equal((await getPartFacts(partId)).drillExpanded, "true", "fixture precondition: the drilled part opens with its runs shown");

	await page.click(`[data-health-row="${partId}"] .arch-part-drill`);
	await page.waitForSelector(`[data-health-row="${partId}"] [data-health-detail]`, { state: "detached", timeout: 10_000 });
	const facts = await getPartFacts(partId);
	assert.deepEqual(
		{ expanded: facts.drillExpanded, controls: facts.drillControls },
		{ expanded: "false", controls: null },
		"a collapsed toggle must read collapsed and stop naming a region that is gone",
	);
});

test("AC-B2-4e the Chromium export entry's tone follows the launch probe through all three of its values", async () => {
	await openMap(getLiveFixture());
	await waitForPartVerdict("browser");
	assert.equal(await getPartTone("browser"), "ok", "a launching browser must read ok");

	await openMapWithHealth(
		getHealthFixture({ pg: { status: "ok", db: "open", browser: "failed" } }),
	);
	await waitForPartVerdict("browser");
	assert.equal(
		await getPartTone("browser"),
		"crit",
		"a browser that cannot launch must read crit — every HTML export is failing",
	);

	// Unprobed is not a failure — a third value, neither dressed up as healthy nor called an outage.
	await openMapWithHealth(
		getHealthFixture({ pg: { status: "ok", db: "open", browser: "unprobed" } }),
	);
	await waitForPartVerdict("browser");
	assert.equal(
		await getPartTone("browser"),
		"info",
		"an unprobed browser must read info — calling it a failure invents a verdict the probe never gave",
	);
	assert.deepEqual(
		await page.evaluate(() =>
			[...document.querySelectorAll('[data-health-row][data-health-tone="crit"]')].map(
				(row) => row.getAttribute("data-health-row") || "",
			),
		),
		[],
		"an unprobed browser must leave no entry in crit",
	);
});

// --- B2-4 / B2-5 guards: what the two moved columns read ---------------------

// B2-4 moved the Nodes column's source from /live's `daemons[].node_ids` to the same response's `part_bindings`,
// and this work moved that whole column into the panel's 'Also lights'. Without assertions measuring the value where it moved,
// both moves could silently drop to empty cells — the two clauses below catch different defects:
// clause 1 whether it carries the value the response gave as is, clause 2 whether it really reads that value from the response (not its own copy).
//
// One change of form is pinned here: the panel names only 'the rest minus the opened node'. The opened node is already stated
// by the act of opening the panel, so naming it again would state the same fact twice, and 1:1 parts have nothing to show, so it is empty.
// That rule itself is measured in both directions by AC-T8's field-move assertion.

// part id → that part's remaining-bindings text (read by opening the panel).
async function getAlsoLightsByPart(): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const partId of await getRosterPartIds()) {
		out[partId] = (await readPart(partId, () => getPartFacts(partId))).alsoLights;
	}
	return out;
}

test("B2-4 guard the residual bindings come from the served part_bindings, not a map-local copy", async () => {
	await openMap(getLiveFixture());

	// Expected values are taken from the server constant — if the harness rewrote the list, both copies would be wrong together and stay green.
	// The rest minus the opened node is the expected value, and today all five parts are bound to a single node, so all are empty.
	const roster = await getRosterPartIds();
	assert.equal(
		roster.length,
		HEALTH.EXPECTED_TOTAL,
		`fixture precondition: the shared roster must carry ${HEALTH.EXPECTED_TOTAL} parts`,
	);
	const expected = Object.fromEntries(
		roster.map((id): [string, string] => [id, (PART_NODE_BINDINGS[id] ?? []).slice(1).join(", ")]),
	);
	assert.deepEqual(
		await getAlsoLightsByPart(),
		expected,
		"the residual binding of every part must follow the table the response served",
	);

	// Clause 2 — swapping the response must make the text follow. Clause 1's expected values today are all empty strings,
	// so an implementation that draws nothing passes too; only planting a value the response alone knows separates where the source is.
	await openMap(
		getLiveFixture({
			part_bindings: { ...PART_NODE_BINDINGS, pg: ["pg_db", "injected_a", "injected_b"] },
		}),
	);
	const injected = await readPart("pg", () => getPartFacts("pg"));
	assert.equal(
		injected.alsoLights,
		"injected_a, injected_b",
		"a re-keyed table must move the value with it — a value this response never sent is the map reading a copy of its own",
	);

	// The opposite direction — if the response carries no nodes at all, the part must not be reachable (absence, not empty text).
	await openMap(getLiveFixture({ part_bindings: { ...PART_NODE_BINDINGS, browser: [] } }));
	const [browserNode] = PART_NODE_BINDINGS.browser;
	// For the same reason as above, pin the drawer first — this also measures 'absence', so a missed press yields the same text
	// as the right answer. The 300ms below is kept so late-drawn entries aren't missed.
	await openNodePanel(`svg g.node[data-arch-node-id$=".${browserNode}"]`, browserNode);
	await page.waitForTimeout(300);
	assert.equal(
		(await getPartFacts("browser")).found,
		false,
		"a part the served table no longer binds must vanish from the node it used to light, not linger there empty",
	);
});

// Daemon part whose response carries runs — autoagent alone. wiki answers without runs to fill the None branch.
const RAN_PART_IDS = ["daemon-cycle"];

// The comparison moment — far enough from the first clause's value in magnitude. Relative times fold into buckets, so two close values
// fold into the same text and 'did it move' can't be measured.
const DAEMON_RUN_ALT_TS = "2019-03-04T05:06:07.000Z";

// health fixture where only autoagent reports that moment — each clause swaps only that moment.
function getRanDaemonFixture(runTs: string): HealthFixture {
	return getHealthFixture({
		daemons: HEALTH.OK_DAEMONS.map((daemon_name) => ({
			daemon_name,
			effective_status: "ok" as const,
			last_run_at: daemon_name === "autoagent" ? runTs : null,
		})),
	});
}

// part id → Last run text. Read after the verdict arrives — the run time and tone come from the same response, so
// the daemon part's tone being attached means that response reached the screen.
// For parts without runs, the right answer is no cell at all, so it falls to an empty string (it was '—' in the table).
async function getLastRunByPart(runTs: string): Promise<Record<string, string>> {
	await openMap(getLiveFixture(), getQueueFixture(), getRanDaemonFixture(runTs));
	await waitForPartVerdict(RAN_PART_IDS[0]);
	await closePanel();

	const out: Record<string, string> = {};
	for (const partId of await getRosterPartIds()) {
		out[partId] = (await readPart(partId, () => getPartFacts(partId))).lastRun;
	}
	return out;
}

// B2-4 left a two-clause gauge on the Nodes column but not on the Last run column. That cell's 'empty'
// is the right answer for most parts, so an implementation shipping a constant passes unnoticed — an implementation keeping only a null check and
// making up the value (`row.lastRunAt ? "moments ago" : "—"`) is green under an assertion that only measures 'not empty'.
// So it is measured in two clauses: clause 1 that the value reads as an elapsed reading and only parts with no runs to report are
// empty, clause 2 that sending a different moment makes the value move with it. A constant turns red in clause 2.
test("B2-5 guard the last-run reading tracks the served instant and empties only the parts without one", async () => {
	const served = await getLastRunByPart(DAEMON_RUN_TS);
	const roster = await getRosterPartIds();
	assert.equal(
		roster.length,
		HEALTH.EXPECTED_TOTAL,
		`fixture precondition: the shared roster must carry ${HEALTH.EXPECTED_TOTAL} parts`,
	);

	for (const id of RAN_PART_IDS) {
		assert.match(
			served[id] || "",
			/^\d+[smhd] ago$/,
			`a part whose response carried a run must read it as an elapsed time, but ${id} read "${served[id]}"`,
		);
	}
	// Daemon parts that reported no run must stay None (absence is a fact that must be visible, §2.2).
	// For non-daemon parts the right answer is no cell at all, so an empty string — the two are measured apart.
	for (const id of roster) {
		if (RAN_PART_IDS.includes(id)) continue;
		const expected = DAEMON_PART_IDS.includes(id) ? "None" : "";
		assert.equal(
			served[id],
			expected,
			`a part with no run to report must read ${expected === "" ? "no last-run field at all" : 'the word None'} — ${id} read "${served[id]}"`,
		);
	}

	// Clause 2 — direction of the value. Sending a different moment for the same part must change its text.
	const moved = await getLastRunByPart(DAEMON_RUN_ALT_TS);
	for (const id of RAN_PART_IDS) {
		assert.match(
			moved[id] || "",
			/^\d+[smhd] ago$/,
			`the second serving must read as an elapsed time too, but ${id} read "${moved[id]}"`,
		);
		assert.notEqual(
			moved[id],
			served[id],
			`${id} read "${moved[id]}" for both instants — the reading carries a map-local constant, not the run the response served`,
		);
	}
	assert.deepEqual(
		roster.filter((id) => !RAN_PART_IDS.includes(id) && moved[id] !== served[id]),
		[],
		"the parts without a run must stay unchanged across both servings",
	);
});

// --- T12c: the hook failure log, in the same hook part detail --------------

// Window width the harness route reports — a constant measuring whether the screen reads "last N days" from the response.
const HOOK_FAIL_WINDOW_DAYS = 30;

// Values of the one in-window failure — none of them can be made up by the screen (a placeholder implementation turns red).
const FAIL_WINDOW_TS = "2026-08-24T11:22:33.000Z";
const FAIL_HOOK_NAME = "track-outcome.sh";
const FAIL_TABLE = "core.outcomes";

// Out-of-window last record — a date older than the 30-day window. A fact that must remain even when the window is empty,
// and a value that can never be derived from the in-window list (the list is empty).
const FAIL_STALE_TS = "2026-05-02T07:08:09.000Z";

function getHookFailureEntry(): HookFailureEntry {
	return {
		id: 1,
		failure_ts: FAIL_WINDOW_TS,
		hook_name: FAIL_HOOK_NAME,
		target_table: FAIL_TABLE,
		error_kind: "connection_refused",
		payload_ref: null,
		retry_attempted: true,
	};
}

function getFailuresFixture(
	overrides: Partial<HealthFixture["hookFailures"]> = {},
): HealthFixture {
	return getHealthFixture({
		hookFailures: { ...getEmptyHookFailures(), ...overrides },
	});
}

// Machine-readable value the last-record line carries — the display sentence shifts with tz/relative time, but this value doesn't.
// null if absent: 'no line' and 'no value' go by different names.
async function getLastFailureStamp(): Promise<string | null> {
	return await page.evaluate((id) => {
		const el = document.querySelector(`[data-health-detail="${id}"] [data-hook-fail-last]`);
		return el ? el.getAttribute("datetime") : null;
	}, HOOK_ROW_ID);
}

test("AC-T12 the hook part detail lists the failures the window actually returned", async () => {
	await openMapWithHealth(
		getFailuresFixture({
			count_24h: 1,
			failures: [getHookFailureEntry()],
			last_failure_ts: FAIL_WINDOW_TS,
		}),
	);

	const text = await openHookHealth(FAIL_HOOK_NAME);
	assert.ok(text.includes(FAIL_HOOK_NAME), `the detail must name the failing hook, but it read: ${text}`);
	assert.ok(text.includes(FAIL_TABLE), `the detail must name the table the write targeted, but it read: ${text}`);
	assert.ok(
		text.includes(String(HOOK_FAIL_WINDOW_DAYS)),
		`the detail must state the window it counted over, but it read: ${text}`,
	);

	// The row's time must come from the response value — measured by the machine value, not the display sentence.
	const rowStamps = await page.evaluate((id) => {
		return [...document.querySelectorAll(`[data-health-detail="${id}"] [data-hook-fail-row] time`)].map(
			(el) => el.getAttribute("datetime") || "",
		);
	}, HOOK_ROW_ID);
	assert.deepEqual(rowStamps, [FAIL_WINDOW_TS], "each rendered row must carry the failure instant the response served");
});

// Where AC-T12's screen share lives — an empty window must not read as 'there has never been a failure'.
// An implementation deriving the last record from the list turns red here: the list is empty, so there is no value to derive.
test("AC-B2-5b an empty window still names when the last failure was", async () => {
	await openMapWithHealth(getFailuresFixture({ failures: [], last_failure_ts: FAIL_STALE_TS }));

	const text = await openHookHealth("Last failure");
	assert.equal(
		await getLastFailureStamp(),
		FAIL_STALE_TS,
		`the detail must carry the whole-table last failure even with an empty window, but it read: ${text}`,
	);
	assert.equal(
		await page.evaluate(
			(id) => document.querySelectorAll(`[data-health-detail="${id}"] [data-hook-fail-row]`).length,
			HOOK_ROW_ID,
		),
		0,
		"fixture precondition: the window returned no rows, so the detail must render none",
	);

	// Measures AC-T12's "fail if either is missing" from the other direction — the last record alone doesn't show on screen
	// how long a window it looked at before calling it empty. An implementation hiding the count line on an empty window turns red
	// here (0 is a fact too, and that 0 is the sentence paired with the last record).
	assert.ok(
		text.includes(`0 failures in the last ${HOOK_FAIL_WINDOW_DAYS} days`),
		`an empty window must state the count and the window alongside the last failure, but it read: ${text}`,
	);

	// Falsifying direction — if the table is really empty, the last-record line itself must not exist.
	// If this line were a constant, it would show up here too and turn red.
	await openMapWithHealth(getFailuresFixture({ last_failure_ts: null }));
	await openHookHealth("never");
	assert.equal(
		await getLastFailureStamp(),
		null,
		"a table that never held a failure must render no last-failure instant",
	);
});

// ── Follow-up 4a(i): when and how many times the vendor bundle is fetched ──────────────────────────────
// The 5 MB vendor IIFE used to be a <script src> in index.html — even routes without a single diagram
// fetched those bytes synchronously with the parser halted. Now mermaid-elk-loader.js
// pulls it in only once, right before the first render. That difference survives only in "when and how many times it was
// fetched", not in "what was drawn", so both directions are measured together — 0 on a diagram-free route · 1 on the map.
// Either alone can't distinguish the placement: measuring only 0 lets a never-fetch regression pass (every diagram
// falls back to dagre), and measuring only 1 lets the old placement, where every route fetched it, pass as well.

/** The single file the sidecar names — the same path as VENDOR_SRC in mermaid-elk-loader.js. */
const VENDOR_BUNDLE_PATH = "assets/vendor/mermaid-layout-elk-0.2.3.min.js";

/**
 * Open one route in a fresh context and collect the vendor bundle requests in between.
 *
 * The listener attaches before goto — the old <script src> was a parser-created synchronous script, so
 * it finished before the load event. Attaching after goto would miss exactly that placement's request, turning 0
 * into "saw it late" rather than "deferred".
 *
 * A fresh context is opened because of caching — if the 5 MB fetched by an earlier case came from the memory cache,
 * no request event would fire and "1" would read as 0.
 */
async function collectVendorRequests(
	hash: string,
	settle: (probe: Page) => Promise<void>,
): Promise<string[]> {
	const probe = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	const requests: string[] = [];
	probe.on("request", (request) => {
		// Match the path exactly — a substring would also count requests whose name drifted, like `…min.js.absent`,
		// so a regression fetching an undeployed path would pass as "1".
		if (new URL(request.url()).pathname === `/${VENDOR_BUNDLE_PATH}`) requests.push(request.url());
	});
	try {
		await openPage(probe, `${serverUrl}/#${hash}`);
		const runtimeReady = await probe
			.waitForFunction(
				() => {
					const w = window as never as { mermaid?: unknown; React?: unknown };
					return Boolean(w.mermaid && w.React);
				},
				null,
				{ timeout: 30_000 },
			)
			.then(
				() => true,
				() => false,
			);
		assert.equal(
			runtimeReady,
			true,
			`#${hash}: page-level network prerequisite unmet — React/mermaid CDN runtime did not load`,
		);

		// The loader must be present on every route. If it isn't, 0 doesn't mean "deferred the fetch" but
		// "nothing there to fetch it", and that value can't prove the placement.
		assert.equal(
			await probe.evaluate(
				() => typeof (window as never as { ensureElkLayout?: unknown }).ensureElkLayout,
			),
			"function",
			`#${hash}: public/mermaid-elk-loader.js did not run — window.ensureElkLayout is absent, so the request count says nothing about deferral`,
		);

		await settle(probe);
		return requests;
	} finally {
		await probe.close();
	}
}

test("a diagram-free route pulls no vendor bundle (follow-up 4a(i))", async () => {
	// If the name drifts, 0 becomes evidence of not recognizing it rather than of deferring.
	assert.ok(
		existsSync(resolve(PUBLIC_ROOT, VENDOR_BUNDLE_PATH)),
		`${VENDOR_BUNDLE_PATH} is not under public/ — the counter would read 0 for a bundle that ships under another name`,
	);

	const requests = await collectVendorRequests("dashboard", async (probe) => {
		// Whether the screen really came up — before that, it would measure a moment when nothing had been requested yet.
		await probe.waitForSelector('[data-screen-label="Dashboard"]', { timeout: 30_000 });
		// That this route has no diagram is the premise of the requirement — if one appears, 0 becomes a wrong expectation.
		assert.equal(
			await probe.evaluate(
				() =>
					document.querySelectorAll("pre.mermaid, [data-diagram-type], svg[id^='mermaid']")
						.length,
			),
			0,
			"#dashboard rendered a diagram — the route is no longer diagram-free, so expecting zero vendor requests is the wrong bar",
		);
	});

	assert.deepEqual(
		requests,
		[],
		`#dashboard pulled the vendor bundle ${requests.length} time(s) (${JSON.stringify(requests)}) — a route that draws nothing must not pay the 5 MB, which is exactly what the eager <script src> in index.html did`,
	);
});

test("opening the map pulls the vendor bundle exactly once (follow-up 4a(i))", async () => {
	// Restore the fixtures the earlier case swapped — the map reads live · queue · health all together.
	liveFixture = getLiveFixture();
	queueFixture = getQueueFixture();
	healthFixture = getHealthFixture();

	const requests = await collectVendorRequests("architecture", async (probe) => {
		const probeSelectors = await probe.evaluate(
			() => (window as never as { ARCH_SELECTORS?: { canvas: string } }).ARCH_SELECTORS,
		);
		assert.ok(
			probeSelectors && probeSelectors.canvas,
			"screen must expose window.ARCH_SELECTORS (canvas SoT)",
		);
		await probe.waitForSelector(`${probeSelectors.canvas} svg`, { timeout: 30_000 });
	});

	assert.equal(
		requests.length,
		1,
		`the map pulled the vendor bundle ${requests.length} time(s) (${JSON.stringify(requests)}) — 0 means the layout registered without the bundle and every diagram quietly lay on dagre, 2+ means the single-promise memo in mermaid-elk-loader.js stopped holding`,
	);
});
