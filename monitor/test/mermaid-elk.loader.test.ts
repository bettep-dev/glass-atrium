// Vendored ELK layout loader proof.
// Runner: npx tsx --test test/mermaid-elk.loader.test.ts
//
// Three claims, none of which the others cover: a `layout: elk` directive actually
// reaches ELK (proved by a dagre control, since an unregistered layout renders fine
// on the dagre fallback), the console watch that certifies "no fallback warning" is
// itself capable of catching one, and the awaited prep call is what removes that
// warning rather than the page having been quiet all along.
//
// The vendored bundle arrives when window.ensureElkLayout() is first called, and the
// two viewer render paths await that promise before mermaid.render (asserted on their
// source in the vendor-pin harness).
// This file therefore awaits it too — a probe that renders without awaiting is measuring
// a page in a state the viewer never renders in, which is exactly what the control below
// renders on purpose.
//
// The byte and load-order pins sit in mermaid-elk.vendor-pin.unit.test.ts: they need no
// browser, so they run in every leg.
//
// App: stripped Fastify (fastify-static over public/) on an ephemeral port —
// index.html is loaded as shipped, so the registration wiring under test is the
// production one. Page-level prerequisite: an installed chromium. mermaid is a
// repository copy, so the run needs no network; an unmet prerequisite fails RED in
// before.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import {
	assertFallbackWarningVisible,
	assertLayoutsDiffer,
	assertOrthogonalLinks,
	createFallbackWatch,
	findDiagonalSegments,
	findNonOrthogonalPairs,
	getFlatPoints,
	getRenderProbe,
	type FallbackWatch,
	type RenderProbe,
} from "./lib/mermaid-elk-probe.js";
import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");

// 3-node smoke — branches are needed so the placement differences between the two layouts remain in the coordinates.
const SMOKE_GRAPH = ["flowchart TD", "  A[Alpha] --> B[Bravo]", "  A --> C[Charlie]"].join("\n");

// One-line directive format: physically 1 line · JSON-quoted keys
function getSmokeSource(layout: string): string {
	return `%%{init: {"layout": "${layout}"}}%%\n${SMOKE_GRAPH}`;
}

interface PageContext {
	app: FastifyInstance;
	browser: Browser;
	page: Page;
	watch: FallbackWatch;
	/** Readiness is carried only as a fact — the assertion is made by before() after ctx is assigned (see the leak comment below). */
	runtimeReady: boolean;
}

async function openPageContext(): Promise<PageContext> {
	const app = Fastify({ logger: false });
	let browser: Browser | undefined;
	try {
		await app.register(fastifyStatic, {
			root: PUBLIC_ROOT,
			prefix: "/",
			index: ["index.html"],
		});
		await app.ready();
		const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });

		browser = await chromium.launch({ headless: true });
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		// Watching must attach before the first render — attaching after goto misses the initial warnings.
		const watch = createFallbackWatch(page);
		await openPage(page, `${serverUrl}/`);

		// Why not assert here: a throw would leave the caller's ctx never assigned, so after()'s `ctx?.…` cleanup
		// would be skipped entirely, and the surviving browser and listening server would hold the event loop. node
		// runs with --test-timeout=0, so that state is not a failure but an infinite wait — a CI leg hangs instead of turning red.
		const runtimeReady = await page
			.waitForFunction(
				() => Boolean((window as never as { mermaid?: unknown }).mermaid),
				null,
				{ timeout: 30_000 },
			)
			.then(
				() => true,
				() => false,
			);

		return { app, browser, page, watch, runtimeReady };
	} catch (cause) {
		// The path that throws while creating the context has the same leak — undo only what was created and rethrow the cause as is.
		// allSettled so a cleanup failure doesn't mask the real cause.
		await Promise.allSettled([browser?.close(), app.close()]);
		throw cause;
	}
}

