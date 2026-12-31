// App shell — sidebar + screen routing + Tweaks panel
import {
  Badge, ConfirmDialog, DESTRUCTIVE_OUTLINE_STYLE, DetailSurface, EmptyState, Icon, REMOTE_PAGE, SEVERITY_RANK,
  TONE_GLYPH, getBadgeCount, getDisplayTimezone, getPhoneViewport, installOwnerFetch, installRemoteFetch,
  isRemotePage, readRemoteSession, setDisplayTimezone, setShellBridge,
} from "./ui.js";
import { TweakRadio, TweakSection, TweaksPanel, useTweaks } from "./tweaks-panel.js";
// a data file ships unbuilt from src/data, so this path names the same file from src/ and from dist/
import { foldHarness } from "../src/data/health-model.js";
import { ScreenDashboard } from "./screens/dashboard.js";
import { ScreenCost } from "./screens/cost.js";
import { ScreenModelConfig } from "./screens/model-config.js";
import { ScreenAgents } from "./screens/agents.js";
import { ScreenOutcomes } from "./screens/outcomes.js";
import { ScreenImprovement } from "./screens/improvement.js";
import { ScreenWiki } from "./screens/wiki.js";
import { ScreenArchitecture } from "./screens/architecture.js";
import { ScreenClaudedDocs } from "./screens/clauded-docs.js";
import { ScreenQueue, QueueNav, createReadOrder, getLimitedAnswer } from "./screens/queue.js";
import { ScreenRemoteAccess } from "./screens/remote-access.js";

const { useState: useS, useEffect: useE, useLayoutEffect: useLE, useRef: useR, useCallback: useC } = React;

// NAV menu — id = hash routing key · badge = injected by polling
const NAV = [
	{ id: "dashboard", label: "Dashboard", icon: "dashboard" },
	{ id: "cost", label: "Cost & usage", icon: "coin" },
	{ id: "model-config", label: "Models & budgets", icon: "cog" },
	{ id: "agents", label: "Agents", icon: "bot" },
	{ id: "outcomes", label: "Task results", icon: "target" },
	{ id: "improvement", label: "Learning", icon: "repeat" },
	{ id: "wiki", label: "Wiki", icon: "book-open" },
	{ id: "architecture", label: "System map", icon: "network" },
	{ id: "clauded-docs", label: "Documents", icon: "file-text" },
	{ id: "queue", label: "Queue", icon: "inbox" },
	// isLoopbackOnly → its routes answer the Mac page alone, so the remote page never lists it
	{ id: "remote-access", label: "Remote access", icon: "smartphone", isLoopbackOnly: true },
];

// EDITMODE marker — the host protocol rewrites the JSON block on disk
const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/ {
	density: "comfortable",
} /*EDITMODE-END*/;

// id → screen component mapping — each screens/*.jsx exports its component
const Screens = {
	dashboard: ScreenDashboard,
	cost: ScreenCost,
	"model-config": ScreenModelConfig,
	agents: ScreenAgents,
	outcomes: ScreenOutcomes,
	improvement: ScreenImprovement,
	wiki: ScreenWiki,
	architecture: ScreenArchitecture,
	"clauded-docs": ScreenClaudedDocs,
	queue: ScreenQueue,
	"remote-access": ScreenRemoteAccess,
};

const NAV_BADGE_POLL_MS = 60_000;
const MAIN_CONTENT_ID = "main-content";
// tokens.css meta step, inline → the shell holds the type floor on screens that mount no TypeScaleStyle
const META_TEXT_STYLE = { fontSize: "var(--fs-meta)" };
// circuit-breaker source for the Agents nav numeral — same cheap one-row read as the Dashboard's
const AGENT_SUMMARY_URL = "/api/agents/summary?days=7&order=runs&limit=1";
// queue nav numeral — count-only route
const QUEUE_COUNT_URL = "/api/queue/count";
// index.html's own <title>, restored when a screen that names itself in the title is left
const APP_TITLE = "Atrium Monitor";

// last page input → a route move rings only when a key caused it; a URL-bar or history move sends the page no input
let lastInputKind = null;

