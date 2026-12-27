// E2E chromium STRUCTURE harness for the system map (screens/architecture.jsx).
// Runner: npx tsx --test test/architecture.render-structure.e2e.test.ts
//
// Asserts DOM-structure facts only — the aria-describedby target's exposed
// description length, rendered SVG count + tab-control absence, and the live fault
// ring's two-sided behaviour. No size/scale/width assertion lives here: the
// rendered-pixel legibility proxy was retired.
//
// TWO render contexts, one per live fixture (healthy · fault). The ring is a function
// of the server verdict, so a single shared context can only ever measure one side of
// it. Each context owns its app, browser and page, so neither can contaminate the
// other and either runs alone.
//
// App: stripped Fastify (fastify-static + two hand-registered routes) on an
// ephemeral port. registerArchitectureRoutes is NOT called — it stands up the real
// /live handler (Prisma + home-directory reads), which would redden this
// harness on daemon/settings state and would collide with the fixture route.
// Browser: Playwright chromium headless, NO mocking.
//
// Page-level prerequisite: an installed chromium. React + mermaid are repository
// copies, so the run needs no network. An unmet prerequisite fails RED (asserted in
// before) — no skip guard absorbs it.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import { getArchitecture } from "../src/server/architecture/parser.js";
import {
	CANONICAL_MAP,
	DAEMON_NODE_BINDINGS,
	DIAGRAMS,
	PART_NODE_BINDINGS,
} from "../src/server/architecture/diagrams-source.js";
import type { ArchitectureLiveResponse } from "../src/server/types/architecture.js";
import type { HealthDaemonsResponse } from "../src/server/types/health-detail.js";
import { buildScreenSandbox } from "./client-sandbox.js";
import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");
const UI_SRC = fileURLToPath(new URL("../public/src/ui.jsx", import.meta.url));

// The canonical map id the screen picks — paired with the same constant in screens/architecture.jsx.
const CANONICAL_DIAGRAM_ID = "v2-overview-entry";

// Tone classes that turn rings on — the screen doesn't export them as a shared constant, so the harness owns the list.
// Limitation: a harness literal with no SoT coupling can't catch a renamed ring. So the two assertions below
// also check a prefix-pattern leg — that leg too depends on keeping the `arch-node-live-` prefix,
// so a restoration that changes even the prefix passes both legs (residual limitation).
const LIVE_TONE_CLASS = {
	ok: "arch-node-live-ok",
	warn: "arch-node-live-warn",
	crit: "arch-node-live-crit",
};

// The value must be a real key of DAEMON_NODE_BINDINGS — if not, node_ids is empty and the premise collapses.
const BOUND_DAEMON = "autoagent";

// Verdict values the fixture carries — both must be real keys of DAEMON_STATUS_TONE in ui.jsx.
// That premise is measured directly in each context's before by loading the same table as the screen (getDaemonStatusTone).
// A non-key value drops the tone to info and turns the ring off, quietly turning the fault fixture into a no-data fixture.
const HEALTHY_VERDICT = "ok";
const FAULT_VERDICT = "stale";

function getLiveFixture(
	verdict: string,
	stalenessMinutes: number,
): ArchitectureLiveResponse {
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
				effective_status: verdict,
				switched_off: false,
				last_run_at: null,
				staleness_minutes: stalenessMinutes,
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
		// Stamps the server table as is — leaving it `{}` would make AC-B2-3c vacuous. That AC first asserts that `pg_db` and
		// `hook_pipeline` are stamped non-empty and then measures that those two nodes have no ring;
		// without the stamp it is indistinguishable from "no ring because there is no binding".
		// The harness stands up only daemon health, so the pg/hook parts end up stamped but with empty verdicts.
		part_bindings: PART_NODE_BINDINGS,
	};
}

// /api/health/daemons fixture — a daemon part's node leaves unverified and takes a verdict ring only once its verdict arrives.
function getDaemonHealthFixture(verdict: string): HealthDaemonsResponse {
	return {
		daemons: [
			{
				daemon_name: BOUND_DAEMON,
				last_run_at: null,
				last_status: null,
				effective_status: verdict,
				switched_off: false,
				expected_next_at: null,
				cost_guard_state: null,
				staleness_minutes: null,
				needs_auth: false,
				needs_auth_remediation: null,
			},
		],
		computed_at: new Date().toISOString(),
		timezone: "UTC",
	};
}

// Whitespace normalization — fold runs of whitespace/newlines into a single space and trim both ends (premise of the AC-11 comparison).
function getNormalized(s: string): string {
	return (s || "").replace(/\s+/g, " ").trim();
}

// Copy of architecture.jsx's unscopedNodeIdAR — turns a schema node id (`${diagramId}.${mermaidId}`) back into a mermaid id.
// The screen doesn't export the function, so the harness duplicates the rule (no coupling).
function getUnscopedNodeId(nodeId: string): string {
	const idx = nodeId.lastIndexOf(".");
	return idx >= 0 ? nodeId.slice(idx + 1) : nodeId;
}

interface ArchSelectors {
	canvas: string;
	tabControl: string;
	desc: string;
}

interface RenderContext {
	app: FastifyInstance;
	browser: Browser;
	page: Page;
	selectors: ArchSelectors;
	expectedDescription: string;
}

// One fixture = one render context.
// Server, browser and page are all built fresh, so the two contexts see neither each other's DOM nor polling state.
async function openRenderContext(
	liveFixture: ArchitectureLiveResponse,
	daemonHealth?: HealthDaemonsResponse,
): Promise<RenderContext> {
	const app = Fastify({ logger: false });
	await app.register(fastifyStatic, {
		root: PUBLIC_ROOT,
		prefix: "/",
		index: ["index.html"],
	});
	// Registers the diagram route by hand — not imitating the private handleDiagrams, but
	// using the same exported entry point that handler uses.
	app.get("/api/architecture/diagrams", async (request: FastifyRequest) => {
		const { doc } = await getArchitecture(request.log);
		return doc.diagrams;
	});
	app.get("/api/architecture/live", async () => liveFixture);
	if (daemonHealth) app.get("/api/health/daemons", async () => daemonHealth);
	await app.ready();
	const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });

	// Calls the same producer directly instead of a route round-trip — identical to the entry point the route above uses.
	const { doc } = await getArchitecture(app.log);
	const canonical =
		doc.diagrams.diagrams.find((d) => d.id === CANONICAL_DIAGRAM_ID) ??
		doc.diagrams.diagrams[0];
	assert.ok(canonical, "diagrams payload must carry the canonical entry");
	const expectedDescription = getNormalized(canonical.description || "");

	const browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	await openPage(page, `${serverUrl}/#architecture`);
	// Page-level premise — the runtime must really load for the assertions below to hold.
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
		"page-level prerequisite unmet — the React/mermaid runtime did not load from its repository copies",
	);

	const selectors = await page.evaluate(
		() => (window as never as { ARCH_SELECTORS: ArchSelectors }).ARCH_SELECTORS,
	);
	assert.ok(
		selectors && selectors.canvas && selectors.tabControl && selectors.desc,
		"screen must expose window.ARCH_SELECTORS (canvas + tabControl + desc SoT)",
	);

	// Wait for render completion — until an svg attaches inside the canvas.
	await page.waitForSelector(`${selectors.canvas} svg`, { timeout: 30_000 });
	// Also wait for the ring effect's preceding effect (label→node id stamping). The ring effect runs after it
	// in the same commit, so once the stamps are visible the ring verdict is also done — fixes only timing
	// without presupposing rings. At the same time this establishes that "0 rings" isn't a side effect of 0 stamps.
	await page.waitForSelector(`${selectors.canvas} svg g.node[data-arch-node-id]`, {
		timeout: 30_000,
	});

	return { app, browser, page, selectors, expectedDescription };
}

