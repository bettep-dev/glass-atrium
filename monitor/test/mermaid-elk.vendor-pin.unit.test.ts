// P0-1 — vendored ELK bundle supply-chain pin, browserless.
// Runner: npx tsx --test test/mermaid-elk.vendor-pin.unit.test.ts
//
// Split out of mermaid-elk.loader.test.ts on the security verdict: every claim in
// that file sits under a before() that launches chromium and pulls mermaid from a
// CDN, so a leg without a browser or without outbound network never executes the
// pins at all — a swapped bundle would ship green. Nothing here opens a socket or a
// browser: fs + crypto plus a node:vm evaluation of one repo-owned script, so the
// pins run in every leg. Whether `layout: elk` actually reaches ELK stays in the
// browser suites, which are the only place it can be measured.
//
// Seven claims: the bundle on disk is the byte sequence its sidecar pins; the loader
// names exactly the file the sidecar names and nothing else from that directory; the
// loader injects that file BEFORE it registers and does both once per page; a bundle
// already on the page registers without a fetch and one that fails to arrive resolves
// loudly rather than stranding its callers; every viewer render path awaits the loader
// before it renders; the sidecar's tarball hash is the hash npm itself resolved
// (package-lock.json is the second, independently-produced witness); and every package
// the bundle embeds carries a license notice, which the esbuild build stripped with
// --legal-comments=none.
//
// A diagram never draws on a layout nobody registered — that property is carried by
// the loader's own inject→register sequence and by the render paths that await it,
// both asserted by RUNNING the loader against a stub rather than inferred from where
// two script tags sit in the markup.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR_ROOT = resolve(HERE, "..");
const PUBLIC_ROOT = resolve(MONITOR_ROOT, "public");
const VENDOR_ROOT = resolve(PUBLIC_ROOT, "assets", "vendor");
const PROVENANCE_PATH = resolve(VENDOR_ROOT, "mermaid-layout-elk.provenance.json");
const NOTICES_PATH = resolve(VENDOR_ROOT, "THIRD-PARTY-NOTICES.md");
const LOADER_PATH = resolve(PUBLIC_ROOT, "mermaid-elk-loader.js");
const LOCK_PATH = resolve(MONITOR_ROOT, "package-lock.json");

// The viewer's two render paths. The third consumer, export, is an out-of-browser driver, so measuring it by its output
// is more accurate — test/html-export-elk-parity.test.ts owns that verdict.
const VIEWER_RENDER_PATHS = [
	"public/src/screens/architecture.jsx",
	"public/src/screens/clauded-docs.jsx",
] as const;

interface EmbeddedPackage {
	package: string;
	version: string;
	license: string;
	note?: string;
}

interface VendorProvenance {
	package: string;
	version: string;
	registry: string;
	tarball_url: string;
	global_name: string;
	bundle_file: string;
	bundle_sha256: string;
	bundle_bytes: number;
	tarball_sha512: string;
	build_command: string;
	embedded: EmbeddedPackage[];
}

interface LockEntry {
	version?: string;
	resolved?: string;
	integrity?: string;
}

interface PackageLock {
	packages?: Record<string, LockEntry>;
}

async function getProvenance(): Promise<VendorProvenance> {
	return JSON.parse(await readFile(PROVENANCE_PATH, "utf8")) as VendorProvenance;
}

/** Path, relative to index.html, of the file the sidecar names. Writing the expected value into the test makes that copy drift. */
async function getVendorSrc(): Promise<string> {
	return `assets/vendor/${(await getProvenance()).bundle_file}`;
}

// ── Loader execution harness (browserless) ───────────────────────────────────
// The loader is a classic-script IIFE without import/export, so it runs as is in a vm context. The point is to measure the order
// of what actually happened, not document positions, so the stubs record events rather than values.

/** Only as much as the <script> the loader creates touches — src / async / addEventListener. */
interface StubScript {
	src: string;
	async: boolean;
	listeners: Map<string, () => void>;
	addEventListener(type: string, handler: () => void): void;
}

/** What one run observed — the order of events, the values carried in registration, the paths actually requested. */
interface LoaderRun {
	events: string[];
	registered: unknown[];
	vendorSrcs: string[];
	ensure(): Promise<void>;
}

// Marker standing in for the global the vendor IIFE leaves. Whether the registration argument equals this object separates "did it
// register the arriving bundle" from "did it register an empty list and quietly lay out with dagre".
const ELK_LOADERS = [{ name: "elk-loader-stub" }];

