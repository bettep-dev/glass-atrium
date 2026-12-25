// ELK layout preparation function — pulls in the 5 MB vendor bundle once, "right before drawing the first diagram".
//
// Why a separate file: a <script src="assets/vendor/…"> tag in index.html would fetch 5,079,669 B
// synchronously even on routes with no diagram at all (#dashboard etc.), delaying first paint by as much.
// The bundle is the vendor file as shipped (no rebuild); this file only decides when it is fetched.
//
// The integrity discipline is that of a vendor script tag — it is a local file the repo ships, so the
// bytes are pinned by the sha256 in the sidecar (assets/vendor/mermaid-layout-elk.provenance.json), not by integrity/crossorigin attributes,
// and test/mermaid-elk.vendor-pin.unit.test.ts checks the bytes on disk against the sidecar.
// So what must be pinned here is the path string "the one file the sidecar names".
//
// Three consumers — map canvas (architecture.jsx) · document viewer (clauded-docs.jsx) · export driver
// (src/server/clauded-docs/html-export.ts). The first two fetch by URL in the browser; the export has
// already injected the bundle text into the render page, so there is nothing to fetch — the "already arrived"
// branch below takes that case, letting all three paths share one registration routine.
(function () {
	"use strict";

	// The one file the sidecar names. If this and provenance.bundle_file diverge, the viewer gets a 404 and
	// silently lays out with dagre — the harness checks this string against the sidecar.
	var VENDOR_SRC = "assets/vendor/mermaid-layout-elk-0.2.3.min.js";

	// One readiness promise, shared by the diagrams drawn while the bundle is on its way and by every one after it
	// arrived — a bundle on the page is fetched and registered once.
	var pending = null;

	// Once the vendor IIFE runs it leaves window.mermaidLayoutElk — on a page that injected the bundle text
	// directly, like the export, it is already there, so there is no reason to hit the network.
	function alreadyArrived() {
		return typeof window.mermaidLayoutElk !== "undefined";
	}

	function injectVendor() {
		return new Promise(function (resolve) {
			var el = document.createElement("script");
			el.src = VENDOR_SRC;
			// Classic script — a module tag goes through a resolution phase before running, so the global appears late.
			el.async = false;
			el.addEventListener("load", function () {
				resolve();
			});
			el.addEventListener("error", function () {
				// No rejection here: registration passes an empty list via `?? []`, so the diagram
				// itself still draws, with dagre if need be. One line is left
				// so it does not fall back silently (mermaid's own fallback warning comes separately at logLevel 3).
				console.warn(
					"[mermaid-elk-loader] " + VENDOR_SRC + " did not load — diagrams will fall back to dagre",
				);
				resolve();
			});
			document.head.appendChild(el);
		});
	}

	function register() {
		// Without the mermaid global there is nothing to register — it cannot render either, so pass through instead of breaking here.
		// `?? []`: the register call holds even with no bundle.
		if (window.mermaid && typeof window.mermaid.registerLayoutLoaders === "function") {
			window.mermaid.registerLayoutLoaders(
				(window.mermaidLayoutElk && window.mermaidLayoutElk.default) || [],
			);
		}
	}

	// The first call fetches and registers the bundle; later calls return the same promise. A load that left no
	// bundle on the page is forgotten once it has ended, so the next diagram asks for it again.
	// The render path awaits this before mermaid.render — a diagram drawn without waiting
	// lays out with dagre because registration has not happened, and mermaid emits a fallback warning (the harness's counter-case).
	function ensureElkLayout() {
		if (pending) return pending;
		pending = (alreadyArrived() ? Promise.resolve() : injectVendor()).then(function () {
			if (!alreadyArrived()) pending = null;
			register();
		});
		return pending;
	}

	window.ensureElkLayout = ensureElkLayout;
})();