describe("vendored ELK layout loader", () => {
	let ctx: PageContext;
	let elk: RenderProbe;
	let dagre: RenderProbe;
	let beforePrepWarnings: string[];

	before(async () => {
		ctx = await openPageContext();
		// Assert after assignment — only in this order does a failure go through after()'s cleanup and end red (see the openPageContext comment).
		assert.equal(
			ctx.runtimeReady,
			true,
			"page-level prerequisite unmet — the mermaid runtime did not load from its repository copy",
		);
		// Premise first — if logLevel exceeded 3, every warning assertion below would be vacuous.
		await assertFallbackWarningVisible(ctx.page);

		// Control — draws without waiting for readiness. The bundle hasn't arrived yet, so registration hasn't happened, and mermaid
		// emits the fallback warning. This one warning is what makes the "0 warnings" below mean "thanks to the await".
		await getRenderProbe(ctx.page, "smoke-before-prep", getSmokeSource("elk"));
		beforePrepWarnings = [...ctx.watch.messages];
		ctx.watch.clear();

		// Exactly what the render path does — waits for readiness before drawing.
		const prepReady = await ctx.page.evaluate(async () => {
			const w = window as never as { ensureElkLayout?: () => Promise<void> };
			if (typeof w.ensureElkLayout !== "function") return false;
			await w.ensureElkLayout();
			return true;
		});
		assert.equal(
			prepReady,
			true,
			"the shipped page assigned no window.ensureElkLayout — index.html must load mermaid-elk-loader.js",
		);

		elk = await getRenderProbe(ctx.page, "smoke-elk", getSmokeSource("elk"));
		dagre = await getRenderProbe(ctx.page, "smoke-dagre", getSmokeSource("dagre"));
	});

	after(async () => {
		await ctx?.browser?.close();
		await ctx?.app?.close();
	});

	test("AC-2 an elk directive renders with zero fallback warnings", () => {
		assert.deepStrictEqual(
			ctx.watch.messages,
			[],
			"mermaid logged a layout fallback — the ELK loaders were not registered",
		);
		assert.ok(Object.keys(elk.nodes).length === 3, `rendered nodes: ${Object.keys(elk.nodes).join(", ")}`);
	});

	// The control for the assertion above. Same page, same source, differing only in whether it waited for readiness — so only when
	// both pass together does "0" become evidence that registration happened.
	test("AC-2 the same render without awaiting the prep does warn", () => {
		assert.ok(
			beforePrepWarnings.length > 0,
			"a render issued before window.ensureElkLayout() resolved produced no fallback warning — then the zero count above is not evidence that awaiting it registered anything",
		);
	});

	test("AC-3 the same source under dagre yields different node coordinates", () => {
		assertLayoutsDiffer(elk, dagre);
	});

	test("AC-3 ELK edges are orthogonal under the ADR-3 verdict", () => {
		assertOrthogonalLinks(elk.links, "smoke flowchart under layout: elk");
	});

	// The watcher's own falsifiability — requests a layout that can't be registered and checks the warning is really caught.
	// Without it, the "0 warnings" above would be green even if the string never matched.
	test("AC-2 the fallback watch catches a genuinely unregistered layout", async () => {
		ctx.watch.clear();
		await getRenderProbe(ctx.page, "smoke-unregistered", getSmokeSource("no-such-layout"));
		assert.ok(
			ctx.watch.messages.length > 0,
			"an unregistered layout produced no captured warning — the watch cannot certify anything",
		);
		ctx.watch.clear();
	});

	// The server is away for the first diagram only, as while the monitor restarts with the page open.
	test("a bundle that did not arrive costs only the diagrams drawn then: they still draw, and the next one is laid out by ELK", async () => {
		const page = await ctx.browser.newPage();
		let isServerAway = true;
		let requestCount = 0;
		await page.route("**/assets/vendor/mermaid-layout-elk-*.js", (route) => {
			requestCount += 1;
			return isServerAway ? route.abort() : route.continue();
		});
		await openPage(page, new URL("/", ctx.page.url()).href);
		await page.waitForFunction(() => Boolean((window as never as { mermaid?: unknown }).mermaid), null, { timeout: 30_000 });
		// two diagrams of one page prepare at the same time
		const prepareTwice = () =>
			page.evaluate(async () => {
				const w = window as never as { ensureElkLayout: () => Promise<void> };
				await Promise.all([w.ensureElkLayout(), w.ensureElkLayout()]);
			});

		await prepareTwice();
		const drawnAway = await getRenderProbe(page, "away", getSmokeSource("elk"));
		assert.equal(requestCount, 1, "diagrams drawn together share one load");

		isServerAway = false;
		await prepareTwice();
		const drawnBack = await getRenderProbe(page, "back", getSmokeSource("elk"));
		assertLayoutsDiffer(drawnBack, drawnAway);
		assertOrthogonalLinks(drawnBack.links, "the diagram drawn once the bundle can arrive");

		await prepareTwice();
		assert.equal(requestCount, 2, "a bundle that arrived is not fetched again");
		await page.close();
	});
});

describe("orthogonality verdict (ADR-3)", () => {
	test("a rounded orthogonal path passes", () => {
		const points = getFlatPoints("M 10,10 L 10,40 Q 10,45 15,45 L 60,45 L 90,45");
		assert.deepStrictEqual(findNonOrthogonalPairs(points), []);
	});

	test("a diagonal interior segment is caught", () => {
		const points = getFlatPoints("M 10,10 L 10,40 L 60,90 L 60,120 L 60,150");
		assert.deepStrictEqual(findNonOrthogonalPairs(points), [1]);
	});

	test("first and last segments are exempt from the axis check", () => {
		const points = getFlatPoints("M 10,10 L 14,40 L 14,80 L 18,110");
		assert.deepStrictEqual(findNonOrthogonalPairs(points), []);
	});

	test("an unsupported command throws instead of passing silently", () => {
		assert.throws(
			() => getFlatPoints("M 10,10 C 20,20 30,30 40,40"),
			/unsupported path command 'C'/,
		);
	});
});

// The verdict on the side establishing the control as "has diagonals". The point is whether pass failure and parse failure diverge.
describe("positive diagonal count over curve commands", () => {
	test("a dagre-style cubic is counted as diagonal, not merely unparseable", () => {
		const hits = findDiagonalSegments(["M100,50C100,75 140,90 180,110C220,130 260,145 300,170"], "cubic");
		assert.ok(hits.length > 0, `expected diagonal control-point pairs, got ${JSON.stringify(hits)}`);
	});

	test("an orthogonal path counts zero under the same rule", () => {
		assert.deepStrictEqual(
			findDiagonalSegments(["M 10,10 L 10,40 Q 10,45 15,45 L 60,45 L 90,45"], "orthogonal"),
			[],
		);
	});

	test("a truly unknown command throws rather than counting as diagonal", () => {
		assert.throws(
			() => findDiagonalSegments(["M 10,10 A 5,5 0 0 1 20,20"], "arc"),
			/unsupported path command 'A'/,
		);
	});

	test("an empty link list is refused instead of counting zero", () => {
		assert.throws(() => findDiagonalSegments([], "empty"), /diagonal count would be vacuous/);
	});
});