async function runLoader(
	options: { alreadyArrived?: boolean; loadFails?: boolean } = {},
): Promise<LoaderRun> {
	const events: string[] = [];
	const registered: unknown[] = [];
	const vendorSrcs: string[] = [];

	const windowStub: Record<string, unknown> = {
		mermaid: {
			registerLayoutLoaders(loaders: unknown): void {
				events.push("register");
				registered.push(loaders);
			},
		},
	};
	if (options.alreadyArrived === true) windowStub.mermaidLayoutElk = { default: ELK_LOADERS };

	const documentStub = {
		createElement(tag: string): StubScript {
			events.push(`create:${tag}`);
			const listeners = new Map<string, () => void>();
			return {
				src: "",
				async: true,
				listeners,
				addEventListener(type: string, handler: () => void): void {
					listeners.set(type, handler);
				},
			};
		},
		head: {
			appendChild(el: StubScript): void {
				vendorSrcs.push(el.src);
				events.push(`inject:${el.src}`);
				// Same order as the browser — load fires after the fetched bundle leaves its global.
				queueMicrotask(() => {
					if (options.loadFails === true) {
						events.push("error");
						el.listeners.get("error")?.();
						return;
					}
					windowStub.mermaidLayoutElk = { default: ELK_LOADERS };
					events.push("load");
					el.listeners.get("load")?.();
				});
			},
		},
	};

	// SECURITY: evaluates a single repo-owned static asset in a node:vm sandbox — runs no external input,
	// and the shape matches test/client-sandbox.ts. new Function isn't used because of the single-site directive
	// in test/lib/mermaid-config-source.ts — that shape is not kept in two places.
	const ctx: Record<string, unknown> = {
		window: windowStub,
		document: documentStub,
		console: {
			warn(): void {
				events.push("warn");
			},
		},
	};
	ctx.globalThis = ctx;
	vm.createContext(ctx);
	vm.runInContext(await readFile(LOADER_PATH, "utf8"), ctx);

	const ensure = windowStub.ensureElkLayout;
	assert.equal(
		typeof ensure,
		"function",
		"public/mermaid-elk-loader.js must assign window.ensureElkLayout — the render paths call nothing else",
	);
	return { events, registered, vendorSrcs, ensure: ensure as () => Promise<void> };
}