function trackInputKind() {
	const onKeyDown = () => { lastInputKind = "keyboard"; };
	const onPointerDown = () => { lastInputKind = "pointer"; };
	// window-only blur (no capture): leaving for the URL bar or another app ends the page's input
	const onWindowBlur = () => { lastInputKind = null; };
	window.addEventListener("keydown", onKeyDown, true);
	window.addEventListener("pointerdown", onPointerDown, true);
	window.addEventListener("blur", onWindowBlur);
	return () => {
		window.removeEventListener("keydown", onKeyDown, true);
		window.removeEventListener("pointerdown", onPointerDown, true);
		window.removeEventListener("blur", onWindowBlur);
	};
}

// page h1 → focus target (tabindex -1 = programmatic only, authored value kept); no h1 → the region
// focusVisible from the input → Chromium otherwise rings a script focus the page got no pointer input before
function focusRouteHeading(region) {
	if (!region) return;
	const target = region.querySelector("h1") || region;
	if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
	target.focus({ focusVisible: lastInputKind === "keyboard" });
}

// the hash is the route key → cancel the #main-content navigation, move focus instead
function onSkipToContent(event) {
	event.preventDefault();
	focusRouteHeading(document.getElementById(MAIN_CONTENT_ID));
}

// hash format `#screen?per-screen-query` — only the part before '?' is the screen id
function parseHashScreen() {
	const raw = window.location.hash.replace(/^#/, "").split("?")[0];
	return NAV_ITEMS.some((n) => n.id === raw) ? raw : "dashboard";
}

// the icon rail keeps only an item's first count → worst tone first (stable: equal tones keep their source order)
function getNavBadgesWorstFirst(badges) {
	return [...badges].sort((a, b) => (SEVERITY_RANK[b.badgeTone] || 0) - (SEVERITY_RANK[a.badgeTone] || 0));
}

function Sidebar({ active, onNav, harness, agentsState, queueBadges }) {
	return (
		<aside aria-label="Sidebar" className="shell-sidebar flex-shrink-0 border-r border-line h-screen sticky top-0 flex flex-col bg-elev">
			<div className="shell-brand px-4 py-4 border-b border-line">
				<div className="flex items-center gap-2">
					<div className="w-7 h-7 rounded-md overflow-hidden bg-ink">
						<img src="/assets/favicon/icon-192.png" alt="Atrium Monitor" className="w-full h-full object-cover" />
					</div>
					<div className="rail-hide">
						<div className="font-semibold leading-none" style={META_TEXT_STYLE}>
							Atrium Monitor
						</div>
					</div>
				</div>
			</div>
			<NavList active={active} onNav={onNav} harness={harness} agentsState={agentsState} queueBadges={queueBadges} />
		</aside>
	);
}

// the phone layout's top line (base.css → .shell-phone-bar, drawn under 640 alone): the menu that stands in for the sidebar, then the page's name;
// the Queue page draws its own menu in its header and hides this line
function PhoneBar({ label, onOpenMenu }) {
	return (
		<header className="shell-phone-bar">
			<button type="button" className="btn ghost icon" aria-label="Open the menu" title="Open the menu" onClick={onOpenMenu}>
				<Icon name="menu" size={16} />
			</button>
			<span className="shell-phone-title">{label}</span>
		</header>
	);
}

// the shell's one nav list, badges included → hosted by the sidebar and by the phone layout's menu drawer
function NavList({ active, onNav, harness, agentsState, queueBadges }) {
	const dynamicBadges = { ...harnessToNavBadges(harness), ...agentsToNavBadges(agentsState), ...queueBadges };
	return (
		<nav aria-label="Primary" className="flex-1 p-2 overflow-y-auto">
			<div className="space-y-0.5">
				{NAV_ITEMS.map((n) => {
					// a dynamicBadges key present = polled (blocks the static fallback even when null)
					const hasDyn =
						dynamicBadges &&
						Object.prototype.hasOwnProperty.call(dynamicBadges, n.id);
					const dyn = hasDyn ? dynamicBadges[n.id] : null;
					// a composite signal uses the `badges` array, a single signal `badge`/`badgeTone` — both render in the same slot.
					const badges = getNavBadgesWorstFirst(
						dyn?.badges ??
							(hasDyn
								? dyn?.badge
									? [dyn]
									: []
								: n.badge
									? [{ badge: n.badge, badgeTone: n.badgeTone }]
									: []),
					);
					return (
						<button
							key={n.id}
							className={`nav-item ${active === n.id ? "active" : ""}`}
							aria-current={active === n.id ? "page" : undefined}
							onClick={() => onNav(n.id)}
							title={n.label}
						>
							<Icon name={n.icon} size={14} />
							{/* min-w-0 + truncate — with an English label plus several badges, anything over 220px truncates the label (badges keep shrink-0). */}
							<span className="rail-hide flex-1 min-w-0 truncate">{n.label}</span>
							{badges.map((b, i) => {
								// FilledBadge caps only a number child → the numeral is capped here, inside the glyph + description children
								const numeral = /^\d+$/.test(b.badge) ? getBadgeCount(Number(b.badge)) : b.badge;
								// one shell for every count → severity rides on the glyph alone, in its tone colour
								const glyph = b.glyph && <span aria-hidden="true" className={`text-${b.badgeTone}`}>{`${b.glyph} `}</span>;
								// description = what AT hears instead of the bare numeral
								const text = <span aria-hidden={b.description ? "true" : undefined}>{numeral}</span>;
								const description = b.description && <span className="sr-only">{`, ${b.description}`}</span>;
								return (
									<Badge key={i} role="count" fill="tag" title={b.title} className="nav-count">
										{glyph}{text}{description}
									</Badge>
								);
							})}
						</button>
					);
				})}
			</div>
		</nav>
	);
}

// fetch helper — turns non-2xx, and no answer within the page's read limit, into a reject (Promise.allSettled status='rejected')
function fetchJson(url) {
	return getLimitedAnswer((signal) =>
		fetch(url, { headers: { Accept: "application/json" }, signal }).then((r) =>
			r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)),
		),
	);
}