async function closeRenderContext(ctx: RenderContext | undefined): Promise<void> {
	await ctx?.browser?.close();
	await ctx?.app?.close();
}

/**
 * Reloads with the diagrams read held open (or answered with `failure`), runs `body`, then restores the rendered map.
 * The real route still answers once released, so the context is back to its fixture state for the next test.
 */
async function withDiagramsHeld(
	ctx: RenderContext,
	body: () => Promise<void>,
	failure?: { status: number; body: string },
): Promise<void> {
	const pattern = "**/api/architecture/diagrams";
	let release: () => void = () => {};
	const gate = new Promise<void>((resolveGate) => {
		release = resolveGate;
	});
	await ctx.page.route(pattern, async (route) => {
		if (failure) return route.fulfill({ status: failure.status, contentType: "application/json", body: failure.body });
		await gate;
		return route.continue();
	});
	try {
		await ctx.page.reload({ waitUntil: "load" });
		await body();
	} finally {
		// held read: let it land on this page before unrouting · failed read: reload onto the real route
		release();
		if (failure) {
			await ctx.page.unroute(pattern);
			await ctx.page.reload({ waitUntil: "load" });
		}
		await ctx.page.waitForSelector(`${ctx.selectors.canvas} svg g.node[data-arch-node-id]`, { timeout: 30_000 });
		if (!failure) await ctx.page.unroute(pattern);
	}
}

// Count of one literal tone class inside the canvas.
function countLiveToneClass(
	page: Page,
	canvas: string,
	cls: string,
): Promise<number> {
	return page.evaluate(
		(args) => document.querySelectorAll(`${args.canvas} svg .${args.cls}`).length,
		{ canvas, cls },
	);
}

// The second leg that catches even renamed rings — a prefix pattern, not a literal list.
// An SVG element's className is an SVGAnimatedString, so read the class attribute directly.
function countLiveClassPattern(page: Page, canvas: string): Promise<number> {
	return page.evaluate((sel) => {
		const els = Array.from(document.querySelectorAll(`${sel} svg *`));
		return els.filter((el) => /arch-node-live-/.test(el.getAttribute("class") || ""))
			.length;
	}, canvas);
}

// All node ids the canvas actually stamped (schema ids as is).
function getStampedNodeIds(page: Page, canvas: string): Promise<string[]> {
	return page.evaluate(
		(sel) =>
			Array.from(
				document.querySelectorAll(`${sel} svg g.node[data-arch-node-id]`),
			).map((el) => el.getAttribute("data-arch-node-id") || ""),
		canvas,
	);
}

// All node ids whose ring actually turned on — measures "which nodes", not only the count.
function getLitNodeIds(page: Page, canvas: string): Promise<string[]> {
	return page.evaluate((sel) => {
		const els = Array.from(document.querySelectorAll(`${sel} svg *`));
		return els
			.filter((el) => /arch-node-live-/.test(el.getAttribute("class") || ""))
			.map((el) => el.getAttribute("data-arch-node-id") || "");
	}, canvas);
}

// Binding ids this canvas actually drew — the exact set whose rings must (or must not) turn on.
// The canvas draws only the one canonical map, so not every binding id appears.
// Computed as an intersection every run rather than a literal constant — if the binding SoT changes, the expected value moves with it.
async function getRenderedBoundIds(
	page: Page,
	canvas: string,
	boundIds: readonly string[],
): Promise<string[]> {
	const bound = new Set(boundIds);
	const stamped = await getStampedNodeIds(page, canvas);
	const rendered = new Set(
		stamped.map(getUnscopedNodeId).filter((id) => bound.has(id)),
	);
	return [...rendered].sort();
}

function getRenderedBoundNodeIds(page: Page, canvas: string): Promise<string[]> {
	return getRenderedBoundIds(page, canvas, DAEMON_NODE_BINDINGS[BOUND_DAEMON] ?? []);
}

// Loads the same tone table as the screen in a vm sandbox and measures verdict→tone directly.
// The only coupling point confirming that the verdict values the fixture carries are real keys of the table.
async function getDaemonStatusTone(verdict: string): Promise<string> {
	const ui = await buildScreenSandbox<{
		window: { UI: { daemonStatusTone: (status: string) => string } };
	}>(UI_SRC);
	return ui.window.UI.daemonStatusTone(verdict);
}

