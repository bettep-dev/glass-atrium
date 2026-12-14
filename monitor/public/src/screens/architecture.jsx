// Architecture blueprint screen (Mermaid native rendering) — registers window.ScreenArchitecture.
// Data: /api/architecture/diagrams · Live: /api/architecture/live (fetched once on mount/Refresh) · diagram-dominant single-column layout.

const {
	useState: useStateAR,
	useEffect: useEffectAR,
	useRef: useRefAR,
	useCallback: useCallbackAR,
	useMemo: useMemoAR,
} = React;

// Constants

const MAP_LABEL = {
	// map-only label size — the shared 14px renders under the 13px floor once the map is fitted to a 1024 pane
	fontPx: 30,
	// default-view label ceiling (CSS px) — a wide window shrinks the overview to it, so the pane clamps to the drawing and System parts rises onto the first screen
	ceilingPx: 16,
	// mermaid wrap ceiling (SVG units) — above the widest one-line map label, so mermaid never breaks one
	wrapPx: 2000,
	// map-only override at render time — layout engine, spacing and theme stay in the shared mermaid-config.js
	get directive() {
		return (
			`%%{init: {"themeVariables": {"fontSize": "${this.fontPx}px"}, ` +
			`"flowchart": {"wrappingWidth": ${this.wrapPx}}}}%%\n`
		);
	},
};

const MAP = {
	// two columns, each read top to bottom — a sources column beside the pipeline spine
	COL: {
		// zones per column in reading order
		ZONES: { sources: ["entry", "daemon"], pipeline: ["orch", "agents", "hooks", "data", "export"] },
		IDS: { sources: "map_col_sources", pipeline: "map_col_pipeline" },
		// zone whose edge-less members ELK packs in an order of its own — the screen restacks them in declaration order
		STACK_ZONE: "daemon",
		// spine edge drawn in a lane right of the spine, LANE units out (SVG units) — laid out inside it, it would run through the zone between its ends
		BYPASS: { from: "agents", to: "data", LANE: 60 },
		// room between the columns (SVG units) — the bus into Orchestrator runs down its middle
		GUTTER: 80,
		GAP: {
			// drawn space between stacked spine zones (SVG units), under the zone below's title band — its 45-unit label line sits centred, 3.5 clear of each frame · four gaps, so each unit costs 4 of the drawing height that binds the 1024 fit
			SPINE: 52,
			// space between restacked members (SVG units)
			MEMBER: 24,
		},
		// clearance between a screen-drawn label and its own edge (SVG units)
		LABEL_PAD: 16,
		// map arrowhead over the shared marker's size
		ARROW_SCALE: 2,
	},
	EDGE: {
		LABEL_RE: /(--\s*")([^"]*)("\s*-->)/,
		// a whole edge line — from id, optional label, to id
		LINE_RE: /^\s*([\w-]+)\s*(?:--\s*"([^"]*)"\s*)?-->\s*([\w-]+)\s*$/,
		// one x,y pair of a path's d attribute
		POINT_RE: /(-?[\d.]+(?:e-?\d+)?)[ ,](-?[\d.]+(?:e-?\d+)?)/g,
	},
	// map pane sizing (CSS px) — at any width the fit height never drops under FLOOR_PX, so labels keep the 13px floor even when the System parts card leaves the first screen
	PANE: { FLOOR_PX: 500, CONTROLS_MIN_INSET_PX: 48 },
};

// default/Reset view = this share of the contain fit — the overview keeps every label at the 13px floor down to a 1024 window
const DEFAULT_VIEW_SHARE = 0.9;

// band under the map kept on the first screen (CSS px) — the System parts card's title shows there, so the page reads as scrollable
const PART_HEALTH = { PEEK_PX: 48 };

// svg-pan-zoom min/max zoom, relative to the zoom at the last resize() — the default view rebases it, so it bounds zoom-out from there
const PAN_ZOOM = { MIN: 0.2, MAX: 5 };

// zone inset around its members (SVG user units) — the gap ELK itself leaves under the last member
const ZONE_PAD = 12;

const TRANSLATE_RE = /translate\(\s*([-\d.e]+)[\s,]+([-\d.e]+)\s*\)/;

// Zone title band height (SVG user units) — adjusted after render, so it must stay within the directive's diagramPadding margin or it overflows the viewBox.
const ZONE_TITLE_BAND = 8;

// The canonical map id the screen prefers — the same value as the server CANONICAL_MAP.slug, but a mismatch is absorbed via the payload.
const CANONICAL_DIAGRAM_ID = "v2-overview-entry";

// Canvas/tab control selector SoT — the structure harness reads the same strings via window.ARCH_SELECTORS.
const ARCH_DESC_ID = "arch-svg-desc";
// Canvas element id — its only use is raising the ring rules' specificity above mermaid's classDef rules.
// mermaid stamps rules shaped like `#<renderId> .security>*{…!important}` (specificity 1,1,0), so classes alone
// cannot win whatever they say — this one id gains that one slot. The harness selectors stay plain classes.
const ARCH_CANVAS_ID = "arch-map-canvas";
// canvas state markers — data attributes, since React rewrites className on re-render
const CANVAS = {
	// pane clamped to its drawing's height
	FIT_HEIGHT_ATTR: "data-arch-fit-height",
};
// map slot wrapper — outlives the error-to-map swap, so a map Retry hands focus here on recovery
const MAP_REGION_ID_AR = "arch-map-region";
const PAGE_HEAD_ID_AR = "arch-page-head";
// undrawn-map slot — the drawn map measures ~340–349px at 1440, so loader and failure card hold that height
const MAP_SLOT_MIN_PX = 340;
const ARCH_SELECTORS = {
	canvas: ".arch-mermaid-canvas",
	tabControl: '[role="tab"], .arch-tab-btn',
	desc: `#${ARCH_DESC_ID}`,
};

// verdict tone → canvas node ring class.
// Only info (no data) has no entry — a node that received no verdict is dressed up neither as healthy nor as faulty.
// The basis for turning a ring on is daemon verdict ∪ part verdict.
const LIVE_RING_CLASS = {
	ok: "arch-node-live-ok",
	warn: "arch-node-live-warn",
	crit: "arch-node-live-crit",
};
const LIVE_RING_CLASSES = Object.values(LIVE_RING_CLASS);

// verdict tone → zone box ring class. The prefix is split from the node side for counting — several legs count
// `arch-node-live-` (render-structure's prefix leg), so zone rings mixed into that total would blur the node contract.
const ZONE_RING_CLASS = {
	ok: "arch-zone-live-ok",
	warn: "arch-zone-live-warn",
	crit: "arch-zone-live-crit",
};
const ZONE_RING_CLASSES = Object.values(ZONE_RING_CLASS);

const NODE_UNVERIFIED_CLASS = "arch-node-unverified";
const ZONE_UNVERIFIED_CLASS = "arch-zone-unverified";

// Corner glyph — conveying tone through ring colour alone makes the verdict vanish entirely for colour-vision deficiency.
const RING_GLYPH_CLASS = "arch-ring-glyph";
const RING_GLYPH_PILL_CLASS = "arch-ring-glyph-pill";

// a node's own drawn shape — never a planted ring or badge pill
const NODE_SHAPE_SELECTOR = `:is(rect, path, polygon, circle, ellipse):not(.arch-ring):not(.${RING_GLYPH_PILL_CLASS})`;

// badge text inset from its pill's rounded ends (SVG user units)
const GLYPH_PILL_PAD_X = 10;

// JetBrains Mono cap height per em — the badge marks are caps-high ink, so the pill hugs that, not the line box
const GLYPH_CAP_EM = 0.73;
const RING_GLYPH_MARK = { warn: "!", crit: "!!" };

// Classes of the rectangle that draws the ring — two, for state and for focus. Classes switch it on and off; this rectangle draws it.
const RING_STATE_CLASS = "arch-ring-state";
const RING_FOCUS_CLASS = "arch-ring-focus";
// one health vocabulary for node accessible names and the caption's ring key.
const HEALTH_WORD_AR = { ok: "ok", info: "not verified", warn: "needs attention", crit: "critical" };
const UNVERIFIED_WORD_AR = "not verified";
// role border = legend swatch token; its dark triplet is the drawn map's classDef stroke (diagrams-source.ts) — a unit test holds the pair together
const MAP_BORDER_KEY_AR = [
	// --cat-2 teal, not --cat-3 blue: blue is the dark --focus-ring, so a focused node would read as the orchestrator
	{ key: "focal", token: "--cat-2", label: "Orchestrator" },
	{ key: "security", token: "--cat-1", label: "Safety checks" },
];
// a group whose title only repeats its single box's label — the title is hidden, the box stays
const ZONE_TITLE_REDUNDANT_CLASS = "arch-zone-title-redundant";
// drawn zone titles are one word so none stacks a word per line — the full wording copies the canonical source's subgraph titles (diagrams-source.ts), held together by test/architecture.map-fit.e2e
const ZONE_FULL_TITLE_AR = {
	entry: "External inputs",
	daemon: "Scheduled background jobs (daemons)",
	orch: "Orchestrator (main session)",
	agents: "Specialist agents",
	hooks: "Safety checks & tracking",
	data: "Data layer (PostgreSQL glass_atrium DB)",
	export: "Document export",
};

// Ring radius family — the ring gap must be added to the shape corner (the stylesheet's r=8) to read as concentric.
// Both values live here and rx is stamped as a presentation attribute: this class was removed from the stylesheet selector so its
// `rx: 8px` does not press back on the planted rectangle, which makes this the single SoT for the radius.
const NODE_CORNER_RADIUS = 8;
const RING_GAP = 3;
// focus ring one band outside the health ring's stroke → health ring keeps its colour, width and place.
const FOCUS_RING_GAP = RING_GAP + 5;
const RING_GAP_BY_CLASS = { [RING_FOCUS_CLASS]: FOCUS_RING_GAP };

// The one to keep when several verdicts overlap on a node — there is only one border, so the worst wins.
// Where the daemon and a part point at the same node (autoagent_d), a fault on one side is not covered by healthy on the other.
// info ('No data') outranks ok — a part with no data must not read as all-clear under an ok neighbour.
const RING_TONE_RANK = { ok: 1, info: 2, warn: 3, crit: 4 };

// ── Absorbing the health responses (ADR-B1 R2) ────────────────────────────────────────────
// The map reads the five responses health.jsx used to read as-is — server contract unchanged, only the request site moved.
// The card/KPI model (window.HealthModel) is loaded by index.html regardless of screen,
// so it does not become an orphan now that the health screen is gone.

// error-copy source names — the banner, the region card and the lane row name one outage alike
const DIAGRAM_SOURCE_AR = "the system map";
const LIVE_SOURCE_AR = "the live overlay";

// Default daemon for the payload drill-down — the first of the daemons that actually record payloads (autoagent/wiki).
const MAP_PAYLOAD_DAEMON = "autoagent";

// health polling interval — an incident-response surface, so manual Refresh alone is too slow.
// The blueprint/live/queue fetches do not ride this tick: there is no reason to pull quasi-static data again every 60s.
const HEALTH_POLL_MS = 60_000;

// The map's health fetch table: the five health endpoints the map absorbed plus the pricing advisory; this function owns the set.
// Kept as a function: the payload URL must carry the selected daemon (T9c drill-down),
// and if the list were scattered through the code there would be nowhere to count absorption completeness.
// The daemon name comes from the response, so it is encoded — a raw `&`/space in the name would add
// a query slot or truncate it into a different request. The server filters names against an allowlist (health-detail.ts),
// but that is the server's defence, not a basis for the side assembling this URL.
function getMapHealthEndpoints(payloadDaemon) {
	return [
		"/api/health/daemons",
		"/api/health/hook-chain",
		"/api/health",
		`/api/health/daemon-payload?daemon=${encodeURIComponent(payloadDaemon)}&limit=10`,
		"/api/health/hook-failures?days=30&limit=50",
		// pricing advisory — same 30-day window as the failure log it stands beside
		"/api/health/unpriced-models?days=30&limit=50",
	];
}

// Where the payload URL sits in the table — the only entry that moves with the drill-down daemon, the line between the polling group and the drill-down.
// Both groups' lists are always derived from the table above — writing the URL again inside the effect would diverge from the absorption table (T7).
const MAP_PAYLOAD_URL_INDEX = 3;

// Row expansion body — only part-roster kinds with content to expand are registered. Kinds without any (pg · browser)
// are not here, so no expand control appears either: a button that opens an empty area lies that there is something to read.
const HEALTH_ROW_DETAILS = {
	daemon: (row, states) => (
		<DaemonRunDetail daemon={row.daemonName} cause={row.cause} state={states.payloadState} />
	),
	// Configuration and failure history arrive in one expansion area — "what is hooked up" and "what failed" are
	// two halves of a single hook report; kept apart, the operator would have to reconcile two places on the screen.
	hook: (_row, states) => (
		<>
			<HookChainDetail state={states.hookState} />
			<HookFailureDetail state={states.hookFailState} />
			<PricingAdvisoryDetail state={states.unpricedModelState} />
		</>
	),
};

// hook-chain response → one line per event (T11). The hook count sums every matcher of that event.
// null = no response yet (loading/failure) · [] = the response came and no events are configured — different statements.
function getHookChainRows(state) {
	if (!state || state.status !== "ready") return null;

	return (state.data?.events || []).map((event) => {
		const groups = (event.groups || []).map((group) => ({
			matcher: group.matcher,
			hooks: group.hooks || [],
		}));

		return {
			event: event.event,
			groups,
			hookCount: groups.reduce((sum, group) => sum + group.hooks.length, 0),
		};
	});
}

// error_kind → display label. The label itself is the signal and colour is secondary — colour-blind safe (dual encoding).
// All 5 kinds of the server union are listed: a missing kind gets its raw string called out by the fallback below,
// so the screen does not fold failures it does not know into 'Unknown'.
const HOOK_FAIL_KIND = {
	connection_refused: { tone: "crit", label: "Connection refused" },
	timeout: { tone: "warn", label: "Timed out" },
	constraint_violation: { tone: "warn", label: "Data conflict" },
	identifier_rejected: { tone: "warn", label: "Identifier rejected" },
	unknown: { tone: "info", label: "Unknown" },
};

function getHookFailKind(kind) {
	return HOOK_FAIL_KIND[kind] || { tone: "info", label: String(kind || "—") };
}

// hook-failures response → one line per failure (T12c). A list within the window (days); the last record outside the window
// comes from the response's last_failure_ts, not this list — they are different facts, so they are not mixed here.
// null = no response yet (loading/failure) · [] = the response came and there are no failures in the window — different statements.
function getHookFailureRows(state) {
	if (!state || state.status !== "ready") return null;

	return (state.data?.failures || []).map((failure, index) => ({
		key: failure?.id ?? `${failure?.failure_ts}-${index}`,
		failureTs: failure?.failure_ts || null,
		hookName: failure?.hook_name || null,
		targetTable: failure?.target_table || null,
		kind: getHookFailKind(failure?.error_kind),
		reason: failure?.payload_ref || null,
		retryAttempted: Boolean(failure?.retry_attempted),
	}));
}

// window total — the breakdown is the uncapped GROUP BY, the failures list is LIMIT-capped
// floor at the listed count → a breakdown read a moment before a new row never undercounts the list shown
function getHookFailureTotal(data, listedCount) {
	const breakdown = data?.error_kind_breakdown;
	if (!Array.isArray(breakdown)) return listedCount;

	const total = breakdown.reduce((sum, entry) => sum + (Number(entry?.count) || 0), 0);
	return Math.max(total, listedCount);
}

// Run lines of the expansion area — folds the selected daemon's payload response into date + reason.
// Checks the daemon name in the response: while the drill-down re-request is in flight, drawing the previous daemon's failures under
// the newly expanded row would make the screen attribute another job's outage to this one.
// null = no response for this daemon yet (loading/failure) · [] = the response came and there are no run records — different statements.
function getDaemonRunRows(payloadState, daemonName) {
	if (!payloadState || payloadState.status !== "ready") return null;

	const data = payloadState.data;
	if (!data || data.daemon !== daemonName) return null;

	// The fold produces the key — the same way as the failure log lines. Dates and reason sentences come from the log,
	// so they can repeat within one response, and duplicate keys trigger a React warning and also mix up
	// two lines being edited. Appending the position (index) makes them unique within the response.
	return (data.entries || []).map((entry, index) => ({
		key: `${entry?.run_date}-${index}`,
		runDate: entry?.run_date || null,
		verdict: entry?.summary?.verdict || "unknown",
		reasons: (entry?.summary?.error_signatures || []).map((signature, sigIndex) => ({
			key: `${signature?.message}-${sigIndex}`,
			message: signature?.message || null,
			count: Number(signature?.count) || 0,
		})),
	}));
}

// The sentence a run without a reason uses to explain itself — an empty spot cannot tell 'no failure' from 'no payload to read'.
const RUN_VERDICT_NOTE = {
	ok: "No failures recorded",
	unknown: "No readable payload",
};

// Top-level Screen