describe("vendored ELK bundle pin (no browser, no network)", () => {
	test("AC-1 the bundle on disk is the byte sequence its sidecar pins", async () => {
		const provenance = await getProvenance();
		const bundle = await readFile(resolve(VENDOR_ROOT, provenance.bundle_file));
		assert.equal(
			createHash("sha256").update(bundle).digest("hex"),
			provenance.bundle_sha256,
			`${provenance.bundle_file} content does not match the sha256 its sidecar pins`,
		);
		assert.equal(bundle.byteLength, provenance.bundle_bytes, "bundle byte length vs sidecar");
	});

	test("AC-1 the loader names exactly the vendored file the sidecar names", async () => {
		const vendorSrc = await getVendorSrc();
		const source = await readFile(LOADER_PATH, "utf8");

		// The vendor path string inside the module. If this and the sidecar diverge, the viewer gets a 404 and lays out with dagre.
		// Whole comment lines are stripped before looking — the header quotes the replaced tag in prose,
		// so counting quotes would measure sentences, not "what the code points to in this directory".
		const code = source.replace(/^[ \t]*\/\/.*$/gm, "");
		assert.deepStrictEqual(
			[...code.matchAll(/"(assets\/vendor\/[^"]+)"/g)].map((m) => m[1]),
			[vendorSrc],
			"the loader must name the sidecar-named vendor bundle and nothing else from that directory",
		);

		// That the string exists and that it is requested are different claims — confirmed by running it and checking the request path.
		const run = await runLoader();
		await run.ensure();
		assert.deepStrictEqual(
			run.vendorSrcs,
			[vendorSrc],
			"the loader requested a path other than the one the sidecar names",
		);
	});

	test("AC-1 the loader injects the bundle before it registers, once per page", async () => {
		const vendorSrc = await getVendorSrc();
		const run = await runLoader();

		await run.ensure();
		assert.deepStrictEqual(
			run.events,
			["create:script", `inject:${vendorSrc}`, "load", "register"],
			"the loader must fetch the bundle and only then register — registering first hands layout:'elk' to dagre",
		);
		assert.deepStrictEqual(
			run.registered,
			[ELK_LOADERS],
			"registration did not receive the arrived bundle's loaders — an empty list registers nothing and falls back silently",
		);

		// The second and third diagrams on the same page must receive the remembered promise as is —
		// if memoization broke, 5 MB would be fetched again per diagram and registration would run again.
		await run.ensure();
		await run.ensure();
		assert.deepStrictEqual(
			run.events,
			["create:script", `inject:${vendorSrc}`, "load", "register"],
			"a repeat call re-ran the loader — the vendored bundle is fetched again per diagram",
		);
	});

	test("AC-1 a bundle already on the page registers without a fetch", async () => {
		const run = await runLoader({ alreadyArrived: true });
		await run.ensure();
		assert.deepStrictEqual(
			run.events,
			["register"],
			"the loader fetched a bundle that was already present — this is the branch the HTML export takes, where the text is injected, not fetched",
		);
		assert.deepStrictEqual(run.registered, [ELK_LOADERS], "the already-present bundle was not the one registered");
	});

	test("AC-1 a bundle that fails to arrive resolves loudly instead of stranding its callers", async () => {
		const vendorSrc = await getVendorSrc();
		const run = await runLoader({ loadFails: true });
		await run.ensure();
		assert.deepStrictEqual(
			run.events,
			["create:script", `inject:${vendorSrc}`, "error", "warn", "register"],
			"a failed vendor load must warn and resolve — rejecting strands every render path that awaits it, and silence hides the fallback",
		);
		const loaders = run.registered[0];
		assert.ok(
			Array.isArray(loaders) && loaders.length === 0,
			`registration received ${JSON.stringify(loaders)} after a failed load — the empty-list posture is what keeps the diagram drawing on dagre`,
		);
	});

	test("AC-1 every viewer render path awaits the loader before it renders", async () => {
		for (const relative of VIEWER_RENDER_PATHS) {
			const source = await readFile(resolve(MONITOR_ROOT, relative), "utf8");

			// One render call per path. If a second appeared, it might sit outside the chain below, so instead of quietly
			// letting it pass, it turns red here to force a re-read.
			assert.equal(
				[...source.matchAll(/window\.mermaid\.render\(/g)].length,
				1,
				`${relative} has more than one mermaid.render call site — re-check that each of them awaits window.ensureElkLayout`,
			);
			assert.match(
				source,
				/const elkReady = window\.ensureElkLayout \? window\.ensureElkLayout\(\) : Promise\.resolve\(\);/,
				`${relative} does not consult window.ensureElkLayout — layout:'elk' would draw on dagre`,
			);
			assert.match(
				source,
				/elkReady[\s\S]{0,80}?\.then\(\s*\(\)\s*=>[\s\S]{0,80}?window\.mermaid\.render\(/,
				`${relative} calls mermaid.render outside the elkReady chain — the render can start before ELK is registered`,
			);
		}
	});

	test("AC-1 the sidecar's tarball hash is the one npm resolved", async () => {
		const provenance = await getProvenance();
		const lock = JSON.parse(await readFile(LOCK_PATH, "utf8")) as PackageLock;
		const key = `node_modules/${provenance.package}`;
		const entry = lock.packages?.[key];
		assert.ok(entry, `package-lock.json carries no ${key} entry to cross-check the sidecar against`);

		assert.equal(entry.version, provenance.version, "sidecar version vs package-lock version");
		assert.equal(
			entry.integrity,
			provenance.tarball_sha512,
			"sidecar tarball_sha512 disagrees with the integrity npm recorded — the vendored bundle was built from a tarball the lock does not describe",
		);
		// Source URLs are compared by origin — a string prefix comparison would let lookalike hosts such as registry.npmjs.org.evil.com through.
		assert.ok(entry.resolved, "package-lock entry carries no resolved URL");
		assert.equal(
			new URL(entry.resolved).origin,
			new URL(provenance.registry).origin,
			"sidecar registry origin vs the origin npm resolved the tarball from",
		);
		assert.equal(provenance.tarball_url, entry.resolved, "sidecar tarball_url vs package-lock resolved URL");
	});

	test("AC-1 every package the bundle embeds carries a license notice", async () => {
		const provenance = await getProvenance();
		const notices = await readFile(NOTICES_PATH, "utf8");
		const lines = notices.split("\n");

		// With an empty list the loop below would pass vacuously — the sidecar losing embedded must fail too.
		assert.ok(
			provenance.embedded.length >= 3,
			`sidecar lists ${provenance.embedded.length} embedded packages — too few to be the bundle's real dependency set`,
		);
		// That the build strips legal comments is this file's very reason to exist — re-check if the build command changes.
		assert.ok(
			provenance.build_command.includes("--legal-comments=none"),
			"build no longer strips legal comments — re-check whether this notices file is still the only carrier",
		);

		for (const dep of provenance.embedded) {
			const row = lines.find((line) => line.includes(`\`${dep.package}\``) && line.includes("|"));
			assert.ok(row, `THIRD-PARTY-NOTICES.md lists no entry for embedded package ${dep.package}`);
			assert.ok(row.includes(dep.version), `${dep.package} notice does not name version ${dep.version}`);
			assert.ok(row.includes(dep.license), `${dep.package} notice does not carry its ${dep.license} license identifier`);
			assert.match(row, /https:\/\/\S+/, `${dep.package} notice carries no upstream repository URL`);
		}
	});
});