describe("healthy live fixture", () => {
	let ctx: RenderContext;

	before(async () => {
		// Built inside the route handler, a premise violation would turn into a 500 and the test would pass green — built once in before.
		const tone = await getDaemonStatusTone(HEALTHY_VERDICT);
		assert.equal(
			tone,
			"ok",
			`fixture precondition: '${HEALTHY_VERDICT}' must read as the healthy tone in the shared status table`,
		);
		ctx = await openRenderContext(
			getLiveFixture(HEALTHY_VERDICT, 1),
			getDaemonHealthFixture(HEALTHY_VERDICT),
		);
	});

	after(async () => {
		await closeRenderContext(ctx);
	});

	// Measured from the rendered svg's aria-describedby rather than a selector constant — reading only the constant
	// would stay green even if the accessibility wiring broke (confirmed by deleting the attribute and measuring).

	test("AC-11 full description lives on the rendered aria-describedby target", async () => {
		const probe = await ctx.page.evaluate((sel) => {
			const svg = document.querySelector(`${sel.canvas} svg`);
			const describedby = svg ? svg.getAttribute("aria-describedby") : null;
			const target = describedby ? document.getElementById(describedby) : null;
			return {
				describedby,
				idCount: describedby ? document.querySelectorAll(`#${describedby}`).length : 0,
				tagName: target ? target.tagName.toLowerCase() : "",
				// Rendered box count — innerText quietly falls back to textContent on nodes outside the render tree.
				boxCount: target ? target.getClientRects().length : 0,
				exposed: target ? target.innerText : "",
			};
		}, ctx.selectors);

		assert.ok(ctx.expectedDescription.length > 0, "payload description must be non-empty");
		assert.equal(
			`#${probe.describedby}`,
			ctx.selectors.desc,
			`rendered svg aria-describedby="${probe.describedby}" must name the desc SoT ${ctx.selectors.desc}`,
		);
		assert.equal(probe.idCount, 1, `nodes carrying id ${probe.describedby}`);
		assert.ok(
			probe.boxCount > 0,
			`aria-describedby target <${probe.tagName}> has no layout box — innerText falls back to textContent and stops measuring exposed text`,
		);

		const normalized = getNormalized(probe.exposed);
		assert.equal(
			normalized.length,
			ctx.expectedDescription.length,
			`exposed ${normalized.length} chars from <${probe.tagName}> vs payload ${ctx.expectedDescription.length} — exposed="${normalized}"`,
		);
	});

	test("the first read of the map shows a named loading status and no description", async () => {
		await withDiagramsHeld(ctx, async () => {
			const status = ctx.page.getByRole("status").filter({ hasText: "Loading the system map" });
			await status.waitFor({ timeout: 10_000 });

			const probe = await ctx.page.evaluate((desc) => ({
				descCount: document.querySelectorAll(desc).length,
				text: document.body.innerText,
			}), ctx.selectors.desc);
			assert.equal(probe.descCount, 0, "the description target waits for the diagram");
			assert.ok(!probe.text.includes("No description available"), "no placeholder description while loading");
		});
	});

	test("one outage behind every failed read raises one banner with one Retry and no raw status text", async () => {
		// the harness leaves three health stores unrouted (404) — a 404 diagrams read joins that same outage
		await withDiagramsHeld(ctx, async () => {
			await ctx.page.getByRole("alert").first().waitFor({ timeout: 10_000 });
			// the banner is announced first; its Retry reads "Retrying…" (or is not there yet) until the reads still in flight settle
			await ctx.page.getByRole("button", { name: "Retry", exact: true }).first().waitFor({ timeout: 10_000 });
			const probe = await ctx.page.evaluate(() => ({
				retries: [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Retry").length,
				alerts: document.querySelectorAll('[role="alert"]').length,
				text: document.body.innerText,
			}));
			assert.equal(probe.retries, 1, "one Retry per outage");
			assert.equal(probe.alerts, 1, "one announced banner per outage");
			assert.ok(!/HTTP \d{3}/.test(probe.text), `raw status stays behind Details — read: ${probe.text.slice(0, 300)}`);
		}, { status: 404, body: '{"message":"Route not found"}' });
	});

	test("a Retry of a map that never loaded keeps the failure on screen while it reads", async () => {
		await withDiagramsHeld(ctx, async () => {
			const { page } = ctx;
			const failure = page.getByText("Couldn't load the system map");
			await failure.first().waitFor({ timeout: 10_000 });
			await page.route("**/api/architecture/diagrams", () => new Promise(() => {}));
			const nextRead = page.waitForRequest("**/api/architecture/diagrams");

			await page.getByRole("button", { name: "Retry", exact: true }).last().click();
			await nextRead;
			// two frames → the render the press started is painted
			await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

			assert.ok((await failure.count()) > 0, "the failure is still told");
		}, { status: 500, body: '{"error":"diagrams read failed"}' });
	});

	test("Refresh keeps the rendered map on screen until the new answer lands", async () => {
		const { page, selectors } = ctx;
		await page.evaluate((canvas) => {
			const w = window as never as { archSvgGap: boolean; archSvgObserver: MutationObserver };
			w.archSvgGap = false;
			w.archSvgObserver = new MutationObserver(() => {
				if (!document.querySelector(`${canvas} svg`)) w.archSvgGap = true;
			});
			w.archSvgObserver.observe(document.body, { childList: true, subtree: true });
		}, selectors.canvas);

		const landed = page.waitForResponse((r) => r.url().includes("/api/architecture/diagrams"), { timeout: 30_000 });
		await page.click('[aria-label="Refresh system map"]');
		await landed;
		await page.waitForFunction(
			() => document.querySelector('[aria-label="Refresh system map"]')?.getAttribute("aria-busy") !== "true",
			null,
			{ timeout: 30_000 },
		);

		const gap = await page.evaluate(() => {
			const w = window as never as { archSvgGap: boolean; archSvgObserver: MutationObserver };
			w.archSvgObserver.disconnect();
			return w.archSvgGap;
		});
		assert.equal(gap, false, "the map svg must never leave the canvas during a refresh");
	});

	test("AC-18 exactly one rendered diagram SVG", async () => {
		// Counting unit = svgs under the canvas minus control icons — the canvas also holds the icon svgs of the three zoom
		// buttons, so all svgs under [measured: .arch-zoom-controls button > svg] number 4
		// in a normal tree. A second map would be drawn outside the buttons, so this exclusion doesn't
		// weaken the fact that "the map is a single one".
		const svgCount = await ctx.page.evaluate((sel) => {
			const canvas = document.querySelector(sel.canvas);
			if (!canvas) return -1;
			return Array.from(canvas.querySelectorAll("svg")).filter(
				(s) => s.closest("button") === null,
			).length;
		}, ctx.selectors);
		assert.equal(svgCount, 1, `rendered diagram svg count inside ${ctx.selectors.canvas}`);
	});

	test("the caption under the page title is the legend alone, sentence case at 13px or larger", async () => {
		await ctx.page.waitForSelector(".arch-legend li", { timeout: 10_000 });
		// the hint takes the caption line once health settles
		await ctx.page.waitForSelector('.arch-caption p span[aria-hidden="true"]', { timeout: 10_000 });
		// one inline mapper — tsx wraps a named inner function in __name, which the browser lacks
		const legend = await ctx.page.evaluate(() =>
			[...document.querySelectorAll(".arch-legend li, .arch-legend-swatch")].map((el) => ({
				text: (el as HTMLElement).innerText,
				transform: getComputedStyle(el).textTransform,
				px: Number.parseFloat(getComputedStyle(el).fontSize),
			})),
		);
		const captionChildren = await ctx.page.evaluate(() =>
			[...document.querySelectorAll(".arch-caption > *")].map((el) => (el.matches("ul.arch-legend") ? "legend" : (el as HTMLElement).innerText)),
		);
		const probe = { legend };

		assert.deepStrictEqual(captionChildren, ["legend", "Click a box for details"], "the legend, then how to open a box, and nothing else before the first card");
		for (const line of probe.legend) {
			assert.notEqual(line.transform, "uppercase", `"${line.text}" renders uppercase`);
			assert.ok(line.px >= 13, `"${line.text}" renders at ${line.px}px`);
		}
		for (const word of ["Needs attention", "Critical", "Not verified", "Orchestrator", "Safety checks"])
			assert.ok(probe.legend.some((line) => line.text.includes(word)), `legend lacks "${word}" — read: ${JSON.stringify(probe.legend)}`);
		assert.ok(probe.legend.every((line) => !/\b(Ring|border)\b/.test(line.text)), `a legend line names the mark — read: ${JSON.stringify(probe.legend)}`);
	});

	test("each legend swatch holds its mark's line inside its border", async () => {
		await ctx.page.waitForSelector(".arch-legend-swatch", { timeout: 10_000 });
		const swatches = await ctx.page.evaluate(() =>
			[...document.querySelectorAll(".arch-legend-swatch")]
				.filter((el) => (el.textContent || "").trim() !== "")
				.map((el) => {
					const style = getComputedStyle(el);
					return {
						mark: (el.textContent || "").trim(),
						line: Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize),
						inner: el.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom),
					};
				}),
		);

		assert.ok(swatches.length > 0, "no legend swatch carries a mark");
		for (const swatch of swatches)
			assert.ok(swatch.line <= swatch.inner, `"${swatch.mark}" sets a ${swatch.line}px line in a ${swatch.inner}px swatch`);
	});

	// a swatch glyph is a mark, not a machine string → the body sans at 700, never the mono face
	test("each legend swatch draws its mark in the body sans at weight 700", async () => {
		await ctx.page.waitForSelector(".arch-legend-swatch", { timeout: 10_000 });
		const probe = await ctx.page.evaluate(() => ({
			body: getComputedStyle(document.body).fontFamily,
			marks: [...document.querySelectorAll(".arch-legend-swatch")]
				.filter((el) => (el.textContent || "").trim() !== "")
				.map((el) => ({ mark: (el.textContent || "").trim(), face: getComputedStyle(el).fontFamily, weight: getComputedStyle(el).fontWeight })),
		}));

		assert.ok(probe.marks.length > 0, "no legend swatch carries a mark");
		for (const mark of probe.marks) {
			assert.equal(mark.face, probe.body, `"${mark.mark}" swatch face`);
			assert.equal(mark.weight, "700", `"${mark.mark}" swatch weight`);
		}
	});

	test("every text in the System parts card renders at 13px or larger, each row's meta line included", async () => {
		await ctx.page.waitForSelector(".arch-part-health .arch-part-meta", { timeout: 10_000 });
		const texts = await ctx.page.evaluate(() =>
			[...document.querySelectorAll(".arch-part-health *")]
				.filter((el) => [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent || "").trim() !== ""))
				.map((el) => ({
					text: (el as HTMLElement).innerText,
					isMeta: el.classList.contains("arch-part-meta"),
					px: Number.parseFloat(getComputedStyle(el).fontSize),
				})),
		);

		assert.ok(texts.some((line) => line.isMeta), `no row meta line was measured — read: ${JSON.stringify(texts)}`);
		for (const line of texts) assert.ok(line.px >= 13, `"${line.text}" renders at ${line.px}px`);
	});

	// one ink step separates the boxes from the frames and lines around them — no box label, User input included, reads disabled
	test("box labels draw in ink while zone titles and edge labels draw in the dim text colour", async () => {
		// one inline body — tsx wraps a named inner function in __name, which the browser lacks
		const read = await ctx.page.evaluate((canvas) => {
			const root = getComputedStyle(document.documentElement);
			const [ink, dim] = ["--ink", "--dim"].map((name) => `rgb(${root.getPropertyValue(name).trim().split(/\s+/).join(", ")})`);
			// leaf text paint per kind — an svg text reads its fill, an html label its colour
			const [node, zone, edge] = ["g.node", "g.cluster > .cluster-label", "g.edgeLabel"].map((scope) => [
				...new Set(
					[...document.querySelectorAll(`${canvas} svg ${scope} :is(text, tspan, span, p, div)`)]
						.filter((el) => (el.textContent ?? "").trim() !== "" && el.children.length === 0)
						.map((el) => (el instanceof SVGElement ? getComputedStyle(el).fill : getComputedStyle(el).color)),
				),
			]);
			return { ink, dim, node, zone, edge };
		}, ctx.selectors.canvas);
		assert.deepEqual(
			{ node: read.node, zone: read.zone, edge: read.edge },
			{ node: [read.ink], zone: [read.dim], edge: [read.dim] },
		);
	});

	// owner decision, spec 44084 §12.2a — Reset is a fit-to-view mark, not the target Task results uses
	test("the Reset control draws the Lucide maximize glyph from the loaded catalogue", async () => {
		const drawn = await ctx.page.evaluate(() => {
			const icons = (window as never as { lucide: { icons: Record<string, [string, object, [string, Record<string, string>][]]> } }).lucide.icons;
			const svg = document.querySelector('button[aria-label="Reset diagram view"] svg');
			return {
				rendered: [...(svg?.children ?? [])].map((el) => `${el.tagName}:${el.getAttribute("d") ?? ""}`),
				catalogue: (icons.Maximize?.[2] ?? []).map(([tag, attrs]) => `${tag}:${attrs.d ?? ""}`),
			};
		});
		assert.ok(drawn.catalogue.length > 0, "the loaded catalogue holds Maximize");
		assert.deepEqual(drawn.rendered, drawn.catalogue);
	});

	test("the Reset control shows its name and only a title repeating its one box is hidden", async () => {
		const reset = ctx.page.getByRole("button", { name: "Reset diagram view" });
		assert.match(await reset.innerText(), /\bReset\b/);

		const titles = await ctx.page.evaluate((canvas) =>
			[...document.querySelectorAll(`${canvas} svg g.cluster`)].map((el) => {
				const label = el.querySelector(":scope > .cluster-label");
				return { id: el.id, shown: label ? label.getBoundingClientRect().width > 0 : false };
			}),
		ctx.selectors.canvas);
		// exactly the seven zones — the column frames the map is laid out with are gone
		assert.equal(titles.length, 7, `drawn zones — read: ${JSON.stringify(titles)}`);
		const hidden = titles.filter((t) => !t.shown).map((t) => t.id.replace(/^.*-/, ""));
		// no drawn zone has a lone member whose label opens with the zone title, so every title shows
		assert.deepEqual(hidden.sort(), [], `hidden group titles — read: ${JSON.stringify(titles)}`);
	});

	test("the node drawer is named by the node, reads its kind from its layer and hides an unrecorded path", async () => {
		const { doc } = await getArchitecture(ctx.app.log);
		const diagram = doc.diagrams.diagrams.find((d) => d.id === CANONICAL_DIAGRAM_ID) ?? doc.diagrams.diagrams[0];
		const rendered = new Set(await getStampedNodeIds(ctx.page, ctx.selectors.canvas));
		const target = diagram.layers
			.flatMap((layer) => (layer.nodes ?? []).map((node) => ({ node, layer })))
			.find(({ node }) => !node.path && rendered.has(node.id) && diagram.flows.some((f) => f.from === node.id || f.to === node.id));
		assert.ok(target, "fixture precondition: a rendered node with connections and no recorded path");

		await ctx.page.locator(`${ctx.selectors.canvas} svg g.node[data-arch-node-id="${target.node.id}"]`).click();
		const dialog = ctx.page.getByRole("dialog");
		await dialog.waitFor({ timeout: 10_000 });
		try {
			const probe = await dialog.evaluate((el) => ({
				text: (el as HTMLElement).innerText,
				sub: el.querySelector(".detail-sub")?.textContent ?? "",
				brokenWords: [...el.querySelectorAll(".break-all")].length,
			}));
			assert.equal(await dialog.getAttribute("aria-labelledby").then((id) => ctx.page.locator(`#${id}`).innerText()), target.node.label);
			// the drawn zone title is one word → the drawer carries the canonical source's full zone wording
			const zoneId = target.layer.id.slice(target.layer.id.lastIndexOf(".") + 1);
			const sourceZoneTitle = (DIAGRAMS.find((d) => d.slug === CANONICAL_MAP.slug)?.mermaid_source ?? "").match(
				new RegExp(`subgraph\\s+${zoneId}\\["([^"]*)"\\]`),
			)?.[1];
			assert.ok(sourceZoneTitle, `fixture precondition: source zone title for ${zoneId}`);
			assert.equal(probe.sub, sourceZoneTitle);
			assert.ok(!/Not recorded|File path/i.test(probe.text), `an unrecorded path renders as a field — read: ${probe.text.slice(0, 300)}`);
			assert.ok(!/\[[a-z]+_[a-z_]+\]/.test(probe.text), `a raw bracketed edge type renders — read: ${probe.text.slice(0, 300)}`);
			assert.equal(probe.brokenWords, 0, "drawer text breaks words mid-word");
		} finally {
			await ctx.page.keyboard.press("Escape");
			await dialog.waitFor({ state: "detached", timeout: 10_000 });
		}
	});

	test("Tab reads the sources column top to bottom, then the spine top to bottom", async () => {
		// document order of tabindex=0 stops IS the Tab sequence; inline mappers only (tsx __name)
		const { stops, zones } = await ctx.page.evaluate(
			(canvas) => ({
				stops: [...document.querySelectorAll(`${canvas} svg g.node[tabindex="0"]`)].map((el) => {
					const r = el.getBoundingClientRect();
					return { id: el.getAttribute("data-arch-node-id"), cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
				}),
				zones: [...document.querySelectorAll(`${canvas} svg g.cluster`)].map((el) => ({
					id: el.id.slice(el.id.lastIndexOf("-") + 1),
					box: el.getBoundingClientRect().toJSON() as { left: number; right: number; top: number; bottom: number },
				})),
			}),
			ctx.selectors.canvas,
		);
		// zones in reading order — the sources column (Inputs above Daemons), then the pipeline spine
		const readingOrder = ["entry", "daemon", "orch", "agents", "hooks", "data", "export"];
		assert.deepEqual(zones.map((z) => z.id).sort(), [...readingOrder].sort(), "the seven zones are drawn");
		assert.ok(stops.length > readingOrder.length, `focusable node count ${stops.length}`);

		const order = stops.map((s) => s.id).join(", ");
		const getRank = (s: (typeof stops)[number]) =>
			readingOrder.findIndex((id) => {
				const b = zones.find((z) => z.id === id)?.box;
				return Boolean(b && s.cx > b.left && s.cx < b.right && s.cy > b.top && s.cy < b.bottom);
			});
		const ranks = stops.map(getRank);
		assert.ok(ranks.every((rank) => rank >= 0), `a stop sits in no zone: ${order}`);
		for (let i = 1; i < stops.length; i++) {
			const sameZone = ranks[i] === ranks[i - 1];
			assert.ok(
				sameZone ? stops[i].cy > stops[i - 1].cy : ranks[i] > ranks[i - 1],
				`Tab steps against the reading order from ${stops[i - 1].id} to ${stops[i].id}: ${order}`,
			);
		}
	});

	test("AC-18 no tab controls in the DOM", async () => {
		const tabCount = await ctx.page.evaluate(
			(sel) => document.querySelectorAll(sel.tabControl).length,
			ctx.selectors,
		);
		assert.equal(tabCount, 0, `tab control count for ${ctx.selectors.tabControl}`);
	});

	/**
	 * AC-B2-3a — a normal verdict also turns the ring on.
	 * The ring's evidence source is daemon verdicts ∪ part verdicts, so 'normal doesn't turn it on' is not the contract.
	 * The harness stands up only daemon health, so the only part verdicts arriving are daemon parts.
	 * What turns on here is only the daemon source — the expected set closes exactly at daemon bindings ∩ stamped ids.
	 */
	test("AC-B2-3a healthy verdict lights the ok ring on exactly the bound rendered nodes", async () => {
		const expectedIds = await getRenderedBoundNodeIds(ctx.page, ctx.selectors.canvas);
		assert.ok(
			expectedIds.length > 0,
			`fixture precondition: none of ${BOUND_DAEMON}'s bound ids (${(DAEMON_NODE_BINDINGS[BOUND_DAEMON] ?? []).join(", ")}) is rendered in ${CANONICAL_DIAGRAM_ID} — the assertion below would be vacuous`,
		);

		const okCount = await countLiveToneClass(
			ctx.page,
			ctx.selectors.canvas,
			LIVE_TONE_CLASS.ok,
		);
		assert.equal(
			okCount,
			expectedIds.length,
			`${LIVE_TONE_CLASS.ok} count vs bound rendered nodes ${expectedIds.join(", ")}`,
		);

		// Ring rule (39731 S2) — ok carries the verdict class but draws no border. Measuring only class counts
		// folds 'a verdict arrived' and 'a border stood' into one value, so a map with all nine nodes outlined would be green.
		// Assert the ring rectangles exist first — otherwise the reads below are a vacuous green over an empty list.
		const okRingDisplays = await ctx.page.evaluate(
			(sel) =>
				Array.from(
					document.querySelectorAll(
						`${sel} svg .arch-node-live-ok > rect.arch-ring-state`,
					),
				).map((el) => getComputedStyle(el).display),
			ctx.selectors.canvas,
		);
		assert.ok(
			okRingDisplays.length > 0,
			"an ok-toned node must still carry its ring rect, or the reading below measures nothing",
		);
		assert.deepStrictEqual(
			[...new Set(okRingDisplays)],
			["none"],
			`an ok part must read unringed — displays: ${okRingDisplays.join(", ")}`,
		);

		for (const cls of [LIVE_TONE_CLASS.warn, LIVE_TONE_CLASS.crit]) {
			const count = await countLiveToneClass(ctx.page, ctx.selectors.canvas, cls);
			assert.equal(count, 0, `${cls} present under a healthy verdict`);
		}

		// Prefix leg — includes in the total even rings turned on under names outside the three literals.
		const patternCount = await countLiveClassPattern(ctx.page, ctx.selectors.canvas);
		assert.equal(
			patternCount,
			expectedIds.length,
			`arch-node-live-* pattern count vs bound rendered nodes ${expectedIds.join(", ")}`,
		);

		const litIds = await getLitNodeIds(ctx.page, ctx.selectors.canvas);
		assert.deepStrictEqual(
			[...new Set(litIds.map(getUnscopedNodeId))].sort(),
			expectedIds,
			"the lit nodes must be the daemon's bound nodes, not merely as many as them",
		);
	});

	/**
	 * AC-B2-3c — if a stamped part binding has no verdict, that node doesn't turn on.
	 * Why the stamp premise is established first — without the stamp it is indistinguishable from "didn't turn on because there is no binding".
	 * So (1) the table the fixture carries stamps the two parts non-empty.
	 * (2) First measure that those ids were actually drawn, and only then measure the ring's absence.
	 * The harness doesn't stand up the pg/hook health routes, so the stamped-but-verdictless state holds.
	 */
	const UNVERDICTED_PARTS = ["pg", "hook-chain"] as const;

	test("AC-B2-3c a stamped part binding with no verdict leaves its nodes unlit", async () => {
		const stampedIds = UNVERDICTED_PARTS.flatMap((part) => {
			const ids = PART_NODE_BINDINGS[part] ?? [];
			assert.ok(
				ids.length > 0,
				`fixture precondition: the stamped part table must bind '${part}' to a non-empty node list — an empty list makes the unlit assertion vacuous`,
			);
			return [...ids];
		});

		const renderedIds = await getRenderedBoundIds(
			ctx.page,
			ctx.selectors.canvas,
			stampedIds,
		);
		assert.deepStrictEqual(
			renderedIds,
			[...new Set(stampedIds)].sort(),
			`fixture precondition: every stamped node (${stampedIds.join(", ")}) must be drawn in ${CANONICAL_DIAGRAM_ID} — an undrawn node is unlit for the wrong reason`,
		);

		const litIds = new Set(
			(await getLitNodeIds(ctx.page, ctx.selectors.canvas)).map(getUnscopedNodeId),
		);
		const litStamped = renderedIds.filter((id) => litIds.has(id));
		assert.deepStrictEqual(
			litStamped,
			[],
			"a part with a stamped binding but no arrived verdict must stay unlit — an unresolved response is not a healthy one",
		);
	});

	/** a node's own drawn shape, mirroring the screen's selector — never a planted ring or badge pill */
	const NODE_SHAPE = ":is(rect, path, polygon, circle, ellipse):not(.arch-ring):not(.arch-ring-glyph-pill)";

	test("hovering a node brightens only its shape — the health ring, declared border colour and layout stay put", async (t) => {
		const plain = `${ctx.selectors.canvas} svg g.node:not(.focal):not(.security):not(.external)`;
		const read = () =>
			ctx.page.evaluate(({ node: nodeSel, shape: shapeSel }) => {
				const node = document.querySelector(nodeSel);
				const shape = node?.querySelector(`:scope > ${shapeSel}`);
				const ring = node?.querySelector(":scope > rect.arch-ring-state");
				const box = node?.getBoundingClientRect();
				return {
					filter: shape ? getComputedStyle(shape).filter : "",
					stroke: shape ? getComputedStyle(shape).stroke : "",
					ring: ring ? `${getComputedStyle(ring).display} ${getComputedStyle(ring).stroke} ${getComputedStyle(ring).filter}` : "",
					box: box ? `${box.x},${box.y},${box.width},${box.height}` : "",
				};
			}, { node: plain, shape: NODE_SHAPE });

		// reduced motion drops the 120ms fade, so a reading is the settled highlight rather than a mid-transition frame
		await ctx.page.emulateMedia({ reducedMotion: "reduce" });
		try {
			await ctx.page.mouse.move(0, 0);
			const rest = await read();
			await ctx.page.hover(plain);
			const hovered = await read();
			t.diagnostic(`rest ${JSON.stringify(rest)} · hover ${JSON.stringify(hovered)}`);

			assert.equal(rest.filter, "none", "a resting node carries no highlight");
			assert.notEqual(hovered.filter, "none", "hover must lift the node's shape");
			assert.deepEqual(
				{ stroke: hovered.stroke, ring: hovered.ring, box: hovered.box },
				{ stroke: rest.stroke, ring: rest.ring, box: rest.box },
				"hover keeps the declared border colour (the filter only brightens it, hue kept), the health ring and the node's box",
			);
		} finally {
			await ctx.page.mouse.move(0, 0);
			await ctx.page.emulateMedia({ reducedMotion: "no-preference" });
		}
	});

	test("keyboard-focusing a node brightens its shape while unfocused nodes stay at rest", async () => {
		await ctx.page.emulateMedia({ reducedMotion: "reduce" });
		try {
			await ctx.page.mouse.move(0, 0);
			let focused = { filter: "", rest: "" };
			for (let step = 0; step < 60 && !focused.filter; step += 1) {
				await ctx.page.keyboard.press("Tab");
				focused = await ctx.page.evaluate(({ canvas, shape: shapeSel }) => {
					const node = document.activeElement?.closest(`${canvas} svg g.node`);
					const shape = node?.matches(":focus-visible") ? node.querySelector(`:scope > ${shapeSel}`) : null;
					const other = [...document.querySelectorAll(`${canvas} svg g.node`)]
						.find((candidate) => candidate !== node)
						?.querySelector(`:scope > ${shapeSel}`);
					return { filter: shape ? getComputedStyle(shape).filter : "", rest: other ? getComputedStyle(other).filter : "" };
				}, { canvas: ctx.selectors.canvas, shape: NODE_SHAPE });
			}

			assert.ok(focused.filter, "fixture precondition: Tab must reach a map node within 60 presses");
			assert.equal(focused.rest, "none", "an unfocused node carries no highlight");
			assert.notEqual(focused.filter, "none", "keyboard focus must lift the focused node's shape");
		} finally {
			await ctx.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
			await ctx.page.emulateMedia({ reducedMotion: "no-preference" });
		}
	});

	test("the orchestrator border differs from the focus ring and holds 3:1 against its node and zone fills", async (t) => {
		// one inline body — tsx wraps a named inner function in __name, which the browser lacks
		const probe = await ctx.page.evaluate(({ canvas, shape: shapeSel }) => {
			const node = document.querySelector(`${canvas} svg g.node.focal`);
			const shape = node?.querySelector(`:scope > ${shapeSel}`);
			const cluster = node?.closest("g.root")?.querySelector("g.cluster[id*='orch'] > rect");
			const ring = document.createElement("div");
			ring.style.color = "rgb(var(--focus-ring))";
			document.body.append(ring);
			const focusRing = getComputedStyle(ring).color;
			ring.remove();
			return {
				focal: { stroke: shape ? getComputedStyle(shape).stroke : "", fill: shape ? getComputedStyle(shape).fill : "" },
				clusterFill: cluster ? getComputedStyle(cluster).fill : "",
				focusRing,
			};
		}, { canvas: ctx.selectors.canvas, shape: NODE_SHAPE });
		const getLuminance = (rgb: string) => {
			const [r, g, b] = (rgb.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => {
				const c = Number(v) / 255;
				return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		const getContrast = (a: string, b: string) => {
			const [hi, lo] = [getLuminance(a), getLuminance(b)].sort((x, y) => y - x);
			return (hi + 0.05) / (lo + 0.05);
		};
		const surfaces = [probe.focal.fill, probe.clusterFill].filter(Boolean);
		const contrast = Math.min(...surfaces.map((surface) => getContrast(probe.focal.stroke, surface)));
		t.diagnostic(`${JSON.stringify(probe)} · min contrast ${contrast.toFixed(2)}`);

		assert.ok(surfaces.length === 2, `fixture precondition: node fill and zone fill both read — ${JSON.stringify(probe)}`);
		assert.notEqual(probe.focal.stroke, probe.focusRing, "the orchestrator border must not reuse the focus-ring colour");
		assert.ok(contrast >= 3, `orchestrator border contrast ${contrast.toFixed(2)} < 3:1`);
	});
});

describe("fault live fixture", () => {
	let ctx: RenderContext;

	before(async () => {
		const tone = await getDaemonStatusTone(FAULT_VERDICT);
		assert.equal(
			tone,
			"crit",
			`fixture precondition: '${FAULT_VERDICT}' must read as a fault tone in the shared status table`,
		);
		ctx = await openRenderContext(getLiveFixture(FAULT_VERDICT, 999), getDaemonHealthFixture(FAULT_VERDICT));
	});

	after(async () => {
		await closeRenderContext(ctx);
	});

	/**
	 * AC-T6 — both sides of the ring.
	 * Measures that both legs are 0 in the normal fixture, and in the fault fixture the same two legs equal the number of nodes that should light.
	 *
	 * Why measure the fault side: the only surface to visually confirm that map and status board unified the server verdict
	 * is the canvas ring. With no ring at all, that unification would remain an unverifiable claim on screen.
	 *
	 * Why the fixture must carry effective_status: it is the verdict's reference field
	 * (types/architecture.ts — status is a transitional copy). A non-key value drops the tone to info, so
	 * before first measures whether the verdict values are real keys of the tone table, and the expected count is computed every time
	 * as binding SoT ∩ actually stamped ids rather than a literal — if bindings break or rings vanish, it turns red.
	 *
	 * The class turning on must be crit alone — measuring only the three-class total would let a crit↔warn swap
	 * cancel out within the total and pass green, so it is measured per class.
	 */
	test("AC-T6 fault verdict lights the ring on exactly the bound rendered nodes", async () => {
		const expectedIds = await getRenderedBoundNodeIds(ctx.page, ctx.selectors.canvas);
		assert.ok(
			expectedIds.length > 0,
			`fixture precondition: none of ${BOUND_DAEMON}'s bound ids (${(DAEMON_NODE_BINDINGS[BOUND_DAEMON] ?? []).join(", ")}) is rendered in ${CANONICAL_DIAGRAM_ID} — the assertion below would be vacuous`,
		);

		const critCount = await countLiveToneClass(
			ctx.page,
			ctx.selectors.canvas,
			LIVE_TONE_CLASS.crit,
		);
		assert.equal(
			critCount,
			expectedIds.length,
			`${LIVE_TONE_CLASS.crit} count vs bound rendered nodes ${expectedIds.join(", ")}`,
		);

		const okCount = await countLiveToneClass(
			ctx.page,
			ctx.selectors.canvas,
			LIVE_TONE_CLASS.ok,
		);
		assert.equal(okCount, 0, `${LIVE_TONE_CLASS.ok} present under a crit verdict`);

		const warnCount = await countLiveToneClass(
			ctx.page,
			ctx.selectors.canvas,
			LIVE_TONE_CLASS.warn,
		);
		assert.equal(warnCount, 0, `${LIVE_TONE_CLASS.warn} present under a crit verdict`);

		const patternCount = await countLiveClassPattern(ctx.page, ctx.selectors.canvas);
		assert.equal(
			patternCount,
			expectedIds.length,
			`arch-node-live-* pattern count vs bound rendered nodes ${expectedIds.join(", ")}`,
		);

		// The leg separating the case where the count matches but the wrong nodes lit.
		const litIds = await getLitNodeIds(ctx.page, ctx.selectors.canvas);
		assert.deepStrictEqual(
			[...new Set(litIds.map(getUnscopedNodeId))].sort(),
			expectedIds,
			"the lit nodes must be the daemon's bound nodes, not merely as many as them",
		);
	});
	// the head Status is the row status atom at head size → same glyph gap, glyph centred on the words
	test("the System parts head Status spaces and centres its glyph as the row status atom does", async () => {
		await ctx.page.waitForSelector('.arch-part-health .card-head [data-role="head-status"] svg', { timeout: 30_000 });
		const [head, row] = await ctx.page.evaluate(() =>
			['.arch-part-health .card-head [data-role="head-status"]', '.arch-part-row [data-role="head-status"]'].map((selector) => {
				const style = getComputedStyle(document.querySelector(selector) as Element);
				return { display: style.display, alignItems: style.alignItems, gap: style.columnGap };
			}),
		);
		assert.deepStrictEqual(head, row);
		// both sit in flex lines, so an inline-flex atom computes as flex — the centring is the fact read here
		assert.equal(row.alignItems, "center", "the row atom centres its glyph on the words");
	});

	const badgeScenarios = [
		{
			// both daemon parts faulted, wiki-curator also lit on daemon-cycle's node → that node's badge carries its widest text, the count
			// wiki-curator keeps its own node → the zone holds two health nodes as on the served table, so badges stay on nodes
			name: "a counted fault badge",
			sizes: [{ width: 1440, height: 900 }, { width: 1024, height: 768 }],
			build: () => {
				const health = getDaemonHealthFixture(FAULT_VERDICT);
				health.daemons.push({ ...health.daemons[0], daemon_name: "wiki" });
				const live = getLiveFixture(FAULT_VERDICT, 999);
				live.part_bindings = {
					...PART_NODE_BINDINGS,
					"glass-atrium-wiki-curator": [...PART_NODE_BINDINGS["glass-atrium-wiki-curator"], ...PART_NODE_BINDINGS["daemon-cycle"]],
				};
				return { health, live };
			},
			drawnOwner: "g.node",
			drawnText: "×2",
			drawnCount: 1,
		},
		{
			// PostgreSQL, Hooks and Export via Chromium faulted → each is its zone's one health node, so the badge rides the zone border where incoming edge labels end
			name: "a zone fault badge on Store, Safety and Documents",
			sizes: [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }],
			build: () => {
				const live = getLiveFixture(FAULT_VERDICT, 999);
				const zoneParts = ["pg", "hook-chain", "browser"].flatMap((part) => [...PART_NODE_BINDINGS[part]]);
				live.daemons.push({ ...live.daemons[0], daemon_name: "zone-probe", node_ids: zoneParts });
				return { health: getDaemonHealthFixture(FAULT_VERDICT), live };
			},
			drawnOwner: "g.cluster",
			drawnText: "",
			drawnCount: 3,
		},
	];
	for (const scenario of badgeScenarios)
	for (const { width, height } of scenario.sizes) {
		test(`${scenario.name} sits at most half off its own box's top border, clear of every label, neighbour node and other zone, at ${width}x${height}`, async () => {
			const pattern = "**/api/health/daemons";
			const livePattern = "**/api/architecture/live";
			const { health, live } = scenario.build();
			await ctx.page.route(pattern, (route) => route.fulfill({ json: health }));
			await ctx.page.route(livePattern, (route) => route.fulfill({ json: live }));
			try {
				await ctx.page.setViewportSize({ width, height });
				await ctx.page.reload({ waitUntil: "load" });
				await ctx.page.waitForFunction(
					([sel, owner, text]) =>
						Array.from(document.querySelectorAll(`${sel} svg text.arch-ring-glyph`)).some(
							(glyph) => glyph.parentElement?.matches(owner) && (glyph.textContent || "").includes(text),
						),
					[ctx.selectors.canvas, scenario.drawnOwner, scenario.drawnText],
					{ timeout: 30_000 },
				);
				// badges are read at the default view — before the fit reaches the CTM, a member low in the left column can sit outside the canvas
				await ctx.page.waitForFunction(
					(sel) => {
						const vp = document.querySelector(`${sel} .svg-pan-zoom_viewport`);
						const m = vp instanceof SVGGraphicsElement ? vp.getCTM() : null;
						const fitScale = Number(vp?.getAttribute("data-arch-fit-scale"));
						return Boolean(m && fitScale > 0 && Math.abs(m.a - fitScale) < 1e-3);
					},
					ctx.selectors.canvas,
					{ timeout: 30_000 },
				);
				const glyphs = await ctx.page.evaluate((sel) => {
					// no named inner functions — tsx keepNames wraps them in __name, which the page does not define
					const probe = document.createElement("style");
					probe.textContent = `${sel} svg :is(rect.arch-ring, text.arch-ring-glyph, rect.arch-ring-glyph-pill) { pointer-events: auto !important; }`;
					document.head.appendChild(probe);
					const readings = Array.from(document.querySelectorAll(`${sel} svg text.arch-ring-glyph`))
						.filter((glyph) => getComputedStyle(glyph).display !== "none")
						.map((glyph) => {
							glyph.scrollIntoView({ block: "center", inline: "center" });
							// every box read after this glyph's scroll — .arch-page scrolls, so boxes read earlier sit in another frame
							const shapes = new Map(
								Array.from(document.querySelectorAll(`${sel} svg :is(g.node, g.cluster)`)).map((group) => [
									group,
									(group.querySelector(":scope > :is(rect, path, polygon):not(.arch-ring)") as Element).getBoundingClientRect(),
								]),
							);
							const zones = Array.from(document.querySelectorAll(`${sel} svg g.cluster`)).map((group) => shapes.get(group) as DOMRect);
							// per-line text boxes, not the label's line box — the half-leading under the last line paints nothing
							const labels = Array.from(document.querySelectorAll(`${sel} svg :is(g.node .nodeLabel, g.cluster .cluster-label, g.edgeLabel .edgeLabel)`))
								.flatMap((label) => {
									const rects: DOMRect[] = [];
									const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
									for (let text = walker.nextNode(); text; text = walker.nextNode()) {
										const range = document.createRange();
										range.selectNodeContents(text);
										rects.push(...Array.from(range.getClientRects()));
									}
									return rects;
								})
								.filter((box) => box.width > 0 && box.height > 0);
							const owner = glyph.parentElement as Element;
							const pill = owner.querySelector(":scope > rect.arch-ring-glyph-pill") as Element;
							const g = glyph.getBoundingClientRect();
							const p = pill.getBoundingClientRect();
							const n = shapes.get(owner) as DOMRect;
							// other nodes only — a cluster box contains its members, so it is not a neighbour
							const neighbours = [...shapes].filter(([group]) => group !== owner && group.matches("g.node")).map(([, box]) => box);
							// a zone not holding the owner's centre — the pill crossing into it reads as that zone's badge
							const foreignZones = zones.filter((z) => !(z.left < (n.left + n.right) / 2 && (n.left + n.right) / 2 < z.right && z.top < (n.top + n.bottom) / 2 && (n.top + n.bottom) / 2 < z.bottom));
							// labels by the ink the pill paints over; nodes and zones with a 2px clearance, so a touching pill fails
							const covered = [
								...labels.map((b) => ({ b, gap: 0 })),
								...[...neighbours, ...foreignZones].map((b) => ({ b, gap: 2 })),
							]
								.filter(({ b, gap }) => Math.min(p.right, b.right) - Math.max(p.left, b.left) > -gap && Math.min(p.bottom, b.bottom) - Math.max(p.top, b.top) > -gap)
								.map(({ b }) => `${b.left.toFixed(0)},${b.top.toFixed(0)}-${b.right.toFixed(0)},${b.bottom.toFixed(0)}`);
							const onNode = Math.max(0, Math.min(p.right, n.right) - Math.max(p.left, n.left)) * Math.max(0, Math.min(p.bottom, n.bottom) - Math.max(p.top, n.top));
							// whole glyph box sampled — anything but the badge on top of a sample point occludes the text
							const occluders: string[] = [];
							for (let col = 0; col <= 6; col++)
								for (let row = 0; row <= 2; row++) {
									const x = g.left + 1 + ((g.width - 2) * col) / 6;
									const y = g.top + 1 + ((g.height - 2) * row) / 2;
									const hit = document.elementFromPoint(x, y);
									if (hit !== glyph && hit !== pill) occluders.push(`${hit?.tagName}.${hit?.getAttribute("class") || ""}@${x.toFixed(0)},${y.toFixed(0)}`);
								}
							return {
								id: owner.getAttribute("data-arch-node-id") || owner.id,
								isNode: owner.matches("g.node"),
								text: glyph.textContent || "",
								// across its own node's top border, wholly within the node's sides → at most half the pill off the node, clear of the outgoing edge labels below it
								attached: p.left >= n.left && p.right <= n.right && p.top < n.top && p.bottom > n.top,
								offShare: 1 - onNode / (p.width * p.height),
								covered,
								occluders,
								box:
									`glyph ${g.left.toFixed(0)},${g.top.toFixed(0)}-${g.right.toFixed(0)},${g.bottom.toFixed(0)} ` +
									`pill ${p.left.toFixed(0)},${p.top.toFixed(0)}-${p.right.toFixed(0)},${p.bottom.toFixed(0)} ` +
									`node ${n.left.toFixed(0)},${n.top.toFixed(0)}-${n.right.toFixed(0)},${n.bottom.toFixed(0)}`,
							};
						});
					probe.remove();
					return readings;
				}, ctx.selectors.canvas);
				assert.ok(
					glyphs.filter((glyph) => glyph.isNode === (scenario.drawnOwner === "g.node") && glyph.text.includes(scenario.drawnText)).length >= scenario.drawnCount,
					`no ${scenario.drawnOwner} badge drawn: ${glyphs.map((g) => `${g.id} '${g.text}'`).join(" ")}`,
				);
				// half the pill above the border is the straddle itself; 0.55 leaves room for sub-pixel rounding only
				const loose = glyphs.filter((glyph) => !glyph.attached || glyph.offShare > 0.55);
				assert.deepEqual(loose, [], `badges off their node's top border: ${loose.map((g) => `${g.id} ${(g.offShare * 100).toFixed(0)}% off (${g.box})`).join("; ")}`);
				const covering = glyphs.filter((glyph) => glyph.covered.length > 0);
				assert.deepEqual(covering, [], `badges over a label, another node or another zone: ${covering.map((g) => `${g.id} (${g.box} · covers ${g.covered.join(" ")})`).join("; ")}`);
				const hidden = glyphs.filter((glyph) => glyph.occluders.length > 0);
				assert.deepEqual(hidden, [], `badge text painted over: ${hidden.map((g) => `${g.id} '${g.text}' (${g.box} · ${g.occluders.join(" ")})`).join("; ")}`);
			} finally {
				await ctx.page.unroute(pattern);
				await ctx.page.unroute(livePattern);
				await ctx.page.setViewportSize({ width: 1440, height: 900 });
				await ctx.page.reload({ waitUntil: "load" });
				await ctx.page.waitForSelector(`${ctx.selectors.canvas} svg g.node[data-arch-node-id]`, { timeout: 30_000 });
			}
		});
	}
});