// harness store initial value — 'loading' means 'not known yet', not 0 (blocks a fake healthy).
const HARNESS_STORE_INITIAL = { status: "loading", data: null };

/**
 * allSettled result → harness store state.
 * A failed re-poll → keep the previous reading + record `error` → the surface reads unknown, not healthy.
 * Only a store that never answered is in the error state → the fold can tell not-received apart.
 */
function toStoreState(settled, prev) {
	if (settled.status === "fulfilled") return { status: "ready", data: settled.value, error: null };
	const error = settled.reason?.message ?? String(settled.reason);
	return prev && prev.status === "ready" ? { ...prev, error } : { status: "error", data: null, error };
}

// store key → endpoint + operator label for the "couldn't read …" copy; one table → every source that can go unread is re-read by the same poll
const HARNESS_SOURCES = {
	kpiState: { url: "/api/dashboard/kpi", label: "the failure count" },
	liveState: { url: "/api/architecture/live", label: "daemon status" },
	healthState: { url: "/api/health", label: "the health probe" },
	hookState: { url: "/api/health/hook-chain", label: "the hook chain" },
	hookFailState: { url: "/api/health/hook-failures?days=30&limit=50", label: "hook failures" },
};

/**
 * One read of every harness source — the shell poll, the harness tile's Retry and the page Refresh.
 * @param read - fetcher, rejecting on a failed read
 * @returns settled result per store key
 */
async function readHarnessSources(read = fetchJson) {
	const keys = Object.keys(HARNESS_SOURCES);
	const settled = await Promise.allSettled(keys.map((key) => read(HARNESS_SOURCES[key].url)));
	return Object.fromEntries(keys.map((key, i) => [key, settled[i]]));
}

/**
 * The one harness fact every surface reads: the fold plus the stores whose latest read failed.
 * @returns the harness fold, widened with the failed stores' labels and the first failure as the shared-outage cause
 */
function getHarness(stores) {
	const fold = foldHarness(stores);
	const failedKeys = Object.keys(HARNESS_SOURCES).filter((key) => stores[key]?.error != null);
	return {
		...fold,
		kpi: stores.kpiState?.data ?? null, // raw /api/dashboard/kpi — yesterday_* fields for day-over-day tile trends
		unreadSources: failedKeys.map((key) => HARNESS_SOURCES[key].label),
		error: failedKeys.length > 0 ? stores[failedKeys[0]].error : null,
	};
}

