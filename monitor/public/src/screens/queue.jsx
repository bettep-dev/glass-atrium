// Queue screen — the desk: the Sessions pane, the list of decisions, reports and items in delivery under their bands,
// and the sheet showing the selected item as a one-page report with its composer (answer / order / Mark as read / later / Resend).
// Every server field renders as React text, never as HTML.
// "spec §N" in this file = the Queue desk design spec, kept outside the repo.
import {
  AlertCard, Badge, Card, Checkbox, DetailSurface, DisclosureButton, DisclosureChevron, EmptyState,
  FETCH_ERROR_NEXT_STEP, FilterBar, FilterTrigger, INITIAL_REGION_STATE, Icon, LoadingPlaceholder, MachineString,
  NoWrap, PHONE_LAYOUT, PageHeader, ProseText, RegionUnavailable, RetryButton, Stack, TONE_GLYPH, TypeScaleStyle,
  formatKstDate, formatKstDateTime, formatKstFull, formatKstTime, formatKstTimeOnDay, formatRelativeTime, getDayBefore,
  getErrorCopy, getLimitedAnswer, getProseBlocks, getRegionView, isRemotePage, isSessionRefusal,
  putRegionData, putRegionFailure, putRegionRequest, tzShortLabel, watchViewState,
} from "../ui.js";
import { WaitingLine, useWaitingLine } from "./queue-line.js";

const {
	useState: useStateQ,
	useEffect: useEffectQ,
	useCallback: useCallbackQ,
	useRef: useRefQ,
	useLayoutEffect: useLayoutEffectQ,
} = React;

const OWNER_API_Q = "/api/queue/owner";
// MAX = the items read's own cap (schemas.ts → MAX_LIST_LIMIT)
const LIST_Q = { LIMIT: 100, MAX: 200, SOURCE: "the queue" };
const EMPTY_LIST_Q = Object.freeze({ status: "loading", data: null, error: null, readAt: null, newIds: [] });
// the page's own re-read (spec §4.4): 15 s after the last read settles, 60 s once three in a row have failed
const POLL_Q = { MS: 15_000, SLOW_MS: 60_000, SLOW_AFTER: 3 };
// events this close are one return to the page
const RETURN_GAP_MS_Q = 1_000;
// the change stream (server: queue/change-stream.ts): it says that something changed, the page reads what
// GAP_MS = rest between two reads that changes caused · OPEN_MS = wait for an answer · SILENT_MS = two heartbeats missed
// STEADY_MS = a stream this long is renewed at once · WAIT_MAX = most good reads of the page before a failed one is asked for again
const STREAM_Q = { PATH: "/changes", TYPE: "text/event-stream", GAP_MS: 2_500, OPEN_MS: 10_000, SILENT_MS: 45_000, STEADY_MS: 60_000, WAIT_MAX: 16 };
// held outside the screen → leaving it and coming back asks no refused stream again; a page load does
const streamRefusalQ = { isFinal: false };
const QUEUE_TITLE_Q = "Queue";
const SESSION_PREFIX_LENGTH_Q = 8;
const ROW_ID_PREFIX_Q = "queue-row-";
const ORDER_ID_PREFIX_Q = "queue-order-";
// one sheet at a time → its title takes the focus back after a redaction
const SHEET_TITLE_ID_Q = "queue-sheet-title";
// characters a POSIX shell never treats as syntax in an unquoted word
const SHELL_SAFE_Q = /^[A-Za-z0-9_@%+=:,./-]+$/;
const FILTER_AXES_Q = ["profile"];
const DEFAULT_FILTER_Q = Object.freeze({ profile: "" });
// the done items' loaded cap (spec §4.6); a page is the history read's own (ORDERS_Q.PAGE)
const DONE_Q = { MAX: 200, LABEL: "Done" };
const DONE_KIND_Q = { decision: "Decision", report: "Report", relay: "Relay" };
const REFUSED_KIND_Q = "Refused relay";
// every key the page keeps in its hash → one writer merges them all; an old link's session= or view= is left out at the first write
const HASH_KEYS_Q = ["profile", "item", "to"];
// the filter's part of the hash as the shared view-state helper reads it (design.md §12.13) → Back, Forward and a hand edit reach the filter
const VIEW_STATE_Q = { screen: "queue", keys: { profile: { kind: "text", fallback: DEFAULT_FILTER_Q.profile } } };
const LIST_GROUPS_Q = {
	decisions: { key: "decisions", label: "Decisions" },
	reports: { key: "reports", label: "Reports" },
	inDelivery: { key: "inDelivery", label: "In delivery" },
};

// the image viewer's zoom: a level is CSS pixels per image pixel (1 = natural size); a view is null at fit, else { level, x, y }, the picture's centre off the stage's
const ZOOM_Q = {
	STEP: 1.25,
	// levels in fitted sizes; natural size where that is larger
	FITS: { MAX: 5, ENLARGED: 2 },
	// steps in and out leave a rounding rest → a level this close to fit is fit
	FIT_SLACK: 1.001,
	PAN_PX: 80,
	WHEEL: { NOTCH_PX: 100, LINE_PX: 33 },
	TAP: { MS: 300, PX: 24 },
	// the level is spoken once it has held this long → a turn of the wheel is one message
	SPEAK_MS: 500,
};
const STAGE_CENTRE_Q = { x: 0, y: 0 };
const ZOOM_IN_Q = { kind: "zoom", factor: ZOOM_Q.STEP };
const ZOOM_OUT_Q = { kind: "zoom", factor: 1 / ZOOM_Q.STEP };
const ZOOM_FIT_Q = { kind: "fit" };
// `=` is the `+` key with no Shift
const ZOOM_KEYS_Q = { "+": ZOOM_IN_Q, "=": ZOOM_IN_Q, "-": ZOOM_OUT_Q, 0: ZOOM_FIT_Q };
// an arrow moves the window over the picture → the picture goes the other way
const PAN_KEYS_Q = {
	ArrowLeft: { kind: "pan", by: { x: ZOOM_Q.PAN_PX, y: 0 } },
	ArrowRight: { kind: "pan", by: { x: -ZOOM_Q.PAN_PX, y: 0 } },
	ArrowUp: { kind: "pan", by: { x: 0, y: ZOOM_Q.PAN_PX } },
	ArrowDown: { kind: "pan", by: { x: 0, y: -ZOOM_Q.PAN_PX } },
};

// one vocabulary on every surface (spec §9.4): whether a recipient has the order, never why it waits
const RECEIPT_Q = { received: "Received", notYet: "Not yet", nextTurn: "Next turn", notReachable: "Not reachable", missed: "Missed", notReceived: "Not received" };
// the receipts a roll-up keeps listed under its line
const SHOWN_RECEIPTS_Q = ["nextTurn", "notReachable", "missed", "notReceived"];
// a list row's receipt counts, worst first: not received, missed, not reachable, then next turn
const RECEIPT_TAGS_Q = [{ glyph: "warn", receipt: "notReceived" }, { glyph: "warn", receipt: "missed" }, { glyph: "warn", receipt: "notReachable" }, { glyph: "pause", receipt: "nextTurn" }];
// a missed item's second sentence by its state (getMissedStateQ), `removable` while the server allows Remove; a state with no entry has none
const MISSED_NEXT_Q = {
	waiting: { plain: "It waits for the next try.", removable: "It waits for the next try; you can remove it." },
	delivering: { plain: "It is being delivered again.", removable: "It is being delivered again; you can remove it." },
	stopped: { plain: "It is not offered again." },
};
// WHEN → every next-turn sentence and badge title on the page
const NEXT_TURN_Q = { WHEN: "next turn end or restart", GLYPH: "pause" };

function getNotReceivedFactQ(count) {
	return { text: `${count} not received`, badge: "warn" };
}

/**
 * A next-turn tag badge: the pause glyph before its word, the sentence in its title and for screen readers.
 * Under a recipient the sentence is spoken only (spec §9.3: no sentence under a recipient).
 */
function getNextTurnFactQ() {
	const delivers = `delivers at its ${NEXT_TURN_Q.WHEN}`;
	return { text: RECEIPT_Q.nextTurn, badge: "tag", glyph: NEXT_TURN_Q.GLYPH, title: `${RECEIPT_Q.nextTurn} — ${delivers}`, spoken: `, ${delivers}` };
}

/** `<names> gets <what> at its next turn.` — `what` unset → `<names> waits for its next turn.` — then the fix; plural for several names (spec §9.2). */
function getNextTurnSentenceQ(names, what) {
	const isOne = names.length === 1;
	const verb = what ? `${isOne ? "gets" : "get"} ${what} at` : `${isOne ? "waits" : "wait"} for`;
	return `${getNameListQ(names)} ${verb} ${isOne ? "its" : "their"} next turn. Restart ${isOne ? "it" : "them"} to deliver now.`;
}

/** A session that hears nothing until its NEXT_TURN_Q.WHEN: live or not reachable, with no wait or listener polling. */
function isNotListeningQ(session) {
	return session.state !== "exited" && !session.isWaiting;
}

function getReceiptCountQ(receipts, receipt) {
	return receipts.filter((one) => one === receipt).length;
}

const RESUME_RESULT_LABEL_Q = {
	sent: "spawned",
	acked: "spawned · acknowledged",
	expired: "spawned · not acknowledged",
	held: "spawned · held",
	dead_socket: "failed",
	failed: "failed",
};
const ABORT_REASON_LABEL_Q = {
	session_returned: "not spawned: session came back",
	shared_worktree: "not spawned: another session in this worktree",
};

const SKIP_TEXT_Q = {
	resume_used: "automatic resume used — Resend to try again",
	shared_worktree: "another session is live or resuming in this worktree. This one resumes once it ends.",
};
// outage words come from the shared copy owner (ui.jsx → getErrorCopy) → one outage reads one way across card, region and actions
const OUTAGE_KINDS_Q = new Set(["network", "database", "server"]);

// answer record: the route that answered, and the request signal the page-origin gate saw
const ANSWER_ROUTE_LABEL_Q = { answer: "Answered", reply: "Replied", message: "Sent as a message" };
// the gate proves a same-origin request, not which monitor page sent it → the line claims only that
const ANSWER_SIGNAL_LABEL_Q = {
	fetch_metadata: "through the monitor (same-origin request)",
	origin: "through the monitor (same-origin by its Origin header)",
	before_record: "before answers were recorded",
};
const OUTSIDE_ANSWER_LABEL_Q = "Answered outside the Queue page. The monitor has no record of it.";
// an approval's images inform, never widen, what the approval covers: the item's text and the chosen option (spec §6, §7)
const REFERENCE_LINE_Q = "Reference only — not part of the approval.";

// targets per send: the send route refuses more (schemas.ts → messageBodySchema; the page test binds the two)
const MESSAGE_Q = { MAX_TARGETS: 20 };
const SESSIONS_Q = {
	SOURCE: "the session list",
	// the page checks no name → said once where the names are listed; the short form on every other phone view and every sheet (NamesNoteQ)
	STATEMENT: {
		FULL: "Session names are written by the sessions themselves and are not verified. Only the id identifies a session.",
		SHORT: "Names are self-written and unverified. Only the id identifies a session.",
	},
};
// one description every box of the rail shares (spec §9.1 → What says so before the first press)
const RAIL_HINT_Q = {
	ID: "queue-rail-hint",
	TEXT: "Ticked sessions filter the list and receive the next order. None ticked shows every session; no order can be sent.",
};
const EMPTY_COMPOSER_Q = Object.freeze({ text: "", isBusy: false, error: null });
// per tab: each item's draft by id, and the order view's draft under its own key
const DRAFT_STORE_Q = { ITEMS: "queue.drafts", ORDER: "queue.orderDraft" };
// PAGE, MAX = schemas.ts → ORDER_PAGE_LIMIT DEFAULT, MAX · a page test fails when the two part
const ORDERS_Q = { PAGE: 30, MAX: 100, CLAMP_LINES: 12, ROLL_UP_FROM: 5, BOX_ID: "queue-order-text" };
// the middle pane's parts: the list body whose scroll the sheet keeps (a hidden box does not keep its own), the sheet body, the list's tab stop
const PANE_Q = { LIST_BODY: ".queue-list > .card-body", SHEET_BODY: ".queue-sheet > .card-body", TAB_STOP: '.queue-listbox [tabindex="0"]' };
// the phone's views (layout §2): the control each one is left by, and the one that opens it from the list
const VIEW_Q = { BACK: ".queue-view-back", OPENER: { sessions: ".queue-scope-trigger", orders: ".queue-orders-open" } };
const EMPTY_THREAD_Q = Object.freeze({ status: "loading", items: [], nextCursor: null, error: null, refusals: [], refusalCutAt: null });
const SESSION_STATE_LABEL_Q = { live: "Live" };
const EXIT_REASON_LABEL_Q = { ended: "Ended", dead: "Ended · process gone", replaced: "Replaced" };

// a relay copy whose session never took it: its Done row's tag, its fact and its outcome on the sheet
const RELAY_LAPSED_Q = "Lapsed";
// a secret-approval card's page words: the cue and class names for the server's codes, the fixed warning, the closed-Approve reason, the gone answer,
// the monitor's withdrawal (its Done words and the answer it beat)
const SCAN_Q = {
	CUE: { literal: "Literal value", environment: "Env reference", identifier: "Name reference", member: "Field reference" },
	CLASS: { lower: "a–z", upper: "A–Z", digit: "0–9", space: "space", symbol: "symbol", "non-ascii": "non-ASCII" },
	RULE: { "SEC-013": "credential assignment" },
	WARNING: "If any line holds a real password or key, decline.",
	CLOSED: "Needs the captured lines on screen.",
	GONE_ANSWER: "Not approved: request gone. Nothing passes.",
	MONITOR_WITHDRAWN: "Withdrawn by the monitor: its request was gone before any answer. Nothing was approved or declined.",
	MONITOR_REFUSAL: "Not answered: the monitor withdrew this item because its request is gone. Nothing was approved.",
};
// the stored withdraw reason → who ended the request; none stored → the session itself
const SCAN_WITHDRAWAL_Q = { monitor_request_gone: "withdrawn_by_monitor", owner_removed: "removed" };
// a permission-prompt card's page words
const PROMPT_Q = {
	CLAIM: "Reported by a program on this computer, not verified.",
	TERMINAL: "Answer it in the session's terminal.",
	SEVERAL: "Some may already be answered.",
	READ: "Mark as read closes this item. It answers nothing in the terminal.",
};
const EMPTY_SCAN_READ_Q = Object.freeze({ status: "loading", data: null });
// a notification's click on an item that was handled meanwhile
const CLOSED_ITEM_Q = "This item is already closed.";
// the notification switch, on this computer's page and on a registered device's alike; what only one of them says or calls → PUSH_SIDE_Q
const PUSH_Q = {
	WORKER: "/push/worker.js",
	UNSEEN_ID: "queue-push-unseen",
	REST_MS: 60_000,
	ACT_REST: Object.freeze({ isBusy: false, refusal: null, isTest: false, publicKey: null }),
	// the browser drops a refused address → its next press brings a new one
	ADDRESS_REFUSALS: new Set(["address_invalid", "host_refused", "keys_invalid", "address_conflict"]),
	LABEL: { ask: "Turn on notifications", turnOn: "Turn on", cancel: "Cancel", turnOff: "Turn off", turnOffAll: "Turn off in all", sendAgain: "Send it again" },
	STATE: {
		on: { text: "Notifications on" },
		stopped: { tone: "warn", text: "Notifications stopped in this browser. Turn them on again." },
		blocked: { tone: "warn", text: "Notifications are blocked for this page. Allow them in the browser's site settings." },
	},
	// a refused act's line; `act` names the button beside it
	REFUSAL: {
		failed: { tone: "crit", text: "Notifications are not on. Try again in a minute." },
		full: { tone: "warn", text: "Not turned on: notifications are already on in 10 browsers. Turn them off in all, then try again.", act: "turnOffAll" },
		stillOn: { tone: "crit", text: "Notifications are still on. Try again in a minute." },
		notSent: { tone: "crit", text: "The test was not sent. Try again in a minute." },
	},
	RETRYING: { key: "retrying", tone: "warn", text: "The last notification was not sent. The monitor keeps trying." },
	NEW_KEY: { key: "newKey", text: "Turning them on here makes a new key. Any other browser that had notifications must turn them on again." },
};
/**
 * What the switch says and calls on one side alone.
 * QUESTION → what the owner reads before turning on · UNSEEN → what to do when none appears
 * isUnseenFolded → UNSEEN stands behind the words of the on state, which a phone's head holds in one line
 * send(path, body) → one request to the side's own three routes, as sendOwnerRequestQ
 * getServer(data) → the state read as the switch holds it: `{ key, count, browsers, isPaused }`, null when it is none
 * createKey() → the key a browser subscribes with, made at this call when there is none; undefined when it cannot be had
 * getOffBody(subscription) → what names this browser to the turning off
 */
const PUSH_SIDE_Q = {
	// server: routes/queue-push.ts; a browser keeps a subscription per address and this computer has three → one address alone, else each item shows twice
	computer: {
		HOST: "127.0.0.1",
		QUESTION: [
			"A notification shows the kind and number of waiting items, never their text, and may appear on a locked screen. It goes encrypted through Google's push service. Google sees when one is sent, to which browser and from which internet address, not what it says. Chrome must be running to show it.",
			"macOS must allow notifications from Chrome as well. If nothing appears, allow Chrome in the macOS notification settings and check that no Focus is on.",
		],
		STATE: {
			keyRefused: { tone: "warn", text: "Notifications stopped: their key file cannot be used. Run glass-atrium doctor in a terminal." },
			unsupported: { text: "Notifications do not work in this browser. Use Chrome on this computer." },
		},
		UNSEEN: "No notification? Allow Chrome in the macOS notification settings and check that no Focus is on.",
		isUnseenFolded: false,
		send: (path, body) => sendOwnerRequestQ(`/push${path}`, body, { pageHeaders: { "x-glass-atrium-page": "remote-access" } }),
		getServer: (data) => (Array.isArray(data?.browsers) ? data : null),
		createKey: async () => (await PUSH_SIDE_Q.computer.send("?makeKey=true")).data?.key?.publicKey,
		getOffBody: (subscription) => ({ address: subscription.endpoint }),
	},
	// server: remote/push-routes.ts, which knows the device by its session → no request names one, and it is told of no other browser
	device: {
		QUESTION: [
			"A notification shows the kind and number of waiting items, never their text, and may appear on a locked screen. It goes encrypted through Google's push service. Google sees when one is sent, to which browser and from which internet address, not what it says. It arrives on any network, but the Queue opens only on the Mac's Wi-Fi.",
		],
		STATE: {
			keyRefused: { tone: "warn", text: "Notifications stopped: their key file cannot be used. Run glass-atrium doctor in a terminal on the Mac." },
			unsupported: { text: "Notifications do not work in this browser. Use Chrome on this phone and register it with a new code from the Mac." },
			unserved: { text: "Notifications do not work on this device yet." },
			paused: { text: "None is sent until remote access is turned on again on the Mac." },
			withheld: { text: "Notifications need remote access. Turn it on again on the Mac." },
		},
		UNSEEN: "No notification? Allow Chrome in the phone's notification settings and check that Do Not Disturb is off.",
		isUnseenFolded: true,
		send: (path, body) => sendOwnerRequestQ(path, body, { root: "/api/remote/push" }),
		// a device is sent nothing and turned on nowhere while remote access is not known to be on
		getServer: (data) => (data?.key ? { key: data.key, count: null, browsers: data.subscription ? [data.subscription] : [], isPaused: data.remoteAccess !== "on" } : null),
		createKey: createDevicePushKeyQ,
		getOffBody: () => null,
	},
};
const COMPOSER_ERROR_Q = {
	noAnswer: "Pick an option or write an answer, then send.",
	noOrder: "Write the order, then send.",
	noTick: "Tick at least one session in the rail.",
	unsentOrder: "Unsent order in the field. Send it, or clear it first.",
};
// the upload route's limits (queue/schemas.ts, queue/images.ts): the page checks before it uploads, the server stays the judge
const IMAGES_Q = {
	MAX: 8,
	BYTES_MAX: 10 * 1024 * 1024,
	NAME_MAX: 255,
	MB: 1024 * 1024,
	ACCEPT: "image/png,image/jpeg,image/webp,image/gif",
	TYPES: "PNG, JPEG, WebP or GIF",
	PASTED: "Pasted image",
	EXTENSION: { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" },
};
// a session's attachments that are not images (queue/file-format.ts): a text file shows its first characters as plain text, a PDF
// only a download link; neither is ever drawn as markup or embedded
const FILES_Q = {
	KINDS: ["text", "pdf"],
	TEXT_SHOWN_MAX: 20000,
	TEXT_UNREADABLE: "This file's text could not be loaded; download it instead.",
};
const PNG_SIGNATURE_Q = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// shot key → its upload's promise, which a send waits for; null once the owner took the image out → that send leaves it behind
const UPLOADS_Q = new Map();

/**
 * Queue nav slot: one count per fact — deviations open (warn) and items awaiting you (plain), each only above zero.
 * Never read, or nothing to count → no key (no zero that was not loaded) · read failed → "?" so the badge never goes blank.
 * @param countState - shell store of /api/queue/count
 */
function getQueueNavBadge(countState) {
	const badges = getCountBadgesQ(countState);
	return badges?.length ? { queue: { badges } } : {};
}

/**
 * The document title while the Queue page is open → a background tab shows what waits.
 * Nothing awaiting, or a count not read → no count.
 * @param appTitle - the monitor's own title, which the page's name leads
 */
function getQueueTitle(countState, appTitle) {
	const awaiting = countState?.status === "ready" ? countState.data?.awaiting : null;
	const title = `${QUEUE_TITLE_Q} · ${appTitle}`;
	return Number.isInteger(awaiting) && awaiting > 0 ? `(${awaiting}) ${title}` : title;
}

// the slot's counts alone: never read → null · failed or numberless read → one plain "?" · otherwise each count above zero
function getCountBadgesQ(countState) {
	if (countState?.status !== "ready" && countState?.status !== "error") return null;
	const { awaiting, deviations } = countState.data ?? {};
	if (countState.status === "error" || !Number.isInteger(awaiting) || !Number.isInteger(deviations)) {
		return [{ badge: "?", source: "queue", title: "Queue count unavailable", description: "Queue count unavailable" }];
	}
	const counts = [
		deviations > 0 && { badge: String(deviations), badgeTone: "warn", glyph: TONE_GLYPH.warn, description: `${deviations} ${deviations === 1 ? "deviation" : "deviations"} open` },
		awaiting > 0 && { badge: String(awaiting), description: `${awaiting} ${awaiting === 1 ? "queue item" : "queue items"} awaiting you` },
	];
	// title = description → hover and assistive tech read the same words
	return counts.filter(Boolean).map((count) => ({ ...count, source: "queue", title: count.description }));
}

/**
 * One owner request; never rejects on an HTTP status.
 * A 2xx whose body breaks off reads as no answer (status 0) → a cut send is never taken for a sent one.
 * @param body - given → a send, which has no time limit: one cut off here may have arrived and would be sent twice · null → a send without content
 * @param root - what the path stands under
 * @param pageHeaders - what a route asks of this page beyond its session
 * @returns status, parsed body (null when none) and the network error when the request never answered
 */
async function sendOwnerRequestQ(path, body, { root = OWNER_API_Q, pageHeaders = {} } = {}) {
	const hasContent = body !== undefined && body !== null;
	const init = {
		headers: { Accept: "application/json", ...(hasContent && { "Content-Type": "application/json" }), ...pageHeaders },
		...(body !== undefined && { method: "POST" }),
		...(hasContent && { body: JSON.stringify(body) }),
	};
	const ask = async (signal) => getAnswerQ(await fetch(`${root}${path}`, { ...init, signal }));
	try {
		return await (body === undefined ? getLimitedAnswer(ask) : ask());
	} catch (error) {
		return { status: 0, data: null, error };
	}
}

async function getAnswerQ(response) {
	const isOk = isOkAnswerQ(response);
	const data = await response.json().catch((error) => {
		if (isOk) throw error;
		return null;
	});
	return { status: response.status, data, error: null };
}

/**
 * The order of reads of one thing that may be asked for beside each other: a read is left out once a later one has landed, never for a later
 * one still on its way, which may hear nothing.
 * Counted, not timed → a clock set back shuts no later answer out.
 * @returns the call that starts a read `{ isPassed, hasLanded, putLanded }`: whether a later one has landed · whether any one has · says that this one has
 */
function createReadOrder() {
	let asked = 0;
	let landed = 0;
	return () => {
		asked += 1;
		const own = asked;
		return { isPassed: () => own < landed, hasLanded: () => landed > 0, putLanded: () => { landed = own; } };
	};
}

// a read that stands in no order → it joins what is held
const LONE_READ_Q = Object.freeze({ isPassed: () => false, hasLanded: () => true, putLanded: () => undefined });

// a read of items, it and each item stamped with when it was asked for → an act taken after that is not in it (getItemBusyQ)
async function getStampedItemsQ(path) {
	const readStartedAt = Date.now();
	const answer = await sendOwnerRequestQ(path);
	if (!Array.isArray(answer.data?.items)) return answer;
	return { ...answer, data: { ...answer.data, readStartedAt, items: answer.data.items.map((item) => ({ ...item, readStartedAt })) } };
}

function isOkAnswerQ(answer) {
	return answer.status >= 200 && answer.status < 300;
}

/** Failed list read → the shared failure copy `{ sentence, next, detail, kind }`, classified from the same detail the resume region stores. */
function getReadFailureQ(answer) {
	return getErrorCopy(getAnswerDetailQ(answer), LIST_Q.SOURCE);
}

// no answer in any browser wording → the network step (these lines carry no Details) · a database outage or a server error → the shared next step · any other answer → null (the caller words it)
function getOutageStepQ(answer) {
	if (answer.status === 0) return FETCH_ERROR_NEXT_STEP.network;
	const { kind, next } = getReadFailureQ(answer);
	return OUTAGE_KINDS_Q.has(kind) ? next : null;
}

// the status and the server's code, or the network error
function getAnswerDetailQ({ status, data, error }) {
	if (status === 0) return error?.message ?? String(error);
	return typeof data?.error === "string" ? `HTTP ${status} ${data.error}` : `HTTP ${status}`;
}

// Later → the item goes to the queue's end at once; the server's order replaces this on the next read
function putLaterQ(items, id) {
	const moved = items.find((item) => item.id === id);
	return moved === undefined ? items : putLastQ(items, [moved]);
}

// the rows at the list's end, each once
function putLastQ(items, rows) {
	const ids = new Set(rows.map((row) => row.id));
	return [...items.filter((item) => !ids.has(item.id)), ...rows];
}

// next awaiting (open) card after the one just answered, wrapping to the first; none → null
function getNextAwaitingIdQ(items, id) {
	const index = items.findIndex((item) => item.id === id);
	const rest = [...items.slice(index + 1), ...items.slice(0, Math.max(index, 0))];
	return rest.find((item) => item.status === "open" && item.id !== id)?.id ?? null;
}

function getResumeResultLabelQ(resume) {
	if (resume.result === "aborted") return ABORT_REASON_LABEL_Q[resume.abortReason] ?? "not spawned";
	return RESUME_RESULT_LABEL_Q[resume.result] ?? resume.result;
}

/**
 * POSIX single-quote form → the shell reads the value as one literal word: a path the owner pastes never expands or splits.
 * A value inside the plain-path set stays bare, so a common path reads as typed.
 */
function getShellWordQ(value) {
	const text = String(value);
	return SHELL_SAFE_Q.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function getConfigPrefixQ(session) {
	return session.configDir ? `CLAUDE_CONFIG_DIR=${getShellWordQ(session.configDir)} ` : "";
}

/** Marker note: captured-id form when the spawn recorded a bg id, else the listing form; `{ machine }` parts render mono. */
function getMarkerNoteQ(session) {
	const prefix = getConfigPrefixQ(session);
	const lead = `It may still run under profile ${session.profileLabel}.`;
	const bgId = session.marker?.bgId;
	if (bgId) {
		const id = getShellWordQ(bgId);
		return [`${lead} Check it: `, { machine: `${prefix}claude logs ${id}` }, ". Resume it in a terminal only after ", { machine: `${prefix}claude stop ${id}` }, "."];
	}
	return [
		`${lead} Find it: `, { machine: `${prefix}claude agents --json --cwd ${getShellWordQ(session.cwd)}` },
		". Resume it in a terminal once it is gone, or after ", { machine: `${prefix}claude stop <id>` }, ".",
	];
}

function getMarkedOccupantNoteQ(occupant) {
	return [
		`Waiting on ${occupant.profileLabel} · ${occupant.cwdTail} · `, { machine: occupant.sessionIdPrefix },
		", whose resume has not registered. This one waits until that session registers or is resumed. Without a sign, the wait ends after 30 minutes. It resumes by itself once that session ends.",
	];
}

/**
 * Notes shown in place of (or beside) Resend, by card precedence: the marker on every card of a marked session,
 * then the server's sweep skip reason; a resume in flight shows nothing.
 * @returns one array of parts per note — a string is prose, `{ machine }` a command or id
 */
function getCardNotesQ(item) {
	if (item.session.marker) return [getMarkerNoteQ(item.session)];
	const skip = item.skipReason;
	if (!skip || skip.kind === "in_flight" || skip.kind === "marker") return [];
	if (skip.kind !== "shared_worktree") return [[SKIP_TEXT_Q[skip.kind]]];
	const marked = skip.markedOccupants.map(getMarkedOccupantNoteQ);
	const hasGeneric = skip.hasUnmarkedOccupant || marked.length === 0;
	return hasGeneric ? [...marked, [SKIP_TEXT_Q.shared_worktree]] : marked;
}

/**
 * Account filter choices from the loaded items; "" = All.
 * A chosen value no loaded item carries (a hash link) stays an option → the trigger still names it.
 */
function getFilterOptionsQ(items, filter = DEFAULT_FILTER_Q) {
	const profiles = [...new Set(items.map((item) => item.session.profileLabel))].sort();
	if (filter.profile && !profiles.includes(filter.profile)) profiles.unshift(filter.profile);
	return { profile: [{ key: "", label: "All" }, ...profiles.map((label) => ({ key: label, label }))] };
}

// #queue?profile=… → the filter survives a reload; an absent query → defaults
function getFilterFromHashQ() {
	const state = getHashStateQ();
	return Object.fromEntries(FILTER_AXES_Q.map((axis) => [axis, state[axis]]));
}

function setFilterHashQ(filter) {
	setHashStateQ(Object.fromEntries(FILTER_AXES_Q.map((axis) => [axis, filter[axis]])));
}

/** Every page key of the hash query, "" when absent. */
function getHashStateQ() {
	const { query } = getHashPartsQ();
	return Object.fromEntries(HASH_KEYS_Q.map((key) => [key, query.get(key) ?? ""]));
}

/**
 * The one hash writer: the patch merges over the keys already there → a write of one key never erases another.
 * replaceState → no history entry; an emptied key leaves the hash; no key left → a bare #queue.
 */
function setHashStateQ(patch) {
	const { screenId } = getHashPartsQ();
	const state = { ...getHashStateQ(), ...patch };
	const search = new URLSearchParams(HASH_KEYS_Q.filter((key) => state[key]).map((key) => [key, state[key]])).toString();
	const next = `#${search ? `${screenId}?${search}` : screenId}`;
	if (window.location.hash !== next) window.history.replaceState(null, "", next);
}

function getHashPartsQ() {
	const hash = window.location.hash.slice(1);
	const queryIndex = hash.indexOf("?");
	if (queryIndex < 0) return { screenId: hash, query: new URLSearchParams() };
	return { screenId: hash.slice(0, queryIndex), query: new URLSearchParams(hash.slice(queryIndex + 1)) };
}

/**
 * The list's bands in their fixed order — open decisions and open reports in server order, then everything else newest post first
 * (layout §6 → Order: the age key, a relay's send); an empty band is left out.
 * A row is `{ id, item, copies }`: the copies of one owner send fold into one row under the lowest id (send id, else equal time and text).
 */
function getGroupsQ(items) {
	const isOpen = (kind) => (item) => item.kind === kind && item.status === "open";
	const rest = items.filter((item) => item.status !== "open" || (item.kind !== "decision" && item.kind !== "report"));
	const groups = [
		{ ...LIST_GROUPS_Q.decisions, rows: items.filter(isOpen("decision")).map(getSingleRowQ) },
		{ ...LIST_GROUPS_Q.reports, rows: items.filter(isOpen("report")).map(getSingleRowQ) },
		{ ...LIST_GROUPS_Q.inDelivery, rows: getFoldedRowsQ(rest).sort((left, right) => Date.parse(getRowAtQ(right)) - Date.parse(getRowAtQ(left))) },
	];
	return groups.filter((group) => group.rows.length > 0);
}

function getSingleRowQ(item) {
	return { id: item.id, item, copies: [item] };
}

// first copy's position keeps the row in server order
// one send to several sessions → one row: an owner order, or a relay
const FOLDED_KINDS_Q = new Set(["message", "relay"]);

function getFoldedRowsQ(items) {
	const byKey = new Map();
	for (const item of items) {
		const key = getFoldKeyQ(item);
		byKey.set(key, [...(byKey.get(key) ?? []), item]);
	}
	return [...byKey.values()].map((copies) => {
		const sorted = [...copies].sort((left, right) => left.id - right.id);
		return { id: sorted[0].id, item: sorted[0], copies: sorted };
	});
}

function getFoldKeyQ(item) {
	return FOLDED_KINDS_Q.has(item.kind) ? `send:${item.sendId ?? `${item.answeredAt}|${item.body}`}` : `item:${item.id}`;
}

/**
 * The one list's bands (spec §4.6): the open bands as getGroupsQ draws them, then the Done bands. Both parts in the ticks' and the account's scope;
 * an item or a send both parts hold is drawn once, in its open band.
 * @param reads - the Done part's threads: `done` the item thread, `relays` the relay thread · `listEnd` as getListEndQ
 */
function getListGroupsQ(items, reads, filter, ids) {
	const visible = getVisibleItemsQ(getOpenItemsQ(items, reads), filter, ids);
	return [...getGroupsQ(visible), ...getDoneGroupsQ(getDoneRowsQ(reads, visible, { filter, ids }))];
}

// ponytail: a send older than the loaded relay pages shows the list's copies alone until Show more reads it; upgrade = the list read answers each send whole
/**
 * The open list with every relay on its way whole: the list leaves out a send's received, lapsed and redacted copies → the relay read brings them (layout §1).
 * A send the list holds no copy of is added while the relay read shows a copy on its way that is redacted, or that the loaded list would hold.
 * That one has ended or was redacted since the relay read, or was sent after the list read → its row stands without its words: a redacted text
 * leaves the page with this list read. The next good relay read tells the first two apart, the next good list read brings the words of the third.
 */
function getOpenItemsQ(items, { relays, listEnd }) {
	const ids = new Set(items.map((item) => item.id));
	const listedSends = new Set(items.map(getFoldKeyQ));
	const isMissing = (copy) => copy.relay.redaction === null && copy.queuePosition <= listEnd && !copy.isBeyondRead;
	const getAdded = ({ item, copies }) => {
		if (listedSends.has(getFoldKeyQ(item))) return copies;
		const onWay = copies.filter((copy) => getRelayOutcomeQ(copy) === null);
		if (onWay.some(isMissing)) return copies.map(getWordlessCopyQ);
		return onWay.some((copy) => copy.relay.redaction !== null) ? copies : [];
	};
	const added = getFoldedRowsQ(relays.items).flatMap(getAdded).filter((copy) => !ids.has(copy.id));
	return [...items, ...added];
}

// one per copy read → the item an open sheet holds is the same at every render (useSheetQ)
const wordlessCopiesQ = new WeakMap();

// a relay's copy with a null title and body: the page may no longer show them, and does not know yet what became of them
function getWordlessCopyQ(copy) {
	if (!wordlessCopiesQ.has(copy)) wordlessCopiesQ.set(copy, { ...copy, title: null, body: null });
	return wordlessCopiesQ.get(copy);
}

// the last queue position the loaded list, or one read of it, covers: none loaded → no position, a whole list → every one
function getListEndQ(data) {
	return data === null ? -Infinity : (data.nextCursor ?? Infinity);
}

/**
 * The Done part's rows, newest last act first (layout §1): ended decisions and reports, relay sends whose every copy has ended, refusals.
 * A send with a copy on its way, or one the open part draws, has no Done row and counts nowhere; a row below the floor waits undrawn.
 */
function getDoneRowsQ(reads, open, scope) {
	const openKeys = new Set(open.map(getFoldKeyQ));
	const isClosed = (row) => !openKeys.has(getFoldKeyQ(row.item));
	const items = getVisibleItemsQ(reads.done.items, scope.filter, scope.ids).map(getSingleRowQ).filter(isClosed);
	const sends = getFoldedRowsQ(getVisibleItemsQ(reads.relays.items, scope.filter, scope.ids)).filter((row) => isClosed(row) && row.copies.every((copy) => getRelayOutcomeQ(copy) !== null));
	const accounts = getSessionAccountsQ([...open, ...reads.done.items, ...reads.relays.items]);
	const refusals = (reads.relays.refusals ?? []).filter((refusal) => isRefusalShownQ(refusal, scope, accounts)).map(getRefusalRowQ);
	const floor = getDoneFloorQ(reads);
	return [...items, ...sends, ...refusals]
		.filter((row) => Date.parse(getDoneAtQ(row)) >= floor)
		.sort((left, right) => Date.parse(getDoneAtQ(right)) - Date.parse(getDoneAtQ(left)));
}

// each session's account by its id prefix, from the loaded items: a copy's session, a relay's sender
function getSessionAccountsQ(items) {
	const accounts = new Map();
	for (const item of items) {
		accounts.set(item.session.sessionIdPrefix, item.session.profileLabel);
		if (item.relay) accounts.set(item.relay.sender.sessionIdPrefix, item.relay.sender.profileLabel);
	}
	return accounts;
}

// a refusal holds id prefixes only: in the ticks by either end · under an account, once a loaded item places either end in it
function isRefusalShownQ(refusal, { filter, ids }, accounts) {
	const ends = [refusal.senderIdPrefix, ...refusal.recipientIdPrefixes];
	const isTicked = ids.length === 0 || ids.some((id) => ends.includes(id.slice(0, SESSION_PREFIX_LENGTH_Q)));
	return isTicked && (!filter.profile || ends.some((prefix) => accounts.get(prefix) === filter.profile));
}

function getRefusalRowQ(refusal) {
	return { id: getRefusalIdQ(refusal), refusal, item: null, copies: [] };
}

// a refusal has no item → its time and both ends name it
function getRefusalIdQ({ at, senderIdPrefix, recipientIdPrefixes }) {
	return `refusal:${at}:${senderIdPrefix}:${recipientIdPrefixes}`;
}

// no gap (layout §1): each read's frontier is its oldest loaded row, none once whole → a row older than the newer of them waits undrawn
// a cursor the page cannot read → no frontier, so the Done rows stay drawn rather than all vanish
function getDoneFloorQ(reads) {
	return Math.max(-Infinity, ...[getFrontierQ(reads.done), getFrontierQ(reads.relays)].filter(Number.isFinite));
}

// a history cursor names its oldest row's time in epoch microseconds → milliseconds, the precision every loaded time carries; whole → null
function getFrontierQ(thread) {
	return thread.nextCursor ? Math.floor(Number(thread.nextCursor.split(":")[0]) / 1000) : null;
}

// a Done row's last act: a refusal's time, a relay's send, a decision's or report's end
function getDoneAtQ(row) {
	if (row.refusal) return row.refusal.at;
	// an answered item closes at its answer → the owner's own act has a time apart
	return row.item.kind === "relay" ? row.item.askedAt : (row.item.ownerWithdrawnAt ?? row.item.closedAt);
}

/** The Done bands: a band per day of each row's last act, rows in the merge's order (newest first). */
function getDoneGroupsQ(rows, now = new Date()) {
	const done = rows.map((row) => ({ ...row, isDone: true }));
	return getDayGroupsQ(done, now, getDoneAtQ, getMonthDayQ).map((group) => ({ key: `done-${group.day}`, label: group.label, rows: group.entries, isDone: true }));
}

/** The row the hash's item opens on the sheet: a loaded row of the list as it stands that has a sheet; none, or an order's row → null. */
function getSelectedIdQ(groups, hashItemId) {
	return getSheetRowsQ(groups).find((row) => isAddressedQ(row, hashItemId))?.id ?? null;
}

// a send's row id is its lowest loaded copy, so it moves with what the reads hold → any of its copies names the row, and its send id always does
function isAddressedQ({ id, copies }, address) {
	return String(id) === address || copies.some((copy) => String(copy.id) === address || copy.sendId === address);
}

// every row but an order's opens on a sheet (spec §4.2), a refusal's included → the rows stepping and the position count
function getSheetRowsQ(groups) {
	return getRowsQ(groups).filter((row) => getRowKindQ(row) !== "Order");
}

// the bands' rows in list order
function getRowsQ(groups) {
	return groups.flatMap((group) => group.rows);
}

function getRowQ(groups, id) {
	return getRowsQ(groups).find((row) => row.id === id);
}

/**
 * What the middle pane shows, `{ kind, id, item?, copies? }`: `item` the opened row's sheet · `left` the held item the read no longer lists
 * (an open item no longer open, a relay whose row left), with the copies it last had · `none` → the list
 * (spec §4.3: nothing is opened for the owner; a session ticked out of scope takes its item's sheet with it).
 * @param held - `{ item, copies }` last shown on the sheet (getHeldRowQ), null when none
 * @param ids - the ticks; none → every session in scope
 */
function getSheetStateQ(groups, hashItemId, held, ids = []) {
	if (!hashItemId) return { kind: "none", id: null };
	const id = getSelectedIdQ(groups, hashItemId);
	const row = id === null ? undefined : getRowQ(groups, id);
	if (held !== null && isAddressedQ(held, hashItemId) && isHeldGoneQ(held.item, row)) {
		const isInScope = ids.length === 0 || held.copies.some((copy) => isTickedQ(copy, ids));
		return isInScope ? { kind: "left", id: held.item.id, ...getLeftItemQ(held) } : { kind: "none", id: null };
	}
	return row === undefined ? { kind: "none", id: null } : { kind: "item", id, item: row.item };
}

// a relay is never open → gone once its row is; any other held item once it is no longer open
function isHeldGoneQ(item, row) {
	return item.kind === "relay" ? row === undefined : row?.item.status !== "open";
}

// a relay last seen on its way may have been redacted since → the list read that no longer has it takes its words off the sheet too (getOpenItemsQ)
function getLeftItemQ({ item, copies }) {
	const isWordless = item.kind === "relay" && copies.some((copy) => getRelayOutcomeQ(copy) === null);
	return isWordless ? { item: getWordlessCopyQ(item), copies: copies.map(getWordlessCopyQ) } : { item, copies };
}

// what the sheet keeps once the read drops it: an open item, or a relay with the copies its row last had (spec §9.9 Part 3); a refusal keeps nothing
function getHeldRowQ(sheet, groups) {
	if (sheet.kind !== "item" || sheet.item === null || (sheet.item.status !== "open" && sheet.item.kind !== "relay")) return null;
	return { item: sheet.item, copies: getRowQ(groups, sheet.id)?.copies ?? [sheet.item] };
}

/**
 * The sheet's place among the rows that open on one: `index` -1 while its item is gone from the list.
 * @param lastIndex - the index the item last had → a gone item steps to the rows that stood beside it
 */
function getStepsQ(groups, id, lastIndex) {
	const rows = getSheetRowsQ(groups);
	const index = rows.findIndex((row) => row.id === id);
	const at = index >= 0 ? index : lastIndex;
	const prev = at > 0 ? rows[at - 1] : undefined;
	const next = at >= 0 ? rows[index >= 0 ? at + 1 : at] : undefined;
	return { index, count: rows.length, prevId: prev?.id ?? null, nextId: next?.id ?? null };
}

/**
 * The list's scope: the Account filter and the ticks (spec §9.1); nothing ticked → every session's items.
 * A relay is one send: either end in scope keeps every copy, so its row names every recipient (spec §9.9 Part 1).
 */
function getVisibleItemsQ(items, filter, ids = []) {
	const isShown = (item) => (!filter.profile || isInAccountQ(item, filter.profile)) && (ids.length === 0 || isTickedQ(item, ids));
	const relaySends = new Set(items.filter((item) => item.kind === "relay" && isShown(item)).map(getFoldKeyQ));
	return items.filter((item) => isShown(item) || (item.kind === "relay" && relaySends.has(getFoldKeyQ(item))));
}

function isInAccountQ(item, profile) {
	return item.session.profileLabel === profile || item.relay?.sender.profileLabel === profile;
}

// a relay's sender by its id prefix: the views carry no sender id, and every tick is a full id of the sessions read
function isTickedQ(item, ids) {
	if (ids.includes(item.session.id)) return true;
	return item.kind === "relay" && ids.some((id) => id.slice(0, SESSION_PREFIX_LENGTH_Q) === item.relay.sender.sessionIdPrefix);
}

/**
 * @param onReadQueueCount - the shell's count read (app.jsx) → the nav badge follows the page's own tick
 * @param onOpenMenu - opens the shell's nav in a drawer: the phone layout draws no sidebar
 */
function ScreenQueue({ onRetryHarness, onReadQueueCount, onOpenMenu }) {
	const queue = useQueueStateQ({ onRetryHarness, onReadQueueCount });
	return (
		<div className="queue-screen">
			<TypeScaleStyle />
			<QueueHeaderQ queue={queue} onOpenMenu={onOpenMenu} />
			{queue.push && <PushNotesQ push={queue.push} />}
			<WaitingLine line={queue.line} getAge={getRowAgeQ} />
			<QueueDeskQ queue={queue} />
		</div>
	);
}

/** DOM order Sessions → the middle pane → Orders: above 640 three fixed-role columns, none put away for another (spec §3.1); at ≤ 640 the one view `queue.view` names (base.css). */
function QueueDeskQ({ queue }) {
	usePageDropGuardQ();
	const onKeyDown = (event) => {
		const action = getDeskKeyQ(event);
		if (action === null) return;
		event.preventDefault();
		putDeskKeyQ(action, { queue, target: event.target, root: window.document });
	};
	return (
		<div className="queue-desk" data-view={queue.view} onKeyDown={onKeyDown}>
			<SessionsRegionQ queue={queue} />
			<MiddlePaneQ queue={queue} />
			<OrdersViewQ queue={queue} />
		</div>
	);
}

/**
 * The desk's key (spec §11) as `{ name }`, null when the key is not the desk's: Esc, Enter on a row and Cmd / Ctrl + Enter alone —
 * no single letter or digit is a key, the arrows belong to the list (QueueListboxQ). An open dialog (the viewer, the drawer) takes every key first.
 */
function getDeskKeyQ(event) {
	const { key, target } = event;
	if (event.defaultPrevented || target?.closest?.('[role="dialog"]')) return null;
	const isInOrders = Boolean(target?.closest?.(".queue-orders"));
	if (key === "Escape") return getEscKeyQ(target, isInOrders);
	if (key === "Enter" && (event.metaKey || event.ctrlKey)) return target?.closest?.(".queue-sheet, .queue-orders") ? { name: "send" } : null;
	if (key !== "Enter" || event.metaKey || event.ctrlKey || event.altKey) return null;
	return target?.closest?.('[role="option"]') ? { name: "enter" } : null;
}

/**
 * The list, or the opened row's sheet in its place (spec §4.3): the list stays mounted under `hidden`, so its rows and state survive.
 * The status line's words reach a screen reader through this region while the list is put away.
 */
function MiddlePaneQ({ queue }) {
	const isSheetOpen = queue.sheet.kind !== "none";
	const { text } = getStatusLineQ(queue.status);
	return (
		<>
			<div className="queue-list-slot" hidden={isSheetOpen || undefined}>
				<QueueListQ queue={queue} />
			</div>
			<QueueSheetQ queue={queue} />
			<span role="status" className="sr-only">{isSheetOpen ? text : ""}</span>
		</>
	);
}

// in Orders Esc gives the focus back to the middle pane; in the sheet it leaves the sheet for the selected row
function getEscKeyQ(target, isInOrders) {
	if (isInOrders) return { name: "leave" };
	return target?.closest?.(".queue-sheet") ? { name: "back" } : null;
}

/**
 * Carries out a desk key's action (getDeskKeyQ).
 * @param target - the focused element the key was pressed on
 * @param root - the document the sheet's controls are looked up in
 */
function putDeskKeyQ(action, { queue, target, root }) {
	DESK_KEY_ACTS_Q[action.name]?.({ queue, target, root });
}

// each act presses or focuses what the owner would, so a busy or refusing control answers the key as it answers a press
const DESK_KEY_ACTS_Q = {
	leave: putLeftOrdersQ,
	back: ({ queue }) => queue.back(),
	enter: putSheetEntryQ,
	send: putSendKeyQ,
};

// Cmd / Ctrl + Enter: the pane's send button, inked or not, so a send with something missing says what as a press does · else its ink button
function putSendKeyQ({ target }) {
	target?.closest?.(".queue-sheet, .queue-orders")?.querySelector('.queue-composer [data-key="send"], .queue-composer .btn.primary')?.click();
}

// the list row holding the element, null off the list
function getRowIdQ(target) {
	const id = target?.closest?.('[role="option"]')?.id;
	if (!id?.startsWith(ROW_ID_PREFIX_Q)) return null;
	const rowId = id.slice(ROW_ID_PREFIX_Q.length);
	return /^\d+$/.test(rowId) ? Number(rowId) : rowId;
}

// Enter on a row: its sheet in the list's place · an order's row → its entry in Orders, the list staying
function putSheetEntryQ({ queue, target }) {
	const row = getRowQ(queue.groups, getRowIdQ(target));
	if (!row) return;
	if (getRowKindQ(row) === "Order") return queue.openOrderRow(row);
	queue.selectRow(row.id);
}

// a relay whose row left the list: its sheet keeps the copies it last had, with no place to step from
function isRelayLeftQ(sheet) {
	return sheet.kind === "left" && sheet.item.kind === "relay";
}

function putLeftOrdersQ({ queue, root }) {
	getPaneFocusQ(root, queue.selectedId)?.focus();
}

// the open sheet's body (mounted only while a sheet is open), else the list's current row, else its tab stop
function getPaneFocusQ(root, currentId) {
	return root?.querySelector(PANE_Q.SHEET_BODY) ?? root?.getElementById(`${ROW_ID_PREFIX_Q}${currentId}`) ?? root?.querySelector(PANE_Q.TAB_STOP);
}

// one status line and no read button: the page checks at each change (STREAM_Q), on its own cadence (POLL_Q) and after each owner act (spec §3.1) · a failed session read shows in its own region
// the menu button shows on the phone layout alone (base.css → .queue-menu)
function QueueHeaderQ({ queue, onOpenMenu }) {
	const menu = (
		<button type="button" className="btn ghost icon queue-menu" aria-label="Open the menu" title="Open the menu" onClick={onOpenMenu}>
			<Icon name="menu" size={16} />
		</button>
	);
	const freshness = <QueueFreshnessQ list={queue.list} failedChecks={queue.failedChecks} isStreamOpen={queue.isStreamOpen} />;
	return <PageHeader title={QUEUE_TITLE_Q} back={menu} actions={queue.push && <PushSwitchQ push={queue.push} />} freshness={freshness} />;
}

// the head's part of the notification switch: how they stand, and the one button that turns them on or off
function PushSwitchQ({ push }) {
	const { kind, publicKey } = push;
	return (
		<div className="queue-push-switch">
			<div role="status" tabIndex={-1}><PushStateQ push={push} /></div>
			{isPushOffQ(kind) && <PushButtonQ push={push} act="ask" isExpanded={publicKey !== null} onPress={publicKey === null ? push.ask : push.cancel} />}
			{isPushOnQ(kind) && <PushButtonQ push={push} act="turnOff" />}
		</div>
	);
}

function PushStateQ({ push }) {
	const { kind, side } = push;
	if (kind === "elsewhere") return <PushAddressQ />;
	if (isPushSentQ(kind) && side.isUnseenFolded) {
		const controls = push.isUnseenOpen ? PUSH_Q.UNSEEN_ID : undefined;
		return <DisclosureButton isOpen={push.isUnseenOpen} onToggle={push.toggleUnseen} label={PUSH_Q.STATE.on.text} controls={controls} className="fs-meta" />;
	}
	return (
		<>
			<PushTextQ {...PUSH_Q.STATE[isPushOnQ(kind) ? "on" : kind] ?? side.STATE[kind]} />
			{kind === "paused" && <PushTextQ {...side.STATE.paused} />}
		</>
	);
}

function PushAddressQ() {
	const { port } = window.location;
	const origin = `http://${PUSH_SIDE_Q.computer.HOST}${port ? `:${port}` : ""}`;
	return <p className="fs-meta">To turn on notifications, open this page at <a className="prose-link" href={`${origin}/#queue`}>{origin}</a>.</p>;
}

// no text → nothing drawn: off is said by its button alone
function PushTextQ({ tone, text = null, role }) {
	if (text === null) return null;
	if (tone === undefined) return <p className="fs-meta">{text}</p>;
	return <ToneLineQ tone={tone} role={role} isTextToned={tone === "crit"}>{text}</ToneLineQ>;
}

// not to be pressed now → still focusable, so the focus keeps its place
function PushButtonQ({ push, act, rank = "ghost", isExpanded, onPress = push[act] }) {
	const isResting = push.isBusy || (act === "sendAgain" && push.isTestResting);
	return (
		<button type="button" className={`btn ${rank} sm`} aria-disabled={isResting || undefined} aria-expanded={isExpanded} onClick={isResting ? undefined : onPress}>
			{PUSH_Q.LABEL[act]}
		</button>
	);
}

// under the head: the question before turning on, then one line per thing to know, each with its button
function PushNotesQ({ push }) {
	const isAsking = push.publicKey !== null && isPushOffQ(push.kind);
	const notes = getPushNotesQ(push);
	if (!isAsking && notes.length === 0) return null;
	return (
		<div className="queue-push">
			{isAsking && <PushQuestionQ push={push} />}
			{notes.map(({ key, id, act, ...text }) => (
				<div key={key} id={id} className="queue-push-line"><PushTextQ {...text} />{act && <PushButtonQ push={push} act={act} />}</div>
			))}
		</div>
	);
}

function PushQuestionQ({ push }) {
	return (
		<div role="group" aria-label={PUSH_Q.LABEL.ask} className="queue-push-question">
			{push.side.QUESTION.map((text) => <p key={text} className="fs-meta">{text}</p>)}
			<div className="queue-push-line"><PushButtonQ push={push} act="turnOn" rank="primary" /><PushButtonQ push={push} act="cancel" /></div>
		</div>
	);
}

/**
 * The lines under the head, in order: a refused act, a notification not sent, what the press on turning on ends elsewhere, how many browsers get them,
 * and — while on, unless folded — what to do when none appears.
 * @param isKeyAbsent - the next press makes a key, which deletes every stored subscription
 */
function getPushNotesQ({ kind, side, refusal, isTest, count, isKeyAbsent, isUnseenOpen }) {
	const refused = getPushRefusalQ({ kind, refusal, isTest });
	return [
		refused && { key: "refused", role: "alert", ...refused },
		kind === "retrying" && PUSH_Q.RETRYING,
		isPushOffQ(kind) && isKeyAbsent && PUSH_Q.NEW_KEY,
		getPushCountNoteQ(count, refused?.act === "turnOffAll"),
		isPushSentQ(kind) && isUnseenOpen && { key: "unseen", id: PUSH_Q.UNSEEN_ID, text: side.UNSEEN, act: "sendAgain" },
	].filter(Boolean);
}

/**
 * How many browsers get notifications, from two on; registered devices among them are named, since the one button ends theirs too.
 * @param count - `{ all, device }`, null on a registered device's page, which is told of itself alone
 * @param hasButton - the line above has that button already → the devices' line stands without a second one, any other not at all
 */
function getPushCountNoteQ(count, hasButton) {
	if (count === null || count.all < 2 || (count.device === 0 && hasButton)) return null;
	const devices = count.device === 1 ? "one of them on a registered device" : `${count.device} of them on registered devices`;
	const text = `Notifications are on in ${count.all} browsers${count.device === 0 ? "" : `, ${devices}`}.`;
	return { key: "several", text, act: hasButton ? undefined : "turnOffAll" };
}

/**
 * The line of the last act's refusal; none when the state's own words already explain it (blocked, key file, browser).
 * @param isTest - while they are on, a failed test alone has a line; a failed turning on may read as on later, once the monitor sends again by itself
 */
function getPushRefusalQ({ kind, refusal, isTest }) {
	if (refusal === "stillOn") return PUSH_Q.REFUSAL.stillOn;
	if (isPushOffQ(kind) || kind === "withheld") return PUSH_Q.REFUSAL[refusal];
	return isPushOnQ(kind) && isTest && refusal !== null ? PUSH_Q.REFUSAL.notSent : undefined;
}

const isPushSentQ = (kind) => kind === "on" || kind === "retrying";
const isPushOnQ = (kind) => isPushSentQ(kind) || kind === "paused";
const isPushOffQ = (kind) => kind === "off" || kind === "stopped";

/**
 * The page's own notification switch: its state and the owner's acts on it; null until the monitor has answered once.
 * Nothing here is told whether a notification was seen, so nothing says so.
 * @param readAt - the list's last good read → the state is read with it, so a page left open shows a stop
 */
function usePushQ(readAt) {
	const site = getPushSiteQ(window);
	const side = PUSH_SIDE_Q[isRemotePage(window.location) ? "device" : "computer"];
	const [state, setState] = useStateQ(null);
	const [act, setAct] = useStateQ(PUSH_Q.ACT_REST);
	const [isUnseenOpen, setUnseenOpen] = useStateQ(!side.isUnseenFolded);
	const { isTestResting, startRest } = useTestRestQ();
	const markPressed = usePushFocusQ(act.isBusy);
	// an act overtakes a read in flight, whose answer is then dropped
	const turn = useRefQ(0);
	useEffectQ(() => {
		if (site !== "here" || readAt === null || act.isBusy) return;
		const own = ++turn.current;
		getPushStateQ(side).then((next) => { if (next !== null && own === turn.current) setState(next); });
	}, [readAt]);
	// a refusal may tell of a state changed since → read again before the page says anything of it
	const run = async (work) => {
		turn.current += 1;
		markPressed();
		setAct({ ...PUSH_Q.ACT_REST, publicKey: act.publicKey, isBusy: true });
		const outcome = await work();
		const next = await getPushStateQ(side);
		if (next !== null) setState(next);
		setAct({ ...PUSH_Q.ACT_REST, ...outcome });
	};
	if (site === "here" && state === null) return null;
	const kind = state === null ? site : getPushKindQ(state, act.refusal);
	return {
		...act, side, isTestResting, kind, count: state?.server.count ?? null, isKeyAbsent: state?.server.key.state === "absent",
		isUnseenOpen, toggleUnseen: () => setUnseenOpen((isOpen) => !isOpen),
		ask: () => run(() => askPushQ(side)),
		cancel: () => { markPressed(); setAct(PUSH_Q.ACT_REST); },
		turnOn: () => { setUnseenOpen(!side.isUnseenFolded); return run(() => turnOnPushQ(side, state.server, act.publicKey)); },
		turnOff: () => run(() => turnOffPushQ(side, side.getOffBody(state.browser.subscription))),
		turnOffAll: () => run(() => turnOffPushQ(side, { all: true })),
		sendAgain: () => { startRest(); return run(async () => ({ ...(await putPushQ(side, state.browser.subscription, true)), isTest: true })); },
	};
}

/** The test's button rests after each press, a failed one included. */
function useTestRestQ() {
	const [isTestResting, setResting] = useStateQ(false);
	useEffectQ(() => {
		if (!isTestResting) return;
		const timer = setTimeout(() => setResting(false), PUSH_Q.REST_MS);
		return () => clearTimeout(timer);
	}, [isTestResting]);
	return { isTestResting, startRest: () => setResting(true) };
}

/**
 * A pressed button that left the page hands its focus to the switch: to its own button, never the fold in its words, and to those words when it has
 * none. Without a press nothing moves the focus.
 * @returns markPressed()
 */
function usePushFocusQ(isBusy) {
	const isPressed = useRefQ(false);
	useEffectQ(() => {
		if (!isPressed.current || isBusy) return;
		isPressed.current = false;
		if (document.activeElement !== document.body) return;
		const target = document.querySelector(".queue-push-switch > button") ?? document.querySelector(".queue-push-switch > [role=status]");
		target?.focus({ preventScroll: true });
	});
	return () => { isPressed.current = true; };
}

/**
 * Whether the switch has its place on this page: `here` · `elsewhere` another address of this computer · `unserved` a registered device that is no
 * Android phone · `unsupported` a browser without push, on a phone any browser but Chrome.
 */
function getPushSiteQ({ location, navigator, Notification, PushManager }) {
	const isRemote = isRemotePage(location);
	if (!isRemote && location.hostname !== PUSH_SIDE_Q.computer.HOST) return "elsewhere";
	if (isRemote && !/\bAndroid\b/.test(navigator.userAgent)) return "unserved";
	const canPush = navigator.serviceWorker && Notification && PushManager;
	return canPush && (!isRemote || isChromeQ(navigator)) ? "here" : "unsupported";
}

/**
 * By the brand: every Android browser of the same engine carries Chrome's name in its user agent.
 * What a browser says of itself chooses the words alone → the monitor takes or refuses its push host.
 */
function isChromeQ({ userAgentData }) {
	return userAgentData?.brands.some(({ brand }) => brand === "Google Chrome") === true;
}

/**
 * How the notifications stand, from what the monitor and this browser each hold. While the monitor sends a registered device nothing: `paused` its
 * notifications are kept until then · `withheld` it has none, and turning on would be refused.
 * @param refusal - the last act's; `unsupported` = the browser's push host was refused
 */
function getPushKindQ({ server, browser, permission }, refusal) {
	if (server.key.state === "refused") return "keyRefused";
	if (refusal === "unsupported") return "unsupported";
	if (permission === "denied") return "blocked";
	const own = getOwnPushQ(server, browser.digest);
	const isLive = server.key.state === "ready" && own !== undefined && own.trouble !== "stopped";
	if (server.isPaused) return isLive ? "paused" : "withheld";
	if (isLive) return own.trouble ?? "on";
	// the worker is there from turning on to turning off → one without a working row is a stop, not an off
	return own !== undefined || browser.registration !== null ? "stopped" : "off";
}

function getOwnPushQ(server, digest) {
	return server.browsers.find((one) => one.digest === digest);
}

// the monitor's part and the browser's at one moment; no answer from the monitor → null
async function getPushStateQ(side) {
	const answer = await side.send("");
	const server = isOkAnswerQ(answer) ? side.getServer(answer.data) : null;
	if (server === null) return null;
	return { server, browser: await getBrowserPushQ(), permission: window.Notification.permission };
}

// a browser that does not let its workers be read holds nothing
async function getBrowserPushQ() {
	try {
		const registration = (await window.navigator.serviceWorker.getRegistration(PUSH_Q.WORKER)) ?? null;
		const subscription = (await registration?.pushManager.getSubscription()) ?? null;
		return { registration, subscription, digest: subscription && await getAddressDigestQ(subscription.endpoint) };
	} catch {
		return { registration: null, subscription: null, digest: null };
	}
}

// SHA-256 as lower-case hex: the monitor's name for an address it never sends back (push-subscriptions.ts → getAddressDigest)
async function getAddressDigestQ(address) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// the key is made and read at this press → the next one can put the browser's question at once
async function askPushQ(side) {
	const publicKey = await side.createKey();
	return publicKey === undefined ? { refusal: "failed" } : { publicKey };
}

// a key that is there already is read, never asked for again → the press takes nothing from the few switches a minute a device has
async function createDevicePushKeyQ() {
	const { send, getServer } = PUSH_SIDE_Q.device;
	const server = getServer((await send("")).data);
	if (server === null || server.isPaused) return undefined;
	if (server.key.state !== "absent") return server.key.publicKey;
	return (await send("/subscribe", { makeKey: true })).data?.publicKey;
}

/** Turning on in this browser: nothing is awaited before the browser's question, so it follows the press. A failure leaves no worker behind. */
async function turnOnPushQ(side, server, publicKey) {
	const permission = await window.Notification.requestPermission();
	if (permission !== "granted") return { refusal: "failed" };
	try {
		const registration = await window.navigator.serviceWorker.register(PUSH_Q.WORKER);
		await waitForWorkerQ(registration);
		const isKnown = await deleteDeadPushQ(side, server, publicKey);
		return await putPushQ(side, await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }), isKnown);
	} catch {
		await deleteBrowserPushQ();
		return { refusal: "failed" };
	}
}

// a browser subscribes through an active worker alone
function waitForWorkerQ(registration) {
	if (registration.active) return Promise.resolve();
	const worker = registration.installing ?? registration.waiting;
	return new Promise((resolve, reject) => {
		worker.addEventListener("statechange", () => {
			if (worker.state === "activated") resolve();
			if (worker.state === "redundant") reject(new Error("the worker was dropped"));
		});
	});
}

/**
 * Drops, on both sides, a subscription the browser holds that the monitor does not know or that belongs to another key: subscribing again would hand
 * the same dead one back.
 * @returns whether the one the browser holds goes on
 */
async function deleteDeadPushQ(side, server, publicKey) {
	const { subscription, digest } = await getBrowserPushQ();
	if (subscription === null) return false;
	const isKnown = getOwnPushQ(server, digest) !== undefined;
	if (isKnown && isSubscribedToQ(subscription, publicKey)) return true;
	if (isKnown) await side.send("/unsubscribe", side.getOffBody(subscription));
	await subscription.unsubscribe();
	return false;
}

// the browser gives its key as bytes, the monitor as base64url
function isSubscribedToQ({ options }, publicKey) {
	const text = window.btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey)));
	return text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "") === publicKey;
}

/**
 * Hands the subscription to the monitor, which then sends the test.
 * @param isKnown - the monitor holds its row already → a refusal that is not the address's own leaves it on
 */
async function putPushQ(side, subscription, isKnown) {
	const { p256dh, auth } = subscription.toJSON().keys;
	const answer = await side.send("/subscribe", { address: subscription.endpoint, keys: { p256dh, auth } });
	if (isOkAnswerQ(answer)) return {};
	const error = answer.data?.error;
	if (!isKnown || PUSH_Q.ADDRESS_REFUSALS.has(error)) await deleteBrowserPushQ();
	if (error === "list_full") return { refusal: "full" };
	return { refusal: error === "host_refused" ? "unsupported" : "failed" };
}

// a row that is gone already is off
async function turnOffPushQ(side, body) {
	const answer = await side.send("/unsubscribe", body);
	if (!isOkAnswerQ(answer) && answer.data?.error !== "not_subscribed") return { refusal: "stillOn" };
	await deleteBrowserPushQ();
	return {};
}

// removing the worker ends its subscription too → a first step that fails is made good by the second
async function deleteBrowserPushQ() {
	const { registration, subscription } = await getBrowserPushQ();
	await subscription?.unsubscribe().catch(() => false);
	await registration?.unregister().catch(() => false);
}

/**
 * How the page stays current: by its change stream, else on its own cadence · a failed read with rows on screen → since when they stand and
 * when the next check runs (spec §4.4); nothing loaded → the list card says it. One status region in every form, so each turn is said once.
 * @param failedChecks - the page's checks failed in a row → the interval the line names
 * @param isStreamOpen - the page hears of changes → the title still names the cadence, which goes on for what no change is sent for
 */
function QueueFreshnessQ({ list, failedChecks = 0, isStreamOpen = false }) {
	const readTitle = list.readAt ? `Last read ${formatKstFull(list.readAt)}` : undefined;
	const cadence = `every ${POLL_Q.MS / 1000}s`;
	if (list.data === null || list.error === null) {
		const title = readTitle && isStreamOpen ? `${readTitle} · also checks ${cadence}` : readTitle;
		return <span className="fs-meta text-dim queue-cadence" role="status" title={title}>{isStreamOpen ? "Shows changes at once" : `Checks ${cadence}`}</span>;
	}
	return (
		<span className="fs-meta" role="status" title={readTitle}>
			<span aria-hidden="true" className="text-warn">{`${TONE_GLYPH.warn} `}</span>
			{`Not updated · last read ${formatKstTime(list.readAt)} · trying again every ${getPollDelayQ(failedChecks) / 1000}s`}
		</span>
	);
}

/** Page state: the loaded list, its bands and selection, per-item drafts kept across re-reads, and the owner actions. */
function useQueueStateQ({ onRetryHarness, onReadQueueCount }) {
	const [loaded, setList] = useStateQ(EMPTY_LIST_Q);
	const landed = useLandedItemQ(loaded);
	const list = getListWithLandedQ(loaded, landed);
	const [drafts, setDrafts] = useStoredStateQ(DRAFT_STORE_Q.ITEMS, {}, getKeptDraftsQ);
	const [filter, setFilter] = useFilterQ();
	const [status, setStatus] = useStateQ("");
	const sessions = useSessionsStateQ(filter.profile, setStatus);
	const done = useThreadQ({ selectedIds: sessions.selectedIds, kind: "item", profile: filter.profile });
	const relays = useThreadQ({ selectedIds: sessions.selectedIds, kind: "relay" });
	const groups = getListGroupsQ(list.data?.items ?? [], { done: done.thread, relays: relays.thread, listEnd: getListEndQ(list.data) }, filter, sessions.selectedIds);
	const { openId, sheet, steps, currentId, setCurrentId, openItem, closeSheet } = useSheetQ(groups, sessions.selectedIds);
	const readList = useListReadQ(loaded, setList, landed?.id);
	// sessions.read changes with the Account filter → a filter change re-reads the page; an owner act's read runs after any read in flight
	const reload = useCallbackQ(() => {
		readList();
		sessions.read();
		onReadQueueCount?.();
	}, [readList, sessions.read, onReadQueueCount]);
	const more = useMoreQ(loaded, setList);
	useEffectQ(() => { reload(); }, [reload]);
	// an act that ends an item → the done part reads with the list, so the item moves to Done Today at that read (spec §4.6)
	const reloadWithDone = useCallbackQ(() => { reload(); done.reread(); }, [reload, done.reread]);
	// a redaction → both list parts read again, each landing as it answers; the open list's settles before the sheet takes the focus back (layout §2)
	const rereadLists = useCallbackQ(() => {
		done.reread();
		relays.reread();
		return readList();
	}, [readList, done.reread, relays.reread]);
	const actions = useQueueActionsQ({ groups, setList, setDrafts, setStatus, openItem, closeSheet, reload: reloadWithDone, onRetryHarness });
	const orders = useOrdersQ({ selectedIds: sessions.selectedIds, sendAction: actions.send, setStatus, reload });
	const line = useWaitingLine({ send: sendOwnerRequestQ, getActionError: getActionErrorQ });
	const ticks = usePageTickQ({ readList, sessions, orders, done, relays, line, setStatus, onReadQueueCount });
	const setDraft = useCallbackQ((id, patch) => setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } })), []);
	const setImages = useCallbackQ((id, update) => setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], images: update(prev[id]?.images ?? []) } })), []);
	// opening a row, focusing it or its row showing in the list is the owner seeing it → the arrival ends (spec §4.4)
	const setSeen = useCallbackQ((id) => setList((prev) => (prev.newIds.includes(id) ? { ...prev, newIds: prev.newIds.filter((other) => other !== id) } : prev)), []);
	const selectRow = useCallbackQ((id) => { openItem(id); setSeen(id); }, [openItem, setSeen]);
	const [view, setView] = useDeskViewQ();
	// an order is never the landed item → the loaded rows alone, whose object stays the same between reads
	const openOrderRow = useOrderRowQ({ list: loaded, setCurrentId, sessions, orders, setView });
	const push = usePushQ(loaded.readAt);
	const isDoneLanded = useDoneLandedQ({ openId, sheet, groups, doneItems: done.thread.items });
	const isLandedClosed = isDoneLanded || (landed !== null && landed.status !== "open" && openId === String(landed.id) && sheet.kind === "none" && isThreadSettledQ(done.thread));
	return {
		push, isLandedClosed, list, done, relays, sessions, orders, line, drafts, setDraft, setImages, filter, setFilter, reload, rereadLists, ...more, groups, sheet, steps,
		selectedId: currentId, selectRow, setSeen, back: closeSheet, openOrderRow, view, setView, status, ...actions, ...ticks,
	};
}

/**
 * State seeded from the tab's session store and written back on each change, so a reload loses no draft (spec §4.3, §4.5).
 * @param getKept - the part of the state a reload can resume
 */
function useStoredStateQ(key, fallback, getKept) {
	const [value, setValue] = useStateQ(() => ({ ...fallback, ...getStoredQ(getWebStoreQ(), key, {}) }));
	useEffectQ(() => { setStoredQ(getWebStoreQ(), key, getKept(value)); }, [key, value, getKept]);
	return [value, setValue];
}

// every item's kept draft; an empty one leaves the store
function getKeptDraftsQ(drafts) {
	const kept = Object.entries(drafts).map(([id, draft]) => [id, getKeptDraftQ(draft)]);
	return Object.fromEntries(kept.filter(([, draft]) => draft.code !== undefined || draft.text || draft.images.length > 0));
}

// the picked option, the text, the images the server holds · an upload in flight or failed lives only in this page's memory
function getKeptDraftQ(draft) {
	const images = (draft?.images ?? []).filter((shot) => shot.status === "stored").map(({ file, ...shot }) => shot);
	return { ...(draft?.code === undefined ? {} : { code: draft.code }), ...(draft?.text ? { text: draft.text } : {}), images };
}

// a blocked store throws on the property read itself
function getWebStoreQ(name = "sessionStorage") {
	try {
		return window[name];
	} catch {
		return undefined;
	}
}

// absent, blocked or unreadable → the fallback: a draft is a convenience, never a reason for the page to fail
function getStoredQ(storage, key, fallback) {
	try {
		const raw = storage.getItem(key);
		return raw === null ? fallback : JSON.parse(raw);
	} catch {
		return fallback;
	}
}

function setStoredQ(storage, key, value) {
	try {
		storage.setItem(key, JSON.stringify(value));
	} catch {
		// a full or blocked store → the draft stays in page state only, until the tab closes
	}
}

/**
 * One list read at a time (getQueuedReadQ), merged into the list as it stands when the answer lands.
 * @param list - the loaded rows alone, without the landed one (useLandedItemQ)
 * @returns the read; `isReturn` → it waits for none asked before it, which may never answer, and those land as long as none asked later has
 */
function useListReadQ(list, setList, landedId) {
	const latest = useRefQ(null);
	latest.current = { list, landedId };
	const latestFlight = useRefQ({ current: null });
	const [startRead] = useStateQ(createReadOrder);
	return useCallbackQ((isReturn = false) => {
		if (isReturn) latestFlight.current = { current: null };
		return getQueuedReadQ(latestFlight.current, () => getListQ({ setList, getList: () => latest.current.list, getLandedId: () => latest.current.landedId, read: startRead() }));
	}, [setList, startRead]);
}

/** The page's own tick (getPageReadQ) at each change and on its cadence · what the header line words: the checks failed in a row, the stream open or not. */
function usePageTickQ({ readList, sessions, orders, done, relays, line, setStatus, onReadQueueCount }) {
	const [failedChecks, setFailedChecks] = useStateQ(0);
	const tick = useCallbackQ(
		(isReturn) => getPageReadQ({ readList, sessions, orders, done, relays, line, setStatus, onReadQueueCount, isReturn }),
		[readList, sessions, orders, done, relays, line, setStatus, onReadQueueCount],
	);
	const isStreamOpen = useAutoReadQ(tick, setFailedChecks);
	return { failedChecks, isStreamOpen };
}

/**
 * One tick (spec §4.4): the items, the sessions, the nav count, the thread (always on screen), both Done reads' loaded pages and the resume
 * record, whose foot button has no other read to keep it current. Each lands as it answers → a slow one holds the open list back by nothing.
 * An arrival is said on the open list's status line.
 * The machine's waiting line reads beside them, not awaited: a listing can take 10 s, and its failure is no failed check of the page.
 * @param isReturn - the owner came back to the page → its list read waits for no earlier one (useListReadQ); the waiting line joins a read
 * under way and is read at once only after that one has ended
 * @returns true when the list read landed
 */
async function getPageReadQ({ readList, sessions, orders, done, relays, line, setStatus, onReadQueueCount, isReturn = false }) {
	line.read();
	const [read] = await Promise.all([readList(isReturn), sessions.read(), onReadQueueCount?.(), orders.reread(), done.reread(), relays.reread()]);
	setReadStatusQ(read, setStatus);
	return read.isGood;
}

// a turn to Not received outranks an arrival: it asks for an act, and the arrival stays tracked for the off-view note and the way back
function setReadStatusQ(read, setStatus) {
	if (read.turned.length > 0) setStatus({ text: getNotReceivedNoteQ(read.turned), orderId: read.turned[0].id });
	else if (read.arrived.length > 0) setStatus(getArrivalNoteQ(read.arrived));
}

// `⚠ meadow has not received an order` · several sessions named together
function getNotReceivedNoteQ(turned) {
	const names = [...new Set(turned.map((item) => item.session.name))];
	const what = getKindWordQ(turned[0]) === "Answer" ? "an answer" : "an order";
	return `${TONE_GLYPH.warn} ${getNameListQ(names)} ${names.length === 1 ? "has" : "have"} not received ${what}`;
}

/**
 * Re-runs `tick` at each change, on the page's cadence and at each return to the page while the page is mounted. A hidden tab holds no stream and
 * keeps its timer at the browser's own throttle; a page come back to asks for its stream and ticks at once, however short the absence.
 * @param tick - resolves true when the list read landed; its argument is true for a return's tick
 * @returns true while the page hears of changes
 */
function useAutoReadQ(tick, onSettle) {
	const [isStreamOpen, setStreamOpen] = useStateQ(false);
	const latestTick = useRefQ(tick);
	latestTick.current = tick;
	useEffectQ(() => startAutoReadQ({ tick: (isReturn) => latestTick.current(isReturn), onSettle, onOpen: setStreamOpen }), []);
	return isStreamOpen;
}

// the clock and the stream of one mounted page, joined: a change calls the clock, a good read lets the stream ask again · @returns the call that stops both
function startAutoReadQ({ tick, onSettle, onOpen }) {
	const clock = createReadClockQ(tick, (fails) => {
		onSettle(fails);
		if (fails === 0) stream.putRead();
	});
	const stream = createChangeStreamQ({ onChange: clock.putChange, onOpen });
	const putShown = () => {
		const isShown = document.visibilityState === "visible";
		if (isShown) clock.putReturn();
		stream.setShown(isShown);
	};
	putShown();
	const stopWatch = watchPageShownQ(putShown);
	return () => {
		clock.stop();
		stream.setShown(false);
		stopWatch();
	};
}

// calls `onTurn` each time the page may have been left or come back to · @returns the call that ends it
function watchPageShownQ(onTurn) {
	// the pageshow that ends a load is no return: the mount's own reads are under way
	const putTurn = (event) => { if (event.persisted !== false) onTurn(); };
	// a page behind another window stays visible → its focus · one the browser had put aside whole → pageshow
	const turns = [[document, "visibilitychange"], [window, "focus"], [window, "pageshow"]];
	for (const [target, name] of turns) target.addEventListener(name, putTurn);
	return () => { for (const [target, name] of turns) target.removeEventListener(name, putTurn); };
}

/**
 * A timer chain → each tick schedules the next once it settles, and never two run at once. A change calls the next tick forward:
 * at once, or once GAP_MS has passed since the last tick a change caused; changes meanwhile share it, one during a tick gets a tick after it.
 * A return to the page alone waits for no tick under way, which may hang on a read: its own tick takes that one's place.
 * @param onSettle - told the failures in a row after each tick
 */
function createReadClockQ(tick, onSettle) {
	// returnedAt starts at the mount, whose own reads are under way
	const clock = { tick, onSettle, timer: null, run: null, fails: 0, returnedAt: Date.now(), isLive: true, change: { isDue: false, settledAt: -Infinity } };
	putNextTickQ(clock);
	return {
		putReturn: () => {
			const sinceLast = Date.now() - clock.returnedAt;
			// below zero → the machine's clock was set back since the last one: a return of its own
			if (sinceLast >= 0 && sinceLast < RETURN_GAP_MS_Q) return;
			clock.returnedAt = Date.now();
			putTickQ(clock, true);
		},
		putChange: () => {
			if (clock.change.isDue) return;
			clock.change.isDue = true;
			if (clock.run === null) putNextTickQ(clock);
		},
		stop: () => {
			clock.isLive = false;
			clearTimeout(clock.timer);
		},
	};
}

function putNextTickQ(clock) {
	if (!clock.isLive) return;
	clearTimeout(clock.timer);
	const { isDue, settledAt } = clock.change;
	// never longer than the rest itself → a machine's clock set back holds no check up until it has caught up
	const delay = isDue ? Math.min(STREAM_Q.GAP_MS, Math.max(0, settledAt + STREAM_Q.GAP_MS - Date.now())) : getPollDelayQ(clock.fails);
	clock.timer = setTimeout(() => putTickQ(clock, false), delay);
}

async function putTickQ(clock, isReturn) {
	clearTimeout(clock.timer);
	const run = { isChangeDue: clock.change.isDue };
	clock.run = run;
	clock.change.isDue = false;
	let isGood = false;
	// a throw → a failed read for the backoff, the chain kept; the error still reaches the browser as an unhandled rejection
	try {
		isGood = await clock.tick(isReturn);
	} finally {
		// another tick took this one's place → that one's end alone counts
		if (clock.run === run) putTickEndQ(clock, run, isGood);
	}
}

function putTickEndQ(clock, { isChangeDue }, isGood) {
	Object.assign(clock, { run: null, fails: isGood ? 0 : clock.fails + 1 });
	if (isChangeDue) clock.change.settledAt = Date.now();
	clock.onSettle?.(clock.fails);
	putNextTickQ(clock);
}

function getPollDelayQ(fails) {
	return fails >= POLL_Q.SLOW_AFTER ? POLL_Q.SLOW_MS : POLL_Q.MS;
}

/**
 * The page's change stream: one at a time, while the page shows. One that lasted is renewed at once; one refused for now or cut short is asked
 * for again after 1, 2, 4 … good reads of the page (putRead) → a monitor that does not answer meets the timer's reads alone.
 * @param onChange - something changed, or may have while no stream was open
 * @param onOpen - told whether the page hears of changes; a renewal under way keeps the last word
 */
function createChangeStreamQ({ onChange, onOpen }) {
	const stream = { onChange, onOpen, ask: null, isShown: false, fails: 0, wait: 0 };
	return {
		setShown: (isShown) => {
			stream.isShown = isShown;
			if (isShown) return void putAskQ(stream);
			const { ask } = stream;
			stream.ask = null;
			ask?.abort();
		},
		putRead: () => {
			stream.wait = Math.max(0, stream.wait - 1);
			putAskQ(stream);
		},
	};
}

async function putAskQ(stream) {
	if (!stream.isShown || stream.ask !== null || stream.wait > 0 || streamRefusalQ.isFinal) return;
	const ask = new AbortController();
	stream.ask = ask;
	const end = await getStreamEndQ(ask, stream);
	// closed by setShown → its end says nothing about the server
	if (stream.ask !== ask) return;
	putStreamEndQ(stream, end);
	putAskQ(stream);
}

// what a stream's end leaves for the next ask: none to wait for after one that lasted, no ask at all after a refusal that stands
function putStreamEndQ(stream, end) {
	const fails = end === "steady" ? 0 : stream.fails + 1;
	Object.assign(stream, { ask: null, fails, wait: fails === 0 ? 0 : Math.min(2 ** (fails - 1), STREAM_Q.WAIT_MAX) });
	if (end === "refused") streamRefusalQ.isFinal = true;
	if (fails > 0) stream.onOpen(false);
}

/**
 * One stream from its ask to its end; a wait past its bound ends it.
 * @returns `steady` it lasted · `failed` none came, or it was cut short · `refused` an answer that stands until the page loads again
 */
async function getStreamEndQ(ask, { onChange, onOpen }) {
	const heard = { firstAt: Date.now(), at: Date.now(), timer: null };
	putHeardQ(heard, ask, STREAM_Q.OPEN_MS);
	try {
		const response = await fetch(`${OWNER_API_Q}${STREAM_Q.PATH}`, { headers: { Accept: STREAM_Q.TYPE }, signal: ask.signal });
		if (!isStreamQ(response)) return (await isRefusalFinalQ(response)) ? "refused" : "failed";
		onOpen(true);
		// a change between the last read and the opening sent no mark to this page
		onChange();
		await readMarksQ(response.body, { onHeard: () => putHeardQ(heard, ask, STREAM_Q.SILENT_MS), onChange });
	} catch {
		// unreachable, cut or silent → the time it lasted decides alone
	} finally {
		clearTimeout(heard.timer);
		ask.abort();
	}
	return heard.at - heard.firstAt >= STREAM_Q.STEADY_MS ? "steady" : "failed";
}

// something was heard now → the next word has `nextWithin` to come, else the ask is given up
function putHeardQ(heard, ask, nextWithin) {
	clearTimeout(heard.timer);
	Object.assign(heard, { at: Date.now(), timer: setTimeout(() => ask.abort(), nextWithin) });
}

// a browser that hands out no readable body has no stream either
function isStreamQ(response) {
	return response.ok && response.headers.get("content-type")?.startsWith(STREAM_Q.TYPE) === true && typeof response.body?.getReader === "function";
}

// too many streams, a server error and a page session not renewed yet (ui.jsx → installOwnerFetch) pass; every other answer stands
async function isRefusalFinalQ(response) {
	if (response.status === 403) return !(await isSessionRefusal(response));
	return response.status < 500 && response.status !== 429;
}

// a `data:` line = a change, a comment line = the heartbeat · a chunk may end inside a line
async function readMarksQ(body, { onHeard, onChange }) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let rest = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		onHeard();
		const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
		rest = lines.pop();
		if (lines.some((line) => line.startsWith("data:"))) onChange();
	}
}

/**
 * One read at a time: the one in flight may predate the act or the change that asks for the next → the next runs after it.
 * @param flight - ref holding the last read asked for, null when none
 */
function getQueuedReadQ(flight, start) {
	const read = (flight.current ?? Promise.resolve()).then(() => start());
	flight.current = read;
	read.finally(() => {
		if (flight.current === read) flight.current = null;
	});
	return read;
}

// one arrival by kind, session and title · several by count
function getArrivalNoteQ(arrived) {
	if (arrived.length !== 1) return `${arrived.length} new items`;
	const [item] = arrived;
	return `New ${item.kind} from ${item.session.name}: ${item.title}`;
}

// an order's row or Show → the current row for the return, never a sheet (an order has none); its entry aimed at in the thread
function useOrderRowQ({ list, setCurrentId, sessions, orders, setView }) {
	const { setSelectedIds } = sessions;
	const { aimAt } = orders;
	return useCallbackQ((row) => {
		setCurrentId(row.id);
		setSelectedIds((ids) => getShowTicksQ(ids, list.data?.items ?? [], row.id));
		setView("orders");
		aimAt(row.id);
	}, [list, setCurrentId, setSelectedIds, setView, aimAt]);
}

/**
 * The phone's one view (layout §2): `list` (the list, or its sheet in its place), `sessions` or `orders`. Every pane stays mounted, so ticks, drafts and scroll survive;
 * not in the URL → a load lands on the list. Another view → the focus on its back arrow · the list again → the scroll it had, the focus on the control that opens the view left.
 * @returns [view, setView(name)]
 */
function useDeskViewQ() {
	const [move, setMove] = useStateQ({ to: "list", from: null });
	const listTop = useRefQ(0);
	const latest = useRefQ(move.to);
	latest.current = move.to;
	useLayoutEffectQ(() => {
		if (move.from === null) return;
		if (move.to !== "list") return void document.querySelector(`.queue-${move.to} ${VIEW_Q.BACK}`)?.focus({ preventScroll: true });
		const body = document.querySelector(PANE_Q.LIST_BODY);
		if (body) body.scrollTop = listTop.current;
		document.querySelector(VIEW_Q.OPENER[move.from])?.focus({ preventScroll: true });
	}, [move]);
	const setView = useCallbackQ((to) => {
		if (to === latest.current) return;
		// an undrawn box may drop its scroll (useSheetMovesQ) → read while the list is still on screen; under a sheet the sheet keeps it
		if (latest.current === "list" && document.querySelector(".queue-sheet") === null) listTop.current = document.querySelector(PANE_Q.LIST_BODY)?.scrollTop ?? 0;
		setMove({ to, from: latest.current });
	}, []);
	return [move.to, setView];
}

/**
 * The ticks that show an order's entry in the thread (spec §9.2): they only grow, by the shown copy's session, when they leave every recipient out.
 * Nothing ticked → kept: the thread holds every order.
 */
function getShowTicksQ(ids, items, copyId) {
	const row = getFoldedRowsQ(items).find((one) => one.copies.some((copy) => copy.id === copyId));
	const copy = row?.copies.find((one) => one.id === copyId);
	if (!copy || ids.length === 0 || row.copies.some((one) => ids.includes(one.session.id))) return ids;
	return [...ids, copy.session.id];
}

/**
 * The middle pane's state: the opened item (`item=` in the hash), the current row (the one last opened), the open item held while it is on the sheet.
 * openItem(id) → its sheet in the list's place · closeSheet() → the list again (spec §4.3) · a tick change that leaves the item out → the list, the focus kept on the box.
 * A relay's sheet goes by its send id once shown (isAddressedQ), in the hash too, so a reload finds it by whichever copies are loaded then.
 */
function useSheetQ(groups, ids) {
	const [openId, setOpenId] = useStateQ(() => getHashStateQ().item);
	const [currentId, setCurrentId] = useCurrentRowQ(groups);
	const [held, setHeld] = useStateQ(null);
	const lastIndex = useRefQ(-1);
	const lastKind = useRefQ("none");
	const sheet = getSheetStateQ(groups, openId, held, ids);
	const wasShown = lastKind.current !== "none";
	lastKind.current = sheet.kind;
	const steps = getStepsQ(groups, sheet.id, lastIndex.current);
	if (steps.index >= 0) lastIndex.current = steps.index;
	const shown = getHeldRowQ(sheet, groups);
	const shownCopyIds = shown?.copies.map((copy) => copy.id).join(",");
	useEffectQ(() => { if (shown !== null) setHeld(shown); }, [shown?.item, shownCopyIds]);
	const setMove = useSheetMovesQ(currentId, groups.find((group) => group.rows.some((row) => row.id === currentId))?.key);
	const sendId = sheet.kind === "item" ? sheet.item?.sendId : null;
	// before paint → no press falls between the sheet drawn and its address set
	useLayoutEffectQ(() => {
		if (!sendId) return;
		setOpenId(sendId);
		setHashStateQ({ item: sendId });
	}, [openId, sendId]);
	const putOpenId = useCallbackQ((value) => { setOpenId(value); setHashStateQ({ item: value }); setHeld(null); }, []);
	const openItem = useCallbackQ((id) => { setMove("sheet"); putOpenId(String(id)); setCurrentId(id); }, [setMove, putOpenId]);
	const closeSheet = useCallbackQ(() => { setMove("list"); putOpenId(""); }, [setMove, putOpenId]);
	useLayoutEffectQ(() => {
		if (wasShown && sheet.kind === "none" && openId !== "") { setMove("scroll"); putOpenId(""); }
	}, [ids.join(",")]);
	return { openId, sheet, steps, currentId, setCurrentId, openItem, closeSheet };
}

/**
 * The item the address names at the page's load (a notification's click leads to one), while the loaded rows leave it out: read by itself, again with
 * each read of the list, until it is closed. Kept apart from the loaded rows → no read of theirs vouches for its state or counts it.
 * A registered device is refused this read → its page never asks.
 * @returns the item as last read, null while the loaded rows hold it or no read of it has landed
 */
function useLandedItemQ(list) {
	const [id] = useStateQ(() => getHashStateQ().item);
	const [landed, setLanded] = useStateQ(null);
	const isLoaded = list.data !== null && list.data.items.some((item) => String(item.id) === id);
	const isAsked = /^\d+$/.test(id) && !isRemotePage(window.location) && list.data !== null && !isLoaded && (landed === null || landed.status === "open");
	useEffectQ(() => {
		if (isLoaded) setLanded(null);
		if (!isAsked) return;
		let isLatest = true;
		getItemQ(id).then((item) => { if (isLatest && item !== null) setLanded(item); });
		return () => { isLatest = false; };
	}, [list.data, isAsked]);
	return landed;
}

/**
 * On a registered device, whether the loaded Done rows hold the item the address named at the page's load: all its page can know of a closed one
 * (useLandedItemQ), said on the sheet it opens. It ends with the first item the owner opens or leaves, so one he handles here himself is never told so.
 */
function useDoneLandedQ({ openId, sheet, groups, doneItems }) {
	const landing = useRefQ(openId);
	if (landing.current !== openId) landing.current = null;
	if (landing.current === null || !isRemotePage(window.location)) return false;
	const isDrawn = sheet.kind === "none" || (sheet.kind === "item" && getRowQ(groups, sheet.id)?.isDone === true);
	return isDrawn && doneItems.some((item) => String(item.id) === openId);
}

// an open landed item stands behind the loaded rows
function getListWithLandedQ(list, landed) {
	if (landed?.status !== "open") return list;
	return { ...list, data: { ...list.data, items: putNextPageQ(list.data.items, [landed]) } };
}

// one item as the list would hold it; not read, or unknown → null
async function getItemQ(id) {
	const readStartedAt = Date.now();
	const answer = await sendOwnerRequestQ(`/items/${id}`);
	return isOkAnswerQ(answer) && Number.isInteger(answer.data?.id) ? { ...answer.data, readStartedAt } : null;
}

/**
 * The list's current row, the one last opened, by the id it has now, its sheet open or not: a send's row id is its lowest loaded copy, so it moves
 * with what the reads hold → once found, the row goes by its send id (isAddressedQ).
 * @returns [currentId, setCurrentId(id)] — a row no read lists keeps the id it was opened by
 */
function useCurrentRowQ(groups) {
	const [address, setAddress] = useStateQ(() => getHashStateQ().item);
	const found = useRefQ({ address, sendId: null });
	if (found.current.address !== address) found.current = { address, sendId: null };
	const row = getRowsQ(groups).find((one) => isAddressedQ(one, found.current.sendId ?? address));
	found.current.sendId ??= row?.item?.sendId ?? null;
	const setCurrentId = useCallbackQ((id) => setAddress(String(id)), []);
	return [row?.id ?? (Number(address) || null), setCurrentId];
}

/**
 * Focus and the list's scroll across the pane's two states (spec §3.3, §11): an opened sheet → its body ·
 * the list again → the scroll it had when the first sheet opened, the focus on the current row (`scroll`: the focus stays where it is).
 * @param bandKey - the band holding the current row, undefined while no read lists it: in another band the row is a new node, so the focus follows it there
 * @returns setMove(to) — "sheet", "list" or "scroll", called before the state change it follows
 */
function useSheetMovesQ(currentId, bandKey) {
	const [move, setMoveState] = useStateQ(null);
	const listTop = useRefQ(0);
	const focused = useRefQ(null);
	useLayoutEffectQ(() => {
		if (move === null) return;
		if (move.to === "sheet") return void document.querySelector(PANE_Q.SHEET_BODY)?.focus();
		const body = document.querySelector(PANE_Q.LIST_BODY);
		if (body) body.scrollTop = listTop.current;
	}, [move]);
	// passive → a dialog that closed with the sheet has let go of the list by now (ui.jsx → DetailSurfacePanel)
	useEffectQ(() => {
		// focus the owner has moved elsewhere is never pulled back
		if (move?.to !== "list" || ![document.body, focused.current].includes(document.activeElement)) return;
		focused.current = getPaneFocusQ(document, currentId);
		focused.current?.focus({ preventScroll: true });
	}, [move, bandKey]);
	return useCallbackQ((to) => {
		// the list's own box keeps no scroll while hidden in every browser → read while it is still on screen
		if (to === "sheet" && document.querySelector(".queue-sheet") === null) listTop.current = document.querySelector(PANE_Q.LIST_BODY)?.scrollTop ?? 0;
		setMoveState({ to });
	}, []);
}

/**
 * Session list region, the ticks and Show ended; the list follows the Account filter.
 * The ticks are the one selection (spec §9.1): the list's scope, the thread's filter and the recipients.
 * @param onDropped - the status line, told of a tick dropped because its session no longer takes orders
 */
function useSessionsStateQ(profile, onDropped) {
	const [region, setRegion] = useStateQ(INITIAL_REGION_STATE);
	const [selectedIds, setSelectedIds] = useStateQ(getTicksFromHashQ);
	const latestIds = useRefQ(selectedIds);
	latestIds.current = selectedIds;
	useEffectQ(() => { setHashStateQ({ to: selectedIds.join(",") }); }, [selectedIds]);
	const [isEndedShown, setEndedShown] = useStateQ(false);
	const latestProfile = useRefQ(profile);
	latestProfile.current = profile;
	const [startRead] = useStateQ(createReadOrder);
	const read = useCallbackQ(
		() => getSessionsQ({ profile, isLeft: () => latestProfile.current !== profile, read: startRead(), setRegion, getIds: () => latestIds.current, setSelectedIds, onDropped }),
		[profile, startRead, onDropped],
	);
	const toggle = useCallbackQ((id) => setSelectedIds((ids) => putToggledIdQ(ids, id)), []);
	const clear = useCallbackQ(() => setSelectedIds([]), []);
	return { region, read, selectedIds, setSelectedIds, toggle, clear, isEndedShown, setEndedShown };
}

// #queue?to=<ids> → the recipients survive a reload; a read then drops the ones no longer taking a message (getKeptSelectionQ)
function getTicksFromHashQ() {
	return getHashStateQ().to.split(",").filter(Boolean);
}

/**
 * A read drops the ticks on rows it no longer lists or that turned unselectable; a listed one that stopped taking orders is said.
 * @param isLeft - true once the page shows another account → the answer touches neither the list nor the ticks
 * @param read - its place among the reads of the sessions (createReadOrder) → passed, it touches neither of them either
 */
async function getSessionsQ({ profile, isLeft = () => false, read = LONE_READ_Q, setRegion, getIds, setSelectedIds, onDropped }) {
	const request = {};
	setRegion((state) => putRegionRequest(state, profile, request));
	const query = profile ? `?${new URLSearchParams({ profile })}` : "";
	const answer = await sendOwnerRequestQ(`/sessions${query}`);
	if (isLeft() || read.isPassed()) return;
	if (isOkAnswerQ(answer) && Array.isArray(answer.data?.sessions)) {
		read.putLanded();
		const dropped = getDroppedNoteQ(getIds(), answer.data.sessions);
		if (dropped !== null) onDropped(dropped);
		setSelectedIds((ids) => getKeptSelectionQ(ids, answer.data.sessions));
		return setRegion((state) => putSessionsQ(state, { profile, request, data: answer.data }));
	}
	setRegion((state) => putRegionFailure(state, request, answer.status === 0 ? answer.error : new Error(getAnswerDetailQ(answer))));
}

// the region lands the newest request alone (putRegionData) → an earlier one's answer is set beside it, and the newest stays awaited
function putSessionsQ(state, { profile, request, data }) {
	if (state.pendingRequest === request) return putRegionData(state, request, data);
	return { ...state, status: "ready", data, error: null, key: profile };
}

function getKeptSelectionQ(ids, sessions) {
	const selectable = new Set(sessions.filter((row) => row.isSelectable).map((row) => row.id));
	return ids.filter((id) => selectable.has(id));
}

// ticks on listed sessions that no longer take a message → `⚠ meadow no longer takes orders and was unticked.`; none → null
function getDroppedNoteQ(ids, sessions) {
	const names = sessions.filter((row) => !row.isSelectable && ids.includes(row.id)).map((row) => row.name);
	if (names.length === 0) return null;
	const verb = names.length === 1 ? "no longer takes orders and was unticked" : "no longer take orders and were unticked";
	return `${TONE_GLYPH.warn} ${getNameListQ(names)} ${verb}.`;
}

// the note under a draft whose recipients changed (spec §9.2); the info glyph is the tone line's
function getRecipientsNoteQ(names) {
	return names.length === 0 ? "No session ticked now: this order has no recipient." : `Recipients changed: now ${getNameListQ(names)}.`;
}

function putToggledIdQ(ids, id) {
	return ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id];
}

/**
 * Send targets `{ ids, names, endedCount }`: every ticked row that takes a message, a folded ended row included → the list's scope,
 * the thread and the recipients read one tick set; a replaced row is never sent to.
 */
function getSendTargetsQ(rows, selectedIds) {
	const targets = rows.filter((row) => row.isSelectable && selectedIds.includes(row.id));
	return { ids: targets.map((row) => row.id), names: targets.map((row) => row.name), endedCount: targets.filter((row) => row.state === "exited").length };
}

// the send label whole, from its parts (getSendPartsQ) → the button's accessible name and title
function getSendLabelQ(parts) {
	return parts ?`${parts.head}${parts.name}${parts.tail}` : "Send order";
}

/**
 * The send label as the pieces the button cuts `{ head, name, tail }`; nothing ticked → null.
 * One target by name, several by count · an ended target is resumed to take the order → `tail` says how many before the owner sends.
 * Too narrow a row → only `name` gives way (base.css → .queue-send-label); `tail` shows whole or drops whole (getSendTailFitQ), `head` (the verb and a count) stays whole.
 */
function getSendPartsQ({ ids, names, endedCount }) {
	if (ids.length === 0) return null;
	const tail = endedCount > 0 ? ` · resumes ${endedCount} ended` : "";
	return ids.length === 1 ? { head: "Send to ", name: names[0], tail } : { head: `Send to ${ids.length} sessions`, name: "", tail };
}

/** What a send press lacks `{ message, focus }` — `focus` names the control that fixes it (`rail` / `box`); nothing missing → null. */
function getOrderInvalidQ(targets, text) {
	const count = targets.ids.length;
	if (count === 0) return { message: COMPOSER_ERROR_Q.noTick, focus: "rail" };
	if (!text.trim()) return { message: COMPOSER_ERROR_Q.noOrder, focus: "box" };
	if (count > MESSAGE_Q.MAX_TARGETS) return { message: `Up to ${MESSAGE_Q.MAX_TARGETS} sessions per order: untick ${count - MESSAGE_Q.MAX_TARGETS}.`, focus: "rail" };
	return null;
}

/**
 * The composer's note at rest, null when it has nothing to add to the send button, which already names the recipients:
 * no session takes an order, or a ticked one gets it at its next turn · `rows` null → the rail not read yet, so no claim that nobody takes an order (spec §10).
 */
function getOrderNoteQ({ ids }, rows = null) {
	if (ids.length === 0) return rows?.some((row) => row.isSelectable) === false ? "No session can take an order right now." : null;
	const notListening = (rows ?? []).filter((row) => ids.includes(row.id) && isNotListeningQ(row)).map((row) => row.name);
	if (notListening.length === 0) return null;
	return ids.length === 1 ? getNextTurnSentenceQ(notListening, "this") : getNextTurnSentenceQ(notListening);
}

function getOrderSentStatusQ(names) {
	return `${TONE_GLYPH.ok} Order sent to ${getNameListQ(names)}`;
}

// `a` · `a and b` · `a, b and c`
function getNameListQ(names) {
	return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function getSessionStateLabelQ(row) {
	if (row.state !== "exited") return SESSION_STATE_LABEL_Q[row.state] ?? row.state;
	return EXIT_REASON_LABEL_Q[row.exitReason] ?? EXIT_REASON_LABEL_Q.ended;
}

/**
 * One order to every target, all or nothing: a taken send leaves the box what joined it meanwhile and keeps the ticks, so the next line goes to the same sessions;
 * a refusal keeps the text and shows in the note slot.
 * @param names - the targets' names, for the list's status line
 * @param onSent - re-reads the list and the thread, so the new order shows
 * @param onRefused - re-reads the page and the thread, so the refusal line meets the state it names (spec §4.4)
 * @param sendKey - the ref holding the composed order's key across sends (postOrderQ)
 * @param opening - the ref holding the sent text while the box still opens with it, null once written over (useOrdersQ)
 * @returns true once the server took the send
 */
async function sendMessageQ({ body, names, shots = [], sendKey = { current: null }, opening = { current: null }, setComposer, setStatus, onSent, onRefused }) {
	const pressedFrom = window.document?.activeElement; // read at the press → the focus may move while the order is sent
	setComposer((prev) => ({ ...prev, isBusy: true, error: null }));
	const ids = await getStoredIdsQ(shots);
	if (ids === null) {
		setComposer((prev) => ({ ...prev, isBusy: false }));
		return false;
	}
	const answer = await postOrderQ(getImageBodyQ(body, ids), sendKey);
	if (isOkAnswerQ(answer)) {
		const sent = { text: body.text, shots, isOpening: opening.current !== null };
		setComposer((prev) => getUnsentComposerQ(prev, sent));
		setStatus({ text: getOrderSentStatusQ(names), orderId: answer.data?.items?.[0]?.id ?? null });
		putOrderFocusQ(pressedFrom);
		onSent();
		return true;
	}
	setComposer((prev) => ({ ...prev, isBusy: false, error: getSendErrorQ(answer) }));
	onRefused?.();
	return false;
}

// back to the order box for the next line; a control the owner moved to while the order was sent keeps the focus
function putOrderFocusQ(pressedFrom) {
	const { document } = window;
	if ([document?.body, pressedFrom].includes(document?.activeElement)) document?.getElementById(ORDERS_Q.BOX_ID)?.focus();
}

/**
 * The order box once its order was taken: only what that order did not carry → nothing written meanwhile is lost, nothing goes out twice.
 * @param sent - `{ text, shots, isOpening }`: what the order carried; `isOpening` → the box has opened with that text ever since, so what follows it is new
 */
function getUnsentComposerQ({ text, error, images = [] }, sent) {
	const unsentText = sent.isOpening || text === sent.text ? text.slice(sent.text.length).trimStart() : text;
	const unsentImages = images.filter((shot) => !sent.shots.some((one) => one.key === shot.key));
	return { ...EMPTY_COMPOSER_Q, text: unsentText, error, ...(unsentImages.length > 0 ? { images: unsentImages } : {}) };
}

// the key names another order, or an order sent more than a day ago → spent, never sent again
const SPENT_SEND_KEY_ERRORS_Q = new Set(["send_key_reused", "send_key_expired"]);

/**
 * One key per composed order, kept until the server takes it → a re-send after a cut or an unreadable answer meets the landed order, never a second.
 * Refused as a spent key → dropped, so the next send gets its own.
 */
async function postOrderQ(order, sendKey) {
	sendKey.current = getSendKeyQ(sendKey.current, order);
	const answer = await sendOwnerRequestQ("/messages/send", { ...order, sendKey: sendKey.current.id });
	if (isOkAnswerQ(answer) || SPENT_SEND_KEY_ERRORS_Q.has(answer.data?.error)) sendKey.current = null;
	return answer;
}

// the held key while the text, the ticks and the images are unchanged · any change → a new key
// randomUUID needs a secure context: both the loopback page (127.0.0.1) and the remote listener (TLS) are one
function getSendKeyQ(held, order) {
	const content = JSON.stringify(order);
	return held?.content === content ? held : { id: crypto.randomUUID(), content };
}

function getSendErrorQ(answer) {
	return getOutageStepQ(answer) ?? getRefusalReasonQ(answer) ?? "The monitor refused this order. Try again.";
}

/**
 * Orders (spec §9.2), always on screen: the thread of the ticked sessions' orders and the order composer.
 * focus() puts the caret in its box · aimAt(id) scrolls the thread to the order holding that copy (useThreadAimQ).
 */
function useOrdersQ({ selectedIds, sendAction, setStatus, reload }) {
	const [aim, setAim] = useStateQ(null);
	const [composer, setComposer] = useStoredStateQ(DRAFT_STORE_Q.ORDER, EMPTY_COMPOSER_Q, getKeptDraftQ);
	const { thread, read, showEarlier, reread } = useThreadQ({ selectedIds });
	const opening = useRefQ(null);
	const setText = useCallbackQ((text) => {
		if (opening.current !== null && !text.startsWith(opening.current)) opening.current = null;
		setComposer((prev) => ({ ...prev, text, error: null }));
	}, []);
	const putError = useCallbackQ((error) => setComposer((prev) => ({ ...prev, error })), []);
	const setImages = useCallbackQ((update) => setComposer((prev) => ({ ...prev, images: update(prev.images ?? []) })), []);
	const onSent = useCallbackQ(() => { reload(); read(); }, [reload, read]);
	// ponytail: page memory only → a reload drops the key (the reloaded thread shows a landed order); keep it in the draft store if reloads re-send
	const sendKey = useRefQ(null);
	// a send cut off may still have landed → a refusal re-reads the thread too, so a landed order shows before a second send
	const send = useCallbackQ((body, names, shots) => {
		opening.current = body.text;
		return sendMessageQ({ body, names, shots, sendKey, opening, setComposer, setStatus, onSent, onRefused: onSent });
	}, [setStatus, onSent]);
	const resend = useCallbackQ((copies) => putResendsQ(copies, sendAction, read), [sendAction, read]);
	// taken or refused, the loaded orders read again → the copy's row says where it is now, an earlier page's too
	const act = useCallbackQ(async (id, action, body) => {
		const isTaken = await sendAction(id, action, body);
		await reread();
		return isTaken;
	}, [sendAction, reread]);
	const focus = useCallbackQ(() => document.getElementById(ORDERS_Q.BOX_ID)?.focus(), []);
	// a fresh object per press → the same order shown twice is aimed at twice
	const aimAt = useCallbackQ((id) => setAim({ id }), []);
	const clearAim = useCallbackQ(() => setAim(null), []);
	return { aim, aimAt, clearAim, focus, thread, read, reread, showEarlier, composer, setText, putError, setImages, send, resend, act };
}

// all at once → every copy is busy from the press on, so none can be pressed again on its way; each keeps its own refusal, the thread re-reads once
async function putResendsQ(copies, sendAction, read) {
	const taken = await Promise.all(copies.map((copy) => putResendQ(copy, sendAction)));
	if (taken.includes(true)) read();
}

// one item's Resend, with the attempt it is to make (getItemBusyQ)
function putResendQ(item, sendAction) {
	return sendAction(item.id, "resend", {}, item.nextAttempt);
}

// first page on mount and on every tick change; a read for ticks since changed is dropped
// ponytail: a send, a resend or a tick change reads the first page again → loaded earlier pages go; the page's tick (reread) keeps them
/**
 * A history read kept current: the orders (the Orders thread), the done items (kind `item`, spec §4.6) or the relays (kind `relay`, layout §1),
 * scoped by the ticks and, for kind `item`, the account.
 */
function useThreadQ({ selectedIds, kind = "order", profile = "" }) {
	const [held, setHeld] = useStateQ(EMPTY_THREAD_Q);
	const ticks = selectedIds.join(",");
	const key = `${ticks}|${profile}`;
	const latest = useRefQ({ key: null });
	// each stay in a scope has its own order of reads → a read for ticks since changed lands nothing, not even once they are back
	if (latest.current.key !== key) latest.current = { key, startRead: createReadOrder() };
	const stay = latest.current;
	// a status is true only for the scope it was read for → another scope reads as loading from its first render
	const thread = held.key === key ? held : { ...held, status: "loading" };
	const setThread = (update) => { if (latest.current === stay) setHeld((prev) => ({ ...update(prev), key })); };
	const latestThread = useRefQ(thread);
	latestThread.current = thread;
	const scope = { ids: ticks ? ticks.split(",") : [], kind, profile, setThread };
	const read = useCallbackQ(() => getThreadQ({ ...scope, before: null, read: stay.startRead() }), [key]);
	useEffectQ(() => { read(); }, [read]);
	const showEarlier = useCallbackQ(() => getThreadQ({ ...scope, before: thread.nextCursor }), [key, thread.nextCursor]);
	const reread = useCallbackQ(() => getThreadQ({ ...scope, before: null, read: stay.startRead(), limit: getReadLimitQ(getFoldedRowsQ(latestThread.current.items).length, ORDERS_Q.PAGE, ORDERS_Q.MAX), isQuiet: true }), [key]);
	return { thread, read, showEarlier, reread };
}

/**
 * One page of the history read (getReadThreadQ says how it joins the thread).
 * @param isQuiet - the page's own re-read: no loading state, a failure keeps the thread as it stands, and no order loaded in this scope leaves
 * @param read - its place among the reads of the newest page (createReadOrder) → passed, it is left out; an earlier page stands in no order, since it only adds rows
 */
async function getThreadQ({ ids, before, setThread, read = LONE_READ_Q, limit = ORDERS_Q.PAGE, isQuiet = false, kind = "order", profile = "" }) {
	if (!isQuiet) setThread((prev) => ({ ...prev, status: "loading" }));
	const answer = await getStampedItemsQ(`/orders?${getOrdersQueryQ({ ids, before, limit, kind, profile })}`);
	if (read.isPassed()) return;
	if (isOkAnswerQ(answer) && Array.isArray(answer.data?.items)) {
		// nothing landed in this scope yet → the thread still holds another scope's rows, which a merge would keep
		const isMerged = isQuiet && read.hasLanded();
		read.putLanded();
		return setThread((prev) => ({ status: "ready", hasRead: true, ...getReadThreadQ(prev, answer.data, before, isMerged), error: null }));
	}
	if (!isQuiet) setThread((prev) => ({ ...prev, status: "error", error: getReadFailureQ(answer) }));
}

// an earlier page joins the thread, a merged re-read of the page's own keeps what lies past it, any other first page replaces it · the relay
// thread's refusals (its page's time span) join, merge or replace the same way, and the newest cut page's hole is kept (getRefusalCutAtQ)
// ponytail: a re-read sets no cut of its own — the span below its cut was listed by the pages that loaded it; upgrade = refusals by their own cursor
function getReadThreadQ(prev, page, before, isMerged) {
	const refusals = page.refusals ?? [];
	if (before !== null) {
		return { items: putNextPageQ(prev.items, page.items), nextCursor: page.nextCursor ?? null, refusals: putNextPageQ(refusals, prev.refusals ?? [], getRefusalIdQ), refusalCutAt: prev.refusalCutAt ?? getRefusalCutAtQ(page) };
	}
	if (isMerged) return { ...getKeptBeyondQ(prev, page, () => true), refusals: [...refusals, ...getRefusalsBeyondQ(prev.refusals ?? [], page)], refusalCutAt: prev.refusalCutAt ?? null };
	return { items: page.items, nextCursor: page.nextCursor ?? null, refusals, refusalCutAt: getRefusalCutAtQ(page) };
}

// the server lists a page's newest refusals up to its bound (isRefusalListCut) → its refusals older than the oldest listed, down to its frontier, are missing
function getRefusalCutAtQ(page) {
	const ats = (page.refusals ?? []).map((refusal) => refusal.at);
	if (page.isRefusalListCut !== true || ats.length === 0) return null;
	return ats.reduce((oldest, at) => (Date.parse(at) < Date.parse(oldest) ? at : oldest));
}

// the loaded refusals a re-read's span leaves out: older than its oldest listed one when cut, else than its cursor; a whole read spans all
function getRefusalsBeyondQ(refusals, page) {
	const cutAt = getRefusalCutAtQ(page);
	const bound = cutAt === null ? getFrontierQ(page) : Date.parse(cutAt);
	return bound === null ? [] : refusals.filter((refusal) => Date.parse(refusal.at) < bound);
}

/**
 * A re-read merged into what is loaded (spec §4.4): rows the read covers take its state; loaded rows past its end stay, and while any stay the loaded cursor stays.
 * A row that stays takes the read's stamp alone: a row past the read's cap is in no re-read → its own stamp would keep it locked after an act (getItemBusyQ).
 * `isBeyondRead` marks it: no read corrects its state (getOpenItemsQ).
 * @param isPast - a loaded row the read did not return lies past its end
 */
function getKeptBeyondQ(prev, read, isPast) {
	const ids = new Set(read.items.map((item) => item.id));
	const beyond = prev.items.filter((item) => !ids.has(item.id) && isPast(item)).map((item) => ({ ...item, readStartedAt: read.readStartedAt, isBeyondRead: true }));
	return { items: [...read.items, ...beyond], nextCursor: beyond.length > 0 ? prev.nextCursor : read.nextCursor ?? null };
}

// every loaded row, so a list or thread extended by Show more / Show earlier is not cut back, up to the read's cap
function getReadLimitQ(loaded, page, max) {
	return Math.min(Math.max(page, loaded), max);
}

// no tick → every session's history · the account scopes kind item alone (the server refuses it on the folded threads)
function getOrdersQueryQ({ ids, before, limit, kind, profile }) {
	const query = new URLSearchParams({ limit: String(limit) });
	if (kind !== "order") query.set("kind", kind);
	if (ids.length > 0) query.set("sessionIds", ids.join(","));
	if (profile) query.set("profile", profile);
	if (before) query.set("before", before);
	return query.toString();
}

// a re-read may have brought rows of this page already, or the page was asked for twice → each row stands once
function putNextPageQ(items, page, getId = (item) => item.id) {
	const ids = new Set(items.map(getId));
	return [...items, ...page.filter((item) => !ids.has(getId(item)))];
}

// the read comes newest order first, each order's copies together → folded as the list folds them, then read oldest first
function getThreadEntriesQ(items) {
	return getFoldedRowsQ(items).reverse();
}

function useFilterQ() {
	const [filter, setFilter] = useStateQ(getFilterFromHashQ);
	useEffectQ(() => { setFilterHashQ(filter); }, [filter]);
	// an address naming the filter already held keeps the held object → nothing keyed on the filter re-runs
	useEffectQ(() => watchViewState(VIEW_STATE_Q, (view) => setFilter((held) => (held.profile === view.profile ? held : view))), []);
	return [filter, setFilter];
}

/**
 * One read of the list, merged by item id into the list as it stands when the answer lands (getMergedDataQ).
 * A failure with rows loaded keeps them and their read time; with none loaded it is the list's error state.
 * @param getList - the list now; absent → nothing loaded
 * @param getLandedId - the landed item's id (useLandedItemQ): on the page already, so no arrival when a read reaches it
 * @param read - its place among the list's reads (createReadOrder) → passed, its answer or its failure is left out
 * @returns `{ isGood, arrived, turned }` — `arrived` the items this read tracks as arrivals, in server order; `turned` as getMergedDataQ
 */
async function getListQ({ setList, getList = () => EMPTY_LIST_Q, getLandedId = () => undefined, read = LONE_READ_Q }) {
	if (getList().data === null) setList((prev) => ({ ...prev, status: "loading" }));
	const answers = await getListAnswersQ(getList().data);
	if (read.isPassed()) return { isGood: false, arrived: [], turned: [] };
	const prev = getList();
	const failed = answers.find((answer) => !isOkAnswerQ(answer) || !Array.isArray(answer.data?.items));
	if (failed === undefined) {
		read.putLanded();
		const { data, arrived: entered, turned } = getMergedDataQ(prev.data, ...answers.map((answer) => answer.data));
		const arrived = entered.filter((item) => item.id !== getLandedId());
		const kept = (prev.newIds ?? []).filter((id) => data.items.some((item) => item.id === id));
		setList({ status: "ready", data, error: null, readAt: new Date().toISOString(), newIds: [...kept, ...arrived.map((item) => item.id)] });
		return { isGood: true, arrived, turned };
	}
	const error = getReadFailureQ(failed);
	setList(prev.data === null ? { ...prev, status: "error", error } : { ...prev, status: "ready", error });
	return { isGood: false, arrived: [], turned: [] };
}

/**
 * The reads one read of the list takes: the loaded rows up to the read's cap, and for a whole list longer than the cap what stands behind its last
 * loaded row → an item put off or posted since is past the first read's end, and a whole list has no Show more to bring it.
 */
function getListAnswersQ(loaded) {
	const items = loaded?.items ?? [];
	const paths = [`/items?limit=${getReadLimitQ(items.length, LIST_Q.LIMIT, LIST_Q.MAX)}`];
	if (items.length > LIST_Q.MAX && loaded.nextCursor === null) paths.push(`/items?limit=${LIST_Q.MAX}&after=${Math.max(...items.map((item) => item.queuePosition))}`);
	return Promise.all(paths.map((path) => getStampedItemsQ(path)));
}

/**
 * The read merged by item id: a known row takes the read's state, a row the read no longer has leaves, a new one stands at its server position.
 * Rows loaded past the read's last position (beyond its cap) stay with their cursor until a read reaches them.
 * @param behind - the read of what stands behind the loaded rows (getListAnswersQ); null → not asked for
 * @returns `{ data, arrived, turned }` — `arrived` the new open decisions and reports, `turned` the known copies whose receipt
 * turned to Not received (spec §4.4); the page's first read has neither
 */
function getMergedDataQ(prev, answer, behind = null) {
	if (prev === null) return { data: answer, arrived: [], turned: [] };
	const isPast = (item) => item.queuePosition > getListEndQ(answer);
	const merged = { ...answer, ...getKeptBeyondQ(prev, answer, isPast) };
	const data = behind === null ? merged : { ...merged, items: putLastQ(merged.items, behind.items), nextCursor: behind.nextCursor };
	const receipts = new Map(prev.items.map((item) => [item.id, getReceiptQ(item)]));
	const arrived = data.items.filter((item) => !receipts.has(item.id) && item.status === "open" && (item.kind === "decision" || item.kind === "report"));
	const turned = data.items.filter((item) => receipts.has(item.id) && receipts.get(item.id) !== "notReceived" && getReceiptQ(item) === "notReceived");
	return { data, arrived, turned };
}

// the next page's own flight → the page's check landing meanwhile never frees the button for a second press
function useMoreQ(list, setList) {
	const [isMoreBusy, setMoreBusy] = useStateQ(false);
	const loadMore = useCallbackQ(async () => {
		setMoreBusy(true);
		await getMoreQ({ list, setList });
		setMoreBusy(false);
	}, [list]);
	return { loadMore, isMoreBusy };
}

// Show more → the next page after the cursor joins the loaded list; a refused read → the page failure card with Retry
// ponytail: a re-read covers the loaded rows up to the read's cap (getReadLimitQ), rows past it keep their last state until reached; upgrade = server-side filters
async function getMoreQ({ list, setList }) {
	const cursor = list.data?.nextCursor;
	if (cursor === null || cursor === undefined) return;
	const answer = await getStampedItemsQ(`/items?limit=${LIST_Q.LIMIT}&after=${cursor}`);
	if (isOkAnswerQ(answer) && Array.isArray(answer.data?.items)) {
		const append = (prev) => ({ ...prev.data, items: putNextPageQ(prev.data.items, answer.data.items), nextCursor: answer.data.nextCursor });
		return setList((prev) => ({ ...prev, status: "ready", data: append(prev), error: null, readAt: new Date().toISOString() }));
	}
	setList((prev) => ({ ...prev, status: "error", error: getReadFailureQ(answer) }));
}

/**
 * Owner acts on the sheet: a taken act opens the next open item in list order on the sheet and says what happened on the list's status line.
 * @param groups - the list's bands as shown → the next sheet is never a row the filter or the ticks hide
 */
function useQueueActionsQ({ groups, setList, setDrafts, setStatus, openItem, closeSheet, reload, onRetryHarness }) {
	const { busy, send, redact } = useSendQ({ setDrafts, reload, onRetryHarness });
	const items = getSheetRowsQ(groups).flatMap((row) => (row.item ? [row.item] : []));
	const settle = useCallbackQ(async (id, action, body) => {
		const nextId = getNextAwaitingIdQ(items, id);
		if (!(await send(id, action, body))) return false;
		setStatus(getActionStatusQ(items.find((item) => item.id === id), action));
		// a later item is still open → it stays on the sheet; any other act with nothing open left → the list returns
		if (nextId !== null) openItem(nextId);
		else if (action !== "later") closeSheet();
		return true;
	}, [send, items, setStatus, openItem, closeSheet]);
	const later = useCallbackQ((id) => {
		setList((prev) => (prev.data ? { ...prev, data: { ...prev.data, items: putLaterQ(prev.data.items, id) } } : prev));
		return settle(id, "later");
	}, [settle, setList]);
	const answerItem = useCallbackQ((id, body) => settle(id, "answer", body), [settle]);
	return { busy, send, redact, settle, later, answerItem };
}

// the list's status line after a taken act; an unknown item (gone from the list) → the act alone · a reply's order is the report itself → its id backs Show
function getActionStatusQ(item, action) {
	const name = item ? item.session.name : "the session";
	if (action === "seen") return "Marked as read";
	if (action === "reply") return { text: `${TONE_GLYPH.ok} Order sent to ${name}`, orderId: item?.id ?? null };
	if (action === "answer") return `${TONE_GLYPH.ok} Answer sent to ${name}`;
	if (action === "later") return `Moved to the end of ${item?.kind === "report" ? "Reports" : "Decisions"}`;
	const number = item ? getItemNumberQ(item) : "Item";
	if (action === "remove") return `${TONE_GLYPH.ok} Removed ${number}`;
	if (action === "send-on") return `${TONE_GLYPH.ok} ${number} sent to another session`;
	return "";
}

function useSendQ({ setDrafts, reload, onRetryHarness }) {
	const [busy, setBusy] = useStateQ(() => new Map());
	const send = useCallbackQ(
		(id, action, body, attempt) => sendActionQ({ id, action, body, attempt, setBusy, setDrafts, reload, onRetryHarness }),
		[setDrafts, reload, onRetryHarness],
	);
	const redact = useCallbackQ((copies) => putRelayRedactionQ(copies, setBusy), []);
	return { busy, send, redact };
}

const REST_BUSY_Q = { isBusy: false, error: null };

/**
 * One item's part of the page's busy state: its own act running, else its own last refusal, kept until the item is acted on again.
 * A taken act counts as running until a read asked for after it brings the item, or ends before it (getKeptBeyondQ) → no button acts on a state a read has yet to correct.
 * A Resend cut off on its way may still have landed → its line stands only while that same Resend is to be made: each one the server takes raises the item's next attempt.
 */
function getItemBusyQ(busy, item) {
	const own = busy?.get(item.id) ?? REST_BUSY_Q;
	if (own.cutAttempt !== undefined && (!item.canResend || item.nextAttempt !== own.cutAttempt)) return REST_BUSY_Q;
	return own.takenAt > item.readStartedAt ? { ...own, isBusy: true } : own;
}

/**
 * One owner action: a refusal shows on the card and keeps its draft. Taken or refused, the page re-reads at once (spec §4.4).
 * @param attempt - a Resend alone: the item's next attempt at the press (getItemBusyQ)
 * @returns true once the server took the action
 */
async function sendActionQ({ id, action, body, attempt, setBusy, setDrafts, reload, onRetryHarness }) {
	const putBusy = (own) => setBusy((prev) => new Map(prev).set(id, own));
	// put off, the item is still open → its draft waits with it
	const isDraftKept = action === "later";
	putBusy({ isBusy: true, isDraftKept, error: null });
	const answer = await sendOwnerRequestQ(`/items/${id}/${action}`, body ?? {});
	const isDone = isOkAnswerQ(answer);
	putBusy(isDone ? { ...REST_BUSY_Q, isDraftKept, takenAt: Date.now() } : { isBusy: false, error: getActionErrorQ(answer), cutAttempt: answer.status === 0 ? attempt : undefined });
	reload();
	if (!isDone) return false;
	if (!isDraftKept) setDrafts((prev) => ({ ...prev, [id]: undefined }));
	onRetryHarness?.();
	return true;
}

// Remove's and Send to another session's own refusal codes, each with its own worded cause
const ACT_REFUSAL_Q = /^(not_removable$|send_on_)/;

// the server's refusal body is `{ error, reason }`: `reason` is its worded cause, `error` a machine code never shown
function getActionErrorQ(answer) {
	const outage = getOutageStepQ(answer);
	if (outage !== null) return outage;
	if (answer.data?.error === "secret_request_gone") return SCAN_Q.GONE_ANSWER;
	if (answer.data?.withdrawReason === "monitor_request_gone") return SCAN_Q.MONITOR_REFUSAL;
	if (answer.status === 409 && !ACT_REFUSAL_Q.test(answer.data?.error)) return "Refused: the item changed state. The list shows where it is now.";
	return getRefusalReasonQ(answer) ?? "The monitor refused this action. Try again.";
}

// the server's worded cause → one refusal sentence · none → null (the caller words it)
function getRefusalReasonQ(answer) {
	const reason = answer.data?.reason;
	return typeof reason === "string" && reason !== "" ? `Refused: ${reason.replace(/\.+$/, "")}.` : null;
}

function QueueFailureQ({ failure, onRetry }) {
	return <AlertCard tone="crit" title={failure.sentence} body={failure.next} details={failure.detail} actions={<RetryButton onRetry={onRetry} />} />;
}

/**
 * The list card: head = the scope and its open count, bar = the account filter while it tells items apart (a phone: its head glyph instead), body = the one list, foot = the status line.
 * One list (spec §4.6): the open bands, then the Done bands — every handled item in scope, with no control to find.
 */
function QueueListQ({ queue }) {
	const items = queue.list.data?.items ?? [];
	const ids = queue.sessions.selectedIds;
	const visible = getVisibleItemsQ(items, queue.filter, ids);
	const offView = useOffViewNewQ(queue.list.newIds, queue.sheet.kind !== "none", queue.setSeen);
	const scope = getScopeTitleQ(queue.sessions.region.data?.sessions ?? [], ids);
	const loaded = [...items, ...queue.done.thread.items, ...queue.relays.thread.items];
	return (
		<Card className="queue-pane queue-list" title={<ScopeTitleQ scope={scope} onOpen={() => queue.setView("sessions")} />}
			sub={queue.list.data === null ? null : `${visible.filter((item) => item.status === "open").length} waiting`}
			right={<ListHeadEndQ queue={queue} items={loaded} />}
			bar={<><NamesNoteQ />{queue.sheet.kind === "none" && <LandedClosedQ queue={queue} />}{isAccountAxisShownQ(loaded, queue.filter) && <QueueFilterBarQ items={loaded} filter={queue.filter} onFilter={queue.setFilter} />}</>}
			foot={<ListFootQ queue={queue} offView={offView} onShowNew={putNewRowInViewQ} />} isFlush>
			<ListBodyQ queue={queue} items={items} />
		</Card>
	);
}

// above the list, or above the text of the sheet that stands in its place
function LandedClosedQ({ queue }) {
	return queue.isLandedClosed ? <p role="status" className="fs-meta">{CLOSED_ITEM_Q}</p> : null;
}

/**
 * The arrivals outside the list body's visible part (spec §4.4), measured when they change, on scroll and when the list returns from a sheet.
 * An arrival whose row shows has been seen → `onSeen` ends it.
 * @returns `{ count, direction, id }` as getOffViewQ, null while every arrival shows
 */
function useOffViewNewQ(newIds, isHidden, onSeen) {
	const [offView, setOffView] = useStateQ(null);
	useEffectQ(() => {
		const body = document.querySelector(PANE_Q.LIST_BODY);
		if (!body || isHidden || newIds.length === 0) return void setOffView(null);
		const measure = () => {
			const [view, rows] = [body.getBoundingClientRect(), getRowBoxesQ(newIds)];
			for (const id of getInViewIdsQ(view, rows)) onSeen(id);
			const next = getOffViewQ(view, rows);
			setOffView((prev) => (prev?.count === next?.count && prev?.direction === next?.direction && prev?.id === next?.id ? prev : next));
		};
		measure();
		body.addEventListener("scroll", measure, { passive: true });
		return () => body.removeEventListener("scroll", measure);
	}, [newIds, isHidden, onSeen]);
	return offView;
}

function getRowBoxesQ(ids) {
	return ids.flatMap((id) => {
		const box = document.getElementById(`${ROW_ID_PREFIX_Q}${id}`)?.getBoundingClientRect();
		return box ? [{ id, top: box.top, bottom: box.bottom }] : [];
	});
}

/**
 * The arrivals whose row does not show (isRowShownQ), by side. Both sides → the side below, where arrivals land.
 * @param view - the list body's box; zero high while an open sheet puts the list away
 * @returns `{ count, direction, id }` — `id` the off-view arrival nearest the visible part · null when none
 */
function getOffViewQ(view, rows) {
	if (isListAwayQ(view)) return null;
	const hidden = rows.filter((row) => !isRowShownQ(view, row));
	const below = hidden.filter((row) => row.top >= view.bottom).sort((a, b) => a.top - b.top);
	const above = hidden.filter((row) => row.top < view.bottom).sort((a, b) => b.bottom - a.bottom);
	const [side, direction] = below.length > 0 ? [below, "below"] : [above, "above"];
	return side.length === 0 ? null : { count: side.length, direction, id: side[0].id };
}

// the arrivals whose row shows → seen · none while an open sheet puts the list away
function getInViewIdsQ(view, rows) {
	if (isListAwayQ(view)) return [];
	return rows.filter((row) => isRowShownQ(view, row)).map((row) => row.id);
}

// an open sheet puts the list away: its body is zero high
function isListAwayQ(view) {
	return view.bottom <= view.top;
}

// a row cut by an edge still shows; only one wholly past an edge does not
function isRowShownQ(view, row) {
	return row.top < view.bottom && row.bottom > view.top;
}

// Show on the off-view note → the row in view and focused; the selection stays where it is
function putNewRowInViewQ(id) {
	const row = document.getElementById(`${ROW_ID_PREFIX_Q}${id}`);
	row?.scrollIntoView({ block: "nearest" });
	row?.focus({ preventScroll: true });
}

/**
 * The list's scope words: the plain title, and on a phone the trigger that opens the Sessions view in their place (base.css draws one of the two).
 * The trigger draws its words from `data-words` → the heading's text holds them once at every width.
 */
function ScopeTitleQ({ scope, onOpen }) {
	return (
		<>
			<span className="queue-scope-title" title={scope}>{scope}</span>
			<button type="button" className="btn ghost queue-scope-trigger" aria-label={`Sessions: ${scope}`} title={scope} onClick={onOpen}>
				<span className="queue-scope-words" data-words={scope} />
				<Icon name="chevron-right" size={16} />
			</button>
		</>
	);
}

// the list head's end on a phone (base.css draws both under 640 alone): the bar's Account trigger as its glyph while the bar would draw it, then Orders
function ListHeadEndQ({ queue, items }) {
	const { filter, setFilter } = queue;
	return (
		<>
			{isAccountAxisShownQ(items, filter) && <FilterAxisTriggerQ axis="Account" options={getFilterOptionsQ(items, filter).profile} value={filter.profile} onPick={(profile) => setFilter({ ...filter, profile })} glyph={{ icon: "filter", isApplied: Boolean(filter.profile), className: "queue-account-open" }} />}
			<button type="button" className="btn ghost icon queue-orders-open" aria-label="Orders" title="Orders" onClick={() => queue.setView("orders")}>
				<Icon name="messages-square" size={16} />
			</button>
		</>
	);
}

// the statement on names under the head of every phone view but Sessions and of every sheet; drawn under 640 alone (base.css → .queue-names-note)
function NamesNoteQ() {
	return <p className="fs-meta text-dim queue-names-note">{SESSIONS_Q.STATEMENT.SHORT}</p>;
}

// the phone's one way back from Sessions or Orders (base.css → .queue-view-back)
function ViewBackQ({ queue }) {
	return (
		<button type="button" className="btn ghost icon queue-view-back" aria-label="Back to the list" title="Back to the list" onClick={() => queue.setView("list")}>
			<Icon name="arrow-left" size={16} />
		</button>
	);
}

// the scope the ticks set: All sessions with none, else every ticked name; a tick the rail has not listed yet → its id prefix
function getScopeTitleQ(rows, ids) {
	if (ids.length === 0) return "All sessions";
	return ids.map((id) => rows.find((row) => row.id === id)?.name ?? id.slice(0, SESSION_PREFIX_LENGTH_Q)).join(", ");
}

// the rail's ticks are the session scope → the bar's Account axis shows while it tells items apart, or while applied
function isAccountAxisShownQ(items, filter) {
	return Boolean(filter.profile) || new Set(items.map((item) => item.session.profileLabel)).size > 1;
}

// the open read failed with nothing loaded → Retry reads both parts · the first load ends once every first read settles (spec §4.6 → States)
function ListBodyQ({ queue, items }) {
	const { done, relays } = queue;
	if (queue.list.status === "error") return <QueueFailureQ failure={queue.list.error} onRetry={() => { queue.reload(); done.read(); relays.read(); }} />;
	if (queue.list.data === null || !isThreadSettledQ(done.thread) || !isThreadSettledQ(relays.thread)) return <div className="queue-loading"><LoadingPlaceholder label="the queue" /></div>;
	return (
		<>
			{queue.groups.length > 0 ? <QueueListboxQ queue={queue} items={[...items, ...done.thread.items, ...relays.thread.items]} /> : <ListEmptyQ queue={queue} items={items} />}
			<ListEndQ queue={queue} />
		</>
	);
}

// a first read landed or failed; a later read in flight keeps what shows
function isThreadSettledQ(thread) {
	return thread.status !== "loading" || thread.hasRead === true;
}

// nothing in either part (spec §10): the empty queue, the account filter's no-match, or the ticked sessions' nothing
function ListEmptyQ({ queue, items }) {
	if (items.length === 0) return <EmptyState message="Nothing is waiting for you" hint="An item appears here when a session asks for you." />;
	if (queue.filter.profile) return <EmptyState kind="no-results" onReset={() => queue.setFilter(DEFAULT_FILTER_Q)} />;
	return <EmptyState message="Nothing in this selection" hint={getTickedEmptyQ(queue.sessions)} action={<button type="button" className="btn ghost sm" onClick={queue.sessions.clear}>Show all sessions</button>} />;
}

/**
 * The list's end, one line after the last row (spec §4.6): the open read's next page while it has one, then the Done part's —
 * pressed, never loaded on reaching the end; nothing more → no line.
 */
function ListEndQ({ queue }) {
	const { list } = queue;
	const content = list.data.nextCursor !== null
		? <ShowMoreQ count={list.data.items.length} isBusy={queue.isMoreBusy} onMore={queue.loadMore} />
		: getDoneEndQ(queue, getRowsQ(queue.groups.filter((group) => group.isDone)).length);
	return content && <div className="queue-list-end">{content}</div>;
}

/**
 * The Done part's end (layout §1 → Reads and Show more): a failed read's warning, whose Retry reads each failed read again; else past the cap
 * a line that only the newest show, else Show more on the read whose frontier is newer — first, so it keeps one place — then a refusal cut's line.
 * @param count - the Done rows drawn: a send on its way counts nowhere, so a page of them leaves Show more in place
 */
function getDoneEndQ({ done, relays }, count) {
	const failed = [done, relays].filter((read) => read.thread.status === "error");
	if (failed.length > 0) return <DoneWarningQ text="Done items could not be read." onRetry={() => { for (const read of failed) read.read(); }} />;
	const { refusalCutAt } = relays.thread;
	const more = getDoneMoreQ(done, relays, count);
	if (!refusalCutAt) return more;
	return <>{more}<DoneWarningQ text={`Refusals before ${getEndTimeQ(refusalCutAt)} not listed.`} /></>;
}

// past the cap a line that only the newest show, else Show more; both reads whole → null
function getDoneMoreQ(done, relays, count) {
	const next = getNextDoneReadQ(done, relays);
	if (next === null) return null;
	if (count >= DONE_Q.MAX) return <span className="fs-meta text-dim">{`Showing the ${DONE_Q.MAX} most recent`}</span>;
	return <ShowMoreQ count={count} isBusy={next.thread.status === "loading"} onMore={next.showEarlier} />;
}

// Show more pages the read whose frontier is newer; both whole → null
function getNextDoneReadQ(done, relays) {
	const [itemAt, relayAt] = [getFrontierQ(done.thread), getFrontierQ(relays.thread)];
	if (itemAt === null && relayAt === null) return null;
	return (relayAt ?? -Infinity) > (itemAt ?? -Infinity) ? relays : done;
}

function DoneWarningQ({ text, onRetry }) {
	return (
		<>
			<span className="fs-meta"><span aria-hidden="true" className="text-warn">{`${TONE_GLYPH.warn} `}</span>{text}</span>
			{onRetry && <button type="button" className="btn ghost sm" onClick={onRetry}>Retry</button>}
		</>
	);
}

// spec §10 → List, sessions ticked and nothing from them
function getTickedEmptyQ({ region, selectedIds }) {
	if (selectedIds.length > 1) return "Nothing from the ticked sessions in the queue.";
	return `Nothing from ${getScopeTitleQ(region.data?.sessions ?? [], selectedIds)} in the queue.`;
}

// one tab stop: the current row holds tabindex 0, else the first row; Up / Down / Home / End move the focus and open nothing (spec §11)
function QueueListboxQ({ queue, items }) {
	const rows = getRowsQ(queue.groups);
	const tabStopId = rows.some((row) => row.id === queue.selectedId) ? queue.selectedId : rows[0]?.id;
	const view = { isNameShown: queue.sessions.selectedIds.length !== 1, isAccountShown: new Set(items.map((item) => item.session.profileLabel)).size > 1, tabStopId };
	const onKeyDown = (event) => {
		const nextId = getKeyedRowIdQ(rows, getRowIdQ(event.target), event.key);
		if (nextId === null) return;
		event.preventDefault();
		document.getElementById(`${ROW_ID_PREFIX_Q}${nextId}`)?.focus();
	};
	return (
		<div role="listbox" aria-label="Queue items" className="queue-listbox" onKeyDown={onKeyDown}>
			{queue.groups.map((group) => <QueueGroupQ key={group.key} group={group} queue={queue} view={view} />)}
		</div>
	);
}

/** The row a list key moves to from `fromId` (null → before the first row): Up / Down step (held at the ends), Home / End jump; any other key → null. */
function getKeyedRowIdQ(rows, fromId, key) {
	const index = rows.findIndex((row) => row.id === fromId);
	const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 }[key];
	if (target === undefined || rows.length === 0) return null;
	return rows[Math.min(Math.max(target, 0), rows.length - 1)].id;
}

// a kind band counts its rows; a Done band names its part and its day in the count's place, so a stuck band always says which part is under it (spec §4.6)
function QueueGroupQ({ group, queue, view }) {
	const bandId = `queue-band-${group.key}`;
	const name = group.isDone ? { "aria-label": `${DONE_Q.LABEL}, ${group.label}` } : { "aria-labelledby": bandId };
	const cols = getBandColsQ(group.rows);
	const names = getPageNamesQ(queue);
	return (
		<div role="group" data-cols={cols.join(" ")} {...name}>
			<div id={bandId} className="queue-band">
				{group.isDone ? DONE_Q.LABEL : group.label}
				{group.isDone ? <span className="queue-band-day">{group.label}</span> : <BandCountQ count={group.rows.length} hasMore={queue.list.data.nextCursor !== null} />}
			</div>
			{group.rows.map((row) => (
				<QueueRowQ key={row.id} row={row} names={names} isSelected={row.id === queue.selectedId} isNew={queue.list.newIds.includes(row.id)} cols={cols} view={view} onSelect={queue.selectRow} onOrder={queue.openOrderRow} onSeen={queue.setSeen} />
			))}
		</div>
	);
}

/**
 * Every session the page has loaded (list, Done, relays, Orders, rail) by id prefix → its who, with its id where its name could be mistaken
 * for another's (getConfusableIdsQ); every source reads one name column, the rail's read last. A refusal's id prefixes resolve here (layout §1).
 */
function getPageNamesQ(queue) {
	const sessions = getLoadedSessionsQ(queue);
	const ids = getConfusableIdsQ(sessions);
	return new Map(sessions.map(({ prefix, who }) => [prefix, ids.has(prefix) ? { ...who, idPrefix: prefix } : who]));
}

// each session's keys come from the server beside its texts (owner-views.ts → getSessionKey) → the page keeps no fold of its own
function getLoadedSessionsQ(queue) {
	const items = [...(queue.list.data?.items ?? []), ...(queue.done?.thread.items ?? []), ...(queue.relays?.thread.items ?? []), ...(queue.orders?.thread.items ?? [])];
	const senders = items.filter((item) => item.relay).map(({ relay: { sender } }) => ({ prefix: sender.sessionIdPrefix, who: getSenderWhoQ(sender), key: { ...sender.key, name: sender.key.name ?? sender.key.idPrefix } }));
	const views = items.map(({ session }) => ({ prefix: session.sessionIdPrefix, who: getSessionWhoQ(session), key: session.key }));
	const rail = (queue.sessions?.region?.data?.sessions ?? []).map((row) => ({ prefix: row.sessionIdPrefix, who: getSessionWhoQ(row), key: row.key }));
	return [...senders, ...views, ...rail];
}

/** A registered name's key matching another session's drawn name, start-directory name or id prefix → both ids; two drawn names keyed alike → both ids. */
function getConfusableIdsQ(sessions) {
	const drawn = getKeyOwnersQ(sessions.map(({ prefix, key }) => [key.name, prefix]));
	const owned = getKeyOwnersQ(sessions.flatMap(({ prefix, key }) => [[key.directory, prefix], [key.idPrefix, prefix]]));
	const ids = new Set();
	for (const { prefix, who, key } of sessions) {
		const others = [...(drawn.get(key.name) ?? []), ...(who.isSelfNamed ? (owned.get(key.name) ?? []) : [])].filter((other) => other !== prefix);
		if (others.length > 0) for (const id of [prefix, ...others]) ids.add(id);
	}
	return ids;
}

function getKeyOwnersQ(pairs) {
	const owners = new Map();
	for (const [key, prefix] of pairs) owners.set(key, [...(owners.get(key) ?? []), prefix]);
	return owners;
}

// a who as the page draws it, its id beside it where the page's names hold one
function getPageWhoQ(who, prefix, names) {
	const idPrefix = getPageIdQ(prefix, names);
	return idPrefix === undefined ? who : { ...who, idPrefix };
}

// the id the page's names hold for a prefix (getPageNamesQ); undefined where its name is mistaken for no other
function getPageIdQ(prefix, names) {
	return names?.get(prefix)?.idPrefix;
}

// the 8-character id where a name drawn beside it could be mistaken for another session's
function IdNoteQ({ idPrefix }) {
	return idPrefix === undefined ? null : <span className="font-normal text-dim">{" "}<MachineString>{idPrefix}</MachineString>{" "}</span>;
}

// the column rule (spec §4.2): a band draws the tag and the fact column while one of its loaded rows fills it → then on every row of the band
function getBandColsQ(rows) {
	const cells = rows.map((row) => getRowCellsQ(row, false));
	return [cells.some((cell) => cell.tags.length > 0) && "tag", cells.some((cell) => Boolean(cell.fact)) && "fact"].filter(Boolean);
}

function BandCountQ({ count, hasMore }) {
	return <Badge role="count" fill="tag" title={hasMore ? `${count} loaded, more not loaded yet` : undefined}>{hasMore ? `${count}+` : count}</Badge>;
}

// an order's row shows its entry in Orders, the list staying (spec §9.2); every other row opens its sheet in the list's place
// who, then what (spec §4.2): one line on its band's columns (`cols`), an empty fact cell keeping its width, a row with no tag giving that column to its title; an arrival paints no mark (§4.4)
// a refused relay's row (layout §1) the same, `names` resolving its id prefixes
function QueueRowQ({ row, names = null, isSelected, isNew = false, cols, view, onSelect, onOrder, onSeen }) {
	const { item } = row;
	const cells = getRowCellsQ(row, view.isAccountShown);
	const tip = [cells.fact, ...cells.extras].filter(Boolean).join(" · ");
	const at = getRowAtQ(row);
	return (
		<div id={`${ROW_ID_PREFIX_Q}${row.id}`} role="option" aria-selected={isSelected} tabIndex={row.id === view.tabStopId ? 0 : -1}
			aria-label={getRowLabelQ(row, cells, view.isNameShown, names)} title={tip || undefined} className={row.isDone ? "queue-row queue-row--done" : "queue-row"}
			onFocus={isNew ? () => onSeen?.(row.id) : undefined} onClick={() => (getRowKindQ(row) === "Order" ? onOrder(row) : onSelect(row.id))}>
			{/* a refusal has no item → its cell drawn empty, the column kept */}
			<span className="queue-row-id">{item && <MachineString>{getItemNumberQ(item)}</MachineString>}</span>
			{view.isNameShown && <span className="queue-row-who"><RowWhoQ row={row} names={names} /></span>}
			{getRowTitleQ(row, view.isNameShown, names)}
			{/* no tag on this row → no cell: its title takes the band's tag column too (base.css) */}
			{cols.includes("tag") && cells.tags.length > 0 && <span className="queue-row-tag"><RowTagsQ tags={cells.tags} /></span>}
			{cols.includes("fact") && <span className="queue-row-fact">{cells.fact}</span>}
			<span className="queue-row-age" title={formatKstDateTime(at)}>{getRowAgeQ(at)}</span>
			{/* a display class → Icon sets no inline display, so the phone's rule can leave the chevron out */}
			<Icon name="chevR" size={16} className="queue-row-chevron block" />
		</div>
	);
}

// the queue item's number as the terminal speaks it → `#839`
function getItemNumberQ(item) {
	return `#${item.id}`;
}

// a refusal's sender and recipients by name where `names` holds one, else by id prefix; `reason` the reason's name alone, its sentence the sheet's
function getRefusalEndsQ(refusal, names) {
	const who = getPrefixWhoQ(refusal.senderIdPrefix, names);
	const sender = getWhoLabelQ(who);
	const toWho = getRefusalToQ(refusal, names);
	const to = getWhoLabelQ(toWho);
	return { who, sender, toWho, to, reason: getRelayRefusalLineQ(refusal.reason, { sender, recipient: to }).name };
}

function getPrefixWhoQ(prefix, names) {
	return names.get(prefix) ?? { name: prefix, isSelfNamed: false };
}

// `meadow`, `3 sessions`, or with none resolved `1 unknown recipient` — only one session's own name can be self-named
function getRefusalToQ(refusal, names) {
	const [first, ...rest] = refusal.recipientIdPrefixes;
	if (first === undefined) return { name: `${refusal.unresolvedCount ?? 0} unknown ${refusal.unresolvedCount === 1 ? "recipient" : "recipients"}`, isSelfNamed: false };
	return rest.length > 0 ? { name: `${rest.length + 1} sessions`, isSelfNamed: false } : getPrefixWhoQ(first, names);
}

// one cut line, the whole name in its tooltip · a name the session wrote → the page's own mark beside it, outside the cut and the session's text
function RowWhoQ({ row, names }) {
	const who = getRowWhoQ(row, names);
	return (
		<>
			<span className="queue-row-name" title={getWhoLabelQ(who)}>{who.name}</span>
			{who.isSelfNamed && <span className="queue-row-mark" title="self-named" aria-hidden="true">self</span>}
		</>
	);
}

// the name column in words, as the row's accessible name says it
function getRowNameQ(row, names) {
	return getWhoLabelQ(getRowWhoQ(row, names));
}

// the name column: a refusal's or a relay's sender (spec §9.9), else who the item is from or to — a send to several names no one session
function getRowWhoQ(row, names) {
	if (row.refusal) return getRefusalEndsQ(row.refusal, names).who;
	if (row.item.kind === "relay") return getPageWhoQ(getSenderWhoQ(row.item.relay.sender), row.item.relay.sender.sessionIdPrefix, names);
	if (row.copies.length > 1) return { name: getCopiesNameQ(row.copies), isSelfNamed: false };
	return getPageWhoQ(getSessionWhoQ(row.copies[0].session), row.copies[0].session.sessionIdPrefix, names);
}

// a relay's recipient end: `3 sessions`, or the one session's name with its id where the page's names hold one
function getCopiesToQ(copies, names) {
	const to = { name: getCopiesNameQ(copies), isSelfNamed: false };
	return copies.length > 1 ? to : getPageWhoQ(to, copies[0].session.sessionIdPrefix, names);
}

// one session's name, or `3 sessions` for a send to several
function getCopiesNameQ(copies) {
	return copies.length > 1 ? `${copies.length} sessions` : copies[0].session.name;
}

/**
 * The title cell, one cut line: a relay's leads with its mark — `→ meadow`, or `harbor → meadow` with the name column left out (spec §4.2);
 * a redacted relay's reads `Text redacted`, never its stored title, and a refusal's the reason's name, the queue storing no text (layout §1).
 * An element, not a component → the cell stays a direct child of the row's grid.
 */
function getRowTitleQ(row, isNameShown, names) {
	const { item } = row;
	const from = isNameShown ? null : <RowWhoQ row={row} names={names} />;
	const { idPrefix } = getRowWhoQ(row, names);
	if (row.refusal) {
		const { toWho, reason } = getRefusalEndsQ(row.refusal, names);
		return getArrowTitleQ({ from, idPrefix, to: toWho, text: reason, isQuiet: true });
	}
	if (item.kind !== "relay") return <span className="queue-row-title" title={item.title}>{isNameShown && <IdNoteQ idPrefix={idPrefix} />}{item.title}</span>;
	const isRedacted = item.relay.redaction !== null;
	return getArrowTitleQ({ from, idPrefix, to: getCopiesToQ(row.copies, names), text: getRelayTitleQ(item), isQuiet: isRedacted, tip: isRedacted ? undefined : item.title });
}

// `→ to text`; with the name column left out the sender leads as that column draws it, name and mark outside the cut of the rest; a sender's id leads the arrow
function getArrowTitleQ({ from, idPrefix, to, text, isQuiet, tip }) {
	const ends = (
		<>
			<IdNoteQ idPrefix={idPrefix} />
			<span className="font-normal text-dim">{"→ "}</span>
			{to.name}
			<IdNoteQ idPrefix={to.idPrefix} />
			{" "}
			<span className={isQuiet ? "font-normal text-dim" : undefined}>{text}</span>
		</>
	);
	if (from === null) return <span className="queue-row-title" title={tip}>{ends}</span>;
	return (
		<span className="queue-row-title" title={tip}>
			<span className="queue-row-from">{from}</span>
			<span className="queue-row-ends">{ends}</span>
		</span>
	);
}

// null → a copy without its words (getWordlessCopyQ)
function getRelayTitleQ(item) {
	return item.relay.redaction === null ? item.title : RELAY_REDACTED_Q;
}

/** No registered name → the start-directory name, marked so it never reads as one the session chose. */
function ItemSessionNameQ({ session }) {
	return <>{session.name}{session.isNameRegistered === false && <span className="font-normal text-dim">{" start directory"}</span>}</>;
}

// the tag column: the Approval tag, receipt counts — each the count atom led by its glyph, its words in its title (spec §4.2) —
// or a done item's kind, plain dim text (spec §4.6)
function RowTagsQ({ tags }) {
	return <>{tags.map((tag) => {
		if (tag.narrowText) {
			return (
				<React.Fragment key={tag.text}>
					<Badge fill={tag.badge} className="queue-row-tag-wide">{tag.text}</Badge>
					<Badge fill={tag.badge} className="queue-row-tag-narrow">{tag.narrowText}</Badge>
				</React.Fragment>
			);
		}
		if (tag.badge) return <Badge key={tag.text} fill={tag.badge}>{tag.text}</Badge>;
		if (!tag.glyph) return <span key={tag.text} className="queue-row-kind" title={tag.title}>{tag.text}</span>;
		return (
			<Badge key={tag.word} role="count" fill="tag" title={tag.word}>
				{tag.glyph === "warn" ? <span aria-hidden="true" className="text-warn">{TONE_GLYPH.warn}</span> : getPauseGlyphQ()}
				{tag.count}
			</Badge>
		);
	})}</>;
}

// the age column's 32 (spec §4.2) and a wait on the waiting line: the shared relative time without `ago`, under a minute `now`
function getRowAgeQ(iso) {
	const label = getTimeAgoQ(iso).replace(/ ago$/, "");
	return /^\d+s$/.test(label) ? "now" : label;
}

// every time here is a past one the server stamped → one ahead of this device's clock is just now
function getTimeAgoQ(iso) {
	return formatRelativeTime(iso, Math.max(Date.now(), Date.parse(iso)));
}

// a settled receipt is a mark and a word, no shell (spec §9.4) → the mark rides the text, hidden from screen readers
function RowFactsQ({ facts }) {
	return <>{facts.map((fact, index) => (fact.badge
		? (
			<Badge key={fact.text} fill={fact.badge} title={fact.title}>
				{fact.glyph && getPauseGlyphQ()}
				{fact.text}
				{fact.spoken && <span className="sr-only">{fact.spoken}</span>}
			</Badge>
		)
		: (
			<span key={fact.text}>
				{index > 0 && !facts[index - 1].badge && " · "}
				{fact.mark && <span aria-hidden="true" className={`text-${fact.mark}`}>{`${TONE_GLYPH[fact.mark]} `}</span>}
				{fact.text}
			</span>
		)))}</>;
}

// two solid bars in the badge's ink at the 12 box → reads as a pause at device scale 1, where an outline glyph's hairlines blur grey
function getPauseGlyphQ() {
	return (
		<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
			<rect x="2" y="1.5" width="3" height="9" rx="0.5" fill="currentColor" />
			<rect x="7" y="1.5" width="3" height="9" rx="0.5" fill="currentColor" />
		</svg>
	);
}

/**
 * A list row's cells (spec §4.2, §4.6): `tags` — the Approval tag, receipt counts worst first, or a done item's kind;
 * `fact` — one short fact, a done item's how it ended, or null;
 * `extras` — the account, a start directory's mark and an order's or an answer's images, in the row's title and accessible name only.
 */
function getRowCellsQ(row, isAccountShown) {
	if (row.refusal) return { tags: [{ text: "Refused" }], fact: DONE_KIND_Q.relay, extras: [] };
	const { item, copies } = row;
	const extras = [
		isAccountShown && item.session.profileLabel, copies.length === 1 && item.session.isNameRegistered === false && "start directory", getImagesWordQ(item), item.relay?.hop > 0 && `passed on, hop ${item.relay.hop}`,
	].filter(Boolean);
	if (row.isDone) return { tags: [item.kind === "relay" ? getRelayEndTagQ(copies) : getEndQ(item)], fact: DONE_KIND_Q[item.kind], extras };
	if (item.status === "open" && item.kind === "decision") {
		const count = (item.options ?? []).length;
		const fact = item.scanApproval ? getScanFactQ(item) : `${count} ${count === 1 ? "option" : "options"}`;
		return { tags: item.isApprovalClass ? [{ text: "Approval", badge: "tag", narrowText: getScanEndFactQ(item) }] : [], fact, extras };
	}
	if (item.status === "open" && item.kind === "report") return { tags: [], fact: null, extras };
	return { tags: getReceiptTagsQ(copies), fact: getDeliveryFactQ(item, copies), extras };
}

/**
 * How a done item ended (spec §4.6) as `{ text, word?, title? }`: the owner's removal or send, then an answer outside the page, then one on it —
 * whatever status followed — then a withdraw; any other end is a report marked read.
 */
function getEndQ(item) {
	const ownerEnd = getOwnerEndQ(item);
	if (ownerEnd !== null) return ownerEnd;
	if (item.scanApproval) return getScanEndTagQ(getScanStateQ(item));
	if (item.isAnsweredOutside) return { text: "Answered", title: "Answered outside the Queue page." };
	if (item.answeredAt && item.kind === "report") return { text: "Replied" };
	if (item.answeredAt) return { text: item.answer?.code ? `Answer ${item.answer.code}` : "Answered", title: ANSWER_ROUTE_LABEL_Q[item.answerRecord?.route] };
	if (item.status === "withdrawn") return item.withdrawReason === "prompt_closed" ? WITHDRAWN_END_Q.monitor : WITHDRAWN_END_Q.session;
	return { text: "Read" };
}

// who withdrew it, in words: `text` fits the 80 tag cell, `word` is the row's accessible name and the sheet's end line — no hover carries it
const WITHDRAWN_END_Q = Object.freeze({
	session: Object.freeze({ text: "Withdrawn", word: "Withdrawn by the session" }),
	monitor: Object.freeze({ text: "Withdrawn", word: "Withdrawn by the monitor" }),
});

// the owner's own end of an item, `text` and `word` as WITHDRAWN_END_Q's; not ended by the owner → null
function getOwnerEndQ(item) {
	if (item.withdrawReason === "owner_removed") return { text: "Removed", word: "Removed by you" };
	if (item.withdrawReason !== "owner_sent_on") return null;
	const toId = item.sentOn?.toId ?? null;
	return { text: "Sent on", word: `Sent to another session${toId === null ? "" : ` as #${toId}`}` };
}

// how a Done relay ended (layout §1), said in lower case in its accessible name (`word`)
function getRelayEndTagQ(copies) {
	const text = getRelayEndWordQ(copies);
	return { text, word: text.toLowerCase() };
}

// every copy received, every copy lapsed, or of several how many lapsed · `isCounted` → the sheet's form, how many of each (`2 received, 1 lapsed`)
function getRelayEndWordQ(copies, isCounted = false) {
	const lapsed = copies.filter((copy) => copy.relay.lapsedAt !== null).length;
	if (lapsed === 0) return RECEIPT_Q.received;
	if (lapsed === copies.length) return RELAY_LAPSED_Q;
	return isCounted ? `${copies.length - lapsed} received, ${lapsed} lapsed` : `${lapsed} lapsed`;
}

function getImagesWordQ(item) {
	const attachments = item.attachments ?? [];
	const images = attachments.filter(isDrawnQ).length;
	const files = attachments.length - images;
	const words = [images > 0 && `${images} ${images === 1 ? "image" : "images"}`, files > 0 && `${files} ${files === 1 ? "file" : "files"}`].filter(Boolean);
	return words.length > 0 && words.join(", ");
}

// an answer's route and code; an order or relay to several sessions → received of sent
function getDeliveryFactQ(item, copies) {
	if (item.kind === "decision") return ["Answer", item.answer?.code].filter(Boolean).join(" ");
	if (copies.length > 1) return `${getReceiptCountQ(copies.map(getReceiptQ), "received")} of ${copies.length}`;
	return item.kind === "relay" ? "Relay" : "Order";
}

// what is not plain waiting, as `{ glyph, count, word }` — one copy reads `⚠ 1` or `⏸ 1`
function getReceiptTagsQ(copies) {
	const receipts = copies.map(getReceiptQ);
	return RECEIPT_TAGS_Q.map(({ glyph, receipt }) => ({ glyph, count: getReceiptCountQ(receipts, receipt), word: RECEIPT_Q[receipt].toLowerCase() }))
		.filter((tag) => tag.count > 0)
		.map((tag) => ({ ...tag, word: `${tag.count} ${tag.word}` }));
}

function getReceiptFactQ(receipt) {
	if (receipt === "received") return { text: RECEIPT_Q.received, mark: "ok" };
	if (receipt === "nextTurn") return getNextTurnFactQ();
	return { text: RECEIPT_Q[receipt], badge: receipt === "notYet" ? "tag" : "warn" };
}

/**
 * The receipt of one copy: `received` once its session acknowledged it; `notReceived` once the queue recorded it did not get there
 * (unacked, expired, or the set canResend names) — never a relay's: short of a lapse, which leaves the list, no relay copy failed (spec §9.9);
 * `missed` in every state getMissedStateQ names, whatever its session does now;
 * `notReachable` while an answered or held copy's session is not reachable, `nextTurn` while it is live and does not listen;
 * `ended` once the owner removed it or sent it on: its words are getOwnerEndQ's;
 * every other state → `notYet` (delivering → being taken now; an ended session's copy → a resume starts it).
 */
function getReceiptQ(item) {
	if (getOwnerEndQ(item) !== null) return "ended";
	if (item.status === "delivered") return "received";
	if (item.canResend || (item.kind !== "relay" && (item.status === "unacked" || item.status === "expired"))) return "notReceived";
	if (getMissedStateQ(item) !== null) return "missed";
	if ((item.status === "answered" || item.status === "held") && isNotListeningQ(item.session)) return item.session.state === "stale" ? "notReachable" : "nextTurn";
	return "notYet";
}

/**
 * Where an item stands that its session missed a delivery of (item.misses, the server's count for the current attempt):
 * `waiting` for its next delivery · `delivering` again, that delivery's ack window open · `lapsed`, its last delivery over and not settled yet
 * · `stopped`, a relay offered no more.
 * null → no miss, an item waiting on an ended session, a received one, or an answer or order offered no more (`notReceived`).
 */
function getMissedStateQ(item) {
	if (item.misses.count === 0) return null;
	if (item.status === "delivering") return item.isDeliveryWindowOpen ? "delivering" : "lapsed";
	if (item.status === "unacked") return item.kind === "relay" ? "stopped" : null;
	return item.status === "answered" && item.session.state !== "exited" ? "waiting" : null;
}

// number + kind + session + title + tag + fact + extras + age → `#839, Decision from harbor: <title>, Approval, 3 options, posted 9m ago`
// a done row's tag is its kind, already said first → `#802, Report from atrium: <title>, Read, ended 1h ago`
// a relay names both ends whatever the ticks → `#412, Relay from quartz to meadow: <title>, sent 2m ago` (spec §9.9)
// a refusal its two ends and the reason's name → `Refused relay from harbor to meadow: Too many to one session, 3m ago` (layout §1)
function getRowLabelQ(row, cells, isNameShown, names) {
	if (row.refusal) {
		const { sender, to, reason } = getRefusalEndsQ(row.refusal, names);
		return `${REFUSED_KIND_Q} from ${sender} to ${to}: ${reason}, ${getTimeAgoQ(row.refusal.at)}`;
	}
	const { item } = row;
	const kind = getRowKindQ(row);
	const tags = cells.tags.map((tag) => tag.word ?? tag.text);
	const age = `${getAgeVerbQ(row)} ${getTimeAgoQ(getRowAtQ(row))}`;
	const title = item.kind === "relay" ? getRelayTitleQ(item) : item.title;
	const lead = `${kind}${getLabelEndsQ(row, isNameShown, names)}`;
	const cellWords = [...tags, cells.fact].filter((word) => word !== kind);
	const parts = [getItemNumberQ(item), title === null ? lead : `${lead}: ${title}`, ...cellWords, ...cells.extras, age].filter(Boolean);
	return parts.join(", ");
}

function getLabelEndsQ(row, isNameShown, names) {
	if (row.item.kind === "relay") return ` from ${getRowNameQ(row, names)} to ${getWhoLabelQ(getCopiesToQ(row.copies, names))}`;
	return isNameShown ? ` from ${getRowNameQ(row, names)}` : "";
}

function getAgeVerbQ(row) {
	if (row.item.kind === "relay") return "sent";
	return row.isDone ? "ended" : "posted";
}

// a done row's time is its last act, every other row's its post
function getRowAtQ(row) {
	return row.isDone ? getDoneAtQ(row) : row.item.askedAt;
}

// a done row names its kind, a refusal's `Refused relay`; on the open list a decision or report out of open is an answer or an order on its way
function getRowKindQ(row) {
	if (row.refusal) return REFUSED_KIND_Q;
	return row.isDone ? DONE_KIND_Q[row.item.kind] : getKindWordQ(row.item);
}

function getKindWordQ(item) {
	if (item.kind === "decision") return item.status === "open" ? "Decision" : "Answer";
	if (item.kind === "report" && item.status === "open") return "Report";
	return item.kind === "relay" ? "Relay" : "Order";
}

// the status line: the last act's result or a read's note · a line naming an order carries a quiet Show that opens the order view at it
// the off-view note follows the scroll, so it stays out of the live region: only reads and acts are announced
function ListFootQ({ queue, offView = null, onShowNew }) {
	const { text, orderId = null } = getStatusLineQ(queue.status);
	return (
		<span className="queue-status-line">
			<span role="status" className="queue-status">{text}</span>
			{orderId !== null && <button type="button" className="btn ghost sm" onClick={() => queue.openOrderRow({ id: orderId })}>Show</button>}
			{offView && <span className="queue-status-new fs-meta text-dim">{`${offView.count} new ${offView.direction}`}</span>}
			{offView && <button type="button" className="btn ghost sm" aria-label={`Show the new item ${offView.direction}`} onClick={() => onShowNew(offView.id)}>Show</button>}
		</span>
	);
}

// the page's status as `{ text, orderId? }`: a plain line is a string, a line backing Show names its order (getActionStatusQ)
function getStatusLineQ(status) {
	return typeof status === "string" ? { text: status } : status;
}

function ShowMoreQ({ count, isBusy, onMore }) {
	return <BusyButtonQ className="btn ghost sm" label="Show more" busyLabel="Loading…" title={`${count} items loaded`} isBusy={isBusy} onPress={onMore} />;
}

// in progress → focusable, its rank's rest look and the -ing label; a press does nothing until it settles (spec §12.5)
function BusyButtonQ({ className, label, busyLabel, title, isBusy, onPress }) {
	return (
		<button type="button" className={className} aria-disabled={isBusy || undefined} aria-busy={isBusy || undefined} title={title} onClick={isBusy ? undefined : onPress}>
			{isBusy ? busyLabel : label}
		</button>
	);
}

// spec §4.1 → Bar: the Account trigger, drawn by the list card only while it tells items apart or is applied
function QueueFilterBarQ({ items, filter, onFilter }) {
	const options = getFilterOptionsQ(items, filter);
	return (
		<FilterBar label="Queue filters" isApplied={Boolean(filter.profile)} onReset={() => onFilter(DEFAULT_FILTER_Q)}>
			<FilterAxisTriggerQ axis="Account" options={options.profile} value={filter.profile} onPick={(profile) => onFilter({ ...filter, profile })} />
		</FilterBar>
	);
}

// One radio axis — "" (All) is a real option, so the trigger always names the value in force; `glyph` → FilterTrigger's icon form
function FilterAxisTriggerQ({ axis, options, value, onPick, glyph }) {
	const label = options.find((option) => option.key === value)?.label ?? value;
	return <FilterTrigger axis={axis} value={label} options={options} chosenKeys={[value]} onPick={onPick} {...glyph} />;
}

/** The opened row's sheet in the list's place: the item as a one-page report, or the item that just left the queue; nothing opened → nothing. */
function QueueSheetQ({ queue }) {
	const { sheet } = queue;
	if (sheet.kind !== "item" && sheet.kind !== "left") return null;
	const row = getRowQ(queue.groups, sheet.id);
	if (row?.refusal) return <RefusedSheetQ key={sheet.id} refusal={row.refusal} queue={queue} />;
	return <ItemSheetQ key={getFoldKeyQ(sheet.item)} item={sheet.item} copies={row?.copies ?? sheet.copies} queue={queue} cliPath={queue.list.data?.cliPath} hasLeft={sheet.kind === "left"} isDone={sheet.kind === "item" && row?.isDone === true} />;
}

/**
 * One item on the sheet: head (the way back, kind and session, the stepping), body (the date line, title, text, kind block, state lines), foot (the composer, drawn only while it holds something).
 * Its own card markup: the head's h2 sits between two buttons, which the Card head's title slot cannot hold.
 * @param copies - the row's copies: a relay to several sessions → one per recipient
 * @param cliPath - the installed queue CLI the server resolved (GA_ROOT-aware)
 * @param isDone - a row under a Done band → read-only: no delivery lines, the foot how and when it ended (spec §4.6)
 */
function ItemSheetQ({ item, copies = [item], queue, cliPath, hasLeft = false, isDone = false }) {
	const scanRead = useScanReadQ(item, queue.reload);
	const draft = getShownDraftQ(queue.drafts[item.id] ?? {}, item, scanRead);
	const { isBusy, error } = getItemBusyQ(queue.busy, item);
	const kind = isDone ? DONE_KIND_Q[item.kind] : getKindWordQ(item);
	const names = getPageNamesQ(queue);
	const foot = getSheetFootQ({ item, copies, draft, queue, isBusy, error, hasLeft, isDone });
	return (
		<div className="card queue-pane queue-sheet">
			<SheetHeadQ queue={queue} item={item}><LetterheadQ item={item} copies={copies} kind={kind} note={getNameNoteQ(item.session, queue, names)} names={names} /></SheetHeadQ>
			<div className="card-bar"><NamesNoteQ /><LandedClosedQ queue={queue} /></div>
			<div className="card-body" tabIndex={-1}>
				<SheetBodyQ item={item} copies={copies} busy={queue.busy} rails={queue.sessions?.region.data?.sessions ?? []} draft={draft} onDraft={(patch) => queue.setDraft(item.id, { ...patch, error: null })} cliPath={cliPath} hasLeft={hasLeft} isDone={isDone} scanRead={scanRead} />
			</div>
			{foot !== null && <div className="card-foot">{foot}</div>}
		</div>
	);
}

function getSheetFootQ({ item, copies, draft, queue, isBusy, error, hasLeft, isDone }) {
	if (item.kind === "relay") return <RelayFootQ copies={copies} busy={queue.busy} onRedact={queue.redact} onReread={queue.rereadLists} hasLeft={hasLeft} isDone={isDone} />;
	if (isDone) return <EndLineQ item={item} error={error} />;
	if (hasLeft) return <LeftQueueLineQ error={error} />;
	// on its way with no act allowed and no error → no foot; the body's state lines say where it stands
	if (item.status !== "open" && !item.canResend && !item.canRemove && !item.canSendOn && !error) return null;
	return <SheetFootQ item={item} draft={draft} queue={queue} isBusy={isBusy} error={error} />;
}

// `Read · Nov 19 14:30` — one line, nothing to act on; the day in a Done band's form · `error` → an act refused because the item had ended
function EndLineQ({ item, error }) {
	const end = getEndQ(item);
	return (
		<div className="queue-composer">
			<p className="fs-meta text-dim" title={end.title}>{`${end.word ?? end.text} · ${getEndTimeQ(getDoneAtQ({ item }))}`}</p>
			{error && <ToneLineQ tone="crit" role="alert" isTextToned>{error}</ToneLineQ>}
		</div>
	);
}

// a Done band's day form → `Nov 19 14:30`
function getEndTimeQ(iso) {
	return `${getMonthDayQ(formatKstDate(iso))} ${formatKstTime(iso)}`;
}

/**
 * A relay's foot (layout §2): §4.5's note line — never a field, an ink button or a send; its one act, a quiet `Redact text`
 * at the line's end while a copy holds its text, confirmed over the sheet.
 * @param busy - the page's acts → a relay opened again before the page has read its redaction reads as redacted (isRedactedQ)
 * @param onRedact - redacts the copies, each one's answer returned
 * @param onReread - both list parts read again once a redaction settles → the row and the sheet show the redaction line
 * @param isDone - every copy ended → how and when in place of the read-only note
 */
function RelayFootQ({ copies, busy, onRedact, onReread, hasLeft = false, isDone = false }) {
	const redaction = useRelayRedactionQ(onRedact, onReread, () => SHEET_TITLE_ID_Q);
	const kept = copies.filter((copy) => !isRedactedQ(copy, busy));
	const isRedacted = redaction.isRedacted || (kept.length === 0 && copies.some((copy) => copy.relay.redaction === null));
	return (
		<div className="queue-composer">
			<div className="queue-note">
				<div className="queue-note-text" role="status"><RelayNoteQ copies={copies} hasLeft={hasLeft} isRedacted={isRedacted} isDone={isDone} /></div>
				{!hasLeft && !isRedacted && kept.length > 0 && <button type="button" className="btn ghost sm" onClick={() => redaction.ask({ id: copies[0].id, item: copies[0], copies })}>Redact text</button>}
			</div>
			{redaction.target !== null && <RedactConfirmQ redaction={redaction} />}
		</div>
	);
}

// the row gone, then a redaction just done (until the sheet shows another item and the page has read it), then how it ended, else that it needs nothing;
// one copy offered no more → no promise that it arrives
function RelayNoteQ({ copies, hasLeft, isRedacted, isDone }) {
	if (hasLeft) return <ToneLineQ tone="info"><span className="text-dim">This relay left the list.</span></ToneLineQ>;
	if (isRedacted) return <ToneLineQ tone="ok"><span className="text-dim">Text redacted.</span></ToneLineQ>;
	if (isDone) return <p className="fs-meta text-dim">{`${getRelayEndWordQ(copies, true)} · ${getEndTimeQ(getRelayEndAtQ(copies))}`}</p>;
	if (copies.some((copy) => getMissedStateQ(copy) === "stopped")) return <p className="fs-meta text-dim">Read-only.</p>;
	return <p className="fs-meta text-dim">{`Read-only. It reaches ${copies.length > 1 ? "each session" : copies[0].session.name} by itself.`}</p>;
}

// the last copy's end
function getRelayEndAtQ(copies) {
	return copies.map((copy) => getRelayOutcomeQ(copy).at).reduce((last, at) => (Date.parse(at) > Date.parse(last) ? at : last));
}

/**
 * The way back (its arrival count in its name, painted beside the glyph-only square) · the item's queue number · the h2 (`children`) · the position and previous / next (spec §4.3, §12.5);
 * a relay that left the list draws its arrows aria-disabled.
 * @param item - the sheet's item; a refusal has none → no number
 */
function SheetHeadQ({ queue, item = null, children }) {
	const { steps } = queue;
	const arrived = queue.list.newIds.length;
	const isStepless = isRelayLeftQ(queue.sheet);
	const getStepProps = (id) => (isStepless ? { "aria-disabled": true } : { disabled: id === null, onClick: () => queue.selectRow(id) });
	return (
		<div className="card-head queue-sheet-head">
			<span className="queue-back">
				<button type="button" className="btn ghost sm icon" aria-label={arrived > 0 ? `Back to the list, ${arrived} new in the list` : "Back to the list"} title="Back to the list (Esc)" onClick={queue.back}>
					<Icon name="arrow-left" size={16} />
				</button>
				{arrived > 0 && <span aria-hidden="true"><Badge fill="solid">{arrived}</Badge></span>}
			</span>
			{item !== null && <span className="queue-sheet-id"><MachineString>{getItemNumberQ(item)}</MachineString></span>}
			<h2 className="card-title">{children}</h2>
			<span className="queue-steps">
				{steps.index >= 0 && <span className="fs-meta text-dim tabular-nums">{`${steps.index + 1} of ${steps.count}`}</span>}
				<button type="button" className="btn ghost sm icon" aria-label="Previous item" title="Previous item" {...getStepProps(steps.prevId)}><Icon name="chevron-up" size={16} /></button>
				<button type="button" className="btn ghost sm icon" aria-label="Next item" title="Next item" {...getStepProps(steps.nextId)}><Icon name="chevron-down" size={16} /></button>
			</span>
		</div>
	);
}

/** Visible only where it tells two apart `{ idPrefix, account }`: the 8-character id where the page's names hold one (getPageNamesQ), the account while items span accounts (spec §4.3, §9.1). */
function getNameNoteQ(session, queue, names) {
	const items = queue.list.data?.items ?? [];
	const isManyAccounts = new Set(items.map((item) => item.session.profileLabel)).size > 1;
	return { idPrefix: getPageIdQ(session.sessionIdPrefix, names), account: (isManyAccounts && session.profileLabel) || undefined };
}

// the head's h2 content: read as `Decision from harbor`; the session's name, account, directory and id ride its title, so a cut name stays whole there ·
// a relay's two ends, read as `Relay from quartz to meadow`: the sheet's Who lines carry their facts (spec §9.9)
function LetterheadQ({ item, copies = [item], kind, note = {}, names = null }) {
	const { session } = item;
	if (item.kind === "relay") {
		const from = getPageWhoQ(getSenderWhoQ(item.relay.sender), item.relay.sender.sessionIdPrefix, names);
		return <RelayLetterheadQ kind={kind} from={from} to={getCopiesToQ(copies, names)} />;
	}
	const where = [session.name, session.profileLabel, session.cwd, session.id].filter(Boolean).join(" · ");
	return (
		<span className={`queue-letter${note.idPrefix !== undefined ? " has-id" : ""}`}>
			<Badge fill="tag">{kind}</Badge>
			<span className="sr-only">{" from "}</span>
			<span className="queue-letter-name" title={where}>
				<WhoNameQ who={getSessionWhoQ(session)}><span className="queue-letter-text"><ItemSessionNameQ session={session} /></span></WhoNameQ>
				{note.idPrefix !== undefined && <span className="queue-letter-id"><IdNoteQ idPrefix={note.idPrefix} /></span>}
				{note.account && <span className="queue-letter-note">{`${note.idPrefix === undefined ? " " : ""}· ${note.account}`}</span>}
			</span>
		</span>
	);
}

// a relay's two ends, sent or refused: each `who` its name, the page's mark, then its id where the page's names hold one
function RelayLetterheadQ({ kind, from, to }) {
	return (
		<span className={`queue-letter${from.idPrefix !== undefined || to.idPrefix !== undefined ? " has-id" : ""}`}>
			<Badge fill="tag">{kind}</Badge>
			<span className="sr-only">{" from "}</span>
			<span className="queue-letter-name">
				<WhoNameQ who={from} />{getIdTailQ(from)}
				<span aria-hidden="true" className="font-normal text-dim">{" → "}</span><span className="sr-only">{" to "}</span>
				<WhoNameQ who={to} />{getIdTailQ(to)}
			</span>
		</span>
	);
}

// a name drawn as the session wrote it, the page's (self-named) its own element beside it · `children` the name's element where the caller draws its own
function WhoNameQ({ who, className, children = <span className={className}>{who.name}</span> }) {
	return <>{children}{who.isSelfNamed && <SelfNamedQ />}</>;
}

// the session a foot's sentence names, as the letterhead draws it: a start directory's label inside the name, kept whole, the page's mark beside it
function FootNameQ({ session }) {
	return <WhoNameQ who={getSessionWhoQ(session)}><NoWrap><ItemSessionNameQ session={session} /></NoWrap></WhoNameQ>;
}

// the page's mark on a name the session wrote: one look wherever drawn, whole (pre), never joined into the name's text
function SelfNamedQ() {
	return <span className="queue-letter-self font-normal text-dim">{" (self-named)"}</span>;
}

function getIdTailQ({ idPrefix }) {
	return idPrefix === undefined ? "" : ` · ${idPrefix}`;
}

// a send to several reads received of sent → `1 of 3 received`
function LetterheadFactsQ({ item, copies = [item] }) {
	if (copies.length > 1) return <RowFactsQ facts={[{ text: `${getDeliveryFactQ(item, copies)} received` }]} />;
	const facts = item.status === "open" ? getOpenFactsQ(item) : [getReceiptFactQ(getReceiptQ(item))];
	return facts.length > 0 ? <RowFactsQ facts={facts} /> : null;
}

// the row's fact, then its tag → `2 options` [Approval]
function getOpenFactsQ(item) {
	const { fact, tags } = getRowCellsQ({ item, copies: [item] }, false);
	return [...(fact ? [{ text: fact }] : []), ...tags];
}

// a relay's time is its send, its verb visible: it carries no answer (spec §9.9)
function LetterheadTimeQ({ item }) {
	const isRelay = item.kind === "relay";
	const isAnswered = !isRelay && item.status !== "open" && item.answeredAt;
	const verb = isRelay ? "Sent" : isAnswered ? "Answered" : "Posted";
	const time = getDatedTimeQ(isAnswered ? item.answeredAt : item.askedAt);
	const record = isAnswered ? getAnswerLineQ(item) : null;
	return (
		<span className="fs-meta text-faint tabular-nums" title={record && !record.isOutside ? record.text : `${verb} ${time}`}>
			<span className={isRelay ? undefined : "sr-only"}>{`${verb} `}</span>{time}
		</span>
	);
}

// `2026-11-12 21:20 KST` — the label is the display zone's own at that time (KST in Asia/Seoul, EST or EDT in America/New_York)
function getDatedTimeQ(iso) {
	return `${getDateTimeQ(iso)} ${tzShortLabel(new Date(iso))}`;
}

// `2026-11-12 21:20`
function getDateTimeQ(iso) {
	return `${formatKstDate(iso)} ${formatKstTime(iso)}`;
}

// a done item's delivery lines (receipt, pull, not received) belong to In delivery → its sheet keeps the answer record alone
// a secret approval draws its card in the text's place: the item body's facts are the card's rows, so the body stays in the answered fold
// a permission prompt draws its card in the text's place too: its body is the server's fixed words, and the card has its own
function SheetBodyQ({ item, copies = [item], busy, rails = [], draft, onDraft, cliPath, hasLeft = false, isDone = false, scanRead = EMPTY_SCAN_READ_Q }) {
	const isAnsweredDecision = item.kind === "decision" && Boolean(item.answeredAt);
	return (
		<div className="queue-sheet-body">
			<p className="queue-date-line">
				<span className="queue-date-facts">{isDone ? item.kind === "relay" && <RelayEndFactQ item={item} copies={copies} /> : <LetterheadFactsQ item={item} copies={copies} />}</span>
				<LetterheadTimeQ item={item} />
			</p>
			{item.kind === "relay" ? <RelayBlockQ item={item} copies={copies} busy={busy} rails={rails} isDone={isDone} /> : (
				<>
					<h3 className="queue-sheet-title">{item.title}</h3>
					<SentOnFromLineQ item={item} />
					{item.scanApproval && <ScanCardQ item={item} read={scanRead} />}
					{item.prompt && <PromptCardQ item={item} isOver={isDone || hasLeft} />}
					{isAnsweredDecision ? <YourAnswerQ item={item} isDone={isDone} /> : !item.scanApproval && !item.prompt && <ItemTextQ item={item} />}
					{item.kind === "decision" && item.status === "open" && <OptionsQ item={item} draft={draft} onDraft={onDraft} isOnlySafe={isScanClosedQ(item, scanRead)} />}
					{isDone ? <AnswerLineQ item={item} /> : <CardStateQ item={item} cliPath={cliPath} />}
					{isAnsweredDecision && <OriginalQuestionQ item={item} />}
					{item.resumes.length > 0 && <ResumeRecordListQ resumes={item.resumes} profileLabel={item.session.profileLabel} />}
				</>
			)}
		</div>
	);
}

/**
 * A secret approval's request on the page: the list read's state, its expiry judged against now on each read and on open.
 * The recommended option is the server's Decline → an answer with it declined, any other approved; no copy of the server's codes.
 * @returns "pending" | "expired" | "gone" | "approved" | "ended" | "declined" | "withdrawn" | "withdrawn_by_monitor" | "removed"; null on any other item
 */
function getScanStateQ(item, now = Date.now()) {
	const facts = item.scanApproval;
	if (!facts) return null;
	if (item.status === "withdrawn") return SCAN_WITHDRAWAL_Q[item.withdrawReason] ?? "withdrawn";
	if (item.answeredAt) return item.answer?.code === item.recommendedCode ? "declined" : getApprovedStateQ(facts, now);
	if (facts.state !== "pending") return "gone";
	return Date.parse(facts.expiresAt) <= now ? "expired" : "pending";
}

// no end note from the store → used, expired or dropped by a restart read alike once the window is over
function getApprovedStateQ(facts, now) {
	return facts.state === "approved" && Date.parse(facts.expiresAt) > now ? "approved" : "ended";
}

// an open row's fact: its line count while the request waits, else how it ended
function getScanFactQ(item) {
	const state = getScanStateQ(item);
	if (state === "expired") return "Expired";
	if (state !== "pending") return "Gone";
	const count = item.scanApproval.lineCount;
	return `${count} ${count === 1 ? "line" : "lines"}`;
}

// an ended request's fact → the tag's word where the list leaves the fact cell out (base.css → .queue-row-tag-narrow)
function getScanEndFactQ(item) {
	const state = getScanStateQ(item);
	return state === "expired" || state === "gone" ? getScanFactQ(item) : undefined;
}

// a done request's tag `{ text, word? }`: a withdrawal names who withdrew it; the monitor's fixed words stay on the sheet (getScanEndLineQ)
function getScanEndTagQ(state) {
	if (state === "declined") return { text: "Declined" };
	if (state === "withdrawn_by_monitor") return WITHDRAWN_END_Q.monitor;
	return state === "withdrawn" ? WITHDRAWN_END_Q.session : { text: "Approved" };
}

// Approve opens only on a waiting request whose lines are on screen
function isScanClosedQ(item, read) {
	return Boolean(item.scanApproval) && (getScanStateQ(item) !== "pending" || read.status !== "ready");
}

// a closed option is never the picked one → the options and the foot read nothing picked (layout §3 → conflict on approve)
function getShownDraftQ(draft, item, read) {
	return isClosedOptionQ(item, draft.code, isScanClosedQ(item, read)) ? { ...draft, code: undefined } : draft;
}

// the lines off screen → every option but the recommended Decline closed
function isClosedOptionQ(item, code, isOnlySafe) {
	return isOnlySafe && code !== undefined && code !== item.recommendedCode;
}

/**
 * The owner read of a waiting request's captured lines, made when its sheet opens. Held in this sheet's state alone →
 * dropped once the request stops waiting or the sheet closes; never the list, the URL, storage or a log.
 * @param onGone - re-reads the list: a 409 means the store no longer holds the request, so its state shows without waiting for the next check
 * @returns `{ status: "loading" | "ready" | "failed", data, retry }`
 */
function useScanReadQ(item, onGone) {
	const isPending = getScanStateQ(item) === "pending";
	const [read, setRead] = useStateQ(EMPTY_SCAN_READ_Q);
	const [attempt, setAttempt] = useStateQ(0);
	const latestOnGone = useRefQ(onGone);
	latestOnGone.current = onGone;
	useEffectQ(() => {
		setRead(EMPTY_SCAN_READ_Q);
		if (!isPending) return undefined;
		let isLive = true;
		readScanLinesQ(item.id).then(({ isGone, ...next }) => {
			if (!isLive) return;
			setRead(next);
			if (isGone) latestOnGone.current();
		});
		return () => { isLive = false; };
	}, [item.id, isPending, attempt]);
	return { ...read, retry: () => setAttempt((count) => count + 1) };
}

// the route answers private, no-store, and the one service worker, the notification worker (public/push/worker.js), handles no request and controls no page
// → it neither sees nor keeps the reply, and no cache holds it
async function readScanLinesQ(id) {
	const answer = await sendOwnerRequestQ(`/items/${id}/scan-approval`);
	if (isOkAnswerQ(answer) && Array.isArray(answer.data?.lines)) return { status: "ready", data: answer.data };
	return { status: "failed", data: null, isGone: answer.status === 409 };
}

/** The card in the item text's place: the cue, each captured line's head and plate, the facts and the warning; once the request stops waiting, its state line. */
function ScanCardQ({ item, read }) {
	const state = getScanStateQ(item);
	if (state !== "pending") return <ScanEndQ item={item} state={state} />;
	return (
		<>
			<ScanCaptureQ read={read} />
			<ScanFactsQ item={item} read={read.data} isPending />
			<div className="scan-warning"><ToneLineQ tone="warn">{SCAN_Q.WARNING}</ToneLineQ></div>
		</>
	);
}

function ScanCaptureQ({ read }) {
	if (read.status === "loading") return <p className="scan-state fs-meta text-dim">Reading the captured lines…</p>;
	if (read.status === "failed") {
		return (
			<div className="scan-state queue-note-failure">
				<ToneLineQ tone="warn">The captured lines could not be read.</ToneLineQ>
				<button type="button" className="btn ghost sm" onClick={read.retry}>Retry</button>
			</div>
		);
	}
	const { lines } = read.data;
	return (
		<>
			<ScanCueQ lines={lines} />
			{lines.map((line, index) => (
				<div key={`${index}-${line.hash}`} className="scan-line">
					<ScanLineHeadQ value={line.value} index={index} count={lines.length} />
					<ScanPlateQ segments={line.segments} />
				</div>
			))}
		</>
	);
}

// several lines → one summary, its ⚠ the cue's only one; a single line's cue is its head cell
function ScanCueQ({ lines }) {
	if (lines.length === 1) return null;
	const { text, isLiteral } = getCueSummaryQ(lines);
	if (!isLiteral) return <p className="scan-cue">{text}</p>;
	return <p className="scan-cue"><span aria-hidden="true" className="text-warn">{`${TONE_GLYPH.warn} `}</span><span className="font-semibold">{text}</span></p>;
}

function getCueSummaryQ(lines) {
	const literal = lines.filter((line) => line.value.cue === "literal").length;
	if (literal > 0) return { text: `${literal} of ${lines.length} lines assign a literal value.`, isLiteral: true };
	return { text: `None of the ${lines.length} lines assigns a literal value.`, isLiteral: false };
}

// the server's cue, length and classes as they are, nothing recomputed
function ScanLineHeadQ({ value, index, count }) {
	return (
		<p className="scan-line-head">
			<span className={value.cue === "literal" ? "font-semibold" : "text-dim"}>{count === 1 && value.cue === "literal" && <span aria-hidden="true" className="text-warn">{`${TONE_GLYPH.warn} `}</span>}{SCAN_Q.CUE[value.cue] ?? value.cue}</span>
			<span className="tabular-nums">{`${value.length.toLocaleString("en-US")} ${value.length === 1 ? "character" : "characters"}`}</span>
			<span>{value.classes.map((name) => SCAN_Q.CLASS[name] ?? name).join(", ")}{count > 1 && <span className="text-dim whitespace-nowrap">{` · ${index + 1} of ${count}`}</span>}</span>
		</p>
	);
}

// the server's segments in order: a text run one text node, a mark one tile — never HTML, Markdown or a link; wraps, never cut
function ScanPlateQ({ segments }) {
	return <div className="scan-plate" dir="ltr">{segments.map((segment, index) => (typeof segment.mark === "string" ? <ScanMarkQ key={index} label={segment.mark} /> : segment.text))}</div>;
}

function ScanMarkQ({ label }) {
	const name = `hidden character ${label}`;
	return <span className="scan-mark" role="img" aria-label={name} title={name}>{label}</span>;
}

/**
 * What an approval binds, each value whole: the request's path, rule, agent and id, the item's session, and the server's times.
 * @param read - the owner read's reply; null → the list facts, which carry no path once the request is gone, so those rows drop
 */
function ScanFactsQ({ item, read, isPending = false }) {
	const facts = item.scanApproval;
	const request = read ?? facts;
	const isHeld = Boolean(request.path);
	const rows = [
		isHeld && ["File", <MachineString>{request.path}</MachineString>],
		isHeld && ["Rule", <><MachineString>{request.rule}</MachineString>{SCAN_Q.RULE[request.rule] && <span className="text-dim">{` ${SCAN_Q.RULE[request.rule]}`}</span>}</>],
		getSessionFactQ(item.session),
		isHeld && ["Agent", request.agentType ? <MachineString>{request.agentType}</MachineString> : "Main session"],
		facts.requestId && ["Request", <MachineString>{facts.requestId}</MachineString>],
		["Approval", isPending ? getApprovalWindowQ(item.body) : `Once, until ${formatKstTime(facts.expiresAt)}`],
		isPending && ["Waits", `Until ${getEndTimeQ(facts.expiresAt)}`],
	];
	return <CardFactsQ rows={rows} />;
}

/** A card's facts, one `[label, value]` per row; a falsy row or one without a value is left out. */
function CardFactsQ({ rows }) {
	return <dl className="scan-facts">{rows.filter((row) => row && row[1]).map(([label, value]) => <React.Fragment key={label}><dt>{label}</dt><dd>{value}</dd></React.Fragment>)}</dl>;
}

function getSessionFactQ(session) {
	return ["Session", <><MachineString>{session.id}</MachineString>{" "}<span className="font-semibold">{session.name}</span></>];
}

/**
 * A permission prompt as a local program reported it (`item.prompt`, owner-views.ts → PromptFacts): what waits, since when and whose claim it is.
 * It offers no answer: the prompt is answered in the session's terminal.
 * @param isOver - the item is closed, or left the queue while on the sheet → the claim stays, the wait and the way to answer go
 */
function PromptCardQ({ item, isOver = false }) {
	const { asker, calls } = item.prompt;
	const rows = [
		getSessionFactQ(item.session),
		["Agent", getPromptAskerQ(asker)],
		["Call", calls.length === 0 ? "Not reported" : <PromptCallsQ calls={calls} />],
		!isOver && ["Waits", `Since ${getEndTimeQ(item.askedAt)}`],
		!isOver && ["State", getPromptStateQ(item.prompt)],
	];
	return (
		<Stack gap="label">
			<ToneLineQ tone="info">{isOver ? PROMPT_Q.CLAIM : `${PROMPT_Q.CLAIM} ${PROMPT_Q.TERMINAL}`}</ToneLineQ>
			<CardFactsQ rows={rows} />
		</Stack>
	);
}

function getPromptAskerQ(asker) {
	if (asker.kind === "main") return "Main session";
	if (asker.kind === "unknown") return "Not reported";
	return <>{asker.type === null ? "Agent" : <MachineString>{asker.type}</MachineString>}<span className="text-dim">{` …${asker.idTail}`}</span></>;
}

// one call per line, oldest first; its time only where there are several to tell apart
function PromptCallsQ({ calls }) {
	const isSeveral = calls.length > 1;
	return (
		<>
			{calls.map((call, index) => (
				<div key={index}>
					<span className="font-semibold">{call.tool}</span>
					{call.summary !== null && <>{" "}<MachineString>{call.summary}</MachineString></>}
					{call.isWithheld && <span className="text-dim">{" withheld"}</span>}
					{isSeveral && <span className="text-dim tabular-nums">{` ${formatKstTime(call.reportedAt)}`}</span>}
				</div>
			))}
			{isSeveral && <div className="text-dim">{PROMPT_Q.SEVERAL}</div>}
		</>
	);
}

// whether the host itself still shows the wait; a prompt it never showed is as open as one it did
function getPromptStateQ({ isConfirmed, confirmedAt }) {
	if (isConfirmed) return "Claude Code lists this session as waiting";
	return confirmedAt === null ? "Not confirmed by Claude Code" : `Not confirmed by Claude Code, last listed ${getEndTimeQ(confirmedAt)}`;
}

// the server's item body states the approval window → its figure, never a page constant; none found → no row
function getApprovalWindowQ(body) {
	const minutes = /within (\d+) minutes/.exec(body)?.[1];
	return minutes ? `Once, within ${minutes} minutes of your yes` : null;
}

// the request no longer waits → its line in the plates' place; an open approval keeps what it binds
function ScanEndQ({ item, state }) {
	const at = item.answeredAt ? formatKstTime(item.answeredAt) : "";
	return (
		<>
			{state === "approved"
				? <div className="scan-state"><ToneLineQ tone="ok">{`Approved ${at} · line dropped, hash kept`}</ToneLineQ></div>
				: <p className="scan-state fs-meta text-dim">{getScanEndLineQ(state, at)}</p>}
			{state === "approved" && <ScanFactsQ item={item} read={null} />}
		</>
	);
}

function getScanEndLineQ(state, at) {
	if (state === "ended") return "Ended: used, expired or lost in a monitor restart.";
	if (state === "declined") return `Declined ${at} · line dropped, nothing written`;
	if (state === "withdrawn") return "Withdrawn by the session · line dropped";
	if (state === "withdrawn_by_monitor") return SCAN_Q.MONITOR_WITHDRAWN;
	if (state === "removed") return "Removed by you · request dropped";
	if (state === "expired") return "Expired: no answer in 24 h · line dropped";
	return "Gone: monitor restarted · session must ask again";
}

/**
 * A relay's kind block (spec §9.9): a title in the page's own words — the sender cannot write the sheet's largest line —
 * who wrote to whom, the text as sent and whole (a peer's syntax never becomes the page's elements), its hop,
 * and that it carries none of the owner's authority. Redacted only once every copy is → until then a kept copy's text.
 * No copy's text may show, and the read has yet to say it is redacted → neither text nor line, the foot says what is known.
 * @param busy - the page's acts (isRedactedQ)
 */
function RelayBlockQ({ item, copies, busy, rails = [], isDone = false }) {
	const { sender } = item.relay;
	const from = getSenderLabelQ(sender);
	const { name } = getSenderWhoQ(sender);
	const kept = copies.find((copy) => copy.body !== null && !isRedactedQ(copy, busy));
	const isReadRedacted = copies.every((copy) => copy.relay.redaction !== null);
	return (
		<>
			<h3 id={SHEET_TITLE_ID_Q} tabIndex={-1} className="queue-sheet-title">{"Message from "}<NoWrap>{name}</NoWrap>{" to "}<NoWrap>{getCopiesNameQ(copies)}</NoWrap></h3>
			<RelayWhoQ sender={sender} copies={copies} rails={rails} isDone={isDone} />
			{(kept !== undefined || isReadRedacted) && <p className="fs-meta font-semibold text-dim">{"What "}<NoWrap>{name}</NoWrap>{" wrote"}{kept !== undefined && <span className="font-normal text-faint">{" · shown as sent"}</span>}</p>}
			{kept !== undefined && <ItemProseQ item={kept} />}
			{isReadRedacted && <p className="fs-meta text-dim">{getRedactionLineQ(item.relay.redaction)}</p>}
			<DocumentsLineQ item={item} />
			<RelayHopLineQ relay={item.relay} at={item.askedAt} />
			{copies.map((copy) => <MissedLineQ key={copy.id} item={copy} />)}
			{copies.some((copy) => getRecipientMarkQ(copy, rails).word === EXIT_REASON_LABEL_Q.ended && getRelayOutcomeQ(copy) === null)
				&& <p className="fs-meta text-dim">Ended recipients are not resumed for a relay; it may lapse.</p>}
			<p className="fs-meta text-dim">{`${from} sent this as its message, not yours. It carries none of your authority.`}</p>
			<p className="fs-meta text-dim">{RELAY_NO_LOGIN_Q}</p>
		</>
	);
}

// by the read, or by an act of this page the read has yet to show: a relay's one act, and for good → a later read past the copy takes nothing back
function isRedactedQ(copy, busy) {
	return copy.relay.redaction !== null || busy?.get(copy.id)?.takenAt !== undefined;
}

// the page's own line from the stored time and length, never the stored marker
function getRedactionLineQ(redaction) {
	return `${RELAY_REDACTED_Q} ${getDatedTimeQ(redaction.at)} · it was ${redaction.length.toLocaleString("en-US")} characters long`;
}

// a Done relay's date line: one recipient's outcome and time, or of several how many of each
function RelayEndFactQ({ item, copies }) {
	return copies.length === 1 ? <RelayOutcomeQ copy={copies[0]} at={item.askedAt} /> : <span className="fs-meta text-dim">{getRelayEndWordQ(copies, true)}</span>;
}

/**
 * From and To on Pros and Cons' 44 label column: the name a session gave itself beside the queue's own facts ·
 * each To line its relay id, the recipient's state as the rail marks it (spec §9.9 Part 4), then with several its own receipt,
 * or once every copy ended (`isDone`) its outcome — one line: the place gives way first, its full text in its title (layout §2 → Who).
 * @param rails - the sessions read's rows; a recipient off the rail reads its copy's session
 */
function RelayWhoQ({ sender, copies, rails = [], isDone = false }) {
	return (
		<div className="queue-option-sides">
			<span className="queue-label">From</span>
			<span>
				<WhoNameQ who={getSenderWhoQ(sender)} className="font-semibold" />
				{" · "}<MachineString>{sender.sessionIdPrefix}</MachineString>{` · ${getSessionPlaceQ(sender)}`}
			</span>
			{copies.map((copy, index) => (
				<React.Fragment key={copy.id}>
					<span className="queue-label">{index === 0 ? "To" : ""}</span>
					<span className="queue-relay-to">
						<span><span className="font-semibold">{copy.session.name}</span>{" · "}<MachineString>{copy.session.sessionIdPrefix}</MachineString>{" "}<MachineString>{getItemNumberQ(copy)}</MachineString>{" · "}</span>
						<span className="queue-relay-place" title={getSessionPlaceQ(copy.session)}>{getSessionPlaceQ(copy.session)}</span>
						<span>
							{" · "}<RecipientStateQ mark={getRecipientMarkQ(copy, rails)} />
							{isDone ? <>{" "}<RelayOutcomeQ copy={copy} at={copy.askedAt} /></> : copies.length > 1 && <>{" "}<RowFactsQ facts={[getCopyReceiptFactQ(copy)]} /></>}
						</span>
					</span>
				</React.Fragment>
			))}
		</div>
	);
}

// the mark is the word's picture → hidden, the word read (never colour alone)
function RecipientStateQ({ mark }) {
	return (
		<>
			<span aria-hidden="true"><StateMarkQ tag={mark.tag} word={mark.word} /></span>
			<span className="text-dim">{` ${mark.word}`}</span>
		</>
	);
}

// the rail's row by id, so the rail and the sheet never disagree · off the rail (hidden) → the copy's session, every exit `Ended`
function getRecipientMarkQ(copy, rails) {
	const row = rails.find((rail) => rail.id === copy.session.id);
	return getSessionMarkQ(row ?? { state: copy.session.state, isWaiting: copy.session.isWaiting, exitReason: null });
}

// a lapse, or the owner's own end, closes a copy the list no longer shows → its own word beside the list's receipts
function getCopyReceiptFactQ(copy) {
	const ownerEnd = getOwnerEndQ(copy);
	if (ownerEnd !== null) return { text: ownerEnd.word };
	return copy.relay?.lapsedAt ? { text: RELAY_LAPSED_Q, mark: "warn" } : getReceiptFactQ(getReceiptQ(copy));
}

function ItemTextQ({ item }) {
	return (
		<>
			<ItemProseQ item={item} />
			<SessionImagesQ item={item} />
			<SessionFilesQ item={item} />
			<DocumentsLineQ item={item} />
		</>
	);
}

// the session's own images on its item, apart from the owner's → a row and a viewer of their own
function SessionImagesQ({ item }) {
	const [viewer, setViewer] = useStateQ(null);
	const images = getUploaderImagesQ(item, "session");
	if (images.length === 0) return null;
	return (
		<>
			<ImageRowQ images={images} onOpenImage={(_, index) => setViewer({ index })} />
			{viewer && <ImageViewerQ images={images} index={viewer.index} onStep={(index) => setViewer({ index })} onClose={() => setViewer(null)} />}
		</>
	);
}

// one uploader's images on an item: "owner" (his answer) or "session" (the item as posted)
function getUploaderImagesQ(item, uploader) {
	return (item.attachments ?? []).filter((image) => image.uploader === uploader && isDrawnQ(image));
}

// the session's text and PDF files on its item, in the order posted
function getSessionFilesQ(item) {
	return (item.attachments ?? []).filter((file) => file.uploader === "session" && !isDrawnQ(file));
}

function isDrawnQ(attachment) {
	return !FILES_Q.KINDS.includes(attachment.type);
}

// a text file's start as plain text: at most TEXT_SHOWN_MAX characters, never splitting a surrogate pair
function getShownTextQ(text) {
	if (text.length <= FILES_Q.TEXT_SHOWN_MAX) return { text, isCut: false };
	const end = /[\uD800-\uDBFF]/.test(text[FILES_Q.TEXT_SHOWN_MAX - 1]) ? FILES_Q.TEXT_SHOWN_MAX - 1 : FILES_Q.TEXT_SHOWN_MAX;
	return { text: text.slice(0, end), isCut: true };
}

function getFileCutLineQ() {
	return `Showing the first ${FILES_Q.TEXT_SHOWN_MAX.toLocaleString("en-US")} characters; download the file for the rest.`;
}

// one row per file: name · size · Download, and under a text file its start as plain text
function SessionFilesQ({ item }) {
	const files = getSessionFilesQ(item);
	if (files.length === 0) return null;
	return (
		<ul className="queue-files" aria-label="Attached files">
			{files.map((file) => <FileRowQ key={file.id} file={file} />)}
		</ul>
	);
}

function FileRowQ({ file }) {
	return (
		<li className="queue-file">
			<div className="queue-file-head">
				<span className="queue-file-name">{file.name}</span>
				<span className="queue-file-size fs-meta text-dim">{` · ${file.type === "pdf" ? "PDF" : "text"} · ${getSizeTextQ(file.bytes)}`}</span>
				<a className="btn ghost sm icon" href={`${getImageUrlQ(file.id)}?download=1`} download aria-label={`Download ${file.name}`} title={`Download ${file.name}`}><Icon name="download" size={16} /></a>
			</div>
			{file.type === "text" && <FileTextQ id={file.id} name={file.name} />}
		</li>
	);
}

// read through the same serve route as the download; React writes it as text, so nothing in the file is ever parsed as markup
function FileTextQ({ id, name }) {
	const [shown, setShown] = useStateQ(null);
	useEffectQ(() => {
		let isLive = true;
		getLimitedAnswer((signal) => fetch(`${getImageUrlQ(id)}?download=1`, { signal })
			.then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status))))))
			.then((text) => isLive && setShown(getShownTextQ(text)))
			.catch(() => isLive && setShown({ error: FILES_Q.TEXT_UNREADABLE }));
		return () => {
			isLive = false;
		};
	}, [id]);
	if (shown === null) return <p className="fs-meta text-dim" aria-live="polite">Loading…</p>;
	if (shown.error) return <p className="fs-meta text-crit">{shown.error}</p>;
	return (
		<>
			<pre className="queue-file-text" tabIndex={0} aria-label={`Text of ${name}`}>{shown.text}</pre>
			{shown.isCut && <p className="fs-meta text-dim">{getFileCutLineQ()}</p>}
		</>
	);
}

/**
 * Spec §5's surface table, chosen here alone: a relay's text as sent, by its kind; a decision's text whole, open or answered
 * (C-no-fold-on-decisions); a fence over 20 lines folds everywhere else but the owner's answer on In delivery's sheet.
 * @param isOwnText - the owner's own words (an order, a reply, `Your answer`) → rendered, whatever the item's kind
 * @param isInDelivery - the answered decision's sheet before its session receives it
 * @returns "asSent" | "whole" | "folded"
 */
function getTextFormQ(item, { isOwnText = false, isInDelivery = false } = {}) {
	if (isOwnText) return isInDelivery ? "whole" : "folded";
	if (item.kind === "relay") return "asSent";
	return item.kind === "decision" ? "whole" : "folded";
}

// one text in the form getTextFormQ picks; as sent → one text node in its own dir="auto" element, its line breaks kept
function ItemProseQ({ item, text = item.body, isCompact = false, isOwnText = false, isInDelivery = false }) {
	const form = getTextFormQ(item, { isOwnText, isInDelivery });
	if (form === "asSent") return <p dir="auto" className="prose-text prose-text--as-sent">{text}</p>;
	return <ProseText text={text} linkedDocIds={isOwnText ? [] : item.linkedDocIds} isCompact={isCompact} canFoldCode={form === "folded"} />;
}

// declared documents the text did not turn into a link (a text as sent links none); none → no line
function DocumentsLineQ({ item }) {
	const { linkedIds } = getTextFormQ(item) === "asSent" ? { linkedIds: [] } : getProseBlocks(item.body, item.linkedDocIds);
	const rest = item.linkedDocIds.filter((id) => !linkedIds.includes(id));
	if (rest.length === 0) return null;
	return (
		<p className="prose-text">
			{"Documents: "}
			{rest.map((id, index) => <React.Fragment key={id}>{index > 0 && ", "}<a className="prose-link" href={`#clauded-docs?doc=${id}`}>{id}</a></React.Fragment>)}
		</p>
	);
}

/**
 * No option preselected → the recommended answer is never one press away.
 * @param isOnlySafe - every option but the recommended one closed, with its reason (a secret approval whose lines are not on screen)
 */
function OptionsQ({ item, draft, onDraft, isOnlySafe = false }) {
	return (
		<fieldset className="queue-options queue-kind">
			<legend>Options</legend>
			{(item.options ?? []).map((option) => (
				<OptionRowQ key={option.code} itemId={item.id} option={option} isRecommended={option.code === item.recommendedCode}
					isChecked={draft.code === option.code} isClosed={isClosedOptionQ(item, option.code, isOnlySafe)} onPick={() => onDraft({ code: option.code })} />
			))}
		</fieldset>
	);
}

function OptionRowQ({ itemId, option, isRecommended, isChecked, isClosed = false, onPick }) {
	return (
		<label className={isClosed ? "queue-option is-closed" : "queue-option"}>
			<input id={`queue-option-${itemId}-${option.code}`} type="radio" className="ctl-radio" name={`queue-options-${itemId}`} checked={isChecked} disabled={isClosed} onChange={onPick} />
			<span className="min-w-0">
				<span className="queue-option-head">
					<span><span className="text-dim">{option.code}</span>{` ${option.label}`}</span>
					{isRecommended && <Badge fill="tag">Recommended</Badge>}
				</span>
				{isClosed && <span className="queue-option-reason">{SCAN_Q.CLOSED}</span>}
				{(option.pros || option.cons) && (
					<span className="queue-option-sides">
						{option.pros && <><span className="queue-label">Pros</span><span>{option.pros}</span></>}
						{option.cons && <><span className="queue-label">Cons</span><span>{option.cons}</span></>}
					</span>
				)}
			</span>
		</label>
	);
}

// the images are the item's own links → what the session received, never the draft (spec §7)
function YourAnswerQ({ item, isDone = false }) {
	const [viewer, setViewer] = useStateQ(null);
	const picked = getPickedOptionTextQ(item);
	const images = getUploaderImagesQ(item, "owner");
	return (
		<div>
			<p className="queue-label">Your answer</p>
			{picked !== null && <p className="queue-answer">{picked}</p>}
			{item.answer?.text && <ItemProseQ item={item} text={item.answer.text} isOwnText isInDelivery={!isDone} />}
			{images.length > 0 && <ImageRowQ images={images} onOpenImage={(_, index) => setViewer({ index })} />}
			{item.isApprovalClass && images.length > 0 && <p className="fs-meta text-dim queue-answer-reference">{REFERENCE_LINE_Q}</p>}
			{viewer && <ImageViewerQ images={images} index={viewer.index} onStep={(index) => setViewer({ index })} onClose={() => setViewer(null)} />}
		</div>
	);
}

// the answer's option as `R1 · Schema first`; none picked, or a code the item does not list → null
function getPickedOptionTextQ(item) {
	const option = (item.options ?? []).find((candidate) => candidate.code === item.answer?.code);
	return option ? `${option.code} · ${option.label}` : null;
}

// the decision as it was asked, as text and not as controls
function OriginalQuestionQ({ item }) {
	const options = item.options ?? [];
	return (
		<details className="queue-kind">
			<summary className="group disclosure queue-fold"><DisclosureChevron /><span>{`Show the question and its ${options.length} ${options.length === 1 ? "option" : "options"}`}</span></summary>
			<ItemProseQ item={item} />
			<SessionImagesQ item={item} />
			<ul className="prose-text">{options.map((option) => <li key={option.code}>{`${option.code} · ${option.label}`}</li>)}</ul>
		</details>
	);
}

/**
 * Answer record, deviation word, why the item is stuck, what its session missed, how a live session takes its answer, and precedence notes.
 * @param cliPath - the installed queue CLI the server resolved (GA_ROOT-aware)
 */
function CardStateQ({ item, cliPath }) {
	const notes = getCardNotesQ(item);
	const stuck = getStuckNoteQ(item);
	return (
		<Stack gap="label">
			<AnswerLineQ item={item} />
			{stuck !== null && <p className="fs-meta text-dim">{stuck}</p>}
			{getSessionLineQ(item) === "nextTurn" && <p className="fs-meta text-dim">{getNextTurnSentenceQ([item.session.name], "this answer")}</p>}
			<MissedLineQ item={item} />
			<PullLineQ item={item} cliPath={cliPath} />
			{notes.length === 0 && <NotReceivedLineQ item={item} />}
			{notes.map((note) => <p key={getNoteKeyQ(note)} className="fs-meta text-dim"><NotePartsQ parts={note} /></p>)}
		</Stack>
	);
}

const SESSION_END_Q = { ended: "ended", dead: "ended: its process is gone", replaced: "was replaced by another session" };
const OPEN_STUCK_Q = { decision: "Answering would start it again.", report: "An order would start it again. Mark as read would not." };

/**
 * Why an item waits with nobody to take it: how its session ended and, while unanswered, what an answer would do; a first delivery still running → when
 * Remove opens, its window the server's and so unnamed; a later one is MissedLineQ's. Any other item → null.
 */
function getStuckNoteQ(item) {
	const { name, state, exitReason, marker } = item.session;
	const isEnded = state === "exited";
	const parts = [
		isEnded && `${name} ${SESSION_END_Q[exitReason] ?? SESSION_END_Q.ended}.`,
		// a marked session already has a resume waiting → getMarkerNoteQ says what that one needs
		// a permission prompt takes no order → its session's end alone
		isEnded && item.status === "open" && !marker && !item.prompt && OPEN_STUCK_Q[item.kind],
		item.status === "delivering" && getMissedStateQ(item) === null && "It is being delivered now. If that fails, you can remove it.",
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" ") : null;
}

// an answer the owner sent on: the item it came from, whose question this session never asked
function SentOnFromLineQ({ item }) {
	const fromId = item.sentOn?.fromId ?? null;
	return fromId === null ? null : <p className="fs-meta text-dim">{`Sent on from #${fromId}, which another session posted.`}</p>;
}

// the state line that names the item's session: its next turn (nextTurn, notReachable), its missing acknowledgement (NotReceivedLineQ); null when none
function getSessionLineQ(item) {
	const receipt = getReceiptQ(item);
	if (receipt === "nextTurn" || receipt === "notReachable") return "nextTurn";
	return item.status !== "open" && receipt === "notReceived" ? "notReceived" : null;
}

// an answered item waits for its live session's pull: a listening session (a wait or a listener) picks it up itself, any other one needs the owner to run the pull
function PullLineQ({ item, cliPath }) {
	if (item.status !== "answered" || item.session.state !== "live") return null;
	if (item.session.isWaiting) return <p className="fs-meta text-dim">The session is listening: it picks up this answer on its own.</p>;
	if (!cliPath) return null;
	return <p className="fs-meta text-dim">Run in that session: <MachineString>{`${getShellWordQ(cliPath)} pending`}</MachineString></p>;
}

// what the session missed and when, then where the item stands; Remove named only while the server allows it
function MissedLineQ({ item }) {
	const state = getMissedStateQ(item);
	if (state === null) return null;
	const { misses, session: { name } } = item;
	const time = getDatedTimeQ(misses.lastAt);
	const miss = misses.count === 1 ? `${name} missed a delivery of this at ${time}.` : `${name} missed ${misses.count} deliveries of this, the last at ${time}.`;
	const next = MISSED_NEXT_Q[state]?.[item.canRemove ? "removable" : "plain"];
	return <p className="fs-meta text-dim">{[miss, next].filter(Boolean).join(" ")}</p>;
}

// the ack window differs by route (pull or resume) and stays the server's → the line names no minutes
function NotReceivedLineQ({ item }) {
	if (getSessionLineQ(item) !== "notReceived") return null;
	const { name } = item.session;
	return <p className="fs-meta text-dim">{item.canResend ? `${name} did not acknowledge it. Resend offers it again.` : `${name} did not acknowledge it.`}</p>;
}

/** Answer record line `{ text, isOutside }`; an item with no answer → null. */
function getAnswerLineQ(item) {
	const time = item.answeredAt ? getDatedTimeQ(item.answeredAt) : null;
	if (item.isAnsweredOutside) return { text: [OUTSIDE_ANSWER_LABEL_Q, time].filter(Boolean).join(" · "), isOutside: true };
	const record = item.answerRecord;
	if (!record) return null;
	const route = ANSWER_ROUTE_LABEL_Q[record.route] ?? record.route;
	return { text: [route, time, ANSWER_SIGNAL_LABEL_Q[record.signal] ?? record.signal].filter(Boolean).join(" "), isOutside: false };
}

function AnswerLineQ({ item }) {
	const line = getAnswerLineQ(item);
	if (line === null || !line.isOutside) return null;
	return <ToneLineQ tone="warn">{line.text}</ToneLineQ>;
}

function getNoteKeyQ(parts) {
	return parts.map((part) => (typeof part === "string" ? part : part.machine)).join("");
}

function NotePartsQ({ parts }) {
	return <>{parts.map((part, index) => (typeof part === "string" ? part : <MachineString key={index}>{part.machine}</MachineString>))}</>;
}

// answered elsewhere, withdrawn or received while on the sheet → it stays until the owner moves on, with nothing left to send
// `error` → the owner's action refused as the item left: why stays under the line
function LeftQueueLineQ({ error }) {
	return (
		<div className="queue-composer">
			<ToneLineQ tone="info">This item left the queue.</ToneLineQ>
			{error && <ToneLineQ tone="crit" role="alert" isTextToned>{error}</ToneLineQ>}
		</div>
	);
}

/** The sheet's foot: the composer in its decision or report use; an item already answered or sent → its buttons alone · Remove and Send to another session lead its buttons where the server allows them. */
function SheetFootQ(props) {
	const { item, queue } = props;
	const acts = useItemActsQ({ items: [item], queue, onAct: queue.settle, focusAt: PANE_Q.SHEET_BODY });
	return <><SheetComposerQ {...props} acts={acts.getButtons(item)} />{acts.dialog}</>;
}

function SheetComposerQ({ item, draft, queue, isBusy, error, acts }) {
	if (item.status === "open" && item.kind === "decision") return <DecisionComposerQ item={item} draft={draft} queue={queue} isBusy={isBusy} error={error} acts={acts} />;
	if (item.status === "open" && item.prompt) return <PromptFootQ item={item} queue={queue} isBusy={isBusy} error={error} />;
	if (item.status === "open" && item.kind === "report") return <ReportComposerQ item={item} draft={draft} queue={queue} isBusy={isBusy} error={error} />;
	const label = item.kind === "decision" ? "Resend answer" : "Resend";
	const resend = item.canResend ? [{ label, onPress: () => putResendQ(item, queue.send) }] : [];
	return <ComposerQ buttons={[...acts, ...resend]} isBusy={isBusy} isInSheet note={error ? <ToneLineQ tone="crit" role="alert" isTextToned>{error}</ToneLineQ> : null} />;
}

// the report's tray on the box, its lines on a tray line of their own → the note line keeps the answer's words (spec §6 → Foot lines)
function DecisionComposerQ({ item, draft, queue, isBusy, error, acts }) {
	const fieldId = `queue-text-${item.id}`;
	const box = getDraftBoxQ(queue, item.id, draft, "imageError");
	const { zone, tray } = useTrayZoneQ(fieldId, box, "answer");
	// a secret approval is decided by its option alone → no box, no tray
	const hasBox = !item.scanApproval;
	const lines = getDecisionLinesQ(item, draft, hasBox ? tray : null, fieldId, usePhoneQ());
	const resend = item.canResend ? [{ label: "Resend", onPress: () => putResendQ(item, queue.send) }] : [];
	// the approval line names no one → the name the answer goes to reads as the letterhead's
	const rest = <>{`${draft.code ? `${draft.code} picked` : "No option picked"}. Goes to `}<FootNameQ session={item.session} />{"."}</>;
	return (
		<ComposerQ field={hasBox ? { id: fieldId, label: "Your own answer or a note on this decision (optional)" } : null} tray={lines.tray} zone={zone.handlers}
			head={lines.head} trayNote={lines.trayNote} text={box.text} onText={box.setText} isBusy={isBusy || Boolean(draft.isWaiting)} isLocked={isDraftLockedQ(queue, item, draft)}
			buttons={[...acts, ...resend, { label: "Send answer", isInk: getAnswerBodyQ(draft) !== null, keyName: "send", describedBy: lines.approvalId, onPress: () => sendAnswerQ(queue, item, draft, box) }]}
			note={<ComposerNoteQ error={error ?? draft.error} rest={rest} />}
			later={{ label: "Answer later", onPress: () => queue.later(item.id) }} isInSheet />
	);
}

/**
 * A decision's own foot lines `{ head, trayNote, approvalId, tray }`: the approval line on an approval, the tray line wherever the box takes images.
 * @param isPhone - the tray line only while it has a line to say → no empty band between a phone's box and its note; wider, the line stays reserved
 */
function getDecisionLinesQ(item, draft, tray, fieldId, isPhone) {
	const approvalId = item.isApprovalClass ? `queue-approval-${item.id}` : undefined;
	const reference = item.isApprovalClass && (tray?.shots.length ?? 0) > 0 ? <span className="text-dim">{REFERENCE_LINE_Q}</span> : null;
	const hasLine = Boolean(draft.imageError) || reference !== null || (tray !== null && getImageNoteQ(tray.shots, tray.isOver) !== null);
	return {
		head: approvalId ? <ApprovalLineQ id={approvalId} /> : null,
		trayNote: tray && (hasLine || !isPhone) ? <ComposerNoteQ error={draft.imageError} tray={tray} fieldId={fieldId} rest={reference} /> : null,
		approvalId,
		tray,
	};
}

// the press is the approval, nobody asks again in a terminal → a line no image or refusal line replaces (spec §6 → Foot lines)
function ApprovalLineQ({ id }) {
	return (
		<p id={id} className="fs-meta queue-approval-line">
			<span aria-hidden="true" className="text-info">{`${TONE_GLYPH.info} `}</span>
			<span className="text-ink">Approves the action once. No terminal prompt.</span>
		</p>
	);
}

// an option or a text is what the session acts on → images alone are no answer
function sendAnswerQ(queue, item, draft, box) {
	const body = getAnswerBodyQ(draft);
	const firstCode = (item.options ?? [])[0]?.code;
	if (body === null) return putInvalidQ(queue, item.id, COMPOSER_ERROR_Q.noAnswer, firstCode ? `queue-option-${item.id}-${firstCode}` : `queue-text-${item.id}`);
	return sendDraftQ(queue, item.id, box, (ids) => queue.answerItem(item.id, getImageBodyQ(body, ids)));
}

// Mark as read carries the ink while the box is empty, Send order once it holds text or an image; order, labels and widths never change
function ReportComposerQ({ item, draft, queue, isBusy, error }) {
	const name = <FootNameQ session={item.session} />;
	const fieldId = `queue-reply-${item.id}`;
	const box = getDraftBoxQ(queue, item.id, draft);
	const hasText = box.text.trim() !== "";
	const hasContent = hasText || box.shots.length > 0;
	const { zone, tray } = useTrayZoneQ(fieldId, box);
	const markRead = () => (hasContent ? putInvalidQ(queue, item.id, COMPOSER_ERROR_Q.unsentOrder, fieldId) : queue.settle(item.id, "seen"));
	const sendOrder = () => (hasText ? sendDraftQ(queue, item.id, box, (ids) => queue.settle(item.id, "reply", getImageBodyQ({ text: box.text }, ids))) : putInvalidQ(queue, item.id, COMPOSER_ERROR_Q.noOrder, fieldId));
	const rest = hasContent ? <>{"Send order delivers this to "}{name}{" and closes the report."}</> : <>{"Mark as read closes this report. "}{name}{" hears nothing."}</>;
	return (
		<ComposerQ field={{ id: fieldId, label: <>{"Order to "}<NoWrap>{item.session.name}</NoWrap>{" on this report (optional)"}</> }} tray={tray} zone={zone.handlers}
			text={box.text} onText={box.setText} isBusy={isBusy || Boolean(draft.isWaiting)} isLocked={isDraftLockedQ(queue, item, draft)}
			buttons={[{ label: "Mark as read", isInk: !hasContent, onPress: markRead }, { label: "Send order", isInk: hasContent, onPress: sendOrder }]}
			note={<ComposerNoteQ error={error ?? draft.error} tray={tray} fieldId={fieldId} rest={rest} />}
			later={{ label: "Read later", onPress: () => queue.later(item.id) }} isInSheet />
	);
}

// no box: a permission prompt takes no reply, and neither button reaches the dialog
function PromptFootQ({ item, queue, isBusy, error }) {
	return (
		<ComposerQ buttons={[{ label: "Mark as read", isInk: true, onPress: () => queue.settle(item.id, "seen") }]} isBusy={isBusy} isInSheet
			note={<ComposerNoteQ error={error} rest={PROMPT_Q.READ} />} later={{ label: "Read later", onPress: () => queue.later(item.id) }} />
	);
}

// an act that drops the draft is on its way, or waits for an upload → words or an image that joined now would be lost with it
function isDraftLockedQ(queue, item, draft) {
	const { isBusy, isDraftKept } = getItemBusyQ(queue.busy, item);
	return Boolean(draft.isWaiting) || (isBusy && !isDraftKept);
}

/**
 * An item's draft as a composer box `{ text, setText, shots, setShots, putError }`, every change written back to the draft.
 * @param errorKey - the draft field an image refusal goes to: the note slot's `error`, or a decision's tray line `imageError`
 */
function getDraftBoxQ(queue, id, draft, errorKey = "error") {
	return {
		text: draft.text ?? "", setText: (text) => queue.setDraft(id, { text, error: null, [errorKey]: null }),
		shots: draft.images ?? [], setShots: (update) => queue.setImages(id, update), putError: (error) => queue.setDraft(id, { [errorKey]: error }),
	};
}

// `send` takes the stored images' ids; an upload still running → the draft waits (Sending…)
function sendDraftQ(queue, id, box, send) {
	return sendWithImagesQ(box.shots, send, (isWaiting) => queue.setDraft(id, { isWaiting }));
}

// a press with something missing → the note slot says what and focus goes to the first missing control
function putInvalidQ(queue, id, message, targetId) {
	queue.setDraft(id, { error: message });
	window.document?.getElementById(targetId)?.focus();
}

/**
 * One composer for every field the owner writes in: label, the box and its buttons on one row, the reserved note line.
 * Buttons are always enabled; while sending they read `Sending…` and carry aria-disabled. Cmd / Ctrl + Enter presses the ink button.
 * @param field - `{ id, label }` of the box; null → buttons alone
 * @param buttons - `{ label, isInk, keyName, onPress, parts, describedBy }` in order, the ink one last; `keyName` `send` = the button Cmd / Ctrl + Enter presses (getDeskKeyQ);
 *   `parts` (getSendPartsQ) → the label may be cut to its row, the whole label in the button's title
 * @param later - the quiet button at the end of the note line, first in the button row on a phone, `{ label, onPress }`
 * @param isLocked - as ComposeBoxQ's, for a file dropped anywhere on the composer too
 * @param head - a line above the label (a decision's approval line); `trayNote` - the image lines' own line under the field row (a decision's tray line)
 */
function ComposerQ({ field = null, text = "", onText, isBusy, isLocked = false, buttons, note, later, tray = null, zone = null, head = null, trayNote = null, isInSheet = false }) {
	const ink = buttons.find((button) => button.isInk);
	// the send key presses the button keyed `send` where there is one, else the ink one
	const keyed = buttons.find((button) => button.keyName === "send") ?? ink;
	const onKeyDown = (event) => {
		if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !keyed || isBusy) return;
		event.preventDefault();
		keyed.onPress();
	};
	// a phone's sheet draws the button row last, later first in it (base.css) → the tree holds it there too, so focus walks the foot as drawn
	const isRowLast = usePhoneQ() && isInSheet;
	const row = <ComposeButtonsQ buttons={buttons} isBusy={isBusy} later={isRowLast ? later : null} />;
	return (
		<div className="queue-composer" {...(tray && !isLocked ? zone : null)}>
			{head}
			{field && getFieldLabelQ(field)}
			<div className="queue-compose-row">
				{field && <ComposeBoxQ field={field} text={text} onText={onText} onKeyDown={onKeyDown} tray={tray} isLocked={isLocked} />}
				{!isRowLast && row}
			</div>
			{trayNote && <div className="queue-tray-line">{trayNote}</div>}
			<div className="queue-note">
				<div className="queue-note-text">{note}</div>
				{later && !isRowLast && <LaterButtonQ later={later} isBusy={isBusy} />}
			</div>
			{isRowLast && row}
		</div>
	);
}

/** Whether the screen is base.css's phone width, followed across a resize or a turn of the device; no media query to ask (the client sandbox) → false. */
function usePhoneQ() {
	const [isPhone, setPhone] = useStateQ(() => getPhoneMediaQ()?.matches === true);
	useEffectQ(() => {
		const media = getPhoneMediaQ();
		if (!media) return undefined;
		const onChange = () => setPhone(media.matches);
		media.addEventListener("change", onChange);
		return () => media.removeEventListener("change", onChange);
	}, []);
	return isPhone;
}

function getPhoneMediaQ() {
	return typeof window.matchMedia === "function" ? window.matchMedia(`(max-width: ${PHONE_LAYOUT.BELOW_PX}px)`) : null;
}

function ComposeButtonsQ({ buttons, isBusy, later }) {
	return (
		<div className="queue-compose-buttons">
			{later && <LaterButtonQ later={later} isBusy={isBusy} isInRow />}
			{buttons.map((button) => (
				<button key={button.label} type="button" className={button.isInk ? "btn lg primary" : "btn lg"} data-key={button.keyName} aria-disabled={isBusy || undefined} aria-describedby={button.describedBy}
					aria-busy={(isBusy && button.isInk) || undefined} title={button.parts ? button.label : undefined} onClick={isBusy ? undefined : button.onPress}>
					{isBusy && button.isInk ? "Sending…" : getButtonTextQ(button)}
				</button>
			))}
		</div>
	);
}

// the note line's end in words; first in a phone sheet's button row as the clock glyph, named and titled by its words → the commits keep one row at 360
function LaterButtonQ({ later, isBusy, isInRow = false }) {
	if (!isInRow) return <button type="button" className="btn ghost sm queue-later" disabled={isBusy} onClick={later.onPress}>{later.label}</button>;
	return (
		<button type="button" className="btn ghost icon queue-later" aria-label={later.label} title={later.label} disabled={isBusy} onClick={later.onPress}>
			<Icon name="clock" size={16} />
		</button>
	);
}

function getFieldLabelQ(field) {
	return <label htmlFor={field.id} className="field-label">{field.label}</label>;
}

function getButtonTextQ({ label, parts }) {
	return parts ? <SendLabelQ parts={parts} /> : label;
}

// a label in parts (getSendPartsQ) → one cut line inside the button; a dropped tail leaves the flow, never the text → the accessible name stays whole
function SendLabelQ({ parts }) {
	const [ref, isTailShown] = useSendTailQ(parts);
	return (
		<span ref={ref} className="queue-send-label">
			<span>{parts.head}</span>
			{parts.name && <span className="queue-send-name">{parts.name}</span>}
			{parts.tail && <span className={`queue-send-tail${isTailShown ? "" : " is-dropped"}`}>{parts.tail}</span>}
		</span>
	);
}

// judged before paint, again whenever the row's width or the head's own width moves (a pane resize, a font arriving)
function useSendTailQ(parts) {
	const ref = useRefQ(null);
	const [isTailShown, setTailShown] = useStateQ(true);
	useLayoutEffectQ(() => {
		const label = ref.current;
		if (!label || !parts.tail) return undefined;
		const judge = () => setTailShown(getSendTailFitQ(label));
		judge();
		if (typeof ResizeObserver === "undefined") return undefined;
		const observer = new ResizeObserver(judge);
		observer.observe(label.closest(".queue-compose-row"));
		observer.observe(label.firstElementChild);
		return () => observer.disconnect();
	}, [parts.head, parts.name, parts.tail]);
	return [ref, isTailShown];
}

/**
 * Whether the button's room holds the resume tail beside the head and the name at its 3ch floor (spec §4.5): the row less the box
 * floor and the gap while the button stands beside the box, the whole row under it → decided where the button's width is, so a
 * dropped tail takes none of it. Reads the same in either state: a dropped tail still lays out its own width, out of flow.
 */
function getSendTailFitQ(label) {
	const [button, row] = [label.closest(".btn"), label.closest(".queue-compose-row")];
	const [box, name, tail] = [row.querySelector(".queue-compose-box"), label.querySelector(".queue-send-name"), label.querySelector(".queue-send-tail")];
	const [rowStyle, buttonStyle] = [getComputedStyle(row), getComputedStyle(button)];
	const isBeside = box !== null && button.getBoundingClientRect().top < box.getBoundingClientRect().bottom;
	const room = row.getBoundingClientRect().width - (isBeside ? parseFloat(rowStyle.getPropertyValue("--queue-box-min")) + parseFloat(rowStyle.columnGap) : 0);
	const chrome = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, key) => sum + parseFloat(buttonStyle[key]), 0);
	const floor = name === null ? 0 : Math.min(name.scrollWidth, parseFloat(getComputedStyle(name).minWidth));
	return chrome + label.firstElementChild.getBoundingClientRect().width + floor + tail.getBoundingClientRect().width <= room;
}

/**
 * The bordered box: the thumbnails row while images are attached, the text, and `Add images` where the use takes images.
 * @param isLocked - the box takes no text and no image; one attached can still be removed
 */
function ComposeBoxQ({ field, text, onText, onKeyDown, tray, isLocked }) {
	const onFiles = isLocked ? () => undefined : tray?.onFiles;
	// a pasted file is an image to add; pasted text stays text
	const onPaste = (event) => {
		const files = Array.from(event.clipboardData?.files ?? []);
		if (!tray || files.length === 0) return;
		event.preventDefault();
		onFiles(files, true);
	};
	return (
		<div className={`queue-compose-box${tray ? " has-images" : ""}${tray?.isOver ? " is-drop" : ""}`}>
			{tray && tray.shots.length > 0 && <ThumbsQ fieldId={field.id} tray={tray} />}
			<textarea id={field.id} rows={1} className="queue-compose-text" value={text} readOnly={isLocked} onChange={(event) => onText(event.target.value)} onKeyDown={onKeyDown} onPaste={onPaste} />
			{tray && <AddImagesQ fieldId={field.id} onFiles={onFiles} isLocked={isLocked} />}
		</div>
	);
}

function AddImagesQ({ fieldId, onFiles, isLocked }) {
	const inputId = `${fieldId}-files`;
	const onChange = (event) => {
		onFiles(Array.from(event.target.files ?? []), false);
		event.target.value = "";
	};
	return (
		<>
			<button type="button" className="btn ghost icon queue-compose-add" aria-label="Add images" title="Add images" aria-disabled={isLocked || undefined} onClick={isLocked ? undefined : () => window.document?.getElementById(inputId)?.click()}>
				<Icon name="image-plus" size={16} />
			</button>
			<input id={inputId} type="file" accept={IMAGES_Q.ACCEPT} multiple hidden onChange={onChange} />
		</>
	);
}

// the thumbnails wrap with the count after the last one; each remove button is always shown
function ThumbsQ({ fieldId, tray }) {
	return (
		<div className="queue-thumbs">
			<ul className="queue-thumb-list" aria-label="Attached images">
				{tray.shots.map((shot) => <ThumbQ key={shot.key} shot={shot} removeId={getRemoveIdQ(fieldId, shot.key)} onRemove={() => tray.onRemove(shot.key)} />)}
			</ul>
			<span className="queue-thumbs-count">{getImageCountLineQ(tray.shots)}</span>
		</div>
	);
}

function ThumbQ({ shot, removeId, onRemove }) {
	const isBusy = shot.status === "uploading";
	return (
		<li className={`queue-thumb${isBusy ? " is-busy" : ""}`} aria-busy={isBusy || undefined} title={`${shot.name} · ${getSizeTextQ(shot.bytes)}`}>
			{shot.status === "failed"
				? <span className="queue-thumb-failed" role="img" aria-label={`${shot.name}: not uploaded`}>✕</span>
				: <img src={shot.src} alt={shot.name} />}
			<button id={removeId} type="button" className="queue-thumb-remove" aria-label={`Remove ${shot.name}`} onClick={onRemove}><span aria-hidden="true">✕</span></button>
		</li>
	);
}

function getRemoveIdQ(fieldId, key) {
	return `${fieldId}-remove-${key}`;
}

// one line: a refusal or a missing control (crit alert), else what the images need, else an info line, else the line at rest
function ComposerNoteQ({ error, info = null, rest, tray = null, fieldId = "" }) {
	if (error) return <ToneLineQ tone="crit" role="alert" isTextToned>{error}</ToneLineQ>;
	const image = tray ? getImageNoteQ(tray.shots, tray.isOver) : null;
	if (image?.tone === "crit") return <ImageFailureLineQ text={image.text} retryId={`${fieldId}-retry`} onRetry={() => tray.onRetry(image.retryKey)} />;
	if (image) return <p className="fs-meta" aria-live="polite">{image.text}</p>;
	if (info) return <ToneLineQ tone="info">{info}</ToneLineQ>;
	return <p className="fs-meta">{rest}</p>;
}

// re-sending a file is a re-send → it keeps its word (spec §12.5), the quiet tier
function ImageFailureLineQ({ text, retryId, onRetry }) {
	return (
		<span className="queue-note-failure">
			<ToneLineQ tone="crit" role="alert" isTextToned>{text}</ToneLineQ>
			<button id={retryId} type="button" className="btn ghost sm" onClick={onRetry}>Try again</button>
		</span>
	);
}

// one-line note led by its tone glyph → the tone survives without colour; an error line is toned whole
function ToneLineQ({ tone, role, isTextToned = false, children }) {
	return (
		<p className={isTextToned ? `fs-meta text-${tone}` : "fs-meta"} role={role}>
			<span aria-hidden="true" className={`text-${tone}`}>{`${TONE_GLYPH[tone]} `}</span>
			{children}
		</p>
	);
}

// option code and/or non-blank free text; neither → no answer to send (null)
function getAnswerBodyQ(draft) {
	const text = draft.text?.trim() ? draft.text : undefined;
	if (draft.code === undefined && text === undefined) return null;
	return { ...(draft.code === undefined ? {} : { code: draft.code }), ...(text === undefined ? {} : { text }) };
}

function ResumeRecordListQ({ resumes, profileLabel }) {
	return (
		<ul className="fs-meta text-dim" aria-label="Automatic resumes">
			{resumes.map((resume) => <li key={`${resume.attempt}-${resume.sentAt}`}><ResumeLineQ resume={resume} profileLabel={profileLabel} /></li>)}
		</ul>
	);
}

function ResumeLineQ({ resume, profileLabel }) {
	const account = profileLabel ? ` · ${profileLabel}` : "";
	return <span>{`Automatic resume ${formatKstDateTime(resume.sentAt)}${account} · attempt ${resume.attempt} · ${getResumeResultLabelQ(resume)}`}</span>;
}

/**
 * The Sessions rail (spec §9.1): the All sessions band, the live and unreachable rows, the Ended band and its rows when open.
 * A row button scopes the list (the Session filter); its box ticks a recipient. Foot: how many rows the read holds when it holds only the most recent.
 */
function SessionsRegionQ({ queue }) {
	const { sessions } = queue;
	const view = getRegionView(sessions.region);
	const rows = view === "ready" ? sessions.region.data.sessions : [];
	// no count in the head: the rows are the live sessions and the Ended band counts the rest
	return (
		<Card className="queue-pane queue-sessions" title={<><ViewBackQ queue={queue} />Sessions</>} bar={<p className="fs-meta text-dim">{SESSIONS_Q.STATEMENT.FULL}</p>}
			foot={<RailFootQ queue={queue} />} isFlush>
			{view === "loading" && <div className="queue-loading"><LoadingPlaceholder label="sessions" /></div>}
			{view === "error" && <RegionUnavailable source={SESSIONS_Q.SOURCE} error={sessions.region.error} isBusy={sessions.region.busy} onRetry={sessions.read} />}
			{view === "ready" && <SessionsBodyQ queue={queue} rows={rows} />}
		</Card>
	);
}

function SessionsBodyQ({ queue, rows }) {
	const { sessions } = queue;
	const live = rows.filter((row) => row.state !== "exited");
	const ended = rows.filter((row) => row.state === "exited");
	const view = { names: getPageNamesQ(queue), notReceived: getNotReceivedBySessionQ(queue.list.data?.items ?? []) };
	return (
		<>
			<p id={RAIL_HINT_Q.ID} hidden>{RAIL_HINT_Q.TEXT}</p>
			<AllSessionsBandQ rows={rows} sessions={sessions} notReceived={[...view.notReceived.values()].reduce((sum, count) => sum + count, 0)} />
			{live.length === 0 && <EmptyState message="No connected sessions" hint="A session appears here while it is connected." />}
			{live.map((row) => <SessionRailRowQ key={row.id} row={row} view={view} sessions={sessions} />)}
			{ended.length > 0 && <EndedBandQ rows={ended} isOpen={sessions.isEndedShown} onToggle={() => sessions.setEndedShown(!sessions.isEndedShown)} />}
			{sessions.isEndedShown && ended.map((row) => <SessionRailRowQ key={row.id} row={row} view={view} sessions={sessions} />)}
		</>
	);
}

/** The head of the roster, the whole band its master box's label (spec §9.1): the box in the rows' box column, the label on their names' column; no live session that takes a message → no box. */
function AllSessionsBandQ({ rows, sessions, notReceived }) {
	const master = getMasterTickQ(sessions.selectedIds, rows);
	const waiting = rows.reduce((sum, row) => sum + row.count.awaiting, 0);
	const isMasterShown = getLiveTargetIdsQ(rows).length > 0;
	const Band = isMasterShown ? "label" : "div";
	const warn = getNotReceivedFactQ(notReceived).text;
	return (
		<Band className="queue-band queue-rail-band">
			{isMasterShown && (
				<span className="queue-rail-box">
					<Checkbox isInLabel isChecked={master === "all"} isMixed={master === "some"} onChange={() => sessions.setSelectedIds((ids) => putMasterTickQ(ids, rows))} ariaLabel="Select all live sessions" describedBy={RAIL_HINT_Q.ID} />
				</span>
			)}
			<span className="queue-rail-all">All sessions</span>
			{notReceived > 0 && <span className="queue-rail-tag"><StateMarkQ tag="warn" word={warn} title={warn} /></span>}
			<RailCountQ count={waiting} />
		</Band>
	);
}

// the label counts the ended rows; the count column holds what waits in them, as on a row
function EndedBandQ({ rows, isOpen, onToggle }) {
	return (
		<div className="queue-band queue-rail-band">
			<DisclosureButton isOpen={isOpen} onToggle={onToggle} label={`${rows.length} ended`} />
			<RailCountQ count={rows.reduce((sum, row) => sum + row.count.awaiting, 0)} />
		</div>
	);
}

// the count atom of the count column (spec §9.1); nothing at zero, the column's width kept by the grid
function RailCountQ({ count }) {
	if (count === 0) return null;
	return <span className="queue-rail-count"><Badge role="count" fill="tag">{count}</Badge><span className="sr-only">{" waiting"}</span></span>;
}

/** The master box: `"none"` with nothing ticked, `"all"` with every live session that takes a message ticked, else `"some"`. */
function getMasterTickQ(ids, rows) {
	if (ids.length === 0) return "none";
	const live = getLiveTargetIdsQ(rows);
	return live.length > 0 && live.every((id) => ids.includes(id)) ? "all" : "some";
}

// nothing ticked → every live session that takes a message · anything ticked → none, an ended tick too: one press is back at the desk's rest
function putMasterTickQ(ids, rows) {
	return ids.length === 0 ? getLiveTargetIdsQ(rows) : [];
}

function getLiveTargetIdsQ(rows) {
	return rows.filter((row) => row.state !== "exited" && row.isSelectable).map((row) => row.id);
}

// recipients that did not get what was sent, per session: the copies in the list the queue recorded as not received
function getNotReceivedBySessionQ(items) {
	const counts = new Map();
	for (const item of items) {
		if (item.status !== "open" && getReceiptQ(item) === "notReceived") counts.set(item.session.id, (counts.get(item.session.id) ?? 0) + 1);
	}
	return counts;
}

/**
 * One session, one control, one line (spec §9.1): the whole row is its box's label, so a press anywhere ticks it; a row that takes no message is no control.
 * Columns: box · state mark · name · tag · count; the hover line is the row's title and the box's description.
 */
function SessionRailRowQ({ row, view, sessions }) {
	const where = [row.profileLabel, row.cwd, row.id].filter(Boolean).join(" · ");
	const state = getRailStateQ(row, view.notReceived.get(row.id) ?? 0);
	const lineId = `queue-rail-line-${row.id}`;
	const Row = row.isSelectable ? "label" : "div";
	const idPrefix = getPageIdQ(row.sessionIdPrefix, view.names);
	// the id can cut the name to nothing → the title leads with it whole
	const named = idPrefix === undefined ? "" : `${row.name} · ${idPrefix}\n`;
	return (
		<Row className={`queue-rail-row${row.state === "exited" ? " is-ended" : ""}`} data-session={row.id} title={`${named}${state.hover}\n${where}`}>
			{row.isSelectable && (
				<span className="queue-rail-box">
					<Checkbox isInLabel isChecked={sessions.selectedIds.includes(row.id)} onChange={() => sessions.toggle(row.id)} ariaLabel={`Select ${row.name}`} describedBy={`${lineId} ${RAIL_HINT_Q.ID}`} />
				</span>
			)}
			<span aria-hidden="true" className={`queue-rail-mark${row.state === "live" ? " is-live" : ""}`} />
			<span className="queue-rail-name">
				<SessionNameQ row={row} />
				{idPrefix !== undefined && <span className="queue-rail-id"><MachineString>{idPrefix}</MachineString></span>}
			</span>
			{state.tag && <span className="queue-rail-tag"><StateMarkQ tag={state.tag} word={state.word} /></span>}
			<RailCountQ count={row.count.awaiting} />
			<span id={lineId} className="sr-only">{`${state.hover} ${where}`}</span>
		</Row>
	);
}

// no registered name → the server's start-directory name, marked so it never reads as one the session chose
function SessionNameQ({ row }) {
	return (
		<span className="queue-rail-name-text">
			{row.name}
			{!row.isNameRegistered && <span className="font-normal text-dim">{" · start directory"}</span>}
		</span>
	);
}

/**
 * A rail row's state, the first matching condition (spec §9.1): not received · not reachable · live and waiting for its next turn · live · a resume
 * not yet registered · takes no message · ended. `tag` (`warn` · `pause`) and its spoken `word` only where the row draws a tag.
 */
function getRailStateQ(row, notReceived) {
	const age = getTimeAgoQ(row.lastActivityAt);
	if (notReceived > 0) {
		const word = getNotReceivedFactQ(notReceived).text;
		return { tag: "warn", word, hover: `${word}. Resend ${notReceived === 1 ? "it" : "them"} under the order.` };
	}
	const mark = getSessionMarkQ(row);
	if (mark.tag === "warn") return { ...mark, hover: `Not reachable since ${age}. Orders wait for it.` };
	if (mark.tag === "pause") return { ...mark, hover: `${RECEIPT_Q.nextTurn}: orders reach it then. Restart it to deliver now.` };
	if (row.state === "live") return { hover: [`${SESSION_STATE_LABEL_Q.live} · active ${age}`, ...(row.count.inDelivery > 0 ? [`${row.count.inDelivery} in delivery`] : [])].join(" · ") };
	if (row.markerSetAt) return { hover: "Resume not yet registered." };
	if (!row.isSelectable) return { hover: `${EXIT_REASON_LABEL_Q.replaced}: it takes no orders.` };
	return { hover: getSessionStateLabelQ(row).replace(EXIT_REASON_LABEL_Q.ended, `${EXIT_REASON_LABEL_Q.ended} ${age}`) };
}

/**
 * A session's state as the rail marks it, `{ tag, word }` (spec §9.1, §9.9 Part 4): not reachable · live and not listening · live · replaced · ended —
 * the rail row's tag and a relay's To line read it alike, so the two never disagree.
 */
function getSessionMarkQ(row) {
	if (row.state === "stale") return { tag: "warn", word: RECEIPT_Q.notReachable };
	if (row.state === "live") return row.isWaiting ? { tag: "live", word: SESSION_STATE_LABEL_Q.live } : { tag: "pause", word: RECEIPT_Q.nextTurn };
	return { tag: "ended", word: row.exitReason === "replaced" ? EXIT_REASON_LABEL_Q.replaced : EXIT_REASON_LABEL_Q.ended };
}

/** A bare 12 mark, no shell, named by `word` for assistive technology: `warn` the warn sign, `pause` the solid pause glyph, `live` the live dot, `ended` the hollow ring. */
function StateMarkQ({ tag, word, title }) {
	const glyph = { warn: TONE_GLYPH.warn, pause: getPauseGlyphQ(), live: <span className="queue-rail-mark is-live" />, ended: <span className="queue-rail-mark" /> }[tag];
	return <span role="img" aria-label={word} title={title} className={`queue-state-mark is-${tag}`}>{glyph}</span>;
}

/** Orders (spec §9.2), always open: head Orders + whose orders the thread holds, the thread of the owner's orders, the composer in its order use. */
function OrdersViewQ({ queue }) {
	const { sessions } = queue;
	const rows = sessions.region.data?.sessions ?? [];
	const box = getOrderBoxQ(queue);
	// a file dropped anywhere on the card joins the order box
	const { zone, tray } = useTrayZoneQ(ORDERS_Q.BOX_ID, box);
	const targets = getSendTargetsQ(rows, sessions.selectedIds);
	const names = rows.filter((row) => sessions.selectedIds.includes(row.id)).map((row) => row.name);
	const scope = names.length > 0 ? `to ${names.join(", ")}` : "to every session";
	return (
		<section className="queue-orders" aria-label="Orders" {...zone.handlers}>
			<Card className="queue-orders-card" title={<><ViewBackQ queue={queue} />Orders</>} sub={<span className="queue-orders-scope" title={scope}>{scope}</span>} bar={<NamesNoteQ />}
				foot={<OrderComposerQ queue={queue} targets={targets} rows={rows} box={box} tray={tray} isReady={sessions.region.data !== null} />} isFlush>
				<ThreadQ queue={queue} names={names} pageNames={getPageNamesQ(queue)} />
			</Card>
		</section>
	);
}

/** The owner's orders oldest first under day labels, `Show earlier` at the top; it opens at its end (useThreadScrollQ). */
function ThreadQ({ queue, names, pageNames }) {
	const { orders } = queue;
	const { thread } = orders;
	const [viewer, setViewer] = useStateQ(null);
	const entries = getThreadEntriesQ(thread.items);
	const scroll = useThreadScrollQ(entries);
	useThreadAimQ(entries, orders.aim, orders.clearAim);
	return (
		<div ref={scroll.ref} onScroll={scroll.onScroll} role="log" aria-label={names.length > 0 ? `Orders to ${getNameListQ(names)}` : "All orders"} tabIndex={0} className="queue-thread">
			{thread.nextCursor !== null && <ShowEarlierQ isBusy={thread.status === "loading"} onShow={orders.showEarlier} />}
			{thread.status === "error" && <QueueFailureQ failure={thread.error} onRetry={orders.read} />}
			{thread.status === "loading" && entries.length === 0 && <div className="queue-loading"><LoadingPlaceholder label="orders" /></div>}
			{thread.status === "ready" && entries.length === 0 && <ThreadEmptyQ names={names} />}
			{getDayGroupsQ(entries).map((group) => (
				<div key={group.day} className="queue-day-group">
					<p className="queue-day">{group.label}</p>
					{group.entries.map((entry) => <OrderEntryQ key={entry.id} entry={entry} pageNames={pageNames} queue={queue} onResend={orders.resend} onOpenImage={(images, index) => setViewer({ images, index })} />)}
				</div>
			))}
			{viewer && <ImageViewerQ images={viewer.images} index={viewer.index} onStep={(index) => setViewer((prev) => ({ ...prev, index }))} onClose={() => setViewer(null)} />}
		</div>
	);
}

// spec §10 → Order view, no entry in scope
function ThreadEmptyQ({ names }) {
	return <EmptyState message={names.length === 0 ? "No orders yet" : `No orders to ${getNameListQ(names)} yet`} hint="An order appears here once you send one." />;
}

// opens at its end · stays there as orders are added only if it was there · an earlier page keeps the entries on screen where they are
function useThreadScrollQ(entries) {
	const ref = useRefQ(null);
	const last = useRefQ({ firstId: null, height: 0, isAtEnd: true });
	const signature = entries.map((entry) => entry.id).join(",");
	useLayoutEffectQ(() => {
		const log = ref.current;
		if (!log) return;
		const prev = last.current;
		const firstId = signature.split(",")[0];
		if (prev.isAtEnd) log.scrollTop = log.scrollHeight;
		else if (firstId !== prev.firstId) log.scrollTop += log.scrollHeight - prev.height;
		last.current = { firstId, height: log.scrollHeight, isAtEnd: prev.isAtEnd };
	}, [signature]);
	// a composer growing under a draft shrinks the thread → one at its end stays there (spec §12.2: the last bubble and what stands under it)
	useEffectQ(() => {
		const log = ref.current;
		if (!log || typeof ResizeObserver === "undefined") return undefined;
		const observer = new ResizeObserver(() => {
			if (last.current.isAtEnd) log.scrollTop = log.scrollHeight;
		});
		observer.observe(log);
		return () => observer.disconnect();
	}, []);
	const onScroll = () => {
		const log = ref.current;
		last.current.isAtEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 2;
	};
	return { ref, onScroll };
}

// an order shown from its list row or Show → its entry centred and focused once a read holds it
function useThreadAimQ(entries, aim, clearAim) {
	const signature = entries.map((entry) => entry.id).join(",");
	useLayoutEffectQ(() => {
		const id = aim === null ? null : getAimedEntryIdQ(entries, aim.id);
		if (id === null) return;
		clearAim();
		const entry = document.getElementById(`${ORDER_ID_PREFIX_Q}${id}`);
		entry?.scrollIntoView({ block: "center" });
		entry?.focus({ preventScroll: true });
	}, [signature, aim]);
}

function getAimedEntryIdQ(entries, copyId) {
	return entries.find((entry) => entry.copies.some((copy) => copy.id === copyId))?.id ?? null;
}

// an order's day is its send; a day before yesterday labelled by getOlderLabel
function getDayGroupsQ(entries, now = new Date(), getAt = (entry) => entry.item.answeredAt, getOlderLabel = (day) => day) {
	const groups = [];
	for (const entry of entries) {
		const day = formatKstDate(getAt(entry));
		if (groups[groups.length - 1]?.day !== day) groups.push({ day, label: getDayLabelQ(day, now, getOlderLabel), entries: [] });
		groups[groups.length - 1].entries.push(entry);
	}
	return groups;
}

function getDayLabelQ(day, now, getOlderLabel) {
	const today = formatKstDate(now.toISOString());
	if (day === today) return "Today";
	if (day === getDayBefore(today)) return "Yesterday";
	return getOlderLabel(day);
}

// a display-zone day `2026-11-09` → `Nov 9`
function getMonthDayQ(day) {
	const [year, month, date] = day.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** One order: the time line (`Re:` + the report's title for a reply), the bubble, a row per recipient with its receipt. */
function OrderEntryQ({ entry, pageNames, queue, onResend, onOpenImage }) {
	const { item, copies } = entry;
	return (
		<article id={`${ORDER_ID_PREFIX_Q}${entry.id}`} tabIndex={-1} className="queue-order">
			<p className="queue-order-time" title={getAnswerLineQ(item)?.text}>
				{item.kind === "report" && <span className="queue-order-re">{`Re: ${item.title}`}</span>}
				<time dateTime={item.answeredAt}>{formatKstTime(item.answeredAt)}</time>
			</p>
			<OrderBubbleQ item={item} text={getOrderTextQ(item)} images={getUploaderImagesQ(item, "owner")} onOpenImage={onOpenImage} />
			<RecipientsQ entryId={entry.id} copies={copies} pageNames={pageNames} queue={queue} onResend={onResend} />
		</article>
	);
}

/**
 * More than 12 written lines → clamped under `Show all N lines`; a long line that only wraps is not counted; the images stay in view under the clamp.
 */
function OrderBubbleQ({ item, text = item.body, images = [], onOpenImage }) {
	const [isFull, setFull] = useStateQ(false);
	const count = text.split("\n").length;
	const isLong = count > ORDERS_Q.CLAMP_LINES;
	return (
		<>
			<div className={`queue-bubble${isLong && !isFull ? " is-clamped" : ""}`} style={{ "--queue-clamp-lines": ORDERS_Q.CLAMP_LINES }}>
				<ItemProseQ item={item} text={text} isOwnText isCompact />
				{images.length > 0 && <ImageRowQ images={images} onOpenImage={onOpenImage} />}
			</div>
			{isLong && (
				<details className="queue-order-more" onToggle={(event) => setFull(event.currentTarget.open)}>
					<summary className="group disclosure fs-meta"><DisclosureChevron /><span>{`Show all ${count} lines`}</span></summary>
				</details>
			)}
		</>
	);
}

// an order's, an answer's or a session's 96 thumbnails, each opening the viewer at its place among them
function ImageRowQ({ images, onOpenImage }) {
	return (
		<div className="queue-bubble-images">
			{images.map((image, index) => <BubbleImageQ key={image.id} image={image} label={`Open image ${index + 1} of ${images.length}: ${image.name}`} onOpen={() => onOpenImage(images, index)} />)}
		</div>
	);
}

// an image that cannot be loaded → a tile with ✕ and its file name; the order and its receipts stand
function BubbleImageQ({ image, label, onOpen }) {
	const [isBroken, setBroken] = useStateQ(false);
	return (
		<button type="button" className="queue-bubble-image" aria-label={label} title={`${image.name} · ${getSizeTextQ(image.bytes)}`} onClick={onOpen}>
			{isBroken ? <BrokenImageQ name={image.name} /> : <img src={getImageUrlQ(image.id)} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />}
		</button>
	);
}

function BrokenImageQ({ name }) {
	return <span className="queue-bubble-broken"><span aria-hidden="true" className="text-crit">✕</span><span className="queue-bubble-broken-name">{name}</span></span>;
}

function getImageUrlQ(id) {
	return `${OWNER_API_Q}/images/${id}`;
}

/**
 * One row's images, one at a time, fitted to the window on the page ground; one foot bar: name · size · place, the zoom, previous / next, Download, Close.
 * Zoom by the bar, the keys, the wheel, a double-click or a pinch; an image opens and steps in at fit. Left / Right step at fit and pan while zoomed.
 * Esc or Close closes at any zoom and focus goes back to the thumbnail (DetailSurface).
 */
function ImageViewerQ({ images, index, onStep, onClose }) {
	const image = images[index];
	const [brokenId, setBrokenId] = useStateQ(null);
	const isBroken = brokenId === image.id;
	const zoom = useViewerZoomQ(image.id);
	const hand = usePictureHandQ(zoom.apply);
	useViewerKeysQ({ zoom, index, count: images.length, onStep });
	useViewerWheelQ(zoom);
	return (
		<DetailSurface open bare variant="fullscreen" title={image.name} onClose={onClose} panelClassName="queue-viewer" bodyClassName="queue-viewer-body">
			<figure ref={zoom.figureRef} className={`queue-viewer-figure${zoom.view ? " is-zoomed" : ""}`} {...hand}>
				{isBroken ? <BrokenImageQ name={image.name} /> : <img src={getImageUrlQ(image.id)} alt={image.name} width={image.width} height={image.height} draggable={false} className={zoom.isEased ? "is-eased" : undefined} style={getPictureStyleQ(zoom)} onLoad={zoom.measure} onError={() => setBrokenId(image.id)} />}
			</figure>
			<ViewerBarQ image={image} index={index} count={images.length} isBroken={isBroken} zoom={zoom} onStep={onStep} onClose={onClose} />
		</DetailSurface>
	);
}

/**
 * The shown image's zoom: its frame, read once its picture has loaded and again when the stage changes size, and its view.
 * @returns `apply(getNext, isEased)` moves the view, a no-op before the picture has loaded; `act` runs one of the bar's or the keys' acts
 */
function useViewerZoomQ(imageId) {
	const figureRef = useRefQ(null);
	const unread = { imageId, frame: null, view: null, isEased: false };
	const [state, setState] = useStateQ(unread);
	// set while rendering → another image never paints with the last one's zoom, and coming back to an image starts at fit
	if (state.imageId !== imageId) setState(unread);
	const apply = useCallbackQ((getNext, isEased = false) => setState((prev) => (prev.frame === null ? prev : { ...prev, view: getNext(getBoundViewQ(prev.view, prev.frame), prev.frame), isEased })), []);
	const act = useCallbackQ((step) => apply((view, frame) => getActedViewQ(view, frame, step), step.kind !== "pan"), [apply]);
	const measure = useCallbackQ(() => {
		const frame = getPictureFrameQ(figureRef.current);
		setState((prev) => ({ ...prev, frame, isEased: false }));
	}, []);
	const hasFrame = state.frame !== null;
	useEffectQ(() => {
		if (!hasFrame || typeof ResizeObserver === "undefined") return undefined;
		const observer = new ResizeObserver(measure);
		observer.observe(figureRef.current);
		return () => observer.disconnect();
	}, [hasFrame, measure]);
	return { figureRef, frame: state.frame, view: state.frame && getBoundViewQ(state.view, state.frame), isEased: state.isEased, apply, act, measure };
}

/** The stage, the picture's natural size and its fitted level, read off the drawn picture; a transform changes none of them. */
function getPictureFrameQ(figure) {
	const picture = figure?.querySelector("img");
	if (!picture?.naturalWidth) return null;
	const [natural, drawn] = [{ width: picture.naturalWidth, height: picture.naturalHeight }, getComputedStyle(picture)];
	return { stage: { width: figure.clientWidth, height: figure.clientHeight }, natural, fit: Math.min(parseFloat(drawn.width) / natural.width, parseFloat(drawn.height) / natural.height) };
}

function getPictureStyleQ({ view, frame }) {
	return view ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.level / frame.fit})` } : undefined;
}

function useViewerKeysQ({ zoom: { view, act }, index, count, onStep }) {
	const isZoomed = view !== null;
	useEffectQ(() => {
		const onKey = (event) => {
			const next = getViewerKeyActQ(event, { isZoomed, index, count });
			if (next === null) return;
			event.preventDefault();
			if (next.kind === "step") onStep(next.index);
			else act(next);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [isZoomed, index, count, onStep, act]);
}

function ShowEarlierQ({ isBusy, onShow, busyLabel = "Loading…" }) {
	return <BusyButtonQ className="btn ghost sm queue-earlier" label="Show earlier" busyLabel={busyLabel} isBusy={isBusy} onPress={onShow} />;
}

// a native listener → React's own wheel listener is passive and cannot keep the page still; with Ctrl or Cmd the wheel is the browser's zoom
function useViewerWheelQ({ figureRef, apply }) {
	useEffectQ(() => {
		const figure = figureRef.current;
		if (!figure) return undefined;
		const onWheel = (event) => {
			if (event.ctrlKey || event.metaKey) return;
			event.preventDefault();
			const point = getStagePointQ(event);
			apply((view, frame) => getScaledViewQ(view, frame, getWheelFactorQ(event, frame.stage.height), point));
		};
		figure.addEventListener("wheel", onWheel, { passive: false });
		return () => figure.removeEventListener("wheel", onWheel);
	}, [figureRef, apply]);
}

/**
 * The figure's pointer handlers: a drag pans, two fingers zoom, a double tap or a double-click goes between fitted and enlarged.
 * A touch double tap is read here, a mouse's from the browser (its speed is the reader's own setting) → a tap that sends both counts once.
 */
function usePictureHandQ(apply) {
	const hand = useRefQ({ points: new Map(), down: null, tap: null, isTouch: false });
	const toggle = (point) => apply((view, frame) => getToggledViewQ(view, frame, point), true);
	const onPointerDown = (event) => {
		// Ctrl with the main button is a Mac's right-click
		if (event.button === 0 && !event.ctrlKey) setPressQ(hand.current, event);
	};
	const onPointerCancel = (event) => {
		hand.current.points.delete(event.pointerId);
		hand.current.tap = null;
	};
	const onPointerMove = (event) => {
		const { points } = hand.current;
		if (!points.has(event.pointerId)) return;
		// no button held → the release never reached the page (a menu, another window)
		if (event.buttons === 0) return onPointerCancel(event);
		const from = [...points.values()];
		points.set(event.pointerId, getStagePointQ(event));
		const to = [...points.values()];
		apply((view, frame) => getDraggedViewQ(view, frame, from, to));
	};
	const onPointerUp = (event) => {
		if (!hand.current.points.delete(event.pointerId)) return;
		const up = { ...getStagePointQ(event), at: event.timeStamp };
		const { tap, isDouble } = getLiftQ(hand.current, up);
		hand.current.tap = tap;
		if (isDouble) toggle(up);
	};
	const onDoubleClick = (event) => {
		if (!hand.current.isTouch) toggle(getStagePointQ(event));
	};
	return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onDoubleClick };
}

// one pointer more in the hand; only a lone one can be a tap
function setPressQ(hand, event) {
	event.currentTarget.setPointerCapture(event.pointerId);
	const point = getStagePointQ(event);
	hand.points.set(event.pointerId, point);
	hand.isTouch = event.pointerType === "touch";
	hand.down = hand.points.size === 1 ? { ...point, at: event.timeStamp } : null;
}

// a pointer's place on the figure, from its centre
function getStagePointQ({ currentTarget, clientX, clientY }) {
	const box = currentTarget.getBoundingClientRect();
	return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 };
}

// the name gives way first; the place is never cut (base.css → .queue-viewer-name); a step's title names its arrow only where the arrow steps
function ViewerBarQ({ image, index, count, isBroken, zoom, onStep, onClose }) {
	const isZoomed = zoom.view !== null;
	return (
		<div className="queue-viewer-bar">
			<span className="queue-viewer-name">
				<span className="queue-viewer-label">{image.name}</span>
				<span className="queue-viewer-size">{` · ${getSizeTextQ(image.bytes)}`}</span>
				<span className="queue-viewer-place">{` · ${index + 1} of ${count}`}</span>
			</span>
			<ZoomControlsQ zoom={zoom} />
			<button type="button" className="btn ghost sm icon" aria-label="Previous image" title={isZoomed ? "Previous image" : "Previous image (←)"} disabled={index === 0} onClick={() => onStep(index - 1)}><Icon name="chevron-left" size={16} /></button>
			<button type="button" className="btn ghost sm icon" aria-label="Next image" title={isZoomed ? "Next image" : "Next image (→)"} disabled={index === count - 1} onClick={() => onStep(index + 1)}><Icon name="chevron-right" size={16} /></button>
			<DownloadImageQ id={image.id} isBroken={isBroken} />
			<button type="button" className="btn ghost sm icon" aria-label="Close" title="Close (Esc)" onClick={onClose}><Icon name="x" size={16} /></button>
		</div>
	);
}

/** Zoom out, the level, Zoom in, Fit; on a phone one button that goes between fitted and enlarged. None works before the picture has loaded, or when it cannot be. */
function ZoomControlsQ({ zoom: { frame, view, apply, act } }) {
	const isPhone = usePhoneQ();
	const level = view?.level ?? frame?.fit;
	const spoken = useSpokenZoomQ(view?.level ?? null);
	const groupRef = useKeptFocusQ(isPhone);
	const fit = <ZoomButtonQ label="Fit to window" title="Fit to window (0)" glyph="maximize" isOff={!view} onPress={() => act(ZOOM_FIT_Q)} />;
	const enlarge = <ZoomButtonQ label="Enlarge image" title="Enlarge image" glyph="plus" isOff={!frame} onPress={() => apply(getToggledViewQ, true)} />;
	return (
		<div ref={groupRef} role="group" aria-label="Zoom" className="queue-viewer-zoom">
			{isPhone ? (view ? fit : enlarge) : (
				<>
					<ZoomButtonQ label="Zoom out" title="Zoom out (-)" glyph="minus" isOff={!view} onPress={() => act(ZOOM_OUT_Q)} />
					<span className="queue-viewer-level">{frame && <><span className="sr-only">Zoom </span>{getLevelTextQ(level)}</>}</span>
					<ZoomButtonQ label="Zoom in" title="Zoom in (+)" glyph="plus" isOff={!frame || level >= getLevelMaxQ(frame)} onPress={() => act(ZOOM_IN_Q)} />
					{fit}
				</>
			)}
			<span role="status" className="sr-only">{spoken}</span>
		</div>
	);
}

// a focused control that leaves with its layout drops the focus on the page → the viewer's panel takes it
function useKeptFocusQ(isPhone) {
	const groupRef = useRefQ(null);
	useEffectQ(() => {
		if (document.activeElement === document.body) groupRef.current?.closest('[role="dialog"]')?.focus();
	}, [isPhone]);
	return groupRef;
}

// aria-disabled, never disabled → a control that reaches its limit under the finger or the keyboard keeps the focus in the viewer
function ZoomButtonQ({ label, title, glyph, isOff, onPress }) {
	return <button type="button" className="btn ghost sm icon" aria-label={label} title={title} aria-disabled={isOff || undefined} onClick={isOff ? undefined : onPress}><Icon name={glyph} size={16} /></button>;
}

// the level the reader's own zoom came to rest at; nothing is said while the viewer opens at fit
function useSpokenZoomQ(level) {
	const [text, setText] = useStateQ("");
	useEffectQ(() => {
		const timer = setTimeout(() => setText((prev) => (level === null ? prev && "Fitted to the window" : `Zoom ${getLevelTextQ(level)}`)), ZOOM_Q.SPEAK_MS);
		return () => clearTimeout(timer);
	}, [level]);
	return text;
}

// the serve route's download flag → the server names the file; an image that did not load has nothing to save
function DownloadImageQ({ id, isBroken }) {
	const glyph = <Icon name="download" size={16} />;
	if (isBroken) return <button type="button" className="btn ghost sm icon" aria-label="Download image" title="Download image" disabled>{glyph}</button>;
	return <a className="btn ghost sm icon" href={`${getImageUrlQ(id)}?download=1`} download aria-label="Download image" title="Download image">{glyph}</a>;
}

function getSteppedIndexQ(index, count, key) {
	const next = key === "ArrowRight" ? index + 1 : key === "ArrowLeft" ? index - 1 : index;
	return next === index || next < 0 || next >= count ? null : next;
}

/** Any view brought inside the limits: at fit → null, past the maximum → the maximum; a side larger than the stage never shows past its edge, a smaller one stays centred. */
function getBoundViewQ(view, frame) {
	if (view === null || view.level <= frame.fit * ZOOM_Q.FIT_SLACK) return null;
	const level = Math.min(view.level, getLevelMaxQ(frame));
	const getBound = (offset, side) => {
		const reach = Math.max(0, (frame.natural[side] * level - frame.stage[side]) / 2);
		return Math.min(reach, Math.max(-reach, offset));
	};
	return { level, x: getBound(view.x, "width"), y: getBound(view.y, "height") };
}

function getLevelMaxQ({ fit }) {
	return Math.max(1, fit * ZOOM_Q.FITS.MAX);
}

/** The view at a level, the image pixel under the point held there. */
function getZoomedViewQ(view, frame, level, point = STAGE_CENTRE_Q) {
	const from = view ?? { level: frame.fit, ...STAGE_CENTRE_Q };
	// held to the limits before the offset is worked out → at the maximum a further zoom moves nothing
	const target = Math.min(getLevelMaxQ(frame), Math.max(frame.fit, level));
	const ratio = target / from.level;
	return getBoundViewQ({ level: target, x: point.x - (point.x - from.x) * ratio, y: point.y - (point.y - from.y) * ratio }, frame);
}

function getScaledViewQ(view, frame, factor, point) {
	return getZoomedViewQ(view, frame, (view?.level ?? frame.fit) * factor, point);
}

/** Fitted ↔ enlarged: natural size, or twice the fitted size where that is larger. */
function getToggledViewQ(view, frame, point) {
	return view === null ? getZoomedViewQ(null, frame, Math.max(1, frame.fit * ZOOM_Q.FITS.ENLARGED), point) : null;
}

/** The view after one of the bar's or the keys' acts (ZOOM_KEYS_Q, PAN_KEYS_Q). */
function getActedViewQ(view, frame, act) {
	if (act.kind === "pan") return getPannedViewQ(view, frame, act.by);
	return act.kind === "fit" ? null : getScaledViewQ(view, frame, act.factor);
}

function getPannedViewQ(view, frame, by) {
	return view === null ? null : getBoundViewQ({ ...view, x: view.x + by.x, y: view.y + by.y }, frame);
}

/**
 * One pointer pans, two zoom by their distance around the point between them and pan with it.
 * @param from - the held pointers' places before the move, in the order they came down
 * @param to - the same pointers after it
 */
function getDraggedViewQ(view, frame, from, to) {
	const [start, end] = [getSpanQ(from), getSpanQ(to)];
	const zoomed = from.length < 2 ? view : getScaledViewQ(view, frame, end.distance / start.distance, start);
	return getPannedViewQ(zoomed, frame, { x: end.x - start.x, y: end.y - start.y });
}

// the first two pointers' middle and distance (one pointer: its own place); 1 px at least → two on one spot never divide by 0
function getSpanQ([first, second = first]) {
	return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2, distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)) };
}

/** A key's act on the viewer; with Ctrl, Cmd or Alt it is the browser's own → null. The arrows step at fit and pan while zoomed. */
function getViewerKeyActQ({ key, ctrlKey, metaKey, altKey }, { isZoomed, index, count }) {
	if (ctrlKey || metaKey || altKey) return null;
	if (Object.hasOwn(ZOOM_KEYS_Q, key)) return ZOOM_KEYS_Q[key];
	if (isZoomed) return Object.hasOwn(PAN_KEYS_Q, key) ? PAN_KEYS_Q[key] : null;
	const next = getSteppedIndexQ(index, count, key);
	return next === null ? null : { kind: "step", index: next };
}

// a wheel tells its turn in pixels, lines or pages (WheelEvent.deltaMode); equal turns up and down undo each other
function getWheelFactorQ({ deltaY, deltaMode }, stageHeight) {
	const px = deltaY * [1, ZOOM_Q.WHEEL.LINE_PX, stageHeight][deltaMode];
	return ZOOM_Q.STEP ** (-px / ZOOM_Q.WHEEL.NOTCH_PX);
}

/** What a pointer's lift makes: the tap kept for the next one, and whether it closes a double tap. A swipe is no tap, wherever it ends. */
function getLiftQ({ isTouch, down, tap }, up) {
	const isTap = isTouch && isSameTapQ(down, up);
	const isDouble = isTap && isSameTapQ(tap, up);
	return { tap: isTap && !isDouble ? up : null, isDouble };
}

// down → up of one tap, and the tap before it → this one
function isSameTapQ(from, to) {
	return from !== null && to.at - from.at <= ZOOM_Q.TAP.MS && Math.hypot(to.x - from.x, to.y - from.y) <= ZOOM_Q.TAP.PX;
}

function getLevelTextQ(level) {
	return `${Math.round(level * 100)}%`;
}

/** A row per recipient; from five on, one roll-up line opens the received and waiting ones while the not received, missed, not reachable and next turn ones stay listed under it. */
function RecipientsQ({ entryId, copies, pageNames, queue, onResend }) {
	const busy = queue?.busy;
	const acts = useItemActsQ({ items: copies, queue, onAct: queue?.orders.act, focusAt: `#${ORDER_ID_PREFIX_Q}${entryId}` });
	const resendable = copies.filter((copy) => copy.canResend);
	const isRolledUp = copies.length >= ORDERS_Q.ROLL_UP_FROM;
	const isOutside = (copy) => !isRolledUp || SHOWN_RECEIPTS_Q.includes(getReceiptQ(copy));
	const list = (shown) => <ul className="queue-recipients" aria-label="Recipients">{shown.map((copy) => <RecipientRowQ key={copy.id} copy={copy} pageNames={pageNames} busy={busy} acts={acts.getButtons(copy)} onResend={onResend} />)}</ul>;
	const [counts, ...badges] = getRollUpFactsQ(copies);
	return (
		<>
			{isRolledUp && (
				<details className="queue-roll-up">
					<summary className="group disclosure fs-meta"><RollUpCountsQ parts={counts.parts} /><RowFactsQ facts={badges} /></summary>
					{list(copies.filter((copy) => !isOutside(copy)))}
				</details>
			)}
			{copies.some(isOutside) && list(copies.filter(isOutside))}
			{resendable.length >= 2 && <BusyButtonQ className="btn ghost sm" label={`Resend to ${resendable.length}`} busyLabel="Resending…" isBusy={resendable.some((copy) => getItemBusyQ(busy, copy).isBusy)} onPress={() => onResend(resendable)} />}
			{acts.dialog}
		</>
	);
}

// a space between segments is the only break → each `n word ·` whole, the chevron kept with the first (base.css → .queue-roll-up-counts)
function RollUpCountsQ({ parts }) {
	const [first, ...rest] = parts.map((part, index) => (index < parts.length - 1 ? `${part} ·` : part));
	return (
		<span className="queue-roll-up-counts">
			<span className="queue-roll-up-lead"><DisclosureChevron /><span>{first}</span></span>
			{rest.map((unit) => <React.Fragment key={unit}>{" "}<span className="queue-roll-up-unit">{unit}</span></React.Fragment>)}
		</span>
	);
}

// `7 sessions · 4 received · 1 not yet · 1 next turn · 1 not reachable · 1 missed · 1 removed` + the amber `1 not received`; a zero count is left out, and an order's only owner end is a removal
function getRollUpFactsQ(copies) {
	const receipts = copies.map(getReceiptQ);
	const counted = (receipt) => getReceiptCountQ(receipts, receipt);
	const parts = [`${copies.length} sessions`, `${counted("received")} received`, `${counted("notYet")} not yet`, `${counted("nextTurn")} next turn`, `${counted("notReachable")} not reachable`, `${counted("missed")} missed`, `${counted("ended")} removed`].filter((part, index) => index === 0 || !part.startsWith("0 "));
	const failed = counted("notReceived");
	return [{ parts }, ...(failed > 0 ? [getNotReceivedFactQ(failed)] : [])];
}

// an order on a report's sheet is the report's answer text; a standalone order is the message's body
function getOrderTextQ(item) {
	return item.kind === "report" ? (item.answer?.text ?? "") : item.body;
}

// a receipt's time, then the item a sent-on reply came from: `Received · 14:52 · sent on from #41`
function getRecipientFactsQ(copy) {
	const time = getReceiptQ(copy) === "received" && copy.deliveredAt ? formatKstTime(copy.deliveredAt) : copy.ownerWithdrawnAt && formatKstTimeOnDay(copy.ownerWithdrawnAt, copy.answeredAt, getEndTimeQ);
	const from = copy.sentOn?.fromId && `sent on from #${copy.sentOn.fromId}`;
	return [getCopyReceiptFactQ(copy), ...[time, from].filter(Boolean).map((text) => ({ text }))];
}

/**
 * The session name and its receipt; Resend only where the queue names it (canResend); a refused act says why under the row, until the copy is received.
 * @param acts - Remove and Send to another session where the server allows them (useItemActsQ), on a line of their own: the row's one line has no room
 */
function RecipientRowQ({ copy, pageNames = null, busy, acts = [], onResend }) {
	const idPrefix = getPageIdQ(copy.session.sessionIdPrefix, pageNames);
	const { isBusy, error } = getItemBusyQ(busy, copy);
	return (
		<>
			<li className="queue-recipient">
				<span className="queue-recipient-name" title={copy.session.name}><ItemSessionNameQ session={copy.session} /></span>
				{idPrefix !== undefined && <MachineString>{idPrefix}</MachineString>}
				<RowFactsQ facts={getRecipientFactsQ(copy)} />
				{copy.canResend && <BusyButtonQ className="btn sm" label="Resend" busyLabel="Resending…" isBusy={isBusy} onPress={() => onResend([copy])} />}
			</li>
			{acts.length > 0 && (
				<li className="queue-recipient-acts">
					{acts.map((act) => <button key={act.label} type="button" className="btn sm" aria-disabled={isBusy || undefined} onClick={isBusy ? undefined : act.onPress}>{act.label}</button>)}
				</li>
			)}
			{error && getReceiptQ(copy) !== "received" && <li className="queue-recipient-refusal"><ToneLineQ tone="crit" role="alert" isTextToned>{error}</ToneLineQ></li>}
		</>
	);
}

// the composer in its order use: the label line names every receiving session; the send carries the ink once the box holds text and a session is ticked
function OrderComposerQ({ queue, targets, rows = [], box, tray, isReady = true }) {
	const { orders } = queue;
	const [changed, setChanged] = useRecipientsNoteQ(targets, box, isReady);
	const onText = (text) => { setChanged(null); box.setText(text); };
	const parts = getSendPartsQ(targets);
	const onSend = () => {
		const invalid = getOrderInvalidQ(targets, box.text);
		if (invalid === null) {
			setChanged(null);
			return orders.send({ sessionIds: targets.ids, text: box.text }, targets.names, box.shots);
		}
		orders.putError(invalid.message);
		const selector = invalid.focus === "box" ? `#${ORDERS_Q.BOX_ID}` : ".queue-sessions .ctl-checkbox";
		window.document?.querySelector(selector)?.focus();
	};
	return (
		<ComposerQ field={{ id: ORDERS_Q.BOX_ID, label: <OrderLabelQ rows={rows.filter((row) => targets.ids.includes(row.id))} /> }} tray={tray}
			text={box.text} onText={onText} isBusy={box.isBusy}
			buttons={[{ label: getSendLabelQ(parts), parts, isInk: box.text.trim() !== "" && targets.ids.length > 0, keyName: "send", onPress: onSend }]}
			note={<ComposerNoteQ error={box.error} info={changed} tray={tray} fieldId={ORDERS_Q.BOX_ID} rest={getOrderNoteQ(targets, isReady ? rows : null)} />} />
	);
}

/**
 * The once-said note under a draft whose recipients changed (spec §9.2); a change before the rail first loads is no change.
 * @returns [note, setNote] — the note, null when none; cleared by the caller on a keystroke or a send
 */
function useRecipientsNoteQ(targets, box, isReady) {
	const [note, setNote] = useStateQ(null);
	const key = targets.ids.join(",");
	const last = useRefQ(null);
	const hasDraft = box.text.trim() !== "" || box.shots.length > 0;
	useEffectQ(() => {
		if (!isReady) return;
		if (last.current !== null && last.current !== key && hasDraft) setNote(getRecipientsNoteQ(targets.names));
		last.current = key;
	}, [key, isReady]);
	return [note, setNote];
}

// `New order to harbor, meadow` — every name, an ended, not reachable or next-turn one with its bare mark after it, the comma after the mark; none → said in dim (spec §9.2 → Label line)
function OrderLabelQ({ rows }) {
	if (rows.length === 0) return <>New order · no session ticked</>;
	return (
		<>
			{"New order to "}
			{rows.map((row, index) => (
				<React.Fragment key={row.id}>
					{index > 0 && " "}
					<span className="queue-order-to">
						{row.name}
						{row.state === "exited" && <> <StateMarkQ tag="ended" word={EXIT_REASON_LABEL_Q.ended} title={EXIT_REASON_LABEL_Q.ended} /></>}
						{row.state === "stale" && <> <StateMarkQ tag="warn" word={RECEIPT_Q.notReachable} title={RECEIPT_Q.notReachable} /></>}
						{row.state === "live" && !row.isWaiting && <> <StateMarkQ tag="pause" word={RECEIPT_Q.nextTurn} title={RECEIPT_Q.nextTurn} /></>}
						{index < rows.length - 1 && ","}
					</span>
				</React.Fragment>
			))}
		</>
	);
}

/** The order box's text, busy state, refusal and images. */
function getOrderBoxQ(queue) {
	const { orders } = queue;
	const { composer } = orders;
	return { text: composer.text, setText: orders.setText, isBusy: composer.isBusy, error: composer.error, shots: composer.images ?? [], setShots: orders.setImages, putError: orders.putError };
}

/**
 * What a composer's images do: add (button, drop, paste) with the limits, remove, try an upload again.
 * Focus: an image added → the box · removed → the next remove button, else the box.
 * @param box - `{ shots, setShots, putError }` of the draft or order box the images belong to
 */
function getTrayQ({ fieldId, box, isOver = false, noun = "order" }) {
	const { shots, setShots, putError } = box;
	const focus = (id) => window.document?.getElementById(id)?.focus();
	return {
		shots,
		isOver,
		onFiles: (files, isPasted) => {
			focus(fieldId);
			return putFilesQ({ files, shots, setShots, putError, isPasted, noun });
		},
		onRemove: (key) => {
			const index = shots.findIndex((shot) => shot.key === key);
			deleteShotQ(shots[index], setShots);
			focus(shots[index + 1] ? getRemoveIdQ(fieldId, shots[index + 1].key) : fieldId);
		},
		onRetry: (key) => putRetryQ(shots.find((shot) => shot.key === key), setShots),
	};
}

/** Checks the files, adds the ones that pass with one line for the rest, then uploads each as it is added. */
async function putFilesQ({ files, shots, setShots, putError, isPasted = false, noun }) {
	const candidates = await Promise.all(files.map(getCandidateQ));
	const { added, refusal } = getAddPlanQ(shots.length, candidates, noun);
	putError(refusal);
	const fresh = added.map((candidate, index) => getShotQ(candidate, isPasted ? getPastedNameQ(shots, index, candidate.type) : candidate.name));
	setShots((prev) => [...prev, ...fresh]);
	await Promise.all(fresh.map((shot) => putUploadQ(shot, setShots)));
}

async function getCandidateQ(file) {
	const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
	return { file, name: file.name, bytes: file.size, type: getImageTypeQ(head) };
}

// the signature only: the server reads the whole header and stays the judge → the page may refuse less, never more
function getImageTypeQ(bytes) {
	const text = (start, end) => String.fromCharCode(...bytes.slice(start, end));
	if (bytes.length >= PNG_SIGNATURE_Q.length && PNG_SIGNATURE_Q.every((byte, index) => bytes[index] === byte)) return "png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
	if (text(0, 6) === "GIF87a" || text(0, 6) === "GIF89a") return "gif";
	if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "webp";
	return null;
}

/**
 * The files that fit the type, the size and the count of one order or answer `{ added }`, and the one line naming the rest (null when none).
 * @param noun - what carries the images, in the count's words: `order` or `answer`
 */
function getAddPlanQ(count, candidates, noun = "order") {
	const fitting = candidates.filter((candidate) => candidate.type !== null && candidate.bytes <= IMAGES_Q.BYTES_MAX);
	const added = fitting.slice(0, Math.max(0, IMAGES_Q.MAX - count));
	const refused = candidates.filter((candidate) => !fitting.includes(candidate));
	return { added, refusal: getRefusalLineQ(refused, fitting.length - added.length, noun) };
}

function getRefusalLineQ(refused, overflow, noun) {
	const megabytes = IMAGES_Q.BYTES_MAX / IMAGES_Q.MB;
	if (refused.length === 0) return overflow === 0 ? null : `Up to ${IMAGES_Q.MAX} images per ${noun}: ${overflow} ${overflow === 1 ? "was" : "were"} not added.`;
	if (refused.length === 1 && overflow === 0) {
		const [file] = refused;
		return `${file.name} was not added: ${file.type === null ? `only ${IMAGES_Q.TYPES} images` : `over ${megabytes} MB`}.`;
	}
	// two sentences, each within the twelve-word cap (spec §12.7)
	const cap = overflow > 0 ? `, ${IMAGES_Q.MAX} per ${noun}` : "";
	return `${refused.length + overflow} files were not added. Only ${IMAGES_Q.TYPES}, ${megabytes} MB each${cap}.`;
}

function getPastedNameQ(shots, index, type) {
	const pasted = shots.filter((shot) => shot.name.startsWith(`${IMAGES_Q.PASTED} `)).length;
	return `${IMAGES_Q.PASTED} ${pasted + index + 1}.${IMAGES_Q.EXTENSION[type]}`;
}

// uploading → the picture from the browser's own memory until the server holds it
// random key → a draft restored after a reload keeps its keys, so a counter that restarts would hand one out again
function getShotQ(candidate, name) {
	return { key: `shot-${crypto.randomUUID()}`, name, bytes: candidate.bytes, status: "uploading", src: URL.createObjectURL(candidate.file), file: candidate.file, id: null, cause: null };
}

function putUploadQ(shot, setShots) {
	const upload = sendImageQ(shot.file, shot.name).then((answer) => {
		const result = getUploadResultQ(answer);
		setShots((prev) => prev.map((one) => (one.key === shot.key ? { ...one, ...result } : one)));
		if (result.status === "stored") URL.revokeObjectURL(shot.src);
		return result;
	});
	UPLOADS_Q.set(shot.key, upload);
	return upload;
}

function putRetryQ(shot, setShots) {
	if (!shot) return;
	setShots((prev) => prev.map((one) => (one.key === shot.key ? { ...one, status: "uploading", cause: null } : one)));
	putUploadQ(shot, setShots);
}

function deleteShotQ(shot, setShots) {
	if (!shot) return;
	UPLOADS_Q.set(shot.key, null);
	if (shot.src.startsWith("blob:")) URL.revokeObjectURL(shot.src);
	setShots((prev) => prev.filter((one) => one.key !== shot.key));
}

// one image per request as the raw body under one fixed type → the server's byte check alone decides; the name is a label only
async function sendImageQ(file, name) {
	try {
		const response = await fetch(`${OWNER_API_Q}/images?name=${encodeURIComponent(getUploadNameQ(name))}`, {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/octet-stream" },
			body: file,
		});
		return { status: response.status, data: await response.json().catch(() => null) };
	} catch {
		return { status: 0, data: null };
	}
}

// the upload's label is one line of at most NAME_MAX characters
function getUploadNameQ(name) {
	return name.replace(/\p{Cc}/gu, " ").trim().slice(0, IMAGES_Q.NAME_MAX).trim() || "image";
}

function getUploadResultQ(answer) {
	const id = answer.data?.id;
	if (isOkAnswerQ(answer) && typeof id === "string") return { status: "stored", id, src: getImageUrlQ(id), cause: null };
	return { status: "failed", cause: getUploadCauseQ(answer) };
}

function getUploadCauseQ(answer) {
	if (answer.status === 0) return "the monitor did not answer";
	const reason = answer.data?.reason;
	return typeof reason === "string" && reason !== "" ? reason : `the monitor answered ${answer.status}`;
}

// every image already stored → sent at once; one still uploading → the send waits for it (Sending…)
function sendWithImagesQ(shots, send, setWaiting) {
	if (shots.every((shot) => shot.status === "stored")) return send(shots.map((shot) => shot.id));
	return sendAfterUploadsQ(shots, send, setWaiting);
}

async function sendAfterUploadsQ(shots, send, setWaiting) {
	setWaiting(true);
	const ids = await getStoredIdsQ(shots);
	setWaiting(false);
	return ids === null ? false : send(ids);
}

/** The ids of the images in their order once every upload settled, those removed by then left out; any other not stored → null and nothing is sent. */
async function getStoredIdsQ(shots) {
	const results = await Promise.all(shots.map((shot) => UPLOADS_Q.get(shot.key) ?? shot));
	const kept = results.filter((_, index) => UPLOADS_Q.get(shots[index].key) !== null);
	return kept.every((result) => result.status === "stored") ? kept.map((result) => result.id) : null;
}

function getImageBodyQ(body, ids) {
	return ids.length > 0 ? { ...body, attachmentIds: ids } : body;
}

// stored images only: a failed or running upload is not on the order yet
function getImageCountLineQ(shots) {
	const stored = shots.filter((shot) => shot.status === "stored");
	if (stored.length === 0) return "";
	const bytes = stored.reduce((sum, shot) => sum + shot.bytes, 0);
	return `${stored.length} ${stored.length === 1 ? "image" : "images"} · ${getSizeTextQ(bytes)}`;
}

function getSizeTextQ(bytes) {
	return bytes >= IMAGES_Q.MB ? `${(bytes / IMAGES_Q.MB).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/** What the note slot says about the images `{ tone, text, retryKey }`: a hanging file, else a failed upload, else uploads running; else null. */
function getImageNoteQ(shots, isOver) {
	if (isOver) return { tone: "info", text: "Drop to add images.", retryKey: null };
	const failed = shots.find((shot) => shot.status === "failed");
	if (failed) return { tone: "crit", text: `${failed.name} could not be uploaded: ${failed.cause}.`, retryKey: failed.key };
	const uploading = shots.filter((shot) => shot.status === "uploading").length;
	if (uploading > 0) return { tone: "info", text: `Uploading ${uploading} ${uploading === 1 ? "image" : "images"}…`, retryKey: null };
	return null;
}

// a composer's image tray and the drop zone feeding it: a file dropped on the zone joins the tray's box
function useTrayZoneQ(fieldId, box, noun) {
	const zone = useDropZoneQ((files) => getTrayQ({ fieldId, box, noun }).onFiles(files, false));
	return { zone, tray: getTrayQ({ fieldId, box, isOver: zone.isOver, noun }) };
}

// a file over the zone → the box shows the drop state; leaving it for a child of the zone is no leave
function useDropZoneQ(onFiles) {
	const [isOver, setOver] = useStateQ(false);
	const hasFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
	const handlers = {
		onDragOver: (event) => {
			if (!hasFiles(event)) return;
			event.preventDefault();
			setOver(true);
		},
		onDragLeave: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOver(false); },
		onDrop: (event) => {
			if (!hasFiles(event)) return;
			event.preventDefault();
			setOver(false);
			onFiles(Array.from(event.dataTransfer.files));
		},
	};
	return { isOver, handlers };
}

// a file dropped outside a composer does nothing, never replacing the page with the file
function usePageDropGuardQ() {
	useEffectQ(() => {
		const stop = (event) => {
			if (event.defaultPrevented || !Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "none";
		};
		window.addEventListener("dragover", stop);
		window.addEventListener("drop", stop);
		return () => {
			window.removeEventListener("dragover", stop);
			window.removeEventListener("drop", stop);
		};
	}, []);
}

function RailFootQ({ queue }) {
	const { sessions } = queue;
	const hasMore = sessions.region.data?.hasMore === true;
	return hasMore ? <span className="fs-meta text-dim">{`Showing the ${sessions.region.data.sessions.length} most recent`}</span> : null;
}

const RELAY_REDACTED_Q = "Text redacted";
// no sender check on the queue → said on every relay sheet, where a relay is read as evidence
const RELAY_NO_LOGIN_Q = "No login: any local process can send as any session, or redact.";

/**
 * The one act on a relay (spec §9.9): asked on its sheet, confirmed in a dialog, sent per copy; partly done keeps the dialog open.
 * @param onRedact - redacts the copies, each one's answer returned
 * @param onDone - the re-read, awaited before the focus moves
 * @param getFocusId - the element that takes the focus once every copy is redacted, the button that asked being gone
 */
function useRelayRedactionQ(onRedact, onDone, getFocusId) {
	const [target, setTarget] = useStateQ(null);
	const [state, setState] = useStateQ({ isBusy: false, error: null, isRedacted: false });
	const ask = useCallbackQ((entry) => { setTarget(entry); setState((prev) => ({ ...prev, error: null })); }, []);
	const cancel = useCallbackQ(() => setTarget(null), []);
	const confirm = useCallbackQ(async () => {
		setState((prev) => ({ ...prev, isBusy: true, error: null }));
		const { error } = getRedactionOutcomeQ(await onRedact(target.copies));
		const isRedacted = error === null;
		setState({ isBusy: false, error, isRedacted });
		if (isRedacted) setTarget(null);
		await onDone();
		// after the re-read → the dialog's own focus return has run
		if (isRedacted) window.document?.getElementById(getFocusId(target))?.focus();
	}, [target, onRedact, onDone, getFocusId]);
	return { target, ...state, ask, cancel, confirm };
}

// the owner route takes one relay id → one request per copy still holding its text, one after another; a redacted copy counts as acted on (isRedactedQ)
async function putRelayRedactionQ(copies, setBusy) {
	const answers = [];
	for (const copy of copies.filter((one) => one.relay.redaction === null)) {
		const answer = await sendOwnerRequestQ(`/items/${copy.id}/redact`, {});
		if (isRedactedAnswerQ(answer)) setBusy((prev) => new Map(prev).set(copy.id, { ...REST_BUSY_Q, takenAt: Date.now() }));
		answers.push(answer);
	}
	return answers;
}

// 409 already_redacted → that copy is done (first wins on the server)
function isRedactedAnswerQ(answer) {
	return isOkAnswerQ(answer) || answer.data?.error === "already_redacted";
}

// some copies left → the count and the ask to press again; the slot draws the glyph
function getRedactionOutcomeQ(answers) {
	const failed = answers.filter((answer) => !isRedactedAnswerQ(answer));
	if (failed.length === 0) return { error: null };
	if (failed.length < answers.length) return { error: `${failed.length} of ${answers.length} copies ${failed.length === 1 ? "was" : "were"} not redacted. Redact text again.` };
	return { error: getOutageStepQ(failed[0]) ?? `Refused: ${getAnswerDetailQ(failed[0])}.` };
}

function RedactConfirmQ({ redaction }) {
	const { target, isBusy, error, cancel, confirm } = redaction;
	const names = getNameListQ(target.copies.map((copy) => copy.session.name));
	return (
		<ConfirmQ title="Redact this relay's text?" commit={{ label: "Redact text", busyLabel: "Redacting…", onPress: confirm }} isBusy={isBusy} error={error} onCancel={cancel}>
			<p className="fs-body text-dim">{`${getSenderLabelQ(target.item.relay.sender)} sent it to ${names}. The text becomes a fixed marker, for good. Who sent it, who received it and when all stay. A session that already received it keeps what it read.`}</p>
		</ConfirmQ>
	);
}

/** The confirmation of an act on an item: no outside close, focus on Cancel, the commit last; the error slot holds its line. */
function ConfirmQ({ title, commit, isBusy, error, onCancel, children }) {
	const cancelRef = useRefQ(null);
	const alertRef = useRefQ(null);
	const placeRef = useRefQ(null);
	const place = useSheetColumnQ(placeRef);
	// the surface opens on its panel → focus moved on after its mount effect, so the dialog is entered on Cancel (spec §9.9)
	useEffectQ(() => cancelRef.current?.focus(), []);
	// a long dialog's body scrolls → its line may arrive below what is drawn
	useEffectQ(() => { if (error !== null) alertRef.current?.scrollIntoView({ block: "nearest" }); }, [error]);
	const footer = (
		<>
			<button ref={cancelRef} type="button" className="btn secondary ml-auto" aria-disabled={isBusy} onClick={isBusy ? undefined : onCancel}>Cancel</button>
			<BusyButtonQ className="btn primary" label={commit.label} busyLabel={commit.busyLabel} isBusy={isBusy} onPress={commit.onPress} />
		</>
	);
	return (
		<div ref={placeRef} className="queue-confirm-place" style={place}>
			<DetailSurface open variant="confirm" suppressOutsideClose isBusy={isBusy} onClose={onCancel} title={title} footer={footer}>
				{children}
				<p ref={alertRef} role="alert" className="fs-meta queue-relay-error">
					{error !== null && <><span aria-hidden="true" className="text-crit">{`${TONE_GLYPH.crit} `}</span>{error}</>}
				</p>
			</DetailSurface>
		</div>
	);
}

// the owner's two ends of a stuck item: the route's name, the server's flag that allows it, its button and its dialog
const ITEM_ACTS_Q = [
	{ action: "remove", flag: "canRemove", label: "Remove", Confirm: RemoveConfirmQ },
	{ action: "send-on", flag: "canSendOn", label: "Send to another session", Confirm: SendOnConfirmQ },
];

/**
 * Remove and Send to another session over `items`: a button only where the server's flag allows the act, asked in its dialog first.
 * A refusal keeps the dialog open; a taken act closes it, and so does a re-read that no longer allows the act.
 * @param onAct - sends `(id, action, body)`, true once the server took it
 * @param focusAt - selector of what takes the focus once the button that asked is gone
 * @returns `{ getButtons(item), dialog }`
 */
function useItemActsQ({ items, queue, onAct, focusAt }) {
	const [asked, setAsked] = useStateQ(null);
	const item = items.find((one) => one.id === asked?.id);
	const isAllowed = asked !== null && item?.[asked.act.flag] === true;
	const leave = () => {
		setAsked(null);
		window.document?.querySelector(focusAt)?.focus({ preventScroll: true });
	};
	useEffectQ(() => { if (asked !== null && !isAllowed) leave(); }, [asked, isAllowed]);
	const send = async (body) => {
		setAsked({ ...asked, hasSent: true });
		if (await onAct(item.id, asked.act.action, body)) leave();
	};
	const getButtons = (one) => ITEM_ACTS_Q.filter((act) => one[act.flag] === true)
		.map((act) => ({ label: act.label, onPress: () => setAsked({ id: one.id, act, hasSent: false }) }));
	if (!isAllowed) return { getButtons, dialog: null };
	const { isBusy, error } = getItemBusyQ(queue.busy, item);
	// that refusal may still be an earlier act's → shown here only once this dialog has sent
	return { getButtons, dialog: <asked.act.Confirm item={item} queue={queue} confirm={{ isBusy, error: asked.hasSent ? error : null, cancel: () => setAsked(null), send }} /> };
}

// what the owner's word on an item is called, in both dialogs
const OWNER_WORD_Q = { decision: "your answer", report: "your reply", message: "this order" };

// an unconfirmed delivery may have been read → no dialog promises that the session never saw the words
function getReadBeforeQ(item) {
	return item.status === "open" ? "" : `If it read ${OWNER_WORD_Q[item.kind]} before, that notice says not to act. `;
}

function RemoveConfirmQ({ item, confirm }) {
	const loss = item.status === "open" ? "will get no answer to it" : `will not get ${OWNER_WORD_Q[item.kind]}`;
	return (
		<ConfirmQ title={item.kind === "message" ? "Remove this order?" : "Remove this item?"} commit={{ label: "Remove", busyLabel: "Removing…", onPress: () => confirm.send({}) }}
			isBusy={confirm.isBusy} error={confirm.error} onCancel={confirm.cancel}>
			<p className="fs-body text-dim">
				<FootNameQ session={item.session} />
				{` ${loss}. It gets a notice of the removal, which approves nothing. ${getReadBeforeQ(item)}${item.scanApproval ? "Its approval request is dropped. " : ""}This cannot be undone.`}
			</p>
		</ConfirmQ>
	);
}

/** Where a recorded answer goes: what is sent, as plain text, then one receiver out of the live sessions, none picked for the owner. The request carries exactly the row picked. */
function SendOnConfirmQ({ item, queue, confirm }) {
	const [receiverId, setReceiverId] = useStateQ(null);
	const [isMissing, setMissing] = useStateQ(false);
	const receivers = getReceiversQ(item, queue.sessions.region.data?.sessions ?? []);
	const receiver = receivers.find((row) => row.id === receiverId) ?? null;
	const send = () => {
		if (receiver !== null) return confirm.send({ sessionId: receiver.id });
		setMissing(true);
		window.document?.getElementById(`queue-receiver-${receivers[0]?.id}`)?.focus();
	};
	const error = confirm.error ?? (isMissing && receiver === null ? "Pick the session that gets it." : null);
	return (
		<ConfirmQ title={`Send ${OWNER_WORD_Q[item.kind]} to another session?`} commit={{ label: "Send", busyLabel: "Sending…", onPress: send }} isBusy={confirm.isBusy} error={error} onCancel={confirm.cancel}>
			<Stack gap="list">
				<SendOnFactsQ item={item} />
				<fieldset className="queue-options">
					<legend>Send it to</legend>
					{receivers.map((row) => <ReceiverRowQ key={row.id} row={row} isChecked={row.id === receiverId} onPick={() => setReceiverId(row.id)} />)}
					{getReceiverNotesQ(receivers, queue).map((note) => <p key={note} className="fs-meta text-dim">{note}</p>)}
				</fieldset>
				<p className="fs-meta text-dim">{SESSIONS_Q.STATEMENT.SHORT}</p>
				<p className="fs-body text-dim">
					<FootNameQ session={item.session} />
					{` gets a notice, not ${OWNER_WORD_Q[item.kind]}. ${getReadBeforeQ(item)}If the receiving session ends first, the monitor may start it again. `}
					{item.isApprovalClass && "An approval can then be carried out with nobody at its terminal. "}
					{"This cannot be undone."}
				</p>
			</Stack>
		</ConfirmQ>
	);
}

// the question and the answer were written elsewhere → each one text node, never the page's elements
function SendOnFactsQ({ item }) {
	const answer = [getPickedOptionTextQ(item) ?? item.answer?.code, item.answer?.text].filter(Boolean).join("\n");
	const isReport = item.kind === "report";
	const rows = [
		[isReport ? "Report" : "Question", item.title],
		[isReport ? "Reply" : "Answer", answer],
		["Time", getDatedTimeQ(item.answeredAt)],
		["Approval", item.isApprovalClass ? "An approval decision. Your answer counts there, once." : "Not an approval decision."],
	];
	return <dl className="scan-facts">{rows.map(([label, value]) => <React.Fragment key={label}><dt>{label}</dt><dd dir="auto" className="whitespace-pre-wrap">{value}</dd></React.Fragment>)}</dl>;
}

// the sessions the server takes as a receiver: live, listed, not the item's own · the item's folder first, where its work most likely goes on
function getReceiversQ(item, rows) {
	const others = rows.filter((row) => row.state === "live" && row.isSelectable && row.id !== item.session.id);
	const isNear = (row) => row.cwd === item.session.cwd;
	return [...others.filter(isNear), ...others.filter((row) => !isNear(row))];
}

// why the choice is short: the list not read, nobody else live, or the Account filter hiding the rest
function getReceiverNotesQ(receivers, queue) {
	if (queue.sessions.region.data === null) return ["The session list is not loaded yet."];
	const profile = queue.filter?.profile;
	return [
		receivers.length === 0 && "No other live session is listed.",
		profile && `Only ${profile} sessions are listed: the Account filter is on.`,
	].filter(Boolean);
}

function ReceiverRowQ({ row, isChecked, onPick }) {
	return (
		<label className="queue-option">
			<input id={`queue-receiver-${row.id}`} type="radio" className="ctl-radio" name="queue-receiver" value={row.id} checked={isChecked} onChange={onPick} />
			<span className="min-w-0">
				<span className="queue-option-head"><span><WhoNameQ who={getSessionWhoQ(row)} /></span></span>
				<span className="queue-option-reason text-dim"><MachineString>{row.sessionIdPrefix}</MachineString>{` · ${getSessionPlaceQ(row)} · `}<RecipientStateQ mark={getSessionMarkQ(row)} /></span>
			</span>
		</label>
	);
}

// the sheet's column as the space either side of it → the confirm centres on the sheet, its scrim still the viewport's; measured before paint and on resize
function useSheetColumnQ(ref) {
	const [place, setPlace] = useStateQ(undefined);
	useLayoutEffectQ(() => {
		const putPlace = () => {
			const column = ref.current?.closest(".queue-sheet")?.getBoundingClientRect();
			if (column) setPlace({ "--queue-sheet-start": `${column.left}px`, "--queue-sheet-end": `${document.documentElement.clientWidth - column.right}px` });
		};
		putPlace();
		window.addEventListener("resize", putPlace);
		return () => window.removeEventListener("resize", putPlace);
	}, [ref]);
	return place;
}

// spec §9.9 → the reason table: the server's codes, the page's words; no sentence holds a limit (the server sets them)
const RELAY_REFUSAL_Q = {
	hop: ["Chain too long", () => "It would pass a relay on too many times."],
	answers: ["Not an answer", () => "It named no relay received from its only recipient."],
	pair_cap: ["Too many to one session", ({ sender, recipient }) => `${sender} hit the hourly limit for ${recipient}.`],
	sender_cap: ["Too many from one session", ({ sender }) => `${sender} hit the hourly relay limit.`],
	machine_cap: ["Machine-wide limit", () => "All sessions together hit the hourly relay limit."],
	token: ["Imitated a queue message", () => "Its text held the queue's own message marker."],
	secret: ["Held a credential", () => "Its text matched a credential pattern."],
	scan_unavailable: ["Could not be checked", () => "The credential check did not run. The relay was not sent."],
	sender_probe: ["From a test session", ({ sender }) => `${sender} is registered as an agent's test session.`],
	sender_not_live: ["Sender not live", () => "The sending session had ended or been replaced."],
	self: ["Sent to itself", ({ sender }) => `${sender} named itself as the recipient.`],
	recipient: ["Recipient cannot take it", () => "Unknown, ended, replaced, unused or a test session."],
};

/** A refusal's reason line; a code the page does not know → `Refused` and the code itself. */
function getRelayRefusalLineQ(reason, names) {
	const known = Object.hasOwn(RELAY_REFUSAL_Q, reason) ? RELAY_REFUSAL_Q[reason] : null;
	if (known === null) return { name: "Refused", sentence: "The queue gave the reason", code: reason };
	return { name: known[0], sentence: known[1](names) };
}

/**
 * A refused relay's sheet (layout §2): the head and title in the page's own words, who it was from and to, the reason;
 * nothing arrived, so the standing line keeps its no-login sentence alone, and the foot only says when.
 */
function RefusedSheetQ({ refusal, queue }) {
	const names = getPageNamesQ(queue);
	const { who, toWho } = getRefusalEndsQ(refusal, names);
	const line = getRelayRefusalLineQ(refusal.reason, { sender: getUnmarkedLabelQ(who), recipient: getUnmarkedLabelQ(toWho) });
	return (
		<div className="card queue-pane queue-sheet">
			<SheetHeadQ queue={queue}><RelayLetterheadQ kind={DONE_KIND_Q.relay} from={who} to={toWho} /></SheetHeadQ>
			<div className="card-bar"><NamesNoteQ /></div>
			<div className="card-body" tabIndex={-1}>
				<div className="queue-sheet-body">
					<p className="queue-date-line">
						<span className="queue-date-facts fs-meta"><span aria-hidden="true" className="text-crit">{`${TONE_GLYPH.crit} `}</span><span className="text-dim">Refused</span></span>
						<span className="fs-meta text-faint tabular-nums" title={`Refused ${getDatedTimeQ(refusal.at)}`}>{getDatedTimeQ(refusal.at)}</span>
					</p>
					<h3 className="queue-sheet-title">{`${REFUSED_KIND_Q} from `}<NoWrap>{who.name}</NoWrap>{getIdTailQ(who)}{" to "}<NoWrap>{toWho.name}</NoWrap>{getIdTailQ(toWho)}</h3>
					<RefusedWhoQ refusal={refusal} names={names} />
					<p className="fs-meta">
						<span className="font-semibold">{line.name}</span>
						<span className="text-dim">{` — ${line.sentence}`}{line.code !== undefined && <>{" "}<MachineString>{line.code}</MachineString>{"."}</>}</span>
					</p>
					<p className="fs-meta text-dim">Its text was not stored.</p>
					<p className="fs-meta text-dim">{RELAY_NO_LOGIN_Q}</p>
				</div>
			</div>
			<div className="card-foot"><div className="queue-composer"><p className="fs-meta text-dim">{`Refused · ${getEndTimeQ(refusal.at)}`}</p></div></div>
		</div>
	);
}

// From and To on the sheet's label column: a name where a loaded session gives one, every id; no outcome, nothing arrived
function RefusedWhoQ({ refusal, names }) {
	const unresolved = refusal.unresolvedCount ?? 0;
	const ends = [
		...refusal.recipientIdPrefixes.map((prefix) => ({ key: prefix, text: <SessionPrefixQ prefix={prefix} names={names} /> })),
		...(unresolved > 0 ? [{ key: "unresolved", text: <><span aria-hidden="true" className="text-dim">{"→ "}</span>{getUnresolvedTextQ(unresolved)}</> }] : []),
	];
	return (
		<div className="queue-option-sides">
			<span className="queue-label">From</span>
			<span><SessionPrefixQ prefix={refusal.senderIdPrefix} names={names} /></span>
			{ends.map((end, index) => (
				<React.Fragment key={end.key}>
					<span className="queue-label">{index === 0 ? "To" : ""}</span>
					<span className="queue-relay-to">{end.text}</span>
				</React.Fragment>
			))}
		</div>
	);
}

// `meadow · 5e55a000`, or the bare id no loaded session names: the line draws the id once, so the name adds none
function SessionPrefixQ({ prefix, names }) {
	const who = names.get(prefix);
	return <>{who !== undefined && <><WhoNameQ who={who} className="font-semibold" />{" · "}</>}<MachineString>{prefix}</MachineString></>;
}

function getUnresolvedTextQ(count) {
	return `${count} ${count === 1 ? "recipient" : "recipients"} that matched no session`;
}

/**
 * Only a relay passed on (hop 1 or later): one short line, `Hop 1 · passed on from #398 · atrium (self-named) · 17:02`, so a time never wraps alone;
 * spec §12.7's sentence (`Hop 1 · sent after quartz (self-named) received relay #398 from atrium (self-named) at 17:02`) in its title and to a reader.
 */
function RelayHopLineQ({ relay, at }) {
	const { sender, hop, parent } = relay;
	if (hop === 0 || parent === null) return null;
	const time = formatKstTimeOnDay(parent.sentAt, at, getDateTimeQ);
	const sentence = `Hop ${hop} · sent after ${getSenderLabelQ(sender)} received relay #${parent.id} from ${getSenderLabelQ(parent.sender)} at ${time}`;
	return (
		<p className="fs-meta text-dim" title={sentence}>
			<span aria-hidden="true">
				<span className="font-semibold">{`Hop ${hop}`}</span>
				{" · passed on from "}<MachineString>{`#${parent.id}`}</MachineString>
				{` · ${getSenderLabelQ(parent.sender)} · `}<time dateTime={parent.sentAt}>{time}</time>
			</span>
			<span className="sr-only">{sentence}</span>
		</p>
	);
}

// the sender registers its own name → shown as written and marked as its own; none registered → its id prefix, the queue's fact
function getSenderWhoQ(sender) {
	return { name: sender.selfDeclaredName ?? sender.sessionIdPrefix, isSelfNamed: sender.selfDeclaredName !== null };
}

// where the open list and its sheet name the sender in words
function getSenderLabelQ(sender) {
	return getWhoLabelQ(getSenderWhoQ(sender));
}

// a session's registered name is its own writing (its register sets it, unchecked) → self-named; the start-directory fallback is the page's
function getSessionWhoQ(session) {
	return { name: session.name, isSelfNamed: session.isNameRegistered === true };
}

// a name the session wrote is marked as its own wherever it is painted, never read as the queue's fact; its id follows where it could be mistaken
function getWhoLabelQ(who) {
	return `${who.name}${who.isSelfNamed ? " (self-named)" : ""}${getIdTailQ(who)}`;
}

// a name inside the page's own sentence: the mark is the head's and the rows', its id kept where the page's names hold one
function getUnmarkedLabelQ(who) {
	return getWhoLabelQ({ ...who, isSelfNamed: false });
}

// account + start-directory tail → tells two same-named sessions apart
function getSessionPlaceQ(session) {
	return `${session.profileLabel} · ${session.cwdTail}`;
}

// an ended copy → `✓ Received 14:52` · `⚠ Lapsed Nov 16 17:21`: the glyph is the word's picture, so hidden
function RelayOutcomeQ({ copy, at }) {
	const outcome = getRelayOutcomeQ(copy);
	return (
		<span className="fs-meta" title={outcome.title}>
			<span aria-hidden="true" className={`text-${outcome.tone}`}>{`${TONE_GLYPH[outcome.tone] ?? ""} `}</span>
			<span className="text-dim">{outcome.word}</span>
			<span className="text-faint tabular-nums">{` ${formatKstTimeOnDay(outcome.at, at, getEndTimeQ)}`}</span>
		</span>
	);
}

// lapsed (the sweep's close) outranks a fetch: the copy left delivery unacknowledged
function getRelayOutcomeQ(copy) {
	if (copy.relay.lapsedAt !== null) return { tone: "warn", word: RELAY_LAPSED_Q, at: copy.relay.lapsedAt, title: `${copy.session.name} did not receive it: its session was replaced, or stayed ended.` };
	if (copy.deliveredAt !== null) return { tone: "ok", word: RECEIPT_Q.received, at: copy.deliveredAt, title: undefined };
	return null;
}

export { ScreenQueue };
// shell reads the nav slot
const QueueNav = { getQueueNavBadge, getQueueTitle };
export { QueueNav };
// the shell's count reads and the page's checks land in one order
export { createReadOrder };