function ScreenArchitecture(
	/* { onNav } unused — uniform Screen signature per app.jsx */
) {
	const {
		PageHeader,
		TypeScaleStyle,
		FreshnessStamp,
		RefreshButton,
		PageErrorBanner,
		INITIAL_REGION_STATE,
		putRegionRequest,
		putRegionData,
		putRegionFailure,
		getRegionSummary,
	} = window.UI;

	const [diagState, setDiagState] = useStateAR(INITIAL_REGION_STATE);
	const [liveState, setLiveState] = useStateAR(INITIAL_REGION_STATE);

	// The 5 health responses — each can fail independently. One response dying leaves the other facts visible.
	const [daemonHealthState, setDaemonHealthState] = useStateAR(INITIAL_REGION_STATE);
	const [hookState, setHookState] = useStateAR(INITIAL_REGION_STATE);
	const [pgState, setPgState] = useStateAR(INITIAL_REGION_STATE);
	const [payloadState, setPayloadState] = useStateAR(INITIAL_REGION_STATE);
	// each daemon's last ready run rows + the overlay's latest run they were read under — outlives another daemon's drawer, never a later run
	const [runRowsByDaemon, setRunRowsByDaemon] = useStateAR({});
	const [hookFailState, setHookFailState] = useStateAR(INITIAL_REGION_STATE);
	// pricing advisory — rides the health poll, never a headline fact (no part verdict, no stamp)
	const [unpricedModelState, setUnpricedModelState] = useStateAR(INITIAL_REGION_STATE);

	// Payload drill-down target — chosen by the expanded row (T9c). Not reset on collapse: resetting would send the five responses
	// once more and erase the failures just read from the table too.
	const [payloadDaemon, setPayloadDaemon] = useStateAR(MAP_PAYLOAD_DAEMON);

	const [refreshTick, setRefreshTick] = useStateAR(0);

	// health-only tick — separated so the 60s poll does not drag blueprint/live/queue re-requests along.
	const [healthTick, setHealthTick] = useStateAR(0);

	// When health was read — the time of the latest-arriving of the four header responses. The only freshness fact that stands next to the verdict.
	const [healthAsOf, setHealthAsOf] = useStateAR(null);

	// node detail modal — null means closed. payload = { kind, payload, diagramId }
	const [detail, setDetail] = useStateAR(null);

	const diagAbortRef = useRefAR(null);
	const liveAbortRef = useRefAR(null);
	const healthAbortRef = useRefAR(null);
	const payloadAbortRef = useRefAR(null);

	const triggerRefresh = useCallbackAR(() => setRefreshTick((t) => t + 1), []);

	// /api/architecture/diagrams — one-shot per refreshTick. Doc-derived, so no polling needed.
	useEffectAR(() => {
		const ctrl = new AbortController();
		diagAbortRef.current?.abort();
		diagAbortRef.current = ctrl;

		setDiagState((s) => putRegionRequest(s, refreshTick, ctrl));

		fetchJsonAR("/api/architecture/diagrams", ctrl.signal)
			.then((data) => setDiagState((s) => putRegionData(s, ctrl, data)))
			.catch((err) => setDiagState((s) => putRegionFailure(s, ctrl, err)));

		return () => ctrl.abort();
	}, [refreshTick]);

	// /api/architecture/live — fetched once per refreshTick. The data is quasi-static between service boots, so no polling needed (manual Refresh updates it).
	useEffectAR(() => {
		const ctrl = new AbortController();
		liveAbortRef.current?.abort();
		liveAbortRef.current = ctrl;

		setLiveState((s) => putRegionRequest(s, refreshTick, ctrl));

		fetchJsonAR("/api/architecture/live", ctrl.signal)
			.then((data) => setLiveState((s) => putRegionData(s, ctrl, data)))
			.catch((err) => setLiveState((s) => putRegionFailure(s, ctrl, err)));

		return () => ctrl.abort();
	}, [refreshTick]);

	// Polling health group — getMapHealthEndpoints minus the drill-down slot, fired in parallel · re-sent only on refreshTick·healthTick.
	// payloadDaemon is deliberately not in deps — if expanding a row re-sent this group, the PG·browser verdicts would drop to blanks during the round trip.
	// Setter order = URL order below.
	useEffectAR(() => {
		const ctrl = new AbortController();
		healthAbortRef.current?.abort();
		healthAbortRef.current = ctrl;

		const setters = [
			setDaemonHealthState,
			setHookState,
			setPgState,
			setHookFailState,
			setUnpricedModelState,
		];
		// The only URL carrying a daemon name is the payload slot that was taken out → the remaining list is name-independent, no payloadDaemon needed.
		const urls = getMapHealthEndpoints(MAP_PAYLOAD_DAEMON).filter(
			(_url, index) => index !== MAP_PAYLOAD_URL_INDEX,
		);

		urls.forEach((url, i) => {
			const setter = setters[i];
			setter((s) => putRegionRequest(s, url, ctrl));
			fetchJsonAR(url, ctrl.signal)
				.then((data) => {
					if (ctrl.signal.aborted) return;
					setter((s) => putRegionData(s, ctrl, data));
					// a failed read is no reading — the stamp keeps the last one that answered.
					if (setter !== setUnpricedModelState) setHealthAsOf(new Date().toISOString());
				})
				.catch((err) => setter((s) => putRegionFailure(s, ctrl, err)));
		});

		return () => ctrl.abort();
	}, [refreshTick, healthTick]);

	// Drill-down request — unlike the polling group, re-sent to follow the selected daemon (T9c).
	// Aborts only its own request — sharing the abort controller with the polling group would cut that round trip too when a row expands.
	useEffectAR(() => {
		const ctrl = new AbortController();
		payloadAbortRef.current?.abort();
		payloadAbortRef.current = ctrl;

		const url = getMapHealthEndpoints(payloadDaemon)[MAP_PAYLOAD_URL_INDEX];

		// another daemon's runs never stand in for this one's while its answer is on the way
		setPayloadState((s) =>
			putRegionRequest(s.key === payloadDaemon ? s : INITIAL_REGION_STATE, payloadDaemon, ctrl),
		);
		fetchJsonAR(url, ctrl.signal)
			.then((data) => setPayloadState((s) => putRegionData(s, ctrl, data)))
			.catch((err) => setPayloadState((s) => putRegionFailure(s, ctrl, err)));

		return () => ctrl.abort();
	}, [refreshTick, healthTick, payloadDaemon]);

	// 60s auto refresh — health is an incident-response surface, so manual Refresh alone is too slow.
	useEffectAR(() => {
		const intervalId = setInterval(() => setHealthTick((t) => t + 1), HEALTH_POLL_MS);
		return () => clearInterval(intervalId);
	}, []);

	// ── derived data ──────────────────────────────────────────────────────────

	// The screen draws only the one canonical map — the other six remain on the server as unrendered source records.
	const activeDiagram = useMemoAR(() => {
		const all = diagState.status === "ready" ? diagState.data?.diagrams || [] : [];
		// If the server changes the canonical slug, id matching comes up empty, so it falls to the payload's first map → keeps a map instead of a blank screen.
		return all.find((d) => d.id === CANONICAL_DIAGRAM_ID) || all[0] || null;
	}, [diagState.status, diagState.data]);

	// node.id → info (for lookup — used when the detail panel shows from/to node labels).
	const nodeIndex = useMemoAR(() => getNodeIndexAR(activeDiagram), [activeDiagram]);

	// label → node.id (used to fuzzy-match backend nodes by the text labels in the mermaid SVG).
	// mermaid may rewrap/convert whitespace in node labels arbitrarily, so match after normalising.
	const nodeByLabel = useMemoAR(() => {
		const m = new Map();
		if (!activeDiagram) return m;
		for (const layer of activeDiagram.layers || []) {
			for (const node of layer.nodes || []) {
				const norm = normalizeLabelAR(node.label);
				if (norm) m.set(norm, node.id);
				// Also index by the label's first segment (before the ·, — split) — in case mermaid cut off the meta
				const head = normalizeLabelAR(node.label.split(/\s[·—]\s/)[0]);
				if (head && !m.has(head)) m.set(head, node.id);
			}
		}
		return m;
	}, [activeDiagram]);

	// unscoped mermaid node id → daemon list — based on the server DAEMON_NODE_BINDINGS (node_ids). Consumer: the daemon pill in the node detail drawer.
	//   A node can have several daemon bindings → keeps a list per id, prevents last-writer-wins drops (F39).
	const liveDaemonsByNodeId = useMemoAR(() => {
		if (liveState.status !== "ready") return new Map();
		return buildLiveDaemonsByNodeId(liveState.data?.daemons);
	}, [liveState.status, liveState.data]);

	// Zone representative plan — the list of zones holding exactly one health node. Built only from the source's subgraph membership and part_bindings.
	// The verdict itself is not included (a value that changes every poll) — including it would make the ring flicker between zone and node.
	const zoneRingPlan = useMemoAR(
		() =>
			buildZoneRingPlanAR(
				activeDiagram?.mermaid_source,
				liveState.data?.part_bindings,
			),
		[activeDiagram, liveState.data],
	);

	const headlineHealthStates = {
		daemonState: daemonHealthState,
		pgState,
		hookState,
		hookFailState,
	};

	// Part rows — since the table was removed, the detail panel and node clicks read them together, so they are computed once at screen level.
	// The verdict (tone·sentence) comes from the health card model, the node list from /live's part_bindings (ADR-5).
	const schedulePartRows = useMemoAR(
		() =>
			getHealthPartRows(
				headlineHealthStates,
				liveState.data?.part_bindings,
				liveState.data?.daemons,
			),
		[daemonHealthState, pgState, hookState, hookFailState, liveState.data],
	);

	// stamped only while the drilled read is settled and answered → held old rows never take a later run's stamp
	useEffectAR(() => {
		if (payloadState.busy || payloadState.error != null) return;
		const daemonName = payloadState.data?.daemon;
		const rows = getDaemonRunRows(payloadState, daemonName);
		if (!rows) return;
		const lastRunAt = schedulePartRows.find((row) => row.daemonName === daemonName)?.lastRunAt ?? null;
		setRunRowsByDaemon((byDaemon) => ({ ...byDaemon, [daemonName]: { rows, lastRunAt } }));
	}, [payloadState, schedulePartRows]);

	const healthPartRows = useMemoAR(
		() => schedulePartRows.map((row) => getDaemonVerdictAR(row, getHeldRunsAR(runRowsByDaemon[row.daemonName], row))),
		[schedulePartRows, runRowsByDaemon],
	);

	// Ring basis — daemon verdict ∪ part verdict.
	// Daemons find their nodes via /live's node_ids, parts via part_bindings in the same response.
	// Only the part side's verdict comes from the health responses. Finally the part rows' verdicts (run leg included) overlay at the same rank.
	// Why both sources fold into one Map — some spots, like autoagent_d, are pointed at by both sides and there is only one border.
	// The four health responses must be in deps so one polling tick yields a new Map.
	// The canvas effect repaints only when this reference changes — without them only the first render is right and it silently goes stale afterwards.
	const ringToneByNodeId = useMemoAR(
		() =>
			buildRingToneByNodeId(liveDaemonsByNodeId, liveState.data?.part_bindings, {
				daemonState: daemonHealthState,
				pgState,
				hookState,
				hookFailState,
			}, healthPartRows),
		[
			liveDaemonsByNodeId,
			liveState.data,
			daemonHealthState,
			pgState,
			hookState,
			hookFailState,
			healthPartRows,
		],
	);

	// Name the dropped responses — with only empty verdict cells, 'not arrived yet' and 'unreadable' read as the same statement.
	// This alarm used to stand in the table, but the table is gone, so it moves up to the page: placing it where a node must be clicked
	// would hide behind a click the fact that health could not be read at all — something to know before clicking.
	const healthStoreErrors = getHealthStoreErrorsAR(headlineHealthStates);

	// Nodes of parts that received no verdict — the opposite fact to the ring tone table. That table holds only nodes whose verdict arrived,
	// so 'not arrived yet' and 'healthy' read as the same blank. The dashed ring tells the two apart.
	const unverifiedNodeIds = useMemoAR(
		() =>
			buildUnverifiedNodeIds(liveState.data?.part_bindings, headlineHealthStates),
		[liveState.data, daemonHealthState, pgState, hookState, hookFailState],
	);

	// attention parts per node — parts may share one node, so one glyph may stand for several.
	const attentionCountByNodeId = useMemoAR(
		() => buildAttentionCountByNodeIdAR(healthPartRows),
		[healthPartRows],
	);

	// The four header responses are still arriving — reported as busy so the canvas does not pretend it has all the verdicts.
	// The population is the one table above — listing it again here would let one side silently miss a store when one is added.
	const healthPending = Object.keys(HEALTH_STORE_LABELS_AR).some(
		(key) => headlineHealthStates[key].status === "loading",
	);
	// one read list for the stamp, the Refresh button and the page alert
	const pageReadEntries = getPageReadEntriesAR(diagState, liveState, headlineHealthStates);
	const pageRegions = pageReadEntries.map((entry) => entry.state);
	const readTally = getRegionSummary(pageRegions);

	const freshnessInput = getFreshnessInputAR(healthAsOf, pageRegions, diagState);
	// part rows answer to the health reads alone — a failed map read does not age a part's verdict
	const partFreshness = { at: healthAsOf, regions: Object.values(headlineHealthStates) };

	const handleSelectNode = useCallbackAR(
		(nodeId) => {
			if (!nodeId) return;
			setDetail({
				kind: "node",
				payload: { id: nodeId },
				diagramId: CANONICAL_DIAGRAM_ID,
			});
			// Moves the drill-down to the worst daemon part on this node — the run list must be filled the moment the panel opens,
			// and a response belongs to one daemon at a time. The setter is always called when there is a binding, but
			// functionally: when the same name comes back, React's same-value bail-out collapses the re-render and the request is not
			// re-sent. Dropping the functional form loses that bail-out and empties the run list during the round trip.
			const drillDaemon = getDrillDaemonAR(healthPartRows, unscopedNodeIdAR(nodeId));
			if (drillDaemon) setPayloadDaemon(() => drillDaemon);
		},
		[healthPartRows],
	);

	const closeDetail = useCallbackAR(() => setDetail(null), []);

	// Writers whose dual recording broke — the only basis for the conditional alarm that replaces the permanent chip.
	//   Trusted only once the live response is ready. An empty array means the banner is not in the DOM.
	const offWriters =
		liveState.status === "ready"
			? (liveState.data?.writers || []).filter((w) => !w.dual_write_active)
			: [];

	// Governance membership — the list of missing documents the compliance matrix names (not a total).
	const governance =
		liveState.status === "ready" ? liveState.data?.governance : null;

	// Alarm lane rows — four facts, one line each in severity order. When empty the lane is not in the DOM.
	const pageFailure = getPageFailureAR(pageReadEntries);

	const alarmRows = getAlarmRows({
		offWriters,
		healthStoreErrors,
		liveState,
		governance,
	}).filter((row) => !(pageFailure && row.retry));

	const isRefreshBusy = readTally.isBusy;

	return (
		<div className="h-full flex flex-col min-h-0">
			<TypeScaleStyle />
			<style>
				{// arch-page: takes 100% of the parent inside the h-full flex context (viewport fit).
					".arch-page { display: flex; flex-direction: column; height: 100%; min-height: 0; flex: 1; } " +
					// Diagram body = single column, reclaims 100% of the available width. Side panels are placed outside as horizontal strips/collapsibles.
					".arch-main { display: flex; flex-direction: column; min-height: 0; flex: 1; } " +
					// System parts takes the band the map leaves empty — a map floor keeps its fit scale, short viewports scroll
					".arch-page:has(.arch-part-health) { overflow-y: auto; } " +
					".arch-page:has(.arch-part-health) .arch-main { min-height: 62vh; } " +
					// a pane clamped to its drawing gives the unused height back — the fit scale the floor protects is already set
					`.arch-page .arch-main:has(.arch-mermaid-canvas[${CANVAS.FIT_HEIGHT_ATTR}]) { flex: none; min-height: 0; } ` +
					// an undrawn map sizes to its content — the page-tall floor would open a void under the loader, failure or empty line
					".arch-page .arch-main.arch-main-undrawn { flex: none; min-height: 0; } " +
					".arch-part-health { flex-shrink: 0; } " +
					// System parts list · one line per part: name, status atom and cause | quiet button, meta below — body text centred on the 32px button
					".arch-part-body { display: flex; flex-direction: column; } " +
					".arch-part-fold > summary { list-style: none; } " +
					".arch-part-list { display: flex; flex-direction: column; } " +
					".arch-part-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; } " +
					".arch-part-line { display: flex; align-items: baseline; min-width: 0; } " +
					".arch-part-name { flex: 0 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } " +
					".arch-part-cause { flex: 1 1 0; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } " +
					".arch-part-meta { grid-column: 1 / -1; } " +
					// the canvas is the card body, flush to the hairline → the card clips its corners, no second rounded frame inside
					".arch-col-card { flex: 1; overflow: hidden; } " +
					// Hook configuration — event > matcher · two hook edges. The matcher and command share one edge, split by ink.
					".arch-hook-events, .arch-hook-groups, .arch-hook-list { display: flex; flex-direction: column; } " +
					".arch-hook-head { display: flex; align-items: baseline; flex-wrap: wrap; min-width: 0; } " +
					// svg-pan-zoom: overflow:hidden clips outside the viewBox, svg 100%×100% + max-width none.
					// The canvas face is surface — it must be the same token as the source directive's background·edgeLabelBackground so the edge label masks do not show.
					// The bottom step of the three tones (canvas < zone < node) — changing only this one throws the ladder off.
					".arch-mermaid-canvas { width: 100%; flex: 1; min-height: 0; background: rgb(var(--surface)); border-radius: 0; overflow: hidden; position: relative; } " +
					".arch-mermaid-canvas .arch-mermaid-host > svg { width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important; display: block; font-family: Pretendard, system-ui, sans-serif !important; } " +
					// Node labels — only the colour is corrected.
					// mermaid measures labels outside the canvas, where this rule does not apply, and clips the foreignObject to that width.
					// Touching the font (size·weight·family) draws glyph runs wider than the measured box and the last letters get clipped.
					".arch-mermaid-canvas svg .nodeLabel, .arch-mermaid-canvas svg .node text, .arch-mermaid-canvas svg .node .label, .arch-mermaid-canvas svg .node foreignObject span { fill: rgb(var(--ink)) !important; color: rgb(var(--ink)) !important; } " +
					// the leaf p carries no inline style — the external classDef's faint colour sits inline on its span, so only the p rule reaches ink
					// canvas id → the weight that wins over mermaid's generated label rules
					`#${ARCH_CANVAS_ID} svg .node foreignObject p { fill: rgb(var(--ink)) !important; color: rgb(var(--ink)) !important; } ` +
					// zone titles and edge labels one step down — the boxes are what you click
					`#${ARCH_CANVAS_ID} svg .cluster-label :is(.nodeLabel, text, span, p), #${ARCH_CANVAS_ID} svg .edgeLabel :is(text, span, p) { fill: rgb(var(--dim)) !important; color: rgb(var(--dim)) !important; } ` +
					// The residual error (subpixel·hinting) between the measured box and the drawn glyph run flows out instead of being clipped — within the node rect's inner padding (12), so layout is unchanged.
					".arch-mermaid-canvas svg .node foreignObject { overflow: visible; } " +
					// Corners — upstream doctrine r=8. mermaid stamps rx as a presentation attribute, so the CSS geometry property wins
					// (the alternative of changing the source shape was rejected because it shakes both the content-budget count and the zone rects).
					// The planted ring rectangle carries its own radius (getRingGeometryAR) as a presentation attribute, so it is excluded here — the CSS geometry
					// property beats presentation attributes, so without excluding it the ring would be pressed back to 8 and no longer be concentric with the shape.
					".arch-mermaid-canvas svg :is(.node, .cluster) rect:not(.arch-ring) { rx: 8px; ry: 8px; } " +
					// Blocks SVG text selection during pan-drag (keeps click/zoom/pan).
					".arch-mermaid-canvas { user-select: none; -webkit-user-select: none; } " +
					".arch-mermaid-canvas .node { cursor: pointer; } " +
					// hover and keyboard focus brighten the shape, border included (hue kept) — the planted ring rects and the label keep their paint, the box keeps its size
					`#${ARCH_CANVAS_ID} .node > ${NODE_SHAPE_SELECTOR} { transition: filter .12s; } ` +
					`#${ARCH_CANVAS_ID} .node:is(:hover, :focus-visible) > ${NODE_SHAPE_SELECTOR} { filter: brightness(1.35); } ` +
					// State ring — the border of nodes/zones that received a verdict. no-data has no rule at all.
					// The channel is neither mermaid's shape nor an outline but a rectangle we plant inside the g. It took three measurements to get here:
					//  ① mermaid stamps classDef as the shape's inline style and adds !important to it
					//     (`style="fill:… !important;stroke:… !important"`). Inline !important beats the stylesheet's
					//     !important, so the shape's stroke cannot carry it — the focal (main_session) · security (hook_pipeline) ·
					//     external (user) nodes are those spots.
					//  ② A selector targeting only rect/polygon misses pg_db, drawn as a cylinder (path), entirely.
					//  ③ So an outline went on the g, but in SVG an outline only boxes the bbox as a square and
					//     cannot round the corners — an angular border standing over a rounded shape remained.
					// The planted rectangle is an element mermaid did not create, so it does not collide with the inline !important (①),
					// it measures the shape's bbox so it does not care about the kind (②), and it has its own rx so it rounds (③).
					// Why both the id selector and !important are needed — mermaid plants a stylesheet inside the SVG,
					// containing (a) `#<renderId> .node rect { fill:…; stroke:…; stroke-width:1px }` and
					// (b) per classDef `#<renderId> .security>*{ stroke:…!important; stroke-dasharray:4,4!important }`.
					// The planted rectangle is both a `.node rect` and a direct child of the classDef'd g, so both apply —
					// !important alone cannot beat (b) (specificity 1,1,0); gaining one id slot gets past it (measured: without it
					// the ring picks up fill=#332e2a and vanishes, and on the security node it turns dashed).
					// This is a different spot from the shape's inline !important — the planted rectangle has no inline style.
					// Restoring stroke-dasharray explicitly is also because of (b): any property we do not write is won by that side as-is.
					// Keeping `rect` in the selector is for the same reason — (b) is (1,1,0), tying with a one-class
					// `#… .arch-ring`, and on a tie the later declaration wins, and mermaid's stylesheet is inside the SVG
					// so it is always later (measured: focal node thickness 2px · security node dashed).
					// display gets no !important: the tone rules below must beat the same property by specificity for the ring to turn on.
					`#${ARCH_CANVAS_ID} rect.arch-ring { display: none; fill: none !important; ` +
					"stroke-width: 2.5 !important; stroke-dasharray: none !important; " +
					"vector-effect: non-scaling-stroke; pointer-events: none; } " +
					// ok draws no border — if all nine nodes were outlined, borders would no longer distinguish where to act.
					// The class stays: it is the only marker that a verdict arrived, and the ring is merely the expression of that fact.
					`#${ARCH_CANVAS_ID} .arch-node-unverified > rect.arch-ring-state, #${ARCH_CANVAS_ID} .arch-zone-unverified > rect.arch-ring-state { display: inline; stroke: rgb(var(--faint)) !important; stroke-dasharray: 4 3 !important; } ` +
					// dashed is reserved for the unverified ring — the security classDef's dashed amber stroke would read as a second meaning.
					`#${ARCH_CANVAS_ID} .node.security > ${NODE_SHAPE_SELECTOR} { stroke-dasharray: none !important; } ` +
					getMapBorderRulesAR() +
					// corner badge at the label size, so it holds the same 13px floor; its opaque pill keeps the ring and the border out of the text
					`#${ARCH_CANVAS_ID} text.arch-ring-glyph { display: none; font-family: "JetBrains Mono", monospace; font-size: ${MAP_LABEL.fontPx}px; font-weight: 700; pointer-events: none; ` +
					"text-anchor: start; } " +
					`#${ARCH_CANVAS_ID} rect.arch-ring-glyph-pill { display: none; fill: rgb(var(--surface)); stroke-width: 1.5; vector-effect: non-scaling-stroke; pointer-events: none; } ` +
					`#${ARCH_CANVAS_ID} .arch-node-live-warn > text.arch-ring-glyph, #${ARCH_CANVAS_ID} .arch-zone-live-warn > text.arch-ring-glyph { display: inline; fill: rgb(var(--warn)); } ` +
					`#${ARCH_CANVAS_ID} .arch-node-live-warn > rect.arch-ring-glyph-pill, #${ARCH_CANVAS_ID} .arch-zone-live-warn > rect.arch-ring-glyph-pill { display: inline; stroke: rgb(var(--warn)); } ` +
					`#${ARCH_CANVAS_ID} .arch-node-live-crit > rect.arch-ring-glyph-pill, #${ARCH_CANVAS_ID} .arch-zone-live-crit > rect.arch-ring-glyph-pill { display: inline; stroke: rgb(var(--crit)); } ` +
					`#${ARCH_CANVAS_ID} .arch-node-live-crit > text.arch-ring-glyph, #${ARCH_CANVAS_ID} .arch-zone-live-crit > text.arch-ring-glyph { display: inline; fill: rgb(var(--crit)); } ` +
					`#${ARCH_CANVAS_ID} .arch-node-live-warn > rect.arch-ring-state, #${ARCH_CANVAS_ID} .arch-zone-live-warn > rect.arch-ring-state { display: inline; stroke: rgb(var(--warn)) !important; } ` +
					`#${ARCH_CANVAS_ID} .arch-node-live-crit > rect.arch-ring-state, #${ARCH_CANVAS_ID} .arch-zone-live-crit > rect.arch-ring-state { display: inline; stroke: rgb(var(--crit)) !important; } ` +
					// Zoom/pan/fit control cluster — canvas bottom right. Opaque face (permanent chrome) → no blur.
					// controls on the .btn atom · flex-end → the 32 squares and the wider Reset share the canvas-side edge
					".arch-zoom-controls { position: absolute; right: 8px; bottom: 28px; display: flex; flex-direction: column; align-items: flex-end; z-index: 2; } " +
					// Keyboard focus node ring — a11y focus marker for clickable nodes.
					// Same rectangle channel and radius family as the state ring, but it stands one layer outside — the state ring's colour, thickness and position are independent of focus.
					// The keyboard's only way to the health detail (ADR-20), so the focus spot must look the same on all nine nodes.
					// The UA default focus ring is turned off here — otherwise Chromium draws `auto 5px rgb(0,95,204)` as a square on top,
					// adding an angular marker next to the rounded one. When the old stroke rule failed on four nodes,
					// this UA ring was what had been filling that spot instead (measured).
					`#${ARCH_CANVAS_ID} .node:focus-visible { outline: none; } ` +
					`#${ARCH_CANVAS_ID} .node:focus-visible > rect.arch-ring-focus { display: inline; stroke: rgb(var(--focus-ring)) !important; } ` +
					// Part list in the node detail — inside the drawer width, so wrapping is the default instead of the table's nowrap.
					".arch-part-entry { display: flex; flex-direction: column; min-width: 0; } " +
					".arch-part-head { display: flex; align-items: baseline; flex-wrap: wrap; min-width: 0; } " +
					// Drill-down switch — appears only when a node has two or more daemon parts. It is a real button, so
					// it gets keyboard activation and focus order from the browser as-is.
					// placement only — the .disclosure atom draws it; flex-start → the column never stretches its box
					".arch-part-drill { align-self: flex-start; } " +
					".arch-legend { display: flex; flex-wrap: wrap; } " +
					`#${ARCH_CANVAS_ID} .${ZONE_TITLE_REDUNDANT_CLASS} > .cluster-label { display: none; } ` +
					".arch-run-entry { display: flex; align-items: baseline; flex-wrap: wrap; min-width: 0; } " +
					// Motion gate — stops node transitions (§8.4 contract). The zoom controls are .btn, so base.css's reduce block handles them.
					"@media (prefers-reduced-motion: reduce) { " +
					".arch-mermaid-canvas .node, .arch-mermaid-canvas .node > * { animation: none !important; transition: none !important; } }"}
			</style>

			{/* page-alert focus target — the header outlives the alert's recovery */}
			<div id={PAGE_HEAD_ID_AR} tabIndex={-1} className="flex-shrink-0">
				<PageHeader
					title="System map"
					freshness={<FreshnessStamp {...freshnessInput} />}
					refresh={
						<RefreshButton
							isBusy={isRefreshBusy}
							hasRead={diagState.data != null}
							onRefresh={triggerRefresh}
							label="Refresh system map"
						/>
					}
				/>
				<MapCaptionAR healthPending={healthPending} />
			</div>

			<div className="arch-page gap-list">
				{pageFailure && (
					<PageErrorBanner
						sources={pageFailure.sources}
						error={pageFailure.error}
						onRetry={triggerRefresh}
						isBusy={isRefreshBusy}
						focusTargetId={PAGE_HEAD_ID_AR}
					/>
				)}
				<AlarmLaneAR rows={alarmRows} onRetry={triggerRefresh} />

				<MapRegionAR
					diagState={diagState}
					pageFailure={pageFailure}
					isBusy={isRefreshBusy}
					onRetry={triggerRefresh}
					isEmpty={getMapEmptyMessageAR(activeDiagram) != null}>
					<DiagramBody
						diagState={diagState}
						activeDiagram={activeDiagram}
						nodeByLabel={nodeByLabel}
						ringToneByNodeId={ringToneByNodeId}
						unverifiedNodeIds={unverifiedNodeIds}
						healthPending={healthPending}
						zoneRingPlan={zoneRingPlan}
						attentionCountByNodeId={attentionCountByNodeId}
						onSelectNode={handleSelectNode}
					/>
				</MapRegionAR>

				<PartHealthBlockAR
					partRows={healthPartRows}
					isPending={healthPending}
					attentionEmpty={getAttentionEmptyAR(healthPartRows, healthPending, partFreshness)}
					freshness={partFreshness}
					nodeIndex={nodeIndex}
					onSelectNode={handleSelectNode}
				/>

				{activeDiagram && (
					<div id={ARCH_DESC_ID} className="sr-only">
						{activeDiagram.description || "No description available."}
					</div>
				)}

			</div>

			{/* Node click → drawer (name / description / health of the parts bound to this node + their logs / connected flows) */}
			{detail && (
				<DetailModal
					detail={detail}
					nodeIndex={nodeIndex}
					activeDiagram={activeDiagram}
					liveDaemonsByNodeId={liveDaemonsByNodeId}
					healthPartRows={healthPartRows}
					zoneIdByMemberId={zoneRingPlan.zoneIdByMemberId}
					payloadDaemon={payloadDaemon}
					onSelectDaemon={setPayloadDaemon}
					payloadState={payloadState}
					hookState={hookState}
					hookFailState={hookFailState}
					unpricedModelState={unpricedModelState}
					onClose={closeDetail}
				/>
			)}
		</div>
	);
}