// harness fold → architecture (System map) nav slot. Both contributions (KPI failure count · down parts)
// come out of one fold, so no per-source merge is needed — re-polls cannot overwrite each other.
// Keeps the key-present = polled contract: if the fold has observed nothing yet, the key is not emitted at all.
function harnessToNavBadges(harness) {
	if (!harness || harness.status !== "ready") return {};

	const badges = [];
	const failCount = harness.failCount1h;
	if (failCount > 0) {
		const title = `${failCount} failed ${failCount === 1 ? "task" : "tasks"} in the last hour`;
		badges.push({ badge: String(failCount), badgeTone: "warn", glyph: TONE_GLYPH.warn, source: "kpi", title, description: title });
	}
	// downNames = the Dashboard lane's harness-alarm set (crit) → numeral + tone match the page, daemons or not
	const downCount = harness.downNames.length;
	if (downCount > 0) {
		const title = `${downCount} harness ${downCount === 1 ? "part" : "parts"} down: ${harness.downNames.join(" · ")}`;
		badges.push({ badge: String(downCount), badgeTone: "crit", glyph: TONE_GLYPH.crit, source: "down", title, description: title });
	}
	return { architecture: badges.length > 0 ? { badges } : null };
}

/**
 * Agents nav slot = agents unsafe to route now (suspended + on a fail streak), the Agents screen's alarm set.
 * Own store, outside the harness fold → an unread summary never moves the System map numeral.
 * Never read → no key · unavailable or zero → null: never a zero that was not loaded.
 */
function agentsToNavBadges(agentsState) {
	if (agentsState?.status !== "ready") return {};

	const breaker = agentsState.data?.meta?.circuit_breaker;
	const unsafeCount = breaker?.source === "loaded" ? breaker.suspended_count + breaker.streak_count : 0;
	if (unsafeCount <= 0) return { agents: null };

	const names = breaker.alarms.map((alarm) => alarm.agent).join(" · ");
	const split = [
		breaker.suspended_count > 0 && `${breaker.suspended_count} suspended`,
		breaker.streak_count > 0 && `${breaker.streak_count} on a fail streak`,
	].filter(Boolean);
	const title = `${unsafeCount} ${unsafeCount === 1 ? "agent" : "agents"} unsafe to route (${split.join(", ")}): ${names}`;
	const badgeTone = breaker.suspended_count > 0 ? "crit" : "warn";
	const glyph = TONE_GLYPH[badgeTone];
	return { agents: { badge: String(unsafeCount), badgeTone, glyph, source: "breaker", title, description: title } };
}

// remote device page — the shared CSRF wrapper goes in before any screen sends a mutation
installRemoteFetch(window);
// the Mac's own page — a request refused for its page session renews it and is sent once more; the remote page has its device session instead
installOwnerFetch(window);
const IS_REMOTE_PAGE = isRemotePage(window.location);
const NAV_ITEMS = IS_REMOTE_PAGE ? NAV.filter((item) => !item.isLoopbackOnly) : NAV;
// index.html's declaration (1280) → tablets and phones in landscape; a phone screen under 640 lays every route out at the device width
const VIEWPORT_TAG = document.querySelector('meta[name="viewport"]');
const DESKTOP_VIEWPORT = VIEWPORT_TAG?.getAttribute("content");

// rewritten in place on boot and rotation (ui.jsx → getPhoneViewport, the one phone declaration)
function setViewport() {
	if (!VIEWPORT_TAG) return;
	const content = getPhoneViewport(window.screen) || DESKTOP_VIEWPORT;
	if (VIEWPORT_TAG.getAttribute("content") !== content) VIEWPORT_TAG.setAttribute("content", content);
}
const REMOTE_ACT_COPY = {
	logout: { label: "Sign out", busy: "Signing out…", failed: "Sign out failed — try again" },
	off: { label: "Turn off remote access", busy: "Turning off…", failed: "Turn off failed — try again" },
};

/**
 * One reduce-only act of this remote device: logout revokes this device and opens the sign-in page; off revokes every device
 * and closes the remote listener, so the page stays and says so.
 * @returns "signed-out" after logout, also when the Mac had already removed the device; "closed" after off; rejects on any other refused act
 */