/**
 * The map slot — the drawn map's card, or the read's state in its place.
 * Undrawn (in flight, failed, nothing to draw) → the slot lets go of the page-tall floor and ends at its content.
 * @param isEmpty - nothing to draw; read only once the map read answered
 * @param children - the map body drawn inside the card
 */
function MapRegionAR({ diagState, pageFailure, isBusy, onRetry, isEmpty, children }) {
	const { getRegionView } = window.UI;
	const view = getRegionView(diagState);

	return (
		<div className={view !== "ready" || isEmpty ? "arch-main arch-main-undrawn" : "arch-main"} id={MAP_REGION_ID_AR}>
			{/* view, not raw status — a cold Retry flips status to 'loading' but must stay this card, busy */}
			{view === "error" ? (
				<MapFailureAR error={diagState.error} pageFailure={pageFailure} isBusy={isBusy} onRetry={onRetry} />
			) : (
				<div className="card card--fill arch-col-card" aria-busy={diagState.busy ? "true" : undefined}>
					<div className="card-body flush" style={{ opacity: diagState.busy && diagState.data ? 0.6 : 1 }}>
						{children}
					</div>
				</div>
			)}
		</div>
	);
}

// the page alert names the map → a quiet map-sized pointer · else the page's one failure shape, the alarm card with its Retry
function MapFailureAR({ error, pageFailure, isBusy, onRetry }) {
	const { PageErrorBanner, RegionFailure } = window.UI;
	if (pageFailure?.sources?.includes(DIAGRAM_SOURCE_AR)) {
		return (
			<RegionFailure
				source={DIAGRAM_SOURCE_AR}
				shared={pageFailure}
				focusTargetId={MAP_REGION_ID_AR}
				minHeight={MAP_SLOT_MIN_PX}
				className="flex flex-col arch-col-card"
			/>
		);
	}
	return (
		<PageErrorBanner sources={[DIAGRAM_SOURCE_AR]} error={error} onRetry={onRetry} isBusy={isBusy} focusTargetId={MAP_REGION_ID_AR} />
	);
}

// Diagram canvas card (Mermaid native rendering)

function DiagramBody({
	diagState,
	activeDiagram,
	nodeByLabel,
	ringToneByNodeId,
	unverifiedNodeIds,
	healthPending,
	zoneRingPlan,
	attentionCountByNodeId,
	onSelectNode,
}) {
	// mermaid CDN polling — waits for the external script to finish loading (up to 5s).
	const [mermaidReady, setMermaidReady] = useStateAR(() =>
		Boolean(window.mermaid),
	);
	useEffectAR(() => {
		if (mermaidReady) return;
		const tick = setInterval(() => {
			if (window.mermaid) {
				setMermaidReady(true);
				clearInterval(tick);
			}
		}, 100);
		const stop = setTimeout(() => clearInterval(tick), 5_000);
		return () => {
			clearInterval(tick);
			clearTimeout(stop);
		};
	}, [mermaidReady]);

	if (diagState.status === "loading") return <MapLoadingAR />;
	const emptyMessage = getMapEmptyMessageAR(activeDiagram);
	if (emptyMessage) return <window.UI.EmptyState icon="workflow" {...emptyMessage} />;
	if (!mermaidReady) return <MapLoadingAR />;
	return (
		<MermaidCanvas
			diagramId={activeDiagram.id}
			source={activeDiagram.mermaid_source}
			diagramTitle={activeDiagram.title || activeDiagram.id}
			nodeByLabel={nodeByLabel}
			ringToneByNodeId={ringToneByNodeId}
			unverifiedNodeIds={unverifiedNodeIds}
			healthPending={healthPending}
			zoneRingPlan={zoneRingPlan}
			attentionCountByNodeId={attentionCountByNodeId}
			onSelectNode={onSelectNode}
		/>
	);
}

// the line an answered read with nothing to draw shows, or null when there is a source to draw
function getMapEmptyMessageAR(activeDiagram) {
	if (!activeDiagram) return { message: "No diagrams to show", hint: "The diagram source holds no diagram." };
	const source = activeDiagram.mermaid_source;
	if (typeof source !== "string" || source.trim().length === 0) return { message: "This diagram has no source", hint: "Its entry in the diagram source is empty." };
	return null;
}

function MapLoadingAR() {
	const { LoadingPlaceholder } = window.UI;
	return <LoadingPlaceholder label={DIAGRAM_SOURCE_AR} minHeight={MAP_SLOT_MIN_PX} />;
}

// MermaidCanvas — generates SVG with window.mermaid.render → injects into the container → enables svg-pan-zoom.
// SECURITY: the source is internal trusted diagram source → DOMPurify sanitize skipped (must be revisited if exposed to external input).
// drag/click distinction: tracks mousedown coordinates → moving 4px or more is a drag (click ignored).
function MermaidCanvas({
	diagramId,
	source,
	diagramTitle,
	nodeByLabel,
	ringToneByNodeId,
	unverifiedNodeIds,
	healthPending,
	zoneRingPlan,
	attentionCountByNodeId,
	onSelectNode,
}) {
	const containerRef = useRefAR(null);
	const panZoomRef = useRefAR(null);
	// For handleClick's drag threshold check (coordinates at mousedown).
	const dragStartRef = useRefAR(null);
	const [renderState, setRenderState] = useStateAR({
		status: "idle",
		error: null,
		svgHtml: null,
	});

	// Zoom/pan/fit controls — delegate to the panZoomRef instance. No-op when the instance is absent (safe static fallback).
	const zoomBy = useCallbackAR((factor) => {
		const inst = panZoomRef.current;
		if (inst) inst.zoomBy(factor);
	}, []);
	const resetView = useCallbackAR(() => {
		const inst = panZoomRef.current;
		if (inst) applyDefaultViewAR(inst, containerRef.current);
	}, []);
	const panBy = useCallbackAR((dx, dy) => {
		const inst = panZoomRef.current;
		if (inst) inst.panBy({ x: dx, y: dy });
	}, []);

	useEffectAR(() => {
		if (!source || !window.mermaid) return;

		let cancelled = false;
		setRenderState({ status: "rendering", error: null, svgHtml: null });

		// mermaid.render unique id (diagram + timestamp avoids collisions).
		const renderId = `mermaid-${diagramId}-${Date.now()}`;

		// Measuring before the web font (Pretendard) arrives makes mermaid clip boxes at the fallback font's width — the wider font swapped in afterwards overflows the last letters.
		// Measuring after fonts.ready makes the measured font = the drawn font.
		const fontsReady = document.fonts?.ready ?? Promise.resolve();

		// ELK layout preparation (public/mermaid-elk-loader.js) — the vendor bundle now arrives the first time this call
		// runs, so drawing without waiting means layout:'elk' silently falls back to dagre because registration has not happened.
		// When the preparation function is missing entirely (the loader script itself 404s), it draws accepting the fallback — the judgement that a
		// dagre layout beats losing the diagram altogether is the same as the `?? []` of the replaced inline registration.
		const elkReady = window.ensureElkLayout ? window.ensureElkLayout() : Promise.resolve();

		Promise.all([fontsReady, elkReady])
			.then(() => (cancelled ? null : window.mermaid.render(renderId, MAP_LABEL.directive + getMapColumnsAR(buildSingleLineMapSourceAR(source)).columnSource)))
			.then((result) => {
				if (cancelled || !result) return;
				setRenderState({ status: "ready", error: null, svgHtml: result.svg });
			})
			.catch((err) => {
				if (cancelled) return;
				const msg = err && err.message ? err.message : String(err);
				setRenderState({ status: "error", error: msg, svgHtml: null });
			});

		return () => {
			cancelled = true;
		};
	}, [source, diagramId]);

	// first post-render effect — every later effect measures the composed columns, so this must run before them
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		const svgEl = containerRef.current?.querySelector("svg");
		if (!svgEl || svgEl.dataset.archColumns === "1") return;
		svgEl.dataset.archColumns = "1";
		setMapColumnLayoutAR(svgEl, getMapColumnsAR(source), buildRedundantZoneIdsAR(source));
	}, [renderState.status, renderState.svgHtml, source]);

	// Right after the SVG enters the DOM — stores the backend node id in the dataset via label matching (node click → detail).
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		const root = containerRef.current;
		if (!root) return;

		const svgNodes = root.querySelectorAll("g.node");
		svgNodes.forEach((el) => {
			// classDef writes its stroke and dash inline with !important — only removing them lets the rules above win.
			if (MAP_BORDER_KEY_AR.some((item) => el.classList.contains(item.key)))
				el.querySelectorAll(":scope > :is(rect, path, polygon, circle, ellipse)").forEach((shape) => {
					shape.style.removeProperty("stroke");
					shape.style.removeProperty("stroke-dasharray");
				});

			const labelText = extractMermaidNodeLabelAR(el);
			if (!labelText) return;
			const norm = normalizeLabelAR(labelText);
			const matchedId = nodeByLabel.get(norm) || null;
			if (!matchedId) return;

			el.setAttribute("data-arch-node-id", matchedId);
			el.setAttribute("data-arch-label", labelText.replace(/\s+/g, " ").trim());
			// Keyboard entry — with the table removed, nodes became the only door to the health detail (ADR-20).
			// The table's rows were real buttons reachable by Tab, but only the canvas took focus among the nodes
			// (tabIndex sits on the canvas and its key handler is zoom/pan only), so without a mouse there was no way
			// to reach the detail. The file already had a `.node:focus-visible` rule, but no node could take
			// focus so it was dead — it comes alive here.
			el.setAttribute("tabindex", "0");
			el.setAttribute("role", "button");
			// The accessible name is the label as-is — it must be the text the screen read so the screen reader and what is visible do not diverge.
			el.setAttribute("aria-label", labelText.replace(/\s+/g, " ").trim());
		});
		setFlowTabOrderAR(root);
	}, [renderState.status, renderState.svgHtml, nodeByLabel]);

	// State ring — expresses one verdict (daemon ∪ part) as a border. Only switches classes; the planted rectangle does the drawing.
	//   It re-reads the data-arch-node-id planted by the effect above, so declaration order is execution order — moving it earlier leaves it empty on first render.
	//   The only canvas effect that reruns every polling tick — this is the path where only the verdict changes without a re-render.
	//   Hence ringToneByNodeId must be in deps: without it, health polls arrive but nothing repaints.
	//   A zone holding exactly one health node has its zone box express the verdict instead — if the node expressed the zone's verdict again,
	//   the same fact would read twice, so that node is skipped here.
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		const root = containerRef.current;
		if (!root) return;

		root.querySelectorAll("g.node").forEach((el) => {
			el.classList.remove(...LIVE_RING_CLASSES, NODE_UNVERIFIED_CLASS);
			const nodeId = el.getAttribute("data-arch-node-id");
			if (!nodeId) return;

			const unscoped = unscopedNodeIdAR(nodeId);
			const tone = ringToneByNodeId.get(unscoped);
			const isUnverified = !unverifiedNodeIds || unverifiedNodeIds.has(unscoped);
			el.setAttribute(
				"aria-label",
				getNodeAccessibleNameAR(el.getAttribute("data-arch-label") || "", tone, isUnverified),
			);
			if (zoneRingPlan.zoneByNodeId.has(unscoped)) return;

			const ringClass = getRingClassAR(tone, LIVE_RING_CLASS, isUnverified, NODE_UNVERIFIED_CLASS);
			if (ringClass) el.classList.add(ringClass);

			setCornerGlyphAR(el, tone, attentionCountByNodeId.get(unscoped));
		});

		root.querySelectorAll("g.cluster").forEach((el) => {
			el.classList.remove(...ZONE_RING_CLASSES, ZONE_UNVERIFIED_CLASS);
			const zoneId = matchZoneIdAR(el.id || "", zoneRingPlan.zoneIds);
			if (!zoneId) return;

			const nodeId = zoneRingPlan.nodeIdByZoneId.get(zoneId);
			if (!nodeId) return;

			const tone = ringToneByNodeId.get(nodeId);
			const isUnverified = Boolean(unverifiedNodeIds?.has(nodeId));
			const ringClass = getRingClassAR(tone, ZONE_RING_CLASS, isUnverified, ZONE_UNVERIFIED_CLASS);
			if (ringClass) el.classList.add(ringClass);

			setCornerGlyphAR(el, tone, attentionCountByNodeId.get(nodeId));
		});
	}, [
		renderState.status,
		renderState.svgHtml,
		nodeByLabel,
		ringToneByNodeId,
		unverifiedNodeIds,
		zoneRingPlan,
		attentionCountByNodeId,
	]);

	// SVG a11y — gives the root <svg> role/aria-label + an embedded <title> + aria-describedby (external description).
	//   Overwrites mermaid's self-generated <title>/aria-* with our meaningful values (screen readers read the diagram's purpose).
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		const root = containerRef.current;
		if (!root) return;
		const svgEl = root.querySelector("svg");
		if (!svgEl) return;

		svgEl.setAttribute("role", "img");
		svgEl.setAttribute("aria-label", `${diagramTitle} architecture diagram`);
		svgEl.setAttribute("aria-describedby", ARCH_DESC_ID);

		// Updates the embedded <title> — hover tooltip + secondary a11y channel.
		let titleEl = svgEl.querySelector(":scope > title");
		if (!titleEl) {
			titleEl = document.createElementNS(SVG_NS_AR, "title");
			svgEl.insertBefore(titleEl, svgEl.firstChild);
		}
		titleEl.textContent = diagramTitle;
	}, [renderState.status, renderState.svgHtml, diagramTitle]);

	/**
	 * Zone title margin — stretches the rect upward only to make a band.
	 * mermaid+ELK leaves only (title height + 15) between the zone rect top and the first node, and the title hugs the border within it.
	 * subGraphTitleMargin only pushes the title within that 15, and the ELK padding key does not survive the directive.
	 * It stretches upward only, so the bottom corners and node coordinates are unchanged — the orthogonality/width contract holds.
	 * Must run before pan-zoom reads the bbox.
	 */
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		const root = containerRef.current;
		if (!root) return;
		const redundantZoneIds = [...buildRedundantZoneIdsAR(source)];
		root.querySelectorAll("svg g.cluster").forEach((el) => {
			el.classList.toggle(ZONE_TITLE_REDUNDANT_CLASS, Boolean(matchZoneIdAR(el.id || "", redundantZoneIds)));
		});
		setZoneFullTitlesAR(root);
		// the member map is a function of source alone — keyed on source, since the plan object changes identity every poll
		fitZoneBoxesAR(root, zoneRingPlan.zoneIdByMemberId);
		root.querySelectorAll(`svg g.cluster:not(.${ZONE_TITLE_REDUNDANT_CLASS}) > rect:first-of-type`).forEach((rect) => {
			if (rect.dataset.archTitleBand === "1") return;
			const y = Number.parseFloat(rect.getAttribute("y"));
			const height = Number.parseFloat(rect.getAttribute("height"));
			if (!Number.isFinite(y) || !Number.isFinite(height)) return;
			rect.setAttribute("y", String(y - ZONE_TITLE_BAND));
			rect.setAttribute("height", String(height + ZONE_TITLE_BAND));
			rect.dataset.archTitleBand = "1";
		});
		growViewBoxToContentAR(root.querySelector("svg"));
	}, [renderState.status, renderState.svgHtml, source]);

	/**
	 * Plants ring rectangles — makes one slot per node and zone. Switching them on and off is the classes of the tone effect above;
	 * here only the geometry is set, so it does not rerun on polling ticks (deps are tied to render only).
	 * Must come after the zone title band effect — the band stretches zone rects upward, so measuring first would ring the old height.
	 * Planted on nodes that cannot receive a verdict too: only geometry is planted and display:none keeps it out of the bbox, so
	 * the fit computation does not wobble, and the property "any node can draw a verdict" holds with a single class.
	 */
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		const root = containerRef.current;
		if (!root) return;

		root.querySelectorAll("svg g.node").forEach((el) => {
			ensureRingRectAR(el, RING_STATE_CLASS);
			ensureRingRectAR(el, RING_FOCUS_CLASS);
		});
		root
			.querySelectorAll("svg g.cluster")
			.forEach((el) => ensureRingRectAR(el, RING_STATE_CLASS));
	}, [renderState.status, renderState.svgHtml]);

	// Enables svg-pan-zoom — diagramId change → cleanup → reinitialise on the new SVG + default view (overview).
	useEffectAR(() => {
		if (renderState.status !== "ready") return;
		if (!window.svgPanZoom) return;
		const root = containerRef.current;
		if (!root) return;

		const svgEl = root.querySelector("svg");
		if (!svgEl) return;

		// Removes mermaid's inline max-width/height (a safety net alongside the CSS !important).
		svgEl.style.maxWidth = "none";
		svgEl.style.maxHeight = "none";

		let instance = null;
		let raf1 = 0;
		let raf2 = 0;
		try {
			instance = window.svgPanZoom(svgEl, {
				// Control icons removed — mouse wheel/drag/double-click only.
				controlIconsEnabled: false,
				minZoom: PAN_ZOOM.MIN,
				maxZoom: PAN_ZOOM.MAX,
				zoomScaleSensitivity: 0.3,
				panEnabled: true,
				zoomEnabled: true,
				dblClickZoomEnabled: true,
				mouseWheelZoomEnabled: true,
				// false → a single click bubbles normally to React onClick → node click → keeps the detail modal.
				preventMouseEventsDefault: false,
				// Auto fit/center disabled → applyDefaultViewAR computes the absolute matrix scale directly.
				fit: false,
				center: false,
				contain: false,
			});
			panZoomRef.current = instance;

			// The initial synchronous call runs before flex layout resolves → the measured SVG width is small and the fit sets too small.
			//   double-rAF lets layout settle, then resize() → measured width updated → fit applied.
			raf1 = requestAnimationFrame(() => {
				raf2 = requestAnimationFrame(() => {
					if (panZoomRef.current !== instance) return; // replaced in the meantime
					applyDefaultViewAR(instance, root);
				});
			});
		} catch (_e) {
			// Initialisation failure → static SVG fallback (pan/zoom lost, the screen stays alive).
			instance = null;
			panZoomRef.current = null;
		}

		return () => {
			if (raf1) cancelAnimationFrame(raf1);
			if (raf2) cancelAnimationFrame(raf2);
			if (panZoomRef.current) {
				try {
					panZoomRef.current.destroy();
				} catch (_e) {
					/* ignore a destroy failure right before the DOM swap */
				}
				panZoomRef.current = null;
			}
			// The short-graph clamp of the render being cleaned up lingers in the reused canvas DOM → blocks it polluting the next graph's measurement.
			clearCanvasSizingAR(root);
		};
	}, [renderState.status, renderState.svgHtml]);

	// Node click — SVG event delegation (closest match on the .node selector, drags ignored).
	const handleMouseDown = useCallbackAR((e) => {
		dragStartRef.current = { x: e.clientX, y: e.clientY };
	}, []);

	const handleClick = useCallbackAR(
		(e) => {
			const nodeEl = e.target.closest("g.node");
			if (!nodeEl) return;
			// Ignored if it was a drag (a pan, not a node selection).
			const start = dragStartRef.current;
			if (start) {
				const dx = e.clientX - start.x;
				const dy = e.clientY - start.y;
				if (dx * dx + dy * dy > 16) return; // moved 4px or more → drag
			}
			const matchedId = nodeEl.getAttribute("data-arch-node-id");
			if (matchedId) onSelectNode(matchedId);
		},
		[onSelectNode],
	);

	// Enter/Space on a focused node — the same door as a click. Not mixed into one handler with the canvas zoom/pan keys:
	// those run while the canvas has focus, and these must run only while a node has focus.
	// Space has its default scroll blocked — otherwise the page scrolls down as the detail opens.
	const handleNodeKeyDown = useCallbackAR(
		(e) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			const nodeEl = e.target.closest("g.node");
			if (!nodeEl) return;
			const matchedId = nodeEl.getAttribute("data-arch-node-id");
			if (!matchedId) return;

			e.preventDefault();
			e.stopPropagation();
			onSelectNode(matchedId);
		},
		[onSelectNode],
	);

	// the arrows pan the focused canvas (keyboard reach of a drag); zoom and reset are the cluster's buttons, never a single key
	const handleKeyDown = useCallbackAR(
		(e) => {
			const PAN_STEP = 40;
			switch (e.key) {
				case "ArrowUp":
					panBy(0, PAN_STEP);
					break;
				case "ArrowDown":
					panBy(0, -PAN_STEP);
					break;
				case "ArrowLeft":
					panBy(PAN_STEP, 0);
					break;
				case "ArrowRight":
					panBy(-PAN_STEP, 0);
					break;
				default:
					return;
			}
			e.preventDefault();
		},
		[panBy],
	);

	if (renderState.status === "rendering" || renderState.status === "idle") {
		return <MapLoadingAR />;
	}
	if (renderState.status === "error") {
		const { RegionUnavailable } = window.UI;
		return <RegionUnavailable source={DIAGRAM_SOURCE_AR} error={renderState.error} />;
	}
	return (
		<>
			<div
				id={ARCH_CANVAS_ID}
				className="arch-mermaid-canvas"
				role="group"
				aria-busy={healthPending || undefined}
				aria-label={`${diagramTitle} — pan and zoom diagram`}
				tabIndex={0}
				onKeyDown={handleKeyDown}
			>
				{/* the diagram host — the canvas sizing rule targets its svg alone, never a control icon */}
				<div
					ref={containerRef}
					className="arch-mermaid-host"
					style={{ width: "100%", height: "100%" }}
					onMouseDown={handleMouseDown}
					onClick={handleClick}
					onKeyDown={handleNodeKeyDown}
					// SECURITY: internal trusted source — see the SECURITY comment above (sanitize skipped).
					dangerouslySetInnerHTML={{ __html: renderState.svgHtml }}
				/>

				{/* Zoom/pan/fit control cluster — bottom right. Equal entry point for touch/mouse/keyboard. */}
				<div
					className="arch-zoom-controls gap-stack"
					role="group"
					aria-label="Diagram zoom controls"
				>
					<button
						type="button"
						className="btn icon"
						onClick={() => zoomBy(1.25)}
						aria-label="Zoom in"
						title="Zoom in"
					>
						<ArchIconAR name="plus" />
					</button>
					<button
						type="button"
						className="btn icon"
						onClick={() => zoomBy(0.8)}
						aria-label="Zoom out"
						title="Zoom out"
					>
						<ArchIconAR name="minus" />
					</button>
					<button
						type="button"
						className="btn sm"
						onClick={resetView}
						aria-label="Reset diagram view"
						title="Reset view"
					>
						<ArchIconAR name="maximize" size={14} />
						Reset
					</button>
				</div>

			</div>
		</>
	);
}

// Control glyphs — reuse the Icon SoT markup (inherit currentColor). An icon button draws 16 (§7.15, the one glyph size of the
// C32 icon tier); the glyph that leads a word (Reset) passes 14, the size of a button's leading icon.
function ArchIconAR({ name, size = 16 }) {
	const { Icon } = window.UI;
	return <Icon name={name} size={size} />;
}

// Display names of dropped health responses — ties the fact rows and the load-failure alarm to calling the same names.
// The only place on the screen that tells 'no value' (empty array) apart from 'unreadable'.
// Holds only the four responses behind the header — the drill-down response (payloadState) is a fact that exists after opening one node,
// so including it would make the whole map 'unreadable' just because a row was expanded.
// inSentence — the page alert lists stores mid-sentence, so only the proper noun keeps a capital
const HEALTH_STORE_LABELS_AR = {
	daemonState: { name: "Daemons", inSentence: "daemon health" },
	hookState: { name: "Hooks", inSentence: "the hooks" },
	pgState: { name: "PostgreSQL", inSentence: "PostgreSQL" },
	hookFailState: { name: "Hook failures", inSentence: "hook failures" },
};

// every region the page reads, named as the page alert names it — the stamp, Refresh and the alert all read this list
function getPageReadEntriesAR(diagState, liveState, healthStates) {
	return [
		{ source: DIAGRAM_SOURCE_AR, state: diagState },
		{ source: LIVE_SOURCE_AR, state: liveState },
		...Object.keys(HEALTH_STORE_LABELS_AR).map((key) => ({
			source: HEALTH_STORE_LABELS_AR[key].inSentence,
			state: healthStates[key],
		})),
	];
}

/**
 * The one page alert for failed reads, or null — a shared outage, or any re-read that failed over held data.
 * A held region keeps status 'ready' and its old rings, so without this alert its failure reached only the stamp.
 * Null leaves a lone cold failure to its own region card or alarm row, each with its own Retry.
 */
function getPageFailureAR(entries) {
	const failed = entries.filter((entry) => entry.state && entry.state.error != null);
	const shared = window.UI.getSharedFailure(
		failed.map((entry) => ({ source: entry.source, error: entry.state.error })),
	);
	if (shared) return shared;

	const held = failed.find((entry) => entry.state.data != null);
	if (!held) return null;
	return { sources: failed.map((entry) => entry.source), error: held.state.error };
}

function getHealthStoreErrorsAR(states) {
	return Object.keys(HEALTH_STORE_LABELS_AR)
		.filter((key) => states[key] && states[key].status === "error")
		.map((key) => HEALTH_STORE_LABELS_AR[key].name);
}

/**
 * Hook chain detail — event → matcher → hook (T11). The summary the card used to give (event count · hook count) cannot answer
 * "which hook is hooked to which matcher", so that relationship is laid out as-is.
 * Paths · matchers · command strings are server text read from settings.json. They stay only as JSX text children
 * so React escapes them — no raw-HTML entry (dangerouslySetInnerHTML) may be introduced on this path
 * (LLM01). The file's only raw-HTML spot is the mermaid canvas, and these values never meet it.
 */
function HookChainDetail({ state }) {
	const { AbsentValue, MachineString, formatRelativeTime } = window.UI;
	const rows = getHookChainRows(state);

	// Calls loading and unreadable by different names — folding them into one sentence leaves the operator unable to decide whether to wait or fix.
	if (state && state.status === "error")
		return (
			<span className="fs-meta text-dim">
				Couldn't read the hook configuration: {state.error}
			</span>
		);

	if (rows === null)
		return <span className="fs-meta text-dim">Loading the hook chain…</span>;

	if (rows.length === 0)
		return <span className="fs-meta text-dim">This settings file configures no hooks.</span>;

	const sourceMtime = state.data?.source_mtime;

	return (
		<div className="arch-hook-chain">
			{/* Which file it was read from — this path is the first thing to check when a hook is reported not running */}
			<div className="arch-hook-head gap-list fs-meta text-dim">
				{state.data?.source_path ? <MachineString className="text-ink">{state.data.source_path}</MachineString> : <AbsentValue kind="none" />}
				{sourceMtime && <span>edited {formatRelativeTime(sourceMtime)}</span>}
			</div>
			<ul className="arch-hook-events gap-stack">
				{rows.map((row) => (
					<li key={row.event} className="arch-hook-event flex flex-col gap-stack min-w-0">
						{row.groups.length === 0 ? (
							<div className="arch-hook-head gap-list">
								<MachineString className="fs-meta text-ink">{row.event}</MachineString>
								{/* 0 is shown as a fact too — events existing with no hooks is a state worth investigating */}
								<span className="fs-meta text-faint">0 hooks</span>
							</div>
						) : (
							// hook paths run to ~30 lines — each event folds so the drawer reads as an event list first
							<details>
								<summary className="group disclosure">
									<window.UI.DisclosureChevron />
									<span>
										<MachineString className="fs-meta text-ink">{row.event}</MachineString>{" "}
										<span className="fs-meta text-faint">{`${row.hookCount} ${row.hookCount === 1 ? "hook" : "hooks"}`}</span>
									</span>
								</summary>
								<ul className="arch-hook-groups disclosure-body gap-stack">
									{/* position in the key — settings.json may repeat a matcher (or leave it empty) within one event; order is fixed settings order */}
									{row.groups.map((group, groupIndex) => (
										<li key={`${groupIndex}-${group.matcher}`} className="arch-hook-group flex flex-col gap-stack min-w-0">
											<MachineString className="fs-meta text-dim">{group.matcher}</MachineString>
											<ul className="arch-hook-list gap-stack">
												{group.hooks.map((hook, index) => (
													<li
														key={`${group.matcher}-${index}`}
														className="arch-hook-head gap-list fs-meta text-dim">
														<MachineString className="text-ink">{hook.command}</MachineString>
														{hook.type && <span className="fs-meta text-faint">{hook.type}</span>}
														{hook.timeout !== null && hook.timeout !== undefined && (
															<span className="fs-meta text-faint">timeout {hook.timeout}s</span>
														)}
													</li>
												))}
											</ul>
										</li>
									))}
								</ul>
							</details>
						)}
					</li>
				))}
			</ul>
		</div>
	);
}

/**
 * Hook failure log detail — failures within the window + the last record regardless of window (T12c).
 * The two facts are named separately: the list is tied to the days window and disappears when the window is empty, but the last failure
 * time is a MAX outside the window and remains. Letting an empty window read as 'never failed' would make the operator
 * skip investigating an incident worth investigating — that is why the server separates the two.
 * The last record is read only from the response field: deriving it from the list's maximum makes the value vanish on an empty window.
 * hook names · tables · error_kind are server text from the failure log. They stay only as JSX text children and
 * dateTime/title attributes so React escapes them — no raw-HTML
 * entry (dangerouslySetInnerHTML) may be introduced on this path (LLM01). The file's only raw-HTML spot is
 * the mermaid canvas, and these values never meet it.
 */