async function deleteRemoteAccess(act) {
	const { LOGOUT_URL, OFF_URL, SIGN_IN_URL } = REMOTE_PAGE;
	try {
		const res = await fetch({ logout: LOGOUT_URL, off: OFF_URL }[act], { method: "POST" });
		if (!res.ok) throw Object.assign(new Error(`remote ${act} refused: HTTP ${res.status}`), { status: res.status });
	} catch (error) {
		// 401 = device already removed, answered to the act or to the session read before it → the fetch wrapper opens the sign-in page
		if (act === "logout" && error?.status === 401) return "signed-out";
		throw error;
	}
	if (act === "logout") window.location.replace(SIGN_IN_URL);
	return act === "logout" ? "signed-out" : "closed";
}

/** Remote page only: this device's label plus the two acts that reduce access from here. */
function RemoteBanner() {
	const [label, setLabel] = useS("");
	const [act, setAct] = useS({ pending: null, failed: null, state: "open" });
	useE(() => {
		let isLive = true;
		readRemoteSession()
			.then((session) => isLive && session && setLabel(session.device.label))
			// unread → the banner says "Remote device" without a name
			.catch(() => undefined);
		return () => {
			isLive = false;
		};
	}, []);
	const onAct = (name) => {
		if (act.pending !== null) return;
		setAct({ pending: name, failed: null, state: "open" });
		deleteRemoteAccess(name)
			.then((state) => setAct({ pending: null, failed: null, state }))
			.catch(() => setAct({ pending: null, failed: name, state: "open" }));
	};
	const barClass = "remote-banner flex items-center gap-control border-b border-line bg-sunken";
	if (act.state === "closed") {
		return (
			<aside aria-label="Remote access" role="status" className={barClass} style={META_TEXT_STYLE}>
				<span className="text-dim">Remote access is off for every device — turn it on again from the Mac</span>
			</aside>
		);
	}
	return (
		<aside aria-label="Remote access" className={barClass} style={META_TEXT_STYLE}>
			<Icon name="smartphone" size={14} className="text-dim" />
			<RemoteDeviceLabel label={label} />
			{act.failed !== null && (
				<span role="alert" className="text-dim">
					<span className="text-crit" aria-hidden="true">{TONE_GLYPH.crit}</span> {REMOTE_ACT_COPY[act.failed].failed}
				</span>
			)}
			<span className="flex-1" />
			{["logout", "off"].map((name) => (
				<button key={name} type="button" className="btn ghost sm" style={name === "off" ? DESTRUCTIVE_OUTLINE_STYLE : undefined}
					aria-busy={act.pending === name || undefined} onClick={() => onAct(name)}>
					{act.pending === name ? REMOTE_ACT_COPY[name].busy : REMOTE_ACT_COPY[name].label}
				</button>
			))}
		</aside>
	);
}

/**
 * The banner's device label. Cut short by a narrow banner (base.css → .remote-banner-device on a phone), it becomes a button: a tap shows
 * the whole label on lines of its own, a second tap folds it back. Whole on one line → plain text, no control.
 */
function RemoteDeviceLabel({ label }) {
	const ref = useR(null);
	const [isCut, setCut] = useS(false);
	const [isOpen, setOpen] = useS(false);
	// measured while folded only: an open label wraps, so it is never cut
	useLE(() => {
		const measure = () => {
			const node = ref.current;
			if (node && !isOpen) setCut(node.scrollWidth > node.clientWidth);
		};
		measure();
		window.addEventListener("resize", measure);
		return () => window.removeEventListener("resize", measure);
	}, [label, isOpen]);
	const kind = <span className="remote-banner-kind">{label ? "Remote device · " : "Remote device"}</span>;
	if (!label || (!isCut && !isOpen)) return <span ref={ref} className="text-dim remote-banner-device" title={label || undefined}>{kind}{label}</span>;
	return (
		<button ref={ref} type="button" className="text-dim remote-banner-device" aria-expanded={isOpen} title={label} onClick={() => setOpen((open) => !open)}>
			{kind}{label}
		</button>
	);
}

// a screen that throws while rendering → only the screen area falls back, in fixed words; the error never reaches the page
class ScreenBoundary extends React.Component {
	state = { hasFailed: false };

	static getDerivedStateFromError() {
		return { hasFailed: true };
	}

	render() {
		if (!this.state.hasFailed) return this.props.children;
		const reload = <button type="button" className="btn sm" onClick={() => window.location.reload()}>Reload</button>;
		return <EmptyState icon="crit" message="This screen could not be shown" action={reload} />;
	}
}

// the browser words this question itself
function useCloseWarning(isHeld) {
	useE(() => {
		if (!isHeld) return undefined;
		const warn = (event) => {
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [isHeld]);
}

/**
 * The one guard over unsaved input: while the screen on view holds any, a move to another screen waits for the owner's
 * answer or for a clean save, and closing the tab asks through the browser.
 * @param onMove - carries out a move that needs no answer, or got one
 * @returns `setUnsaved` = how a screen says whether it holds unsaved input · `hasUnsaved` · `isAsking` · `requestMove`
 * · the two answers, `stay` also being how a screen calls the move off itself
 */
function useLeaveGuard(active, onMove) {
	const [hasUnsaved, setUnsaved] = useS(false);
	// heldHash = the held screen's address, known once the browser has already left it (link, Back, typed address)
	const [pendingMove, setPendingMove] = useS(null);

	const move = (target) => {
		setPendingMove(null);
		onMove(target);
	};
	const requestMove = (target, leftHash = null) => {
		if (hasUnsaved && target !== active) setPendingMove((held) => ({ target, heldHash: held?.heldHash ?? leftHash }));
		else move(target);
	};
	const stay = () => {
		// a new entry, never a rewrite → the entry Back went to stays reachable
		if (pendingMove !== null && pendingMove.heldHash !== null) window.history.pushState(null, "", pendingMove.heldHash);
		setPendingMove(null);
	};
	const leave = () => move(pendingMove.target);

	// a save landed behind the question → nothing left to ask about
	useE(() => {
		if (pendingMove !== null && !hasUnsaved) leave();
	}, [pendingMove, hasUnsaved]);

	useCloseWarning(hasUnsaved);

	return { setUnsaved, hasUnsaved, isAsking: pendingMove !== null, requestMove, stay, leave };
}

function LeaveQuestion({ screenLabel, onStay, onLeave }) {
	return (
		<ConfirmDialog title="Leave without saving?" cancelLabel="Keep editing" commit={{ label: "Leave without saving" }} isDestructive onCommit={onLeave} onCancel={onStay}>
			<p className="text-dim">{`${screenLabel} holds changes that are not saved. Leaving the screen drops them.`}</p>
		</ConfirmDialog>
	);
}

function App() {
	const [tweaks, setTweak] = useTweaks(TWEAK_DEFAULTS);

	const [active, setActive] = useS(parseHashScreen);
	const [isMenuOpen, setMenuOpen] = useS(false);

	// harness source stores — the shell reads them at one cadence and the fold folds them into one state.
	// Screens receive only this fold: a screen re-interpreting the same payload would disagree with the nav number.
	const [kpiState, setKpiState] = useS(HARNESS_STORE_INITIAL);
	const [liveState, setLiveState] = useS(HARNESS_STORE_INITIAL);
	const [healthState, setHealthState] = useS(HARNESS_STORE_INITIAL);
	// The page's key. A zone that arrives → new key → remount → memoized time strings re-render in it; unchanged zone → no
	// remount. A remount drops unsaved input → a screen that holds some keeps its key, so the key may lag the effective zone.
	const [displayTimezone, setShellTimezone] = useS(() => getDisplayTimezone());
	const [hookState, setHookState] = useS(HARNESS_STORE_INITIAL);
	const [hookFailState, setHookFailState] = useS(HARNESS_STORE_INITIAL);
	const [agentsState, setAgentsState] = useS(HARNESS_STORE_INITIAL);
	const [queueCountState, setQueueCountState] = useS(HARNESS_STORE_INITIAL);

	// density only exposes the attribute; the CSS mapping comes later
	useE(() => {
		document.documentElement.setAttribute("data-density", tweaks.density);
	}, [tweaks.density]);

	// drops the stale query suffix on a screen switch; an address that already names the screen keeps its own
	const moveTo = (id) => {
		setActive(id);
		const curScreen = window.location.hash.replace(/^#/, "").split("?")[0];
		if (curScreen !== id) window.history.replaceState(null, "", `#${id}`);
	};
	const leaveGuard = useLeaveGuard(active, moveTo);
	// for the poll, whose answer lands outside any render
	const hasUnsavedRef = useR(false);
	useE(() => {
		hasUnsavedRef.current = leaveGuard.hasUnsaved;
	}, [leaveGuard.hasUnsaved]);

	// hash → state (back/forward, manual edits, deep links); re-bound each render → it reads the guard of the screen on view
	useE(() => {
		const onHashChange = (event) => leaveGuard.requestMove(parseHashScreen(), event?.oldURL ? new URL(event.oldURL).hash : null);
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
	});

	// state → hash (keeps the per-screen query suffix; replaceState avoids piling up history)
	useE(() => {
		const cur = window.location.hash.replace(/^#/, "");
		const qIdx = cur.indexOf("?");
		const suffix = qIdx >= 0 ? cur.slice(qIdx) : "";
		const desired = `#${active}${suffix}`;
		if (window.location.hash !== desired) {
			window.history.replaceState(null, "", desired);
		}
	}, [active]);

	// harness wave — every harness source on one 60s cadence; a failed read keeps the held data.
	// The lanes/tiles must receive a live reading, so a single mount-time poll is not enough.
	// The same poll backs the Dashboard harness tile's Retry → the screen never gets a second request path.
	// one read in flight at a time: the poll, the Dashboard's re-read and the shared Refresh/Retry all join it
	const isHarnessMountedRef = useR(true);
	const harnessReadRef = useR(null);
	// the poll and the Queue page's checks may ask for the count beside each other → one order for both
	const [startCountRead] = useS(createReadOrder);
	const putQueueCount = useC((read, settled) => {
		if (!isHarnessMountedRef.current || read.isPassed()) return;
		if (settled.status === "fulfilled") read.putLanded();
		setQueueCountState((prev) => toStoreState(settled, prev));
	}, []);
	const pollHarness = useC(() => {
		if (harnessReadRef.current) return harnessReadRef.current;
		const countRead = startCountRead();
		harnessReadRef.current = Promise.allSettled([readHarnessSources(), fetchJson(AGENT_SUMMARY_URL), fetchJson(QUEUE_COUNT_URL)])
			.then(([harnessRead, agentsRead, queueCountRead]) => {
				if (!isHarnessMountedRef.current) return;
				const settled = harnessRead.value; // readHarnessSources settles every source → never rejects
				// the zone is set in the batch that stores its read → the page re-keys in the commit that first shows
				// that read, never one commit later, over a page that had already drawn
				if (settled.healthState.status === "fulfilled") {
					const heldZone = getDisplayTimezone();
					setDisplayTimezone(settled.healthState.value?.timezone);
					// only the read that brings the zone → a screen that kept its key is not remounted by a later read either
					if (getDisplayTimezone() !== heldZone && !hasUnsavedRef.current) setShellTimezone(getDisplayTimezone());
				}
				setKpiState((prev) => toStoreState(settled.kpiState, prev));
				setHealthState((prev) => toStoreState(settled.healthState, prev));
				setLiveState((prev) => toStoreState(settled.liveState, prev));
				setHookState((prev) => toStoreState(settled.hookState, prev));
				setHookFailState((prev) => toStoreState(settled.hookFailState, prev));
				setAgentsState((prev) => toStoreState(agentsRead, prev));
				putQueueCount(countRead, queueCountRead);
			})
			.finally(() => {
				harnessReadRef.current = null;
			});
		return harnessReadRef.current;
	}, [startCountRead, putQueueCount]);
	useE(() => {
		isHarnessMountedRef.current = true;
		pollHarness();
		const id = setInterval(pollHarness, NAV_BADGE_POLL_MS);
		return () => {
			isHarnessMountedRef.current = false;
			clearInterval(id);
		};
	}, [pollHarness]);

	// the Queue page's own tick reads the count too → its nav badge follows the page's 15 s read, not the 60 s poll
	const readQueueCount = useC(() => {
		const countRead = startCountRead();
		return Promise.allSettled([fetchJson(QUEUE_COUNT_URL)]).then(([queueCountRead]) => putQueueCount(countRead, queueCountRead));
	}, [startCountRead, putQueueCount]);
	// a background Queue tab shows what waits in its title (screens/queue.jsx → getQueueTitle)
	useE(() => {
		document.title = active === "queue" ? QueueNav.getQueueTitle(queueCountState, APP_TITLE) : APP_TITLE;
	}, [active, queueCountState]);

	// shared Refresh/Retry → the shell's coalesced harness read (ui.jsx → getHarnessRead)
	useE(() => {
		setShellBridge({ readHarness: pollHarness });
		return () => setShellBridge();
	}, [pollHarness]);


	useE(trackInputKind, []);

	// layout phase → a rotation across the breakpoint re-decides the layout width before the next paint
	useLE(() => {
		setViewport();
		window.addEventListener("resize", setViewport);
		return () => window.removeEventListener("resize", setViewport);
	}, []);

	// route change → page heading focus (drill + sidebar + back/forward); first mount excluded
	const focusedRoute = useR(active);
	useE(() => {
		if (focusedRoute.current === active) return;
		focusedRoute.current = active;
		focusRouteHeading(document.getElementById(MAIN_CONTENT_ID));
	}, [active]);

	const onNavClick = (id) => leaveGuard.requestMove(id);
	// closed in the same render → the drawer's focus return runs before the new route's heading focus
	const onMenuPick = (id) => {
		setMenuOpen(false);
		onNavClick(id);
	};

	// The single harness fact read by the nav number · Dashboard lanes.
	const harness = getHarness({
		kpiState,
		liveState,
		healthState,
		hookState,
		hookFailState,
	});

	const Screen = Screens[active];
	const activeNav = NAV_ITEMS.find((n) => n.id === active);
	const queueBadges = QueueNav.getQueueNavBadge(queueCountState);

	// min-h-[100dvh] — stops architecture (h-full) from doubling the parent height
	// dvh — safe with the iOS Safari address-bar variable area (avoids vh jitter)
	return (
		<div
			lang="en"
			className="flex min-h-[100dvh]"
			data-screen-label={activeNav ? `${activeNav.label}` : ""}
			data-route={active}
		>
			<a href={`#${MAIN_CONTENT_ID}`} className="skip-link" onClick={onSkipToContent}>
				Skip to content
			</a>
			<Sidebar active={active} onNav={onNavClick} harness={harness} agentsState={agentsState} queueBadges={queueBadges} />
			<div className="flex-1 min-w-0 flex flex-col">
				<PhoneBar label={activeNav?.label ?? APP_TITLE} onOpenMenu={() => setMenuOpen(true)} />
				{IS_REMOTE_PAGE && <RemoteBanner />}
				<main id={MAIN_CONTENT_ID} tabIndex={-1} className="flex-1 min-w-0 p-page flex flex-col min-h-0">
					{/* keyed by route → a route change starts the boundary fresh */}
					<ScreenBoundary key={active}>
						{Screen ? (
							<Screen key={displayTimezone} onNav={onNavClick} harness={harness} onRetryHarness={pollHarness} onReadQueueCount={readQueueCount}
								onOpenMenu={() => setMenuOpen(true)} onUnsavedInput={leaveGuard.setUnsaved} onSaveProblem={leaveGuard.stay} />
						) : (
							<EmptyState message="Coming soon" hint={`The '${active}' screen is not available yet.`} />
						)}
					</ScreenBoundary>
				</main>
			</div>
			<TweaksUI tweaks={tweaks} setTweak={setTweak} />
			<DetailSurface open={isMenuOpen} variant="drawer" title={APP_TITLE} onClose={() => setMenuOpen(false)}>
				<NavList active={active} onNav={onMenuPick} harness={harness} agentsState={agentsState} queueBadges={queueBadges} />
			</DetailSurface>
			{leaveGuard.isAsking && <LeaveQuestion screenLabel={activeNav?.label ?? APP_TITLE} onStay={leaveGuard.stay} onLeave={leaveGuard.leave} />}
		</div>
	);
}

function TweaksUI({ tweaks, setTweak }) {
	return (
		<TweaksPanel title="Tweaks">
			<TweakSection label="Layout">
				<TweakRadio
					label="Density"
					value={tweaks.density}
					onChange={(v) => setTweak("density", v)}
					options={[
						{ label: "Comfortable", value: "comfortable" },
						{ label: "Compact", value: "compact" },
					]}
				/>
			</TweakSection>
		</TweaksPanel>
	);
}

// First paint does not wait for the API — the display tz is seeded by App from the shell health poll (pollHarness)
setViewport();
ReactDOM.createRoot(document.getElementById("root")).render(<App />);