function HookFailureDetail({ state }) {
	const { AbsentValue, MachineString, StatusDot, formatRelativeTime, formatKstFull } = window.UI;
	const rows = getHookFailureRows(state);

	// Calls loading and unreadable by different names — folding them into one sentence leaves the operator unable to decide whether to wait or fix.
	if (state && state.status === "error")
		return (
			<span className="fs-meta text-dim">
				Couldn't read the hook failures: {state.error}
			</span>
		);

	if (rows === null)
		return <span className="fs-meta text-dim">Loading the hook failure log…</span>;

	const days = state.data?.days;
	const lastFailure = state.data?.last_failure_ts || null;
	const total = getHookFailureTotal(state.data, rows.length);

	return (
		<div className="arch-hook-fails">
			<div className="arch-hook-head gap-list fs-meta text-dim">
				{/* 0 is shown as a fact too — the window being empty is itself a statement paired with the last record below */}
				<span className="text-ink" data-hook-fail-total="">
					{total} {total === 1 ? "failure" : "failures"} in the last{" "}
					<window.UI.NoWrap>{days ?? <AbsentValue kind="none" />} days</window.UI.NoWrap>
				</span>
				{rows.length < total && <span>showing newest {rows.length}</span>}
				{lastFailure ? (
					<span>
						Last failure{" "}
						<time
							data-hook-fail-last=""
							dateTime={lastFailure}
							title={formatKstFull(lastFailure)}>
							{formatRelativeTime(lastFailure)}
						</time>
					</span>
				) : (
					<span>This log has never held a hook failure.</span>
				)}
			</div>
			{rows.length > 0 && (
				<ul className="arch-hook-fail-list">
					{rows.map((row) => (
						<li
							key={row.key}
							data-hook-fail-row=""
							className="arch-hook-head gap-list fs-meta text-dim">
							{row.failureTs ? (
								<time dateTime={row.failureTs} title={formatKstFull(row.failureTs)}>
									{formatRelativeTime(row.failureTs)}
								</time>
							) : (
								<AbsentValue kind="none" />
							)}
							{row.hookName ? <MachineString className="text-ink">{row.hookName}</MachineString> : <AbsentValue kind="none" />}
							{row.targetTable ? <MachineString>{row.targetTable}</MachineString> : <AbsentValue kind="none" />}
							{/* The label is the signal and the dot carries the tone — putting a severity colour on meta-size text
							    falls short of AA contrast, and colour alone does not distinguish failure kinds either */}
							<span className="inline-flex items-center">
								<StatusDot status={row.kind.tone} />
								{row.kind.label}
							</span>
							{row.reason && (
								<span className="break-all" data-hook-fail-reason="">
									{row.reason}
								</span>
							)}
							{row.retryAttempted && (
								<span className="fs-meta text-faint">retried</span>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/**
 * Pricing advisory — model ids cost-tracker priced with no pricing.json row (/api/health/unpriced-models).
 * Own line outside the failure log: a missing price row is no failed write → never in the failure count or tone.
 * Model ids are server text → JSX text children only, so React escapes them.
 * In flight with nothing held → no line: the advisory is no headline fact to wait on.
 */
function PricingAdvisoryDetail({ state }) {
	const { MachineString, formatRelativeTime, formatKstFull } = window.UI;
	if (!state || (state.status !== "ready" && state.status !== "error")) return null;

	return (
		<div className="arch-hook-fails" data-pricing-advisory="">
			<PricingAdvisoryBody state={state} />
			{state.status === "ready" && (state.data?.models || []).length > 0 && (
				<ul className="arch-hook-fail-list">
					{state.data.models.map((entry) => (
						<li key={entry.model} className="arch-hook-head gap-list fs-meta text-dim">
							<MachineString className="text-ink break-all">{entry.model}</MachineString>
							<span>
								{entry.event_count} cost {entry.event_count === 1 ? "event" : "events"}
							</span>
							<time dateTime={entry.last_seen_at} title={formatKstFull(entry.last_seen_at)}>
								{formatRelativeTime(entry.last_seen_at)}
							</time>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

// advisory heading sentence — one per state the read can land in
function PricingAdvisoryBody({ state }) {
	const { AbsentValue, StatusDot } = window.UI;
	const data = state.data;
	if (state.status === "error")
		return (
			<span className="fs-meta text-dim">
				Couldn't read the pricing advisory: {state.error}
			</span>
		);

	if (data?.roster_available === false)
		return (
			<span className="fs-meta text-dim">
				Pricing advisory unavailable — the pricing table couldn't be read, so unpriced models
				can't be listed.
			</span>
		);

	// a listed model never sits under the all-clear
	const count = Math.max(data?.model_count ?? 0, data?.models?.length ?? 0);
	if (count === 0)
		return (
			<span className="fs-meta text-dim">
				Every model run in the last {data?.days ?? <AbsentValue kind="none" />} days has a pricing row.
			</span>
		);

	return (
		<span className="arch-hook-head gap-list fs-meta text-dim">
			<span className="inline-flex items-center text-ink">
				<StatusDot status="warn" />
				Pricing advisory
			</span>
			<span>
				{count} {count === 1 ? "model" : "models"} ran in the last {data.days} days with no
				row in hooks/pricing.json.
			</span>
		</span>
	);
}

// The health section of the node detail — where the removed table used to stand (ADR-20). The table laid out the whole part roster on one screen;
// this shows only the parts bound to the clicked node. What still guarantees every part is reachable is not the screen but the
// binding instrument: every part has at least one node (AC-B2-2b) and all those nodes are drawn
// (AC-B2-2a), so no part can hide behind an undrawn node — that combination is a red test.
// Of the table's four columns only Nodes changes form: opening the panel already names the clicked node, so only the remaining
// bindings are called out (a 1:1 part has nothing to show, so nothing is drawn).

function NodePartHealth({
	nodeId,
	partRows,
	daemons,
	payloadDaemon,
	onSelectDaemon,
	payloadState,
	hookState,
	hookFailState,
	unpricedModelState,
}) {
	const { AbsentValue, MachineString, formatRelativeTime, daemonStatusLabel, daemonStatusTone } = window.UI;
	const [closedRowIds, setClosedRowIds] = useStateAR(() => new Set());

	const unscoped = unscopedNodeIdAR(nodeId);
	const rows = partRows.filter((row) => row.nodeIds.includes(unscoped));

	// Daemons already called out by a part row are removed here — the same daemon on two lines reads as a doubled verdict.
	const namedDaemons = new Set(rows.map((row) => row.daemonName).filter(Boolean));
	const looseDaemons = (daemons || []).filter(
		(daemon) => !namedDaemons.has(daemon.daemon_name),
	);

	// When no verdict is bound to this node the section does not exist — an empty heading lies that the verdict is empty.
	if (rows.length === 0 && looseDaemons.length === 0) return null;

	const toggleRuns = (row, isOpen) => {
		setClosedRowIds((current) => {
			const next = new Set(current);
			if (isOpen) next.add(row.id);
			else next.delete(row.id);
			return next;
		});
		if (!isOpen) onSelectDaemon?.(row.daemonName);
	};

	return (
		<div data-node-health={unscoped}>
			<DrawerHeadingAR>Health ({rows.length + looseDaemons.length})</DrawerHeadingAR>
			<window.UI.Stack gap="block" className="arch-drawer-part-list">
				{rows.map((row) => {
					const renderDetail = HEALTH_ROW_DETAILS[row.kind];
					// A drill-down response belongs to one daemon at a time — the detail expands only when the name matches, so another daemon's
					// run list is not drawn as this daemon's (a node can have two or more daemon parts bound).
					const isDrilled = !row.daemonName || row.daemonName === payloadDaemon;
					// Only the remaining bindings are called out — opening the panel already named the clicked node.
					const alsoLights = row.nodeIds.filter((id) => id !== unscoped);
					const isRunsOpen = isDrilled && !closedRowIds.has(row.id);
					const runsId = `arch-runs-${row.id}`;

					return (
						<div
							key={row.id}
							className="arch-part-entry gap-stack"
							data-health-row={row.id}
							data-health-tone={row.tone || undefined}
							data-daemon-row={row.daemonName || undefined}>
							<div className="arch-part-head gap-list">
								{/* a daemon part is named by its daemon id (§14.4) */}
								{row.daemonName ? (
									<MachineString className="fs-meta text-ink">{row.name}</MachineString>
								) : (
									<span className="fs-meta text-ink">{row.name}</span>
								)}
								<DrawerStatusAR tone={row.tone} text={getPartStatusTextAR(row)} />
								{/* last run = a daemon-only fact → no field on other parts; a daemon with none shows its absence (§2.2) */}
								{row.daemonName && (
									<span className="fs-meta text-dim">
										Last run{" "}
										{row.lastRunAt ? formatRelativeTime(row.lastRunAt) : <AbsentValue kind="none" />}
									</span>
								)}
							</div>

							{row.daemonName && row.cause && <div className="fs-meta text-dim">{row.cause}</div>}

							{alsoLights.length > 0 && (
								<div className="fs-meta text-faint">
									Also lights: {alsoLights.join(", ")}
								</div>
							)}

							{/* Kinds with nothing to expand (pg · browser) draw nothing — a spot that opens an empty area
							    lies that there is something to read. Kinds with content expand right away when it is the drilled daemon (collapsed via the trigger). */}
							{renderDetail && row.daemonName && (
								// one label in both states → the open state rides aria-expanded and the chevron (§7.16)
								<window.UI.DisclosureButton
									isOpen={isRunsOpen}
									onToggle={() => toggleRuns(row, isRunsOpen)}
									controls={isRunsOpen ? runsId : undefined}
									className="arch-part-drill fs-meta"
									label={`Recent runs for ${row.daemonName}`}
								/>
							)}
							{renderDetail && (!row.daemonName || isRunsOpen) && (
								<div
									id={runsId}
									className="disclosure-body flex flex-col gap-list"
									data-health-detail={row.id}
									data-daemon-detail={row.daemonName || undefined}>
									{renderDetail(row, {
										payloadState,
										hookState,
										hookFailState,
										unpricedModelState,
									})}
								</div>
							)}
						</div>
					);
				})}

				{/* Daemons not in the part table — a fact formerly carried by the pill line next to the name. It answers the same question
				    ("how is this node right now"), so it stands in the same list. The part rows' data attributes are
				    not used: the harness counts part verdicts by that name, and this line is not a part. */}
				{looseDaemons.map((daemon) => (
					<div
						key={daemon.daemon_name}
						className="arch-part-entry gap-stack"
						data-live-daemon={daemon.daemon_name}
						data-live-tone={daemonStatusTone(daemon.effective_status) || undefined}>
						<div className="arch-part-head gap-list">
							<MachineString className="fs-meta text-ink">
								{daemon.daemon_name}
							</MachineString>
							<DrawerStatusAR
								tone={daemonStatusTone(daemon.effective_status)}
								text={daemonStatusLabel(daemon.effective_status)}
							/>
							<span className="fs-meta text-dim">
								Last run{" "}
								{daemon.last_run_at ? formatRelativeTime(daemon.last_run_at) : <AbsentValue kind="none" />}
							</span>
						</div>
					</div>
				))}
			</window.UI.Stack>
		</div>
	);
}

// one status look for every drawer row — a bare tone glyph and its word, no chip; no verdict → the word alone
function DrawerStatusAR({ tone, text }) {
	if (!tone) return <span className="fs-meta text-dim">{text}</span>;
	return (
		<span className="fs-meta inline-flex items-center text-dim">
			<window.UI.StatusDot status={tone} />
			{text}
		</span>
	);
}

/**
 * Expansion area body — lists the selected daemon's recent runs as date + reason (T9c).
 * Both the reason strings and the unreadable reason (state.error) are server text. They stay only as JSX text children so React
 * escapes them — no raw-HTML entry (dangerouslySetInnerHTML) may be introduced on this path (LLM01).
 * The file's only raw-HTML spot is the mermaid canvas, and these values never meet it.
 */
function DaemonRunDetail({ daemon, cause, state }) {
	const { AbsentValue, formatKstDay } = window.UI;
	const runs = getDaemonRunRows(state, daemon);

	// Calls loading and unreadable by different names — folding them into one sentence leaves the operator unable to decide whether to wait or fix.
	// The fold yields null in both cases (no response · name mismatch), so the state must be read directly here.
	if (state && state.status === "error")
		return (
			<span className="fs-meta text-dim">
				Couldn't read the recent runs: {state.error}
			</span>
		);

	if (runs === null)
		return (
			<span className="fs-meta text-dim">Loading recent runs for {daemon}…</span>
		);

	if (runs.length === 0)
		return <span className="fs-meta text-dim">No stored runs for {daemon}.</span>;

	const summary = getRunSummaryAR(runs);
	return (
		<div className="flex flex-col gap-list">
			{/* the row's cause already reads the run line → the runs head does not say it twice */}
			{summary.text !== cause && <span className="fs-meta text-ink">{summary.text}</span>}
			{summary.failures.length > 0 && (
		<ul className="flex flex-col gap-list">
			{summary.failures.map((run) => (
				<li key={run.key} className="arch-run-entry gap-list">
					<span className="fs-meta text-ink tnum">{run.runDate ? formatKstDay(run.runDate) : <AbsentValue kind="none" />}</span>
					{run.reasons.length === 0 ? (
						<span className="fs-meta text-dim">
							{RUN_VERDICT_NOTE[run.verdict] || `Verdict: ${run.verdict}`}
						</span>
					) : (
						<ul className="flex flex-col gap-stack min-w-0">
							{run.reasons.map((reason) => (
								<li key={reason.key} className="fs-meta text-dim">
									{reason.message ?? <AbsentValue kind="none" />}
									{/* A signature repeated within one cycle shows its count — a one-off outage and a repeated outage are different incidents */}
									{reason.count > 1 && (
										<span className="text-faint"> ×{reason.count}</span>
									)}
								</li>
							))}
						</ul>
					)}
				</li>
			))}
		</ul>
			)}
		</div>
	);
}

// Node detail drawer — handles nodes only (no layer/edge clicks). Overlay/contract delegated to DetailSurface.

function DetailModal({
	detail,
	nodeIndex,
	activeDiagram,
	liveDaemonsByNodeId,
	healthPartRows,
	zoneIdByMemberId,
	payloadDaemon,
	onSelectDaemon,
	payloadState,
	hookState,
	hookFailState,
	unpricedModelState,
	onClose,
}) {
	// Guards against the React state batching edge case where detail is undefined.
	if (!detail) return null;

	const nodeId = detail?.payload?.id;
	const info = nodeId ? nodeIndex.get(nodeId) : null;

	let body;
	if (!info)
		body = <window.UI.EmptyState kind="no-results" hint="No node matches this label." />;
	else
		body = (
			<NodeDetailBody
				info={info}
				flows={activeDiagram?.flows || []}
				nodeIndex={nodeIndex}
				liveDaemonsByNodeId={liveDaemonsByNodeId}
				healthPartRows={healthPartRows}
				zoneIdByMemberId={zoneIdByMemberId}
				payloadDaemon={payloadDaemon}
				onSelectDaemon={onSelectDaemon}
				payloadState={payloadState}
				hookState={hookState}
				hookFailState={hookFailState}
				unpricedModelState={unpricedModelState}
			/>
		);

	// kind comes from the layer — the node type reads "Agent" for the entry, orchestrator and scheduled jobs
	const { DetailSurface } = window.UI;

	return (
		<DetailSurface
			open
			onClose={onClose}
			variant="drawer"
			title={<h2>{info ? info.label || info.id : "Node"}</h2>}
			sub={info?.layer_label}
			labelledBy="ar-node-detail-title"
			bodyClassName="space-y-group-below"
		>
			{body}
		</DetailSurface>
	);
}

function NodeDetailBody({
	info,
	flows,
	nodeIndex,
	liveDaemonsByNodeId,
	healthPartRows,
	zoneIdByMemberId,
	payloadDaemon,
	onSelectDaemon,
	payloadState,
	hookState,
	hookFailState,
	unpricedModelState,
}) {
	const { DetailField } = window.UI;
	// Based on node_ids bindings — label/name fuzzy matching retired (F32). A node can have several daemon bindings (F39).
	//   The verdict is carried by the health rows below, not a pill line — so a node's state is read in one place.
	const daemons = liveDaemonsByNodeId.get(unscopedNodeIdAR(info.id)) || [];

	const endpointIds = getFlowEndpointIdsAR(info.id, zoneIdByMemberId);
	const inbound = flows.filter((f) => endpointIds.has(f.to));
	const outbound = flows.filter((f) => endpointIds.has(f.from));

	return (
		<>
			{/* The order follows the operator's questions — what is it · how is it now · what does it reach ·
			    where does it open. Path and description are used only after choosing those answers, so they go last. */}
			<NodePartHealth
				nodeId={info.id}
				partRows={healthPartRows}
				daemons={daemons}
				payloadDaemon={payloadDaemon}
				onSelectDaemon={onSelectDaemon}
				payloadState={payloadState}
				hookState={hookState}
				hookFailState={hookFailState}
				unpricedModelState={unpricedModelState}
			/>
			<FlowSummary
				inbound={inbound}
				outbound={outbound}
				nodeIndex={nodeIndex}
			/>
			<OwningScreenLinkAR nodeId={info.id} />
			<DetailField label="File path" value={info.path} mono />
			<DetailField label="Description" value={info.description} isStacked />
		</>
	);
}

// drawn node → the screen that reads that part's records (hash id = app.jsx NAV id). Unowned parts get no link.
const OWNING_SCREEN_BY_NODE_AR = {
	agent_layer: { id: "agents", label: "Agents" },
	hook_pipeline: { id: "outcomes", label: "Task results" },
	autoagent_d: { id: "improvement", label: "Learning" },
	wiki_d: { id: "wiki", label: "Wiki" },
	doc_export: { id: "clauded-docs", label: "Documents" },
};

function getOwningScreenAR(nodeId) {
	const bareId = unscopedNodeIdAR(nodeId);
	return Object.hasOwn(OWNING_SCREEN_BY_NODE_AR, bareId) ? OWNING_SCREEN_BY_NODE_AR[bareId] : null;
}

function OwningScreenLinkAR({ nodeId }) {
	const owner = getOwningScreenAR(nodeId);
	if (!owner) return null;
	return (
		<div>
			<DrawerHeadingAR>Records</DrawerHeadingAR>
			<a className="fs-body" href={`#${owner.id}`}>
				Open {owner.label}
			</a>
		</div>
	);
}

function FlowSummary({ inbound, outbound, nodeIndex }) {
	const total = inbound.length + outbound.length;
	if (total === 0)
		return <div className="fs-meta text-faint">No connections</div>;
	return (
		<div>
			<DrawerHeadingAR>Connections ({total})</DrawerHeadingAR>
			<div className="space-y-list">
				{inbound.length > 0 && (
					<FlowList
						title="Incoming"
						direction="in"
						items={inbound}
						nodeIndex={nodeIndex}
					/>
				)}
				{outbound.length > 0 && (
					<FlowList
						title="Outgoing"
						direction="out"
						items={outbound}
						nodeIndex={nodeIndex}
					/>
				)}
			</div>
		</div>
	);
}

function FlowList({ title, items, nodeIndex, direction }) {
	const { getDisplayName } = window.UI;
	const peerWord = direction === "in" ? "from" : "to";
	return (
		<div>
			<h4 className="fs-meta text-dim mb-stack">{title}</h4>
			<ul
				className="fs-meta text-dim space-y-stack"
				style={{ maxHeight: 160, overflowY: "auto" }}
			>
				{items.map((f) => (
					<li key={f.id} className="break-words">
						<span className="text-faint">{getDisplayName("edge", f.edge_type)}</span>{" "}
						{peerWord} {getFlowPeerLabelAR(f, direction, nodeIndex)}
						{f.label && <span className="text-faint"> · {f.label}</span>}
					</li>
				))}
			</ul>
		</div>
	);
}

// the drawer title already names the open node → a row names only the other end of the edge
function getFlowPeerLabelAR(flow, direction, nodeIndex) {
	const peerId = direction === "in" ? flow.from : flow.to;
	return nodeIndex.get(peerId)?.label || peerId;
}

// a drawer section's heading — Health, Records and Connections share one look
function DrawerHeadingAR({ children }) {
	return <h3 className="fs-title font-semibold text-ink mb-stack">{children}</h3>;
}

// node.id → drawer info; a whole zone is named by its full wording, since the drawn title is one word
function getNodeIndexAR(diagram) {
	const idx = new Map();
	if (!diagram) return idx;

	for (const layer of diagram.layers || []) {
		for (const node of layer.nodes || []) {
			idx.set(node.id, {
				...node,
				label: getZoneFullTitleAR(node.id) ?? node.label,
				layer_id: layer.id,
				layer_label: getZoneFullTitleAR(layer.id) ?? layer.label,
				layer_role: layer.role,
			});
		}
	}
	return idx;
}

// payload id `${diagramId}.${zoneId}` → the zone's full wording, null for any non-zone id
function getZoneFullTitleAR(scopedId) {
	const zoneId = scopedId.slice(scopedId.lastIndexOf(".") + 1);
	return Object.hasOwn(ZONE_FULL_TITLE_AR, zoneId) ? ZONE_FULL_TITLE_AR[zoneId] : null;
}

// Shared chrome (AR-suffixed: prevents collisions with other screens' helpers)

/**
 * Alarm lane row — drawn as one shared AlertCard; tone rides only in the card's glyph well.
 * The row wrapper holds role=alert — if the lane held it, the four facts would fold into one alarm and could not be counted by name · the card gives up the role via hasLiveHost.
 */
function AlarmRowAR({ row, onRetry }) {
	const { AlertCard } = window.UI;
	const retry = onRetry && row.retry && (
		<button className="btn sm" onClick={onRetry}>
			Retry
		</button>
	);
	return (
		<div role="alert" data-alarm={row.key} data-alarm-tone={row.tone} className="arch-alarm-row">
			<AlertCard
				tone={row.tone}
				hasLiveHost
				title={row.title}
				body={row.note}
				details={row.detail}
				subjects={row.badges}
				actions={retry || null}
			/>
		</div>
	);
}

/**
 * Alarm lane — lays out only facts the operator must act on, in severity order.
 * Neither loading nor an empty state: both would draw 'no problem' like a problem — with no rows it is not in the DOM.
 */
function AlarmLaneAR({ rows, onRetry }) {
	if (!rows || rows.length === 0) return null;
	return (
		<div className="arch-alarm-lane flex flex-col gap-list shrink-0">
			{rows.map((row) => (
				<AlarmRowAR key={row.key} row={row} onRetry={onRetry} />
			))}
		</div>
	);
}

// Pure helpers

async function fetchJsonAR(url, signal) {
	const res = await fetch(url, {
		signal,
		headers: { Accept: "application/json" },
	});
	if (!res.ok) throw await window.UI.getFetchError(res);
	return res.json();
}

// default-view absolute scale from arguments alone (no DOM/instance) · unmeasured dims → DEFAULT_VIEW_SHARE at natural size · never past the label ceiling
function getDefaultViewScaleAR(paneW, paneH, graphW, graphH) {
	if (!(paneW > 0 && paneH > 0 && graphW > 0 && graphH > 0)) return DEFAULT_VIEW_SHARE;
	const containFit = Math.min(paneW / graphW, paneH / graphH);
	return Math.min(DEFAULT_VIEW_SHARE * Math.min(containFit, 1), MAP_LABEL.ceilingPx / MAP_LABEL.fontPx);
}

/**
 * Sets the default view: the drawing at DEFAULT_VIEW_SHARE of the contain fit, centred in the frame a contain-fit drawing would fill.
 * The library zoom bounds are relative to the zoom at the last resize(), so they are widened for the jump and rebased after it — a Reset from a deep zoom-in lands exactly here.
 */
function applyDefaultViewAR(instance, root) {
	// Removes the previous render's short-graph clamp before measuring → getSizes() measures the real full pane (must sit above the early-return guard).
	clearCanvasSizingAR(root);
	if (!instance || typeof instance.getSizes !== "function") return;
	applyPaneFloorAR(root);
	// Forces the measured pane dims to refresh (guards against the stale width at init time).
	try {
		instance.resize();
	} catch (_e) {
		/* on resize failure, carry on even with stale dims */
	}

	const s = instance.getSizes();
	const realW = s.viewBox?.width || 0;
	const realH = s.viewBox?.height || 0;
	if (realW <= 0 || realH <= 0 || s.width <= 0 || s.height <= 0) return;

	// the zoom controls stand over the pane's right edge → the drawing fits beside them, so no box sits under a button
	const drawableW = s.width - Math.max(getControlsGutterAR(root), MAP.PANE.CONTROLS_MIN_INSET_PX);
	const paneH = getFitPaneHeightAR(root, s.height);
	const targetAbs = getDefaultViewScaleAR(drawableW, paneH, realW, realH);
	const frameH = (realH * targetAbs) / DEFAULT_VIEW_SHARE;

	// zoom() is relative to the zoom resize() just rebased on (= realZoom) · the CTM lags it by a frame after a zoom, so it is not the base
	const relative = s.realZoom > 0 ? targetAbs / s.realZoom : targetAbs;
	zoomUnclampedAR(instance, relative);

	// pan({x,y}) sets the viewport CTM's e/f (screen-pixel translation) directly · cancels the viewBox origin (-origin*scale) + centres the slack on both axes.
	const slackX = Math.max(0, (drawableW - realW * targetAbs) / 2);
	// the short-graph clamp never takes the pane under the floor, a width-bound drawing included
	const clampH = Math.max(frameH, MAP.PANE.FLOOR_PX);
	const slackY = Math.max(0, (Math.min(clampH, s.height) - realH * targetAbs) / 2);
	instance.pan({
		x: -(s.viewBox.x || 0) * targetAbs + slackX,
		y: -(s.viewBox.y || 0) * targetAbs + slackY,
	});
	if (clampH < s.height - 0.5) setCanvasHeightAR(root, clampH);
	rebaseZoomAR(instance);

	// fit-applied mark — until the library's next-frame CTM flush, the viewport still holds its viewBox meet scale
	root
		?.querySelector(".svg-pan-zoom_viewport")
		?.setAttribute("data-arch-fit-scale", String(targetAbs));
}

// relative zoom that the library's [minZoom, maxZoom] bounds cannot clamp, bounds restored afterwards
function zoomUnclampedAR(instance, relative) {
	if (typeof instance.setMinZoom !== "function") {
		instance.zoom(relative);
		return;
	}
	instance.setMinZoom(Math.min(PAN_ZOOM.MIN, relative));
	instance.setMaxZoom(Math.max(PAN_ZOOM.MAX, relative));
	instance.zoom(relative);
	instance.setMinZoom(PAN_ZOOM.MIN);
	instance.setMaxZoom(PAN_ZOOM.MAX);
}

// resize() re-reads the pane size and re-bases the zoom bounds on the current zoom — the buttons scale about the cached pane centre
function rebaseZoomAR(instance) {
	try {
		instance.resize();
	} catch (_e) {
		/* stale pane size only shifts the zoom centre */
	}
}

// width the zoom controls take from the pane's right edge, measured so any control size or offset is covered
function getControlsGutterAR(root) {
	const canvas = getCanvasAR(root);
	const controls = canvas?.querySelector(".arch-zoom-controls");
	if (!controls) return 0;
	return Math.max(0, canvas.getBoundingClientRect().right - controls.getBoundingClientRect().left);
}

// Removes the canvas inline sizing (short-graph clamp) → restores the CSS default flex-fill (blocks the previous graph's height/flex lingering and polluting the next measurement).
// root may be either the container or the canvas itself.
function clearCanvasSizingAR(root) {
	const canvas = getCanvasAR(root);
	if (!canvas) return;
	canvas.style.height = "";
	canvas.style.flex = "";
	canvas.removeAttribute(CANVAS.FIT_HEIGHT_ATTR);
}

// grows a short pane to the floor before the fit measures it · the fit still clamps the canvas to its frame when width binds
function applyPaneFloorAR(root) {
	const canvas = getCanvasAR(root);
	if (!canvas || canvas.getBoundingClientRect().height >= MAP.PANE.FLOOR_PX) return;
	setCanvasHeightAR(root, MAP.PANE.FLOOR_PX);
}

// height the default view fits in — the first-screen height, raised to the floor, which wins over the System parts peek band
function getFitPaneHeightAR(root, paneH) {
	const firstScreen = Math.min(paneH, getFirstScreenCanvasHeightAR(root));
	return Math.min(paneH, Math.max(firstScreen, MAP.PANE.FLOOR_PX));
}

// tallest pane whose bottom leaves PART_HEALTH.PEEK_PX of the first screen under it — the map is tall enough to push the block off it
function getFirstScreenCanvasHeightAR(root) {
	const canvas = getCanvasAR(root);
	const page = canvas?.closest(".arch-page");
	if (!page) return Infinity;
	const screenBottom = Math.min(page.getBoundingClientRect().bottom, window.innerHeight);
	const height = screenBottom - (canvas.getBoundingClientRect().top + page.scrollTop) - PART_HEALTH.PEEK_PX;
	return height > 0 ? height : Infinity;
}

function setCanvasHeightAR(root, heightPx) {
	const canvas = getCanvasAR(root);
	if (!canvas) return;
	canvas.style.height = `${Math.ceil(heightPx)}px`;
	canvas.style.flex = "none";
	canvas.setAttribute(CANVAS.FIT_HEIGHT_ATTR, "");
}

function getCanvasAR(root) {
	if (!root) return null;
	return root.classList?.contains("arch-mermaid-canvas") ? root : (root.closest?.(".arch-mermaid-canvas") ?? null);
}

// Server daemon list → daemon array per unscoped mermaid node id (F39).
//   Accumulates a list per id so one is not lost to last-writer-wins when a node has several daemon bindings.
function buildLiveDaemonsByNodeId(daemons) {
	const m = new Map();
	for (const d of daemons || []) {
		for (const nid of d.node_ids || []) {
			const list = m.get(nid);
			if (list) list.push(d);
			else m.set(nid, [d]);
		}
	}
	return m;
}

// legend — ring marks and the dashed ring from the canvas's own vocabulary, then the role borders;
// each line reads the meaning, since its swatch already shows the mark
function getMapLegendItemsAR() {
	const rings = ["warn", "crit"].map((tone) => ({
		key: tone,
		kind: "ring",
		mark: getCornerGlyphTextAR(tone, 1),
		label: HEALTH_WORD_AR[tone],
	}));
	const count = { key: "count", kind: "count", mark: `${getCornerGlyphTextAR("crit", 1)}×N`, text: "N parts in this box need attention" };
	const dashed = { key: "unverified", kind: "dashed", label: UNVERIFIED_WORD_AR };
	const borders = MAP_BORDER_KEY_AR.map((item) => ({ ...item, kind: "border" }));
	return [...rings, count, dashed, ...borders].map((item) => ({ ...item, text: item.text ?? getSentenceCaseAR(item.label) }));
}

function getSentenceCaseAR(words) {
	return words.charAt(0).toUpperCase() + words.slice(1);
}

// role node borders painted with their legend swatch token
function getMapBorderRulesAR() {
	return MAP_BORDER_KEY_AR.map(
		(item) => `#${ARCH_CANVAS_ID} .node.${item.key} > ${NODE_SHAPE_SELECTOR} { stroke: rgb(var(${item.token})) !important; } `,
	).join("");
}

// the key to the canvas under the h1 (spec 44084 §3.1, §12.5) — the legend, then how to open a box
function MapCaptionAR({ healthPending }) {
	return (
		<div className="arch-caption flex flex-col gap-list mb-header">
			<ul className="arch-legend gap-y-stack gap-x-block fs-meta text-dim" aria-label="Map legend">
				{getMapLegendItemsAR().map((item) => (
					<li key={item.key} className="arch-legend-item inline-flex items-center gap-label-inline">
						<span
							aria-hidden="true"
							className={`arch-legend-swatch arch-legend-swatch-${item.kind === "ring" ? item.key : item.kind} font-bold leading-none`}
							style={item.token ? { borderColor: `rgb(var(${item.token}))` } : undefined}>
							{item.mark || ""}
						</span>
						{item.text}
					</li>
				))}
			</ul>
			{/* one slot for the load note and the hint, so the map below never moves */}
			<p className="fs-meta text-faint">
				<span role="status">{healthPending ? "Loading health…" : ""}</span>
				{!healthPending && <span aria-hidden="true">Click a box for details</span>}
			</p>
		</div>
	);
}

// accessible name = label + health word, so the verdict reaches a screen reader, not only the ring colour.
function getNodeAccessibleNameAR(label, tone, isUnverified) {
	// mirrors getRingClassAR — a flagged tone outranks unverified, which outranks ok.
	const isFlagged = tone === "warn" || tone === "crit";
	const word = !isFlagged && isUnverified ? UNVERIFIED_WORD_AR : HEALTH_WORD_AR[tone];
	return word ? `${label}, ${word}` : label;
}

// unscoped node id → attention parts bound there — the same population the System parts head counts.
function buildAttentionCountByNodeIdAR(partRows) {
	const counts = new Map();
	for (const row of partRows || []) {
		if (row.tone !== "warn" && row.tone !== "crit") continue;
		for (const nodeId of row.nodeIds || []) counts.set(nodeId, (counts.get(nodeId) || 0) + 1);
	}
	return counts;
}

// mark alone for one part; with a count once a node stands for several, so the caption tallies.
function getCornerGlyphTextAR(tone, attentionCount) {
	const mark = RING_GLYPH_MARK[tone];
	if (!mark) return "";
	return attentionCount > 1 ? `${mark}×${attentionCount}` : mark;
}

const MAP_NODE_LINE_RE = /^(\s*[A-Za-z_][\w-]*)(\(\[|\[\(|\[\[|\[|\(\(|\(|\{)(?:"([^"]*)"|([^"\]\)}]*))(\]\)|\)\]|\]\]|\]|\)\)|\)|\})\s*$/;

/**
 * Draws every map label on one line — stored breaks are dropped and the wrap ceiling sits above the widest label.
 * Edge labels get no-break spaces: mermaid wraps them at its own fixed width, which wrappingWidth does not reach.
 */
function buildSingleLineMapSourceAR(source) {
	return source
		.split("\n")
		.map((line) => {
			const zone = /^(\s*subgraph\s+[\w-]+\s*\[)"([^"]*)"(\]\s*)$/.exec(line);
			if (zone) return `${zone[1]}"${getLabelWordsAR(zone[2]).join(" ")}"${zone[3]}`;
			const edge = MAP.EDGE.LABEL_RE.exec(line);
			if (edge) return line.replace(MAP.EDGE.LABEL_RE, `$1${getLabelWordsAR(edge[2]).join("\u00a0")}$3`);
			const node = MAP_NODE_LINE_RE.exec(line);
			if (!node) return line;
			const [, head, open, quotedLabel, bareLabel, close] = node;
			const words = getLabelWordsAR(quotedLabel ?? bareLabel);
			return words.length === 0 ? line : `${head}${open}"${words.join(" ")}"${close}`;
		})
		.join("\n");
}

/**
 * Splits the flat map source into a sources column wrapper and a pipeline column wrapper, each laid out top to bottom.
 * Edges between the columns, the bypass and every spine label stay out of the layout and are returned for the screen to draw.
 */
function getMapColumnsAR(source) {
	const { zoneIdByMemberId } = buildZoneRingPlanAR(source);
	const { columns, rest, screenEdges, spineLabels } = getMapColumnLinesAR(source.split("\n").slice(1), zoneIdByMemberId);
	return { columnSource: buildMapColumnSourceAR(columns, rest), screenEdges, spineLabels, zoneIdByMemberId };
}

// source lines sorted four ways — zone blocks into their column, edges the screen draws, spine labels, the rest kept for the root
function getMapColumnLinesAR(lines, zoneIdByMemberId) {
	const getZone = (id) => zoneIdByMemberId.get(id) ?? id;
	const sorted = { columns: { sources: [], pipeline: [] }, rest: [], screenEdges: [], spineLabels: [] };
	let zone = "";
	for (const line of lines) {
		zone = /^\s*subgraph\s+([\w-]+)/.exec(line)?.[1] ?? zone;
		const edge = zone ? null : MAP.EDGE.LINE_RE.exec(line);
		if (zone) sorted.columns[getZoneColumnAR(getZone(zone))].push(line);
		else if (edge) setEdgeLineAR(sorted, line, edge, getZone);
		else sorted.rest.push(line);
		if (/^\s*end\s*$/.test(line)) zone = "";
	}
	return sorted;
}

// an edge line → a screen edge, or an unlabelled ELK edge plus its spine label — an ELK label takes a layer of its own, and the spine's height binds the 1024 fit
function setEdgeLineAR(sorted, line, [, from, label, to], getZone) {
	const edge = { from, to, fromZone: getZone(from), toZone: getZone(to), label: getLabelWordsAR(label ?? "").join(" ") };
	const kind = getScreenEdgeKindAR(edge.fromZone, edge.toZone);
	if (kind) {
		sorted.screenEdges.push({ ...edge, kind });
		return;
	}
	if (edge.label) sorted.spineLabels.push(edge);
	sorted.rest.push(`${/^\s*/.exec(line)[0]}${from} --> ${to}`);
}

// bus: between the columns · bypass: past a spine zone · null: ELK lays it out
function getScreenEdgeKindAR(fromZone, toZone) {
	if (getZoneColumnAR(fromZone) !== getZoneColumnAR(toZone)) return "bus";
	if (fromZone === MAP.COL.BYPASS.from && toZone === MAP.COL.BYPASS.to) return "bypass";
	return null;
}

function getZoneColumnAR(zoneId) {
	return MAP.COL.ZONES.sources.includes(zoneId) ? "sources" : "pipeline";
}

// root TB — with no edge joining the wrappers they share the root's one layer, so TB sets them side by side where LR would stack them
function buildMapColumnSourceAR(columns, rest) {
	const getColumnBlock = (column) =>
		[`    subgraph ${MAP.COL.IDS[column]}[" "]`, "        direction TB", ...columns[column], "    end"];
	return ["flowchart TB", ...getColumnBlock("sources"), ...getColumnBlock("pipeline"), ...rest].join("\n");
}

/**
 * Composes the two columns on the ELK layout: removes the column frames, restacks the Daemons members in declaration order,
 * opens each spine gap to the arrow leg, gives each column one frame width, draws the spine labels and the bypass,
 * places the sources column one gutter left of the spine, top-aligned with it, draws the bus into Orchestrator,
 * ranks the nodes for Tab and fits the viewBox to the composed drawing.
 */
function setMapColumnLayoutAR(svgEl, { screenEdges, spineLabels, zoneIdByMemberId }, redundantZoneIds) {
	const frames = Object.values(MAP.COL.IDS).map((id) => getZoneElAR(svgEl, id));
	if (frames.some((frame) => !frame)) return;
	for (const frame of frames) frame.remove();
	for (const [column, zoneIds] of Object.entries(MAP.COL.ZONES))
		for (const id of zoneIds) getZoneElAR(svgEl, id)?.setAttribute("data-arch-column", MAP.COL.IDS[column]);

	setStackedMembersAR(svgEl, zoneIdByMemberId);
	setSpineGapsAR(svgEl, zoneIdByMemberId, redundantZoneIds);
	setColumnFrameWidthsAR(svgEl);
	for (const spineLabel of spineLabels) setSpineLabelAR(svgEl, spineLabel, redundantZoneIds);
	for (const edge of screenEdges.filter((screenEdge) => screenEdge.kind === "bypass")) createBypassEdgeAR(svgEl, edge);
	setSourcesColumnPlaceAR(svgEl, zoneIdByMemberId);
	for (const edge of screenEdges.filter((screenEdge) => screenEdge.kind === "bus")) createBusEdgeAR(svgEl, edge);
	setReadingRankAR(svgEl, zoneIdByMemberId);
	setMapArrowheadsAR(svgEl);
	const drawn = svgEl.getBBox();
	const pad = ZONE_TITLE_BAND;
	svgEl.setAttribute("viewBox", `${drawn.x - pad} ${drawn.y - pad} ${drawn.width + 2 * pad} ${drawn.height + 2 * pad}`);
}

// a zone's frame and its member nodes — what moves when the zone moves
function getZonePartsAR(svgEl, zoneId, zoneIdByMemberId) {
	return [getZoneElAR(svgEl, zoneId), ...getZoneMembersAR(svgEl, zoneId, zoneIdByMemberId)].filter(Boolean);
}

// member nodes of a zone in declaration order — the source's order, not the drawing's
function getZoneMembersAR(svgEl, zoneId, zoneIdByMemberId) {
	const nodes = [...svgEl.querySelectorAll("g.node")];
	return [...zoneIdByMemberId]
		.filter(([, memberZoneId]) => memberZoneId === zoneId)
		.map(([memberId]) => nodes.find((el) => getSourceNodeIdAR(el.id) === memberId))
		.filter(Boolean);
}

/**
 * Restacks the stack zone's members top to bottom in declaration order on one centre x, then refits the frame and title to them.
 * ELK packs edge-less members in an order of its own; members already stacked in order are left as laid out.
 */
function setStackedMembersAR(svgEl, zoneIdByMemberId) {
	const zoneEl = getZoneElAR(svgEl, MAP.COL.STACK_ZONE);
	const rect = zoneEl?.querySelector(":scope > rect");
	const members = getZoneMembersAR(svgEl, MAP.COL.STACK_ZONE, zoneIdByMemberId);
	const boxes = members.map((el) => getSvgBoxAR(svgEl, el));
	if (!rect || members.length < 2 || boxes.every((box, i) => i === 0 || box.top >= boxes[i - 1].bottom)) return;

	const union = getUnionSvgBoxAR(svgEl, members);
	const frame = getSvgBoxAR(svgEl, rect);
	const pad = { top: union.top - frame.top, bottom: frame.bottom - union.bottom, side: Math.max(ZONE_PAD, Math.min(union.left - frame.left, frame.right - union.right)) };
	const cx = getBoxCentreAR(union).x;
	let top = union.top;
	members.forEach((el, i) => {
		translateMapPartAR(el, cx - getBoxCentreAR(boxes[i]).x, top - boxes[i].top);
		top += boxes[i].bottom - boxes[i].top + MAP.COL.GAP.MEMBER;
	});
	setStackFrameAR(svgEl, rect, getUnionSvgBoxAR(svgEl, members), { pad, cx });
}

// the frame refit around the stacked members with the zone's own padding, wide enough for its title centred on cx
function setStackFrameAR(svgEl, rect, stacked, { pad, cx }) {
	const titleEl = rect.parentElement.querySelector(":scope > .cluster-label");
	const titleBox = titleEl ? getSvgBoxAR(svgEl, titleEl) : null;
	const titleHalf = titleBox ? (titleBox.right - titleBox.left) / 2 : 0;
	setZoneFrameBoxAR(svgEl, rect, {
		left: Math.min(stacked.left, cx - titleHalf) - pad.side,
		right: Math.max(stacked.right, cx + titleHalf) + pad.side,
		top: stacked.top - pad.top,
		bottom: stacked.bottom + pad.bottom,
	});
}

// one zone frame moved and sized to a box in svg units, its title kept centred over the frame top
function setZoneFrameBoxAR(svgEl, rect, box) {
	const before = getSvgBoxAR(svgEl, rect);
	const scale = svgEl.getScreenCTM().inverse().multiply(rect.getScreenCTM()).a;
	rect.setAttribute("y", String(Number.parseFloat(rect.getAttribute("y")) + (box.top - before.top) / scale));
	rect.setAttribute("height", String((box.bottom - box.top) / scale));
	const titleEl = rect.parentElement.querySelector(":scope > .cluster-label");
	const at = TRANSLATE_RE.exec(titleEl?.getAttribute("transform") || "");
	if (at) titleEl.setAttribute("transform", `translate(${at[1]}, ${Number(at[2]) + (box.top - before.top) / scale})`);
	setZoneFrameSpanAR(svgEl, rect, box);
}

/**
 * Opens each spine gap so it is drawn MAP.COL.GAP.SPINE tall once the zone below gains its title band — ELK leaves its fixed
 * subgraph spacing and mermaid exposes no knob for it.
 * Every zone under the gap moves down with it, and the ELK edges' points under it follow, so each spine edge lengthens.
 */
function setSpineGapsAR(svgEl, zoneIdByMemberId, redundantZoneIds) {
	const chain = MAP.COL.ZONES.pipeline;
	const paths = [...svgEl.querySelectorAll("path.flowchart-link")];
	for (const [i, zoneId] of chain.slice(1).entries()) {
		const above = getZoneBoxAR(svgEl, chain[i]);
		const below = getZoneBoxAR(svgEl, zoneId);
		const dy = above && below ? MAP.COL.GAP.SPINE + getZoneTitleBandAR(zoneId, redundantZoneIds) - (below.top - above.bottom) : 0;
		if (dy < 0.5) continue;
		for (const id of chain.slice(i + 1)) for (const el of getZonePartsAR(svgEl, id, zoneIdByMemberId)) translateMapPartAR(el, 0, dy);
		for (const path of paths) setPathPointsBelowAR(svgEl, path, above.bottom + 0.5, dy);
	}
}

// moves every point of a path lower than a threshold (svg units) down by dy
function setPathPointsBelowAR(svgEl, path, threshold, dy) {
	const m = svgEl.getScreenCTM().inverse().multiply(path.getScreenCTM());
	const localThreshold = (threshold - m.f) / m.d;
	const localDy = dy / m.d;
	const d = path.getAttribute("d") || "";
	path.setAttribute("d", d.replace(MAP.EDGE.POINT_RE, (_match, x, y) => `${x},${Number(y) > localThreshold ? Number(y) + localDy : Number(y)}`));
}

// each column's stacked zone frames span their union — widening only, so every member stays inside its own frame
function setColumnFrameWidthsAR(svgEl) {
	for (const zoneIds of Object.values(MAP.COL.ZONES)) {
		const rects = zoneIds.map((id) => getZoneElAR(svgEl, id)?.querySelector(":scope > rect")).filter(Boolean);
		const boxes = rects.map((rect) => getSvgBoxAR(svgEl, rect));
		const span = { left: Math.min(...boxes.map((b) => b.left)), right: Math.max(...boxes.map((b) => b.right)) };
		for (const rect of rects) setZoneFrameSpanAR(svgEl, rect, span);
	}
}

// one zone frame stretched to a horizontal span in svg units, its title re-centred over the new frame
function setZoneFrameSpanAR(svgEl, rect, span) {
	const box = getSvgBoxAR(svgEl, rect);
	const scale = svgEl.getScreenCTM().inverse().multiply(rect.getScreenCTM()).a;
	rect.setAttribute("x", String(Number.parseFloat(rect.getAttribute("x")) + (span.left - box.left) / scale));
	rect.setAttribute("width", String((span.right - span.left) / scale));
	const titleEl = rect.parentElement.querySelector(":scope > .cluster-label");
	const at = TRANSLATE_RE.exec(titleEl?.getAttribute("transform") || "");
	const shift = (span.left + span.right - box.left - box.right) / 2 / scale;
	if (at && shift) titleEl.setAttribute("transform", `translate(${Number(at[1]) + shift}, ${at[2]})`);
}

// the band the zone-title effect later adds above a zone frame — none where the zone hides its title
function getZoneTitleBandAR(zoneId, redundantZoneIds) {
	return redundantZoneIds.has(zoneId) ? 0 : ZONE_TITLE_BAND;
}

/**
 * A spine edge's label right of its own edge, centred in the gap the edge crosses as it is finally drawn — under the title band.
 * Inside the gap no other edge runs, so the label sits nearer its own edge than any other line.
 */
function setSpineLabelAR(svgEl, { from, to, fromZone, toZone, label }, redundantZoneIds) {
	const above = getZoneBoxAR(svgEl, fromZone);
	const below = getZoneBoxAR(svgEl, toZone);
	const path = [...svgEl.querySelectorAll("path.flowchart-link")].find((el) => (el.getAttribute("data-id") || "").startsWith(`L_${from}_${to}_`));
	if (!above || !below || !path) return;
	const inGap = getSvgPathPointsAR(svgEl, path).filter((point) => point.y >= above.bottom && point.y <= below.top);
	const edgeRight = Math.max(...inGap.map((point) => point.x));
	if (!Number.isFinite(edgeRight)) return;
	const drawnTop = below.top - getZoneTitleBandAR(toZone, redundantZoneIds);
	setScreenLabelAR(svgEl, label, `${from}>${to}`, { left: edgeRight + MAP.COL.LABEL_PAD, y: (above.bottom + drawnTop) / 2 });
}

// path points every few svg units, in the svg's own user space
function getSvgPathPointsAR(svgEl, path) {
	const m = svgEl.getScreenCTM().inverse().multiply(path.getScreenCTM());
	const length = path.getTotalLength();
	const count = Math.max(1, Math.ceil(length / 2));
	return Array.from({ length: count + 1 }, (_, i) => {
		const point = path.getPointAtLength((length * i) / count);
		return new DOMPoint(point.x, point.y).matrixTransform(m);
	});
}

// the bypass: out of its source's right side, down a lane right of the spine past the zone between, into its target's right side
function createBypassEdgeAR(svgEl, edge) {
	const spine = MAP.COL.ZONES.pipeline.map((id) => getZoneBoxAR(svgEl, id)).filter(Boolean);
	const from = getZoneBoxAR(svgEl, edge.fromZone);
	const to = getZoneBoxAR(svgEl, edge.toZone);
	if (!from || !to) return;
	const laneX = Math.max(...spine.map((box) => box.right)) + MAP.COL.BYPASS.LANE;
	const [fromY, toY] = [getBoxCentreAR(from).y, getBoxCentreAR(to).y];
	createScreenPathAR(svgEl, edge, [{ x: from.right, y: fromY }, { x: laneX, y: fromY }, { x: laneX, y: toY }, { x: to.right, y: toY }]);
	// level with the zone it passes, where neither horizontal leg runs
	const passed = spine.filter((box) => box.top >= from.bottom && box.bottom <= to.top);
	const labelY = passed.length ? getBoxCentreAR(getBoxesUnionAR(passed)).y : (from.bottom + to.top) / 2;
	if (edge.label) setScreenLabelAR(svgEl, edge.label, `${edge.from}>${edge.to}`, { left: laneX + MAP.COL.LABEL_PAD, y: labelY });
}

// the sources column one gutter left of the spine, its top on Orchestrator's — ELK centres it, on either side of the spine, under the root TB
function setSourcesColumnPlaceAR(svgEl, zoneIdByMemberId) {
	const parts = MAP.COL.ZONES.sources.flatMap((id) => getZonePartsAR(svgEl, id, zoneIdByMemberId));
	const sources = getUnionSvgBoxAR(svgEl, parts);
	const spine = getBoxesUnionAR(MAP.COL.ZONES.pipeline.map((id) => getZoneBoxAR(svgEl, id)).filter(Boolean));
	const sourcesTop = Math.min(...MAP.COL.ZONES.sources.map((id) => getZoneBoxAR(svgEl, id)?.top ?? Infinity));
	if (!parts.length || !Number.isFinite(sourcesTop)) return;
	for (const el of parts) translateMapPartAR(el, spine.left - MAP.COL.GUTTER - sources.right, spine.top - sourcesTop);
}

// a bus edge: out of its source zone's right side, along the gutter's middle, into the target's left side — the bus edges share that entry
function createBusEdgeAR(svgEl, edge) {
	const from = getZoneBoxAR(svgEl, edge.fromZone);
	const to = getZoneBoxAR(svgEl, edge.toZone);
	if (!from || !to) return;
	const busX = to.left - MAP.COL.GUTTER / 2;
	const [fromY, toY] = [getBoxCentreAR(from).y, getBoxCentreAR(to).y];
	createScreenPathAR(svgEl, edge, [{ x: from.right, y: fromY }, { x: busX, y: fromY }, { x: busX, y: toY }, { x: to.left, y: toY }]);
}

// one screen edge as a clone of a drawn link — same classes and marker, so edge counts, styles and the orthogonality check cover it
function createScreenPathAR(svgEl, edge, points) {
	const template = svgEl.querySelector("path.flowchart-link");
	if (!template) return;
	const path = template.cloneNode(true);
	path.removeAttribute("transform");
	path.removeAttribute("data-points");
	path.id = `L_${edge.from}_${edge.to}_screen`;
	path.setAttribute("data-id", path.id);
	path.setAttribute("data-arch-edge", edge.kind);
	path.setAttribute("d", `M${points.map(({ x, y }) => `${x},${y}`).join("L")}`);
	template.parentNode.appendChild(path);
}

// map-only arrowhead — the shared marker is sized for 14px text, and the map draws its labels at MAP_LABEL.fontPx units
function setMapArrowheadsAR(svgEl) {
	for (const marker of svgEl.querySelectorAll("marker[id$='pointEnd']"))
		for (const attr of ["markerWidth", "markerHeight"])
			marker.setAttribute(attr, String(Number.parseFloat(marker.getAttribute(attr)) * MAP.COL.ARROW_SCALE));
}

function getBoxesUnionAR(boxes) {
	return {
		left: Math.min(...boxes.map((b) => b.left)),
		top: Math.min(...boxes.map((b) => b.top)),
		right: Math.max(...boxes.map((b) => b.right)),
		bottom: Math.max(...boxes.map((b) => b.bottom)),
	};
}

// union box of drawn parts — an empty group adds nothing
function getUnionSvgBoxAR(svgEl, els) {
	return getBoxesUnionAR(els.map((el) => getSvgBoxAR(svgEl, el)).filter((b) => b.right > b.left || b.bottom > b.top));
}

function translateMapPartAR(el, dx, dy) {
	el.setAttribute("transform", `translate(${dx}, ${dy}) ${el.getAttribute("transform") || ""}`.trim());
}

// a screen-drawn label: its left edge at `at.left`, its middle at `at.y` (svg units) · tagged with the `from>to` edge it captions
function setScreenLabelAR(svgEl, text, edgeKey, at) {
	const labelEl = createScreenLabelAR(svgEl, text);
	if (!labelEl) return;
	labelEl.setAttribute("data-arch-edge-label", edgeKey);
	const box = getSvgBoxAR(svgEl, labelEl);
	labelEl.setAttribute("transform", `translate(${at.left - box.left}, ${at.y - getBoxCentreAR(box).y})`);
}

// each node's zone position in reading order — the sources column top to bottom, then the spine
function setReadingRankAR(svgEl, zoneIdByMemberId) {
	const readingOrder = [...MAP.COL.ZONES.sources, ...MAP.COL.ZONES.pipeline];
	for (const el of svgEl.querySelectorAll("g.node")) {
		const rank = readingOrder.indexOf(zoneIdByMemberId.get(getSourceNodeIdAR(el.id)));
		if (rank >= 0) el.dataset.archRank = String(rank);
	}
}

/**
 * A screen-drawn edge label in mermaid's own markup — same classes, so label counts and styles stay one.
 * Every map edge reaches ELK unlabelled, so there is no drawn label to clone, and the frame is sized from the rendered text.
 */
function createScreenLabelAR(svgEl, text) {
	const host = svgEl.querySelector("g.edgeLabels") ?? svgEl.querySelector("g.edgePaths")?.parentNode;
	if (!host) return null;
	const { label, inner, frame, box } = getEdgeLabelMarkupAR(text);
	host.append(label);
	frame.setAttribute("width", String(MAP_LABEL.wrapPx));
	frame.setAttribute("height", String(MAP_LABEL.wrapPx));
	const scale = frame.getScreenCTM()?.a || 1;
	const rendered = box.getBoundingClientRect();
	const [width, height] = [rendered.width / scale, rendered.height / scale];
	frame.setAttribute("width", String(width));
	frame.setAttribute("height", String(height));
	inner.setAttribute("transform", `translate(${-width / 2}, ${-height / 2})`);
	return label;
}

// g.edgeLabel > g.label > foreignObject > div.labelBkg > span.edgeLabel > p — one unwrapped line of text
function getEdgeLabelMarkupAR(text) {
	const [label, inner, frame] = ["g", "g", "foreignObject"].map((tag) => document.createElementNS(SVG_NS_AR, tag));
	label.setAttribute("class", "edgeLabel");
	inner.setAttribute("class", "label");
	const box = document.createElement("div");
	box.className = "labelBkg";
	box.setAttribute("style", `display: table-cell; white-space: nowrap; line-height: 1.5; max-width: ${MAP_LABEL.wrapPx}px; text-align: center;`);
	const textEl = document.createElement("span");
	textEl.className = "edgeLabel";
	const line = document.createElement("p");
	line.textContent = text;
	textEl.append(line);
	box.append(textEl);
	frame.append(box);
	inner.append(frame);
	label.append(inner);
	return { label, inner, frame, box };
}

function getZoneElAR(svgEl, zoneId) {
	return [...svgEl.querySelectorAll("g.cluster")].find((el) => matchZoneIdAR(el.id || "", [zoneId]) === zoneId) ?? null;
}

function getZoneBoxAR(svgEl, zoneId) {
	const el = getZoneElAR(svgEl, zoneId);
	return el ? getSvgBoxAR(svgEl, el) : null;
}

// element box in the svg's own user space (viewBox units) — groups carry their own transforms
function getSvgBoxAR(svgEl, el) {
	const b = el.getBBox();
	const m = svgEl.getScreenCTM().inverse().multiply(el.getScreenCTM());
	return { left: b.x * m.a + m.e, top: b.y * m.d + m.f, right: (b.x + b.width) * m.a + m.e, bottom: (b.y + b.height) * m.d + m.f };
}

function getBoxCentreAR(box) {
	return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
}

function getLabelWordsAR(label) {
	return label.replace(/<br\s*\/?>/gi, " ").split(/\s+/).filter(Boolean);
}

// every region the page reads feeds the stamp; no read time until the map itself has been read
// the map read in flight → no read time yet · once it answers, failed or not, the stamp dates what the page holds
function getFreshnessInputAR(healthAsOf, regions, mapState) {
	return { at: window.UI.getRegionView(mapState) === "loading" ? null : healthAsOf, regions };
}

// the all-clear is a verdict on the rows' own freshness — a warm-error re-read keeps status ready, so only the verdict sees it
function getAttentionEmptyAR(partRows, isBusy, freshness) {
	if (isBusy) return "Checking system parts…";
	// a failed read is the alarm row's to say → no lead under it, nor an all-clear over a Not loaded row
	const hasFailedRead = window.UI.getRegionSummary(freshness.regions).failedCount > 0;
	if (hasFailedRead && partRows.some((row) => !row.tone)) return null;
	if (partRows.some((row) => row.tone)) {
		const isFresh = window.UI.getFreshnessVerdict({ ...freshness, tone: "ok" }).tone === "ok";
		// listed "No data" rows → the lead names what the list holds, not only what it lacks
		const unverifiedCount = partRows.filter((row) => row.tone === "info").length;
		if (unverifiedCount > 0) {
			const counted = `${unverifiedCount} ${UNVERIFIED_WORD_AR}`;
			return isFresh ? `${counted} · none needs attention` : `Last known: ${counted} · none needed attention`;
		}
		return isFresh ? "No system part needs attention" : "Last known: no system part needed attention";
	}
	return hasFailedRead ? null : "System parts not read yet";
}

// 'Not loaded' (no verdict arrived) never shares a label with 'No data' (a verdict of absence).
function getPartStatusTextAR(row) {
	return row.tone ? row.statusLabel : "Not loaded";
}

// a row's shown verdict follows the health stamp — an ok read under a failed re-read is last-known, never a bare Healthy
function getPartStatusAR(row, freshness) {
	if (!row.tone) return { tone: null, text: getPartStatusTextAR(row) };
	const verdict = window.UI.getFreshnessVerdict({ ...freshness, tone: row.tone, label: row.statusLabel });
	return { tone: verdict.tone, text: verdict.label };
}

const PART_TONE_RANK_AR = { crit: 0, warn: 1, info: 3, ok: 4 };
// a part with no verdict yet ranks between the flagged and the answered ones
const PART_UNJUDGED_RANK_AR = 2;
const PART_HEALTH_ID_AR = "arch-part-health";

function isPartFlaggedAR(row) {
	return row.tone === "crit" || row.tone === "warn";
}

// a down part says how often it runs and when it is due next, so the reader knows whether waiting fixes it
function getPartScheduleAR(row, formatRelative, now = Date.now()) {
	if (!isPartFlaggedAR(row)) return null;

	const cadence = row.cadenceMinutes > 0 && `runs ${formatCadenceAR(row.cadenceMinutes)}`;
	// a due time already passed is overdue → "was due 2h ago", never "next run 2h ago"
	const nextRun = row.nextRunAt && `${Date.parse(row.nextRunAt) <= now ? "was due" : "next run"} ${formatRelative(row.nextRunAt)}`;
	return [cadence, nextRun].filter(Boolean).join(" · ") || null;
}

function formatCadenceAR(minutes) {
	if (minutes === 60) return "hourly";
	if (minutes === 1440) return "daily";
	if (minutes % 1440 === 0) return `every ${minutes / 1440} days`;
	if (minutes % 60 === 0) return `every ${minutes / 60} h`;
	return `every ${minutes} min`;
}

function getPartToneRankAR(tone) {
	return PART_TONE_RANK_AR[tone] ?? PART_UNJUDGED_RANK_AR;
}

// listed = every part not judged healthy, worst first (flagged → not loaded → idle) · healthy = folded under its count
// first read in flight → an unread part is loading, not Not loaded (spec 44084 §2.2), so it waits out of the list
function getPartHealthGroupsAR(partRows, isPending) {
	const sorted = [...partRows].sort((a, b) => getPartToneRankAR(a.tone) - getPartToneRankAR(b.tone));
	const listed = sorted.filter((row) => row.tone !== "ok" && (row.tone || !isPending));
	return { listed, healthy: sorted.filter((row) => row.tone === "ok") };
}

// the drawer's drill target — the node's worst daemon part, so a failing part opens with its runs listed
function getDrillDaemonAR(partRows, unscopedId) {
	const bound = partRows.filter((row) => row.daemonName && row.nodeIds.includes(unscopedId));
	const [worst] = bound.sort((a, b) => getPartToneRankAR(a.tone) - getPartToneRankAR(b.tone));
	return worst?.daemonName || null;
}

// clean = ok verdict with no failure reason; every other run stays a row so one failure is not buried
function getRunSummaryAR(runs) {
	const failures = runs.filter((run) => run.verdict !== "ok" || run.reasons.length > 0);
	return { text: `${runs.length - failures.length} of ${runs.length} runs clean`, failures };
}

// one daemon verdict for the drawer and System parts — the worse of its schedule leg (row) and its run leg (listed runs)
function getDaemonVerdictAR(row, runs) {
	if (!row.daemonName || !row.tone || !runs) return row;
	const summary = getRunSummaryAR(runs);
	const isRunLegWorse = summary.failures.length > 0 && getPartToneRankAR(row.tone) > PART_TONE_RANK_AR.warn;
	return isRunLegWorse ? { ...row, tone: "warn", statusLabel: "Needs attention", cause: summary.text } : row;
}

// held runs count only while the overlay still reports the latest run they were read under
function getHeldRunsAR(held, row) {
	return held && held.lastRunAt === row.lastRunAt ? held.rows : null;
}

// the map box a part is drawn in — its first bound node, found by unscoped id
function getPartBoxAR(row, nodeIndex) {
	const [nodeId] = row.nodeIds || [];
	if (!nodeId || !nodeIndex) return null;

	for (const [key, node] of nodeIndex) {
		if (unscopedNodeIdAR(key) !== nodeId) continue;
		const label = String(node.label).replace(/<br\s*\/?>/gi, " ").replace(/\s+/g, " ").trim();
		return { nodeId: key, label };
	}
	return null;
}

// one-line cause only from a fact that explains the state — no fact, no guessed cause
function getPartCauseAR(facts) {
	if (facts.isStale) return "Missed its expected run";
	if (facts.pgOk === false) return "Database not reachable";
	if (facts.count24h > 0) return getHookLossCauseAR(facts);
	if (facts.daemon?.effective_status === "error") return "Its last run reported an error";
	return null;
}

// every recorded hook failure is a dropped write, retried or not — the retry only marks a transient database error
function getHookLossCauseAR({ count24h, unretried24h }) {
	const lost = `${count24h} ${count24h === 1 ? "hook write" : "hook writes"} lost in 24h`;
	return unretried24h > 0 ? `${lost} · ${unretried24h} not retried` : `${lost} despite retrying`;
}

// the row's DOM id
function getPartRowIdAR(row) {
	return `arch-part-${row.id}`;
}

// the legend's tone word, true of every row it counts — a critical part reads Down or Overdue on its own row
function getFlaggedCountTextAR(tone, count) {
	if (tone === "warn") return `${count} ${count === 1 ? "needs" : "need"} attention`;
	return `${count} ${HEALTH_WORD_AR[tone]}`;
}

// System parts head Status — flagged counts worst tone first; null when nothing is flagged (no all-clear line)
function getPartHealthStatusAR(partRows, freshness) {
	const attention = getPartHealthGroupsAR(partRows).listed.filter(isPartFlaggedAR);
	if (attention.length === 0) return null;

	const tone = attention[0].tone;
	const words = ["crit", "warn"]
		.map((rowTone) => [rowTone, attention.filter((row) => row.tone === rowTone).length])
		.filter(([, count]) => count > 0)
		.map(([rowTone, count]) => getFlaggedCountTextAR(rowTone, count))
		.join(" · ");
	// held read → the verdict label gains a "Last known" lead; the head keeps the count first
	const isHeld = window.UI.getFreshnessVerdict({ ...freshness, tone, label: words }).label !== words;
	return { tone, text: isHeld ? `${words} · Last known` : words };
}

// every part's state on the page — the drawer stays the drill, not the only place a state is read
function PartHealthBlockAR({ partRows, isPending, attentionEmpty, freshness, nodeIndex, onSelectNode }) {
	const { DisclosureChevron, HeadStatus } = window.UI;
	if (partRows.length === 0) return null;

	const { listed, healthy } = getPartHealthGroupsAR(partRows, isPending);
	const status = getPartHealthStatusAR(partRows, freshness);
	const listProps = { freshness, nodeIndex, onSelectNode };
	return (
		<section className="card arch-part-health" id={PART_HEALTH_ID_AR} aria-labelledby={`${PART_HEALTH_ID_AR}-title`}>
			<div className="card-head">
				<div className="card-head-text">
					<h2 id={`${PART_HEALTH_ID_AR}-title`} className="fs-title font-semibold">System parts</h2>
					{status && (
						<HeadStatus tone={status.tone} className="card-sub gap-label-inline">
							{status.text}
						</HeadStatus>
					)}
				</div>
			</div>
			<div className="card-body arch-part-body gap-group-below">
				{attentionEmpty && !listed.some(isPartFlaggedAR) && <p className="fs-meta text-dim">{attentionEmpty}</p>}
				{listed.length > 0 && <PartHealthListAR rows={listed} {...listProps} />}
				{healthy.length > 0 && (
					<details className="arch-part-fold">
						<summary className="group disclosure">
							<DisclosureChevron />
							<span>{`${healthy.length} ${healthy.length === 1 ? "system part" : "system parts"} healthy`}</span>
						</summary>
						<PartHealthListAR rows={healthy} isFolded {...listProps} />
					</details>
				)}
			</div>
		</section>
	);
}

function PartHealthListAR({ rows, isFolded = false, freshness, nodeIndex, onSelectNode }) {
	return (
		<ul className={`arch-part-list gap-list${isFolded ? " mt-list" : ""}`}>
			{rows.map((row) => (
				<PartHealthRowAR key={row.id} row={row} isFolded={isFolded} freshness={freshness} nodeIndex={nodeIndex} onSelectNode={onSelectNode} />
			))}
		</ul>
	);
}

function PartHealthRowAR({ row, isFolded = false, freshness, nodeIndex, onSelectNode }) {
	const { formatRelativeTime, HeadStatus } = window.UI;
	const box = getPartBoxAR(row, nodeIndex);
	const status = getPartStatusAR(row, freshness);
	// a folded row's Healthy is its fold summary's own word · a held Last known still says more, so it stays
	const isStatusShown = !(isFolded && status.tone === "ok");
	const schedule = getPartScheduleAR(row, formatRelativeTime);
	const meta = [box && box.label !== row.name && `in ${box.label}`, row.lastRunAt && `last run ${formatRelativeTime(row.lastRunAt)}`, schedule].filter(Boolean).join(" · ");

	return (
		<li id={getPartRowIdAR(row)} tabIndex={-1} className="arch-part-row gap-x-list gap-y-stack fs-body leading-row">
			{/* name → status → cause on one line, so the verdict reads beside the part it judges */}
			<span className="arch-part-line gap-list">
				<span className="arch-part-name" title={row.name}>
					{row.name}
				</span>
				{/* verdict word stays neutral, tone on the glyph only · a held or unjudged row is the word alone */}
				{isStatusShown && (status.tone && status.tone !== "neutral" ? (
					<HeadStatus tone={status.tone} className="arch-part-status gap-label-inline whitespace-nowrap">
						{status.text}
					</HeadStatus>
				) : (
					<span className={`arch-part-status fs-meta whitespace-nowrap ${status.tone ? "text-dim" : "text-faint"}`}>{status.text}</span>
				))}
				{row.cause && (
					<span className="arch-part-cause fs-meta leading-row text-dim" title={row.cause}>
						{row.cause}
					</span>
				)}
			</span>
			{box ? (
				<button type="button" className="btn ghost icon" onClick={() => onSelectNode(box.nodeId)} aria-label={`Open ${box.label} for ${row.name}`} title={`Open ${box.label}`}>
					<ArchIconAR name="arrow-up-right" />
				</button>
			) : (
				<span />
			)}
			{meta && <span className="arch-part-meta fs-meta leading-row text-dim">{meta}</span>}
		</li>
	);
}

// Lane sort rank — counted by severity alone. Order within the same tone comes from assembly order (stable sort).
// Every tone the lane emits must be here — a missing tone loses its place to a NaN comparison.
const ALARM_TONE_RANK = { crit: 1, warn: 2, info: 3 };

/**
 * Alarm lane rows — folds the four facts into one list and orders it by severity.
 * Each fact's basis is only values the screen already holds — nothing is re-judged here.
 */
function getAlarmRows({ offWriters, healthStoreErrors, liveState, governance }) {
	const rows = [];

	if (offWriters.length > 0)
		rows.push({
			key: "dual-write",
			tone: "crit",
			title: "Dual-write stopped — these writers are not recording",
			// A scan failure also falls to the same false (live-overlay's fail-loud default) — both causes are written together.
			note: "Marker scan found no dual-write block, or could not read the file.",
			badges: offWriters.map((w) => w.writer_name),
		});

	if (healthStoreErrors.length > 0)
		rows.push({
			key: "health-store",
			tone: "crit",
			title: "Couldn't load system health",
			note: "These stores did not answer; the parts they judge carry no verdict.",
			badges: healthStoreErrors,
			retry: true,
		});

	if (liveState.status === "error")
		rows.push({
			key: "live-overlay",
			tone: "crit",
			title: "Couldn't load the live overlay",
			note: "The live endpoint did not answer; ring verdicts and part bindings are missing.",
			detail: liveState.error,
			badges: [],
			retry: true,
		});

	const absent = governance?.absent || [];
	if (absent.length > 0 || governance?.sourceMissing)
		rows.push({
			key: "governance",
			tone: "warn",
			title: governance?.sourceMissing
				? "Governance membership unverifiable — compliance matrix unreadable"
				: "Governance document missing",
			note: "The compliance matrix names these files; they are not on disk.",
			badges: absent,
		});

	return rows.sort((a, b) => ALARM_TONE_RANK[a.tone] - ALARM_TONE_RANK[b.tone]);
}

// Table row list — one part roster entry = one row (ADR-5). The daemon response does not decide the row count, so daemons missing
// from the response keep their own rows, and when the roster shrinks the rows shrink by the same number.
//   The verdict (tone·sentence) comes from the health card model and the node list from /live's part_bindings — neither is
//   re-measured here. A row that received no verdict carries no tone at all: not-received and healthy are different facts.
function getHealthPartRows(cardStates, partBindings, liveDaemons) {
	const model = window.HealthModel;
	if (!model || typeof model.resolveCardFacts !== "function") return [];

	return (model.HEALTH_CARD_DEFS || []).map((def) => {
		const facts = model.resolveCardFacts(def, cardStates);
		const isReady = facts.status === "ready";
		// Only daemon rows carry a drill-down name — the other rows have no daemon to call.
		const daemonName = def.kind === "daemon" ? def.daemonName : null;

		return {
			id: def.id,
			name: def.name,
			kind: def.kind,
			daemonName,
			tone: isReady ? facts.tone : null,
			statusLabel: isReady ? getPartStatusLabel(def, facts) : null,
			// The last run is a fact only daemon rows have — for the other cells, empty is the right answer.
			lastRunAt: isReady && facts.daemon ? facts.daemon.last_run_at || null : null,
			nextRunAt: isReady && facts.daemon ? facts.daemon.expected_next_at || null : null,
			// cadence is a schedule fact from /live, not a verdict — it holds even before the health read lands
			cadenceMinutes: getDaemonCadenceAR(liveDaemons, daemonName),
			cause: isReady ? getPartCauseAR(facts) : null,
			nodeIds: partBindings?.[def.id] || [],
		};
	});
}

function getDaemonCadenceAR(liveDaemons, daemonName) {
	if (!daemonName) return null;
	const daemon = liveDaemons?.find((entry) => entry.daemon_name === daemonName);
	return daemon?.expected_cadence_minutes ?? null;
}

// The row's status sentence — daemon rows use the daemon badge table (stale is 'Overdue', which differs from crit's default sentence).
// The rest use the tone default sentence. Neither is newly composed by this file (ui.jsx single SoT).
function getPartStatusLabel(def, facts) {
	if (def.kind === "daemon" && facts.daemon)
		return window.UI.daemonStatusLabel(facts.daemon.effective_status);
	return window.UI.resolveBadge(facts.tone).label;
}

// unscoped mermaid node id → ring tone — folds daemon verdicts and part verdicts into one table.
//   The daemon tone consumes the server effective_status as-is, the part tone the health card model as-is.
//   Neither is re-measured here — two answers for the same input would split the ring from the card grid.
//   Parts that received no verdict (status !== 'ready') get no entry.
//   Not-arrived and healthy are different facts.
function buildRingToneByNodeId(daemonsByNodeId, partBindings, cardStates, healthPartRows) {
	const byNodeId = new Map();

	const putTone = (nodeId, tone) => {
		if (!nodeId || !RING_TONE_RANK[tone]) return;
		const prev = byNodeId.get(nodeId);
		if (prev && RING_TONE_RANK[prev] >= RING_TONE_RANK[tone]) return;
		byNodeId.set(nodeId, tone);
	};

	// daemons store not answered → the /live statuses carry no verdict the headline stands behind.
	if (cardStates?.daemonState?.status === "ready")
		for (const [nodeId, daemons] of daemonsByNodeId) {
			for (const d of daemons || [])
				putTone(nodeId, window.UI.daemonStatusTone(d?.effective_status));
		}

	const model = window.HealthModel;
	if (!model || typeof model.resolveCardFacts !== "function") return byNodeId;

	for (const def of model.HEALTH_CARD_DEFS || []) {
		const facts = model.resolveCardFacts(def, cardStates);
		if (facts.status !== "ready") continue;

		for (const nodeId of partBindings?.[def.id] || []) putTone(nodeId, facts.tone);
	}

	// the row's one verdict, run leg included — the worse leg wins on the ring as it does on the row
	for (const row of healthPartRows || []) for (const nodeId of row.nodeIds || []) putTone(nodeId, row.tone);

	return byNodeId;
}

// the source draws arrows onto the enclosing zone, so a member's connections are its zone's.
function getFlowEndpointIdsAR(nodeId, zoneIdByMemberId) {
	const unscopedId = unscopedNodeIdAR(nodeId);
	const zoneId = zoneIdByMemberId?.get(unscopedId);
	const endpointIds = new Set([nodeId]);
	if (zoneId) endpointIds.add(nodeId.slice(0, nodeId.length - unscopedId.length) + zoneId);

	return endpointIds;
}

// warn/crit always shows; 'No data' (info) shares the dashed ring with a part that was never read.
function getRingClassAR(tone, ringClassByTone, isUnverified, unverifiedClass) {
	if (tone === "warn" || tone === "crit") return ringClassByTone[tone];
	if (isUnverified || tone === "info") return unverifiedClass;
	return ringClassByTone[tone] || null;
}

// Bound nodes of parts that received no verdict — those of the four header cards that have not answered yet or could not be read.
// null = bindings not loaded — which nodes carry health is unknown, so no node may read as judged.
function buildUnverifiedNodeIds(partBindings, cardStates) {
	if (!partBindings) return null;

	const ids = new Set();

	// no health model → no part is judged, so every bound node is unverified.
	const model = window.HealthModel;
	if (!model || typeof model.resolveCardFacts !== "function") {
		for (const nodeIds of Object.values(partBindings)) for (const nodeId of nodeIds || []) ids.add(nodeId);
		return ids;
	}

	for (const def of model.HEALTH_CARD_DEFS || []) {
		const facts = model.resolveCardFacts(def, cardStates);
		if (facts.status === "ready") continue;

		for (const nodeId of partBindings?.[def.id] || []) ids.add(nodeId);
	}

	return ids;
}

// When a zone holds exactly one health node, the zone box, not the node, expresses that verdict.
//   The basis is only two existing sources — the subgraph blocks of the drawn mermaid source (which node is in which zone) and
//   /live's part_bindings (which nodes can receive a verdict). Writing zone names here would make only the map silently drift
//   when zones grow or split, so not a single name is written.
//   Why the criterion is 'can receive a verdict' rather than 'a verdict is here now': measuring by the latter would make
//   the same fact flicker between zone and node every time a poll runs late.
//   Nested subgraphs are not handled — content-budget's subgraphDepth cap is 1, so a nesting would turn
//   that check red first.
function buildZoneRingPlanAR(source, partBindings) {
	const healthNodeIds = new Set();
	for (const nodeIds of Object.values(partBindings || {}))
		for (const nodeId of nodeIds || []) healthNodeIds.add(nodeId);

	const nodeIdByZoneId = new Map();
	const zoneByNodeId = new Map();
	const zoneIdByMemberId = new Map();

	let zoneId = "";
	let inZone = [];
	for (const raw of String(source || "").split("\n")) {
		const line = raw.trim();

		const opened = /^subgraph\s+([A-Za-z_][\w-]*)/.exec(line);
		if (opened) {
			zoneId = opened[1];
			inZone = [];
			continue;
		}
		if (line === "end") {
			if (zoneId && inZone.length === 1) {
				nodeIdByZoneId.set(zoneId, inZone[0]);
				zoneByNodeId.set(inZone[0], zoneId);
			}
			zoneId = "";
			continue;
		}
		if (!zoneId) continue;

		// Counts only declaration lines — the first token with an opening bracket attached. Edge lines and `end` are filtered out here.
		const declared = /^([A-Za-z_][\w-]*)\s*[[({]/.exec(line);
		if (!declared) continue;

		zoneIdByMemberId.set(declared[1], zoneId);
		if (healthNodeIds.has(declared[1])) inZone.push(declared[1]);
	}

	return {
		zoneIds: [...nodeIdByZoneId.keys()],
		nodeIdByZoneId,
		zoneByNodeId,
		zoneIdByMemberId,
	};
}

// zones whose only member's label opens with the zone's own title — the title just repeats the box inside it
function buildRedundantZoneIdsAR(source) {
	const redundant = new Set();
	let zone = null;
	for (const raw of String(source || "").split("\n")) {
		const line = raw.trim();
		const opened = /^subgraph\s+([A-Za-z_][\w-]*)(?:\s*\["?(.*?)"?\])?/.exec(line);
		if (opened) {
			zone = { id: opened[1], title: getPlainLabelAR(opened[2] || opened[1]), labels: [] };
			continue;
		}
		if (line === "end") {
			if (zone && zone.labels.length === 1 && zone.labels[0].startsWith(zone.title)) redundant.add(zone.id);
			zone = null;
			continue;
		}
		const declared = zone && /^[A-Za-z_][\w-]*\s*[[({]+"?(.*?)"?[\])}]+\s*$/.exec(line);
		if (declared) zone.labels.push(getPlainLabelAR(declared[1]));
	}
	return redundant;
}

/**
 * Refits every zone box to its members.
 * ELK sizes a zone from its members alone; mermaid then widens the rect to the unwrapped title around the zone
 * centre, which can spill it into the next column — a zone that collides wraps its title inside the member width.
 * Zones clear of every other keep their one-line title: wrapping them only adds a line that grows into the zone above.
 */
function fitZoneBoxesAR(root, zoneIdByMemberId) {
	const zoneIds = [...new Set(zoneIdByMemberId.values())];
	const nodeEls = [...root.querySelectorAll("svg g.node")];
	const zoneEls = [...root.querySelectorAll("svg g.cluster")];
	const crowdedZoneEls = getCrowdedZonesAR(zoneEls);

	zoneEls.forEach((zoneEl) => {
		const zoneId = matchZoneIdAR(zoneEl.id || "", zoneIds);
		const rect = zoneEl.querySelector(":scope > rect");
		if (!zoneId || !rect || rect.dataset.archZoneFit === "1") return;
		const members = nodeEls.filter((el) => zoneIdByMemberId.get(getSourceNodeIdAR(el.id)) === zoneId);
		const memberBox = getUnionBoxAR(rect, members);
		if (!memberBox) return;

		rect.dataset.archZoneFit = "1";
		if (zoneEl.classList.contains(ZONE_TITLE_REDUNDANT_CLASS)) trimZoneTopAR(rect, memberBox);
		else if (crowdedZoneEls.has(zoneEl)) wrapZoneTitleAR(zoneEl, rect, memberBox);
	});
}

// zones whose drawn box runs into another zone's box — boxes read in the zones' shared parent space, as bottom-row zones carry the row translate
function getCrowdedZonesAR(zoneEls) {
	const frameEl = zoneEls[0]?.parentElement;
	const boxes = zoneEls.map((el) => {
		const rect = el.querySelector(":scope > rect");
		return frameEl && rect ? getUnionBoxAR(frameEl, [rect]) : null;
	});
	const crowded = new Set();
	boxes.forEach((a, i) =>
		boxes.forEach((b, j) => {
			if (i >= j || !a || !b) return;
			if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
				crowded.add(zoneEls[i]);
				crowded.add(zoneEls[j]);
			}
		}),
	);
	return crowded;
}

// a title line gained above a zone can pass the viewBox top → the fit reads the viewBox, so it grows to cover the drawing
function growViewBoxToContentAR(svgEl) {
	const view = svgEl?.viewBox?.baseVal;
	if (!view || !(view.width > 0)) return;
	const drawn = svgEl.getBBox();
	const left = Math.min(view.x, drawn.x - ZONE_TITLE_BAND);
	const top = Math.min(view.y, drawn.y - ZONE_TITLE_BAND);
	const right = Math.max(view.x + view.width, drawn.x + drawn.width + ZONE_TITLE_BAND);
	const bottom = Math.max(view.y + view.height, drawn.y + drawn.height + ZONE_TITLE_BAND);
	if (left === view.x && top === view.y && right === view.x + view.width && bottom === view.y + view.height) return;
	svgEl.setAttribute("viewBox", `${left} ${top} ${right - left} ${bottom - top}`);
}

// mermaid node element id `…flowchart-<sourceId>-<n>` → the source id
function getSourceNodeIdAR(elementId) {
	return /flowchart-(.+)-\d+$/.exec(elementId || "")?.[1] ?? "";
}

// members' union box in the frame's user space — nodes and zones sit in sibling groups with different CTMs
function getUnionBoxAR(frameEl, shapeEls) {
	const toFrame = frameEl.getCTM()?.inverse();
	if (!toFrame || shapeEls.length === 0) return null;

	const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
	for (const el of shapeEls) {
		const ctm = el.getCTM();
		if (!ctm) return null;
		const b = el.getBBox();
		const m = toFrame.multiply(ctm);
		box.left = Math.min(box.left, b.x * m.a + m.e);
		box.top = Math.min(box.top, b.y * m.d + m.f);
		box.right = Math.max(box.right, (b.x + b.width) * m.a + m.e);
		box.bottom = Math.max(box.bottom, (b.y + b.height) * m.d + m.f);
	}
	return box;
}

// hidden title → the band reserved for it goes too; the bottom edge stays
function trimZoneTopAR(rect, memberBox) {
	const bottom = Number.parseFloat(rect.getAttribute("y")) + Number.parseFloat(rect.getAttribute("height"));
	const top = memberBox.top - ZONE_PAD;
	rect.setAttribute("y", String(top));
	rect.setAttribute("height", String(bottom - top));
}

// title wrapped to the member width, box hugging members; a title line gained or lost moves the top edge only
function wrapZoneTitleAR(zoneEl, rect, memberBox) {
	const titleEl = zoneEl.querySelector(":scope > .cluster-label");
	const frameEl = titleEl?.querySelector("foreignObject");
	const textEl = frameEl?.firstElementChild;
	const at = TRANSLATE_RE.exec(titleEl?.getAttribute("transform") || "");
	if (!textEl || !at) return;

	const title = getWrappedTitleSizeAR(textEl, memberBox.right - memberBox.left);
	const addedHeight = title.height - Number.parseFloat(frameEl.getAttribute("height"));
	const centerX = (memberBox.left + memberBox.right) / 2;
	const zoneWidth = title.width + ZONE_PAD * 2;

	frameEl.setAttribute("width", String(title.width));
	frameEl.setAttribute("height", String(title.height));
	titleEl.setAttribute("transform", `translate(${centerX - title.width / 2}, ${Number(at[2]) - addedHeight})`);
	rect.setAttribute("x", String(centerX - zoneWidth / 2));
	rect.setAttribute("width", String(zoneWidth));
	rect.setAttribute("y", String(Number.parseFloat(rect.getAttribute("y")) - addedHeight));
	rect.setAttribute("height", String(Number.parseFloat(rect.getAttribute("height")) + addedHeight));
}

// mermaid pre-breaks the title for a narrower font → drop those breaks and let the drawn font wrap at word boundaries
function getWrappedTitleSizeAR(textEl, maxWidth) {
	textEl.querySelectorAll("br").forEach((br) => br.replaceWith(" "));
	Object.assign(textEl.style, { whiteSpace: "normal", width: `${maxWidth}px`, maxWidth: `${maxWidth}px` });
	// a word longer than the member width widens the box rather than being cut
	return { width: Math.max(maxWidth, textEl.offsetWidth), height: textEl.offsetHeight };
}

// source label → the words the map draws: line breaks as spaces, compared case-blind
function getPlainLabelAR(label) {
	return normalizeLabelAR(String(label).replace(/<br\s*\/?>/gi, " "));
}

// The id mermaid gives a zone g is `${renderId}-${zoneId}`, and renderId is regenerated every render —
// the screen does not know the front part, so it matches from the back. Checking the hyphen boundary keeps `data` from biting `metadata`,
// and picking the longest match also separates the case where one zone id is the tail of another.
// zone → its full wording as accessible name + hover tooltip; the drawn title stays the one-word display name
function setZoneFullTitlesAR(root) {
	const zoneIds = Object.keys(ZONE_FULL_TITLE_AR);
	root.querySelectorAll("svg g.cluster").forEach((el) => {
		const zoneId = matchZoneIdAR(el.id || "", zoneIds);
		if (!zoneId) return;

		const fullTitle = ZONE_FULL_TITLE_AR[zoneId];
		const titleEl = el.querySelector(":scope > title") ?? el.insertBefore(document.createElementNS(SVG_NS_AR, "title"), el.firstChild);
		titleEl.textContent = fullTitle;
		el.setAttribute("role", "group");
		el.setAttribute("aria-label", fullTitle);
	});
}

function matchZoneIdAR(elementId, zoneIds) {
	let matched = "";
	for (const zoneId of zoneIds) {
		if (elementId !== zoneId && !elementId.endsWith(`-${zoneId}`)) continue;
		if (zoneId.length > matched.length) matched = zoneId;
	}
	return matched;
}

const SVG_NS_AR = "http://www.w3.org/2000/svg";

// Takes the shape bbox and plants one ring rectangle inside that g (creates it if absent, otherwise only updates the coordinates).
//   Being inside the g, it inherits the group transform and measures in the same coordinate system as the shape.
//   It is an element mermaid did not create, so there is no spot to collide with the classDef inline !important.
//   An already planted ring is excluded from the measurement — otherwise the second call measures the ring's bbox and grows one layer each time.
function ensureRingRectAR(groupEl, ringClass) {
	const box = getShapeBoxAR(groupEl);
	if (!box) return null;

	let ring = groupEl.querySelector(`:scope > rect.${ringClass}`);
	if (!ring) {
		ring = document.createElementNS(SVG_NS_AR, "rect");
		ring.setAttribute("class", `arch-ring ${ringClass}`);
		// under a corner badge already drawn — the badge's pill is what keeps its text off the ring
		groupEl.insertBefore(ring, groupEl.querySelector(`:scope > rect.${RING_GLYPH_PILL_CLASS}`));
	}
	const geometry = getRingGeometryAR(box, ringClass);
	for (const [attr, value] of Object.entries(geometry)) ring.setAttribute(attr, String(value));
	return ring;
}

// ring rect around a shape box — the focus ring takes a wider gap than the health ring.
function getRingGeometryAR(box, ringClass) {
	const gap = RING_GAP_BY_CLASS[ringClass] ?? RING_GAP;
	const radius = NODE_CORNER_RADIUS + gap;
	return { x: box.x - gap, y: box.y - gap, width: box.width + gap * 2, height: box.height + gap * 2, rx: radius, ry: radius };
}

/**
 * Corner glyph — planted in the same g as the ring to share one coordinate system. Removed when there is no tone:
 * left behind, a node whose verdict changed would keep carrying the old marker and colour and glyph would say different things.
 */
function setCornerGlyphAR(groupEl, tone, attentionCount) {
	const mark = getCornerGlyphTextAR(tone, attentionCount);
	const existing = groupEl.querySelector(`:scope > text.${RING_GLYPH_CLASS}`);

	if (!mark) {
		if (existing) existing.remove();
		groupEl.querySelector(`:scope > rect.${RING_GLYPH_PILL_CLASS}`)?.remove();
		return;
	}

	const box = getShapeBoxAR(groupEl);
	if (!box) return;

	const pill = groupEl.querySelector(`:scope > rect.${RING_GLYPH_PILL_CLASS}`) || document.createElementNS(SVG_NS_AR, "rect");
	const glyph = existing || document.createElementNS(SVG_NS_AR, "text");
	pill.setAttribute("class", RING_GLYPH_PILL_CLASS);
	glyph.setAttribute("class", RING_GLYPH_CLASS);
	// re-appended last on every pass → painted over the ring and the label, never under them
	groupEl.append(pill, glyph);
	glyph.textContent = mark;

	const geometry = getCornerBadgeGeometryAR(box, glyph.getBBox().width, groupEl.classList.contains("cluster"));
	glyph.setAttribute("x", String(geometry.x + GLYPH_PILL_PAD_X));
	// alphabetic baseline → cap ink centred in the pill
	glyph.setAttribute("y", String(geometry.y + (geometry.height + MAP_LABEL.fontPx * GLYPH_CAP_EM) / 2));
	for (const [attr, value] of Object.entries(geometry)) pill.setAttribute(attr, String(value));
}

/**
 * Opaque pill centred on the box's top border, inside the rounded corner → half on the box, within its sides.
 * Top, not bottom: outgoing edge labels start under the box, so a bottom badge lands on the first one.
 * A node takes the right corner; a zone the left — incoming edge labels sit right of the spine and end on the zone's top border.
 * Cap-high, so its lower half stays inside the padding above the label's first line; the upper half stays in the gap to a stacked neighbour.
 */
function getCornerBadgeGeometryAR(box, textWidth, isZone) {
	const width = textWidth + GLYPH_PILL_PAD_X * 2;
	const height = MAP_LABEL.fontPx * GLYPH_CAP_EM + RING_GAP * 2;
	const inset = NODE_CORNER_RADIUS + RING_GAP;
	const x = isZone ? box.x + inset : Math.max(box.x + inset, box.x + box.width - inset - width);
	return { x, y: box.y - height / 2, width, height, rx: height / 2, ry: height / 2 };
}

function getShapeBoxAR(groupEl) {
	const shape = groupEl.querySelector(
		`:scope > ${NODE_SHAPE_SELECTOR}`,
	);
	if (!shape) return null;

	let box = null;
	try {
		box = shape.getBBox();
	} catch {
		return null;
	}
	if (!box || !(box.width > 0) || !(box.height > 0)) return null;
	return getGroupSpaceBoxAR(shape, box);
}

// getBBox is in the shape's own space — a cylinder path carries its own translate, which the ring rect beside it does not
function getGroupSpaceBoxAR(shape, box) {
	const matrix = shape.transform?.baseVal?.consolidate?.()?.matrix;
	if (!matrix) return box;
	return { x: box.x * matrix.a + matrix.e, y: box.y * matrix.d + matrix.f, width: box.width * matrix.a, height: box.height * matrix.d };
}

/**
 * Re-appends the focusable map nodes in reading order so Tab reads the left column top to bottom, then the right column.
 * Each node moves only within its own parent group and keeps its transform → nothing moves on screen.
 */
function setFlowTabOrderAR(root) {
	const stops = [...root.querySelectorAll('svg g.node[tabindex="0"]')].map((el) => {
		const box = el.getBoundingClientRect();
		return { el, rank: Number(el.dataset.archRank ?? Infinity), top: box.top, cx: box.left + box.width / 2, width: box.width };
	});
	if (stops.length < 2 || stops.some((stop) => !(stop.width > 0))) return;
	// zone reading rank, then top to bottom inside a zone · an unranked node keeps to the end
	stops.sort((a, b) => a.rank - b.rank || a.top - b.top || a.cx - b.cx);
	for (const { el } of stops) el.parentNode.appendChild(el);
}

// schema node id (`${diagramId}.${mermaidId}`) → unscoped mermaid id (the segment after the last '.').
function unscopedNodeIdAR(nodeId) {
	if (typeof nodeId !== "string") return "";
	const idx = nodeId.lastIndexOf(".");
	return idx >= 0 ? nodeId.slice(idx + 1) : nodeId;
}

// Label normalisation — for fuzzy matching between mermaid SVG text and backend node labels.
//   spaces/newlines/tabs → a single space, trimmed at both ends, lowercase.
function normalizeLabelAR(s) {
	if (typeof s !== "string") return "";
	return s.replace(/\s+/g, " ").trim().toLowerCase();
}

// Extracts the label text from a mermaid SVG node element.
//   mermaid 11 puts labels inside nodes in various forms such as .nodeLabel / foreignObject / text.
//   The most common selector is applied first → otherwise falls back to g.node's textContent.
function extractMermaidNodeLabelAR(nodeEl) {
	if (!nodeEl) return "";
	// 1) with htmlLabels:true — foreignObject > div.nodeLabel
	const htmlLabel = nodeEl.querySelector("foreignObject .nodeLabel");
	if (htmlLabel && htmlLabel.textContent) return htmlLabel.textContent;
	// 2) with htmlLabels:false — text.nodeLabel
	const svgLabel = nodeEl.querySelector("text.nodeLabel");
	if (svgLabel && svgLabel.textContent) return svgLabel.textContent;
	// 3) fallback — the whole node's textContent (svg noise besides the label may be mixed in)
	return (nodeEl.textContent || "").trim();
}

window.ScreenArchitecture = ScreenArchitecture;
window.ARCH_SELECTORS = ARCH_SELECTORS;
// the font-parity harness renders its baseline with the same override the canvas measured with
window.ARCH_MAP_LABEL_DIRECTIVE = MAP_LABEL.directive;
