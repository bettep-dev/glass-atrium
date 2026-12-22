// Screen — unified learning/self-improvement SPA.
// API: single `/api/improvement` + `/stats` endpoint (2-tier auto · safety).
// safety definition: reuses high-impact actions.
// Visual alignment: dual-encoding · WCAG AA · Skim-Scan-Read · prefers-reduced-motion.
// public/ is outside the tsconfig include → TS const imports are impossible.
// The greenfield comparison identifier is used only via the STYLE_REF_GREENFIELD symbolic reference.
import {
  AbsentValue, AgentName, AlertCard, Badge, Bar, CARD_SLOTS, Card, CardHead, CardInfo, DayTokens, DetailField,
  DetailSurface, DisclosureChevron, EMPTY_VALUE_TEXT, EmptyState, FreshnessStamp, HeadStatus, INITIAL_REGION_STATE,
  Icon, Link, LoadingPlaceholder, MachineString, NoWrap, PageErrorBanner, PageHeader, QuietButton,
  REVIEW_FLAG_REASON_ORDER, RefreshButton, RegionFailure, SplitColumn, SplitRow, Stack, StatRow, TONE_GLYPH, TONE_ICON,
  Table, TableCell, TableRow, Tabs, ToneGlyph, TrendChart, TypeScaleStyle, formatInt, formatKstDateTime, formatKstDay,
  formatKstFull, formatPct, formatUsd, getDisplayName, getFetchError, getFreshnessVerdict, getNoticePointer,
  getRegionSummary, getRegionView, getRowFocusProps, getSlotRows, getSourceFailures, getTabPanelProps, getViewState,
  hasFieldValue, isLowSample, putCardFocus, putRegionData, putRegionFailure, putRegionRequest, reviewFlagReasons,
  setViewState, watchViewState,
} from "../ui.js";
import { ImprovementInstrumentationVerdicts, ImprovementInstrumentationView } from "./improvement-instrumentation.js";
import { SymI, confidenceBadgeMetaI, isConfidenceMeasuredI } from "./improvement-shared.js";

const {
	useState: useSI,
	useEffect: useEI,
	useRef: useRI,
	useCallback: useCI,
	useMemo: useMI,
} = React;

// terminal board lanes read this recency slice → their counts carry it as their window
const BOARD_RECENT_LIMIT = 50;
const IMPROVEMENT_LIST_URL = `/api/improvement?limit=${BOARD_RECENT_LIMIT}`;
const IMPROVEMENT_STATS_URL = "/api/improvement/stats";
// orphan learning endpoint surface (canonical learning-aggregator) — aggregate learning signals only.
//   learning-log: source of the learning-aggregator patterns (the real source of the screen's CTM/EPM re-derivation)
// The per-event raw operational log (loop-events) is owned by the Task results screen (not an aggregate signal → operational data) → outcomes.jsx.
const LEARNING_LOG_URL = "/api/improvement/learning-log?limit=50";
// loop-events as a per-event raw operational log is owned by outcomes (the line 13 boundary). This screen consumes only the AGGREGATE
// — cycle change totals (self-improvement applied effect) + verified/reject date trend.
// Raw event rows are not rendered → only aggregate learning signals remain (not a boundary violation).
const LOOP_EVENTS_LIMIT = 200;
const LOOP_EVENTS_URL = `/api/improvement/loop-events?limit=${LOOP_EVENTS_LIMIT}`;
// correction_signals AGGREGATE — stage1-vs-stage2 detection agreement + revision_count delta.
// Consumes aggregate fields only (the list is not rendered) → minimal limit.
const CORRECTION_SIGNALS_URL = "/api/improvement/correction-signals?limit=1";
// corpus-audits — cycle_date UPSERT, so one row per cycle. Consumes only the latest reading + spark → a 60-cycle window.
const CORPUS_AUDITS_URL = "/api/improvement/corpus-audits?limit=60";
// The newest stored cycle report, through the read the health drill-down already uses. This screen consumes only its
// cost_guard spend ledger and its aa_state (both written by autoagent/daemon_cycle.py run_cycle) → one report is the whole window.
const CYCLE_REPORT_URL = "/api/health/daemon-payload?daemon=autoagent&limit=1";
// verified = applied/verified success (next to CTM) · the reject family = rejected/failed (next to EPM) → classified into the 2-series trend.
const TREND_REJECT_RESULTS = new Set([
	"reject",
	"fail",
	"all-reject-alert",
	"reject-streak-snooze",
]);
// Needs-review KPI reason segments (F12) — consumes outcomes /search directly; the classification SoT =
// reviewFlagReasons from ui.jsx (forces the same buckets as the outcomes row badges).
// Same population as the KPI (review_flag_last_7d): days=7 + review_flag=true · poisoned rows are
// excluded client-side (search is designed to expose poisoned rows with a badge — no server filter).
const REVIEW_REASON_ROWS_URL =
	"/api/outcomes/search?days=7&review_flag=true&limit=200";
const TOAST_DURATION_MS = 3200;

// Kanban 3 columns — New suggestions retired.
//   The auto tier is terminalised at creation (resolve_floor_terminalization) → the auto+pending limbo
//   disappears → the "New suggestions" column is empty by construction → removed. Only safety-tier
//   pending/snoozed, which need human approval, are actionable.
//   Awaiting approval (safety pending/snoozed) · Applied (terminal) · Rejected (terminal).
// snoozed is non-terminal + actionable → routed to the safety actionable column
// (prevents polluting the terminal columns) · a snoozed marker on the card.
// variant — card density per lane (T1). full = AppliedHistoryRowI history row · compact =
// CompactProposalCardI single row. applied/safety = full, rejected = compact.
// rejected.tone='crit' colours the ✕ glyph and the reject spark only, never the count.
const KANBAN_COLUMNS = [
	{
		key: "safety",
		label: "Awaiting approval",
		tone: "warn",
		symbol: "⚠",
		variant: "full",
	},
	{
		key: "applied",
		label: "Applied",
		tone: "ok",
		symbol: "✓",
		variant: "full",
	},
	{
		key: "rejected",
		label: "Rejected",
		tone: "crit",
		symbol: "✕",
		variant: "compact",
	},
];

// AWAITING (safety) rows are consumed by the AwaitingListI at the head of the board → the terminal grid iterates only the applied·rejected tracks.
const TERMINAL_COLUMNS = KANBAN_COLUMNS.filter((col) => col.key !== "safety");

// Card-actionable statuses (mirrors the mutation endpoint's actionable set — routes/improvement.ts
// ACTIONABLE_PROPOSAL_STATUSES). Only pending/snoozed show the approve/reject buttons.
const ACTIONABLE_STATUSES_FE = new Set(["pending", "snoozed"]);

const APPROVE_URL = (id) => `/api/improvement/${id}/approve`;
const REJECT_URL = (id) => `/api/improvement/${id}/reject`;

// 'text-ok' → 'ok' — converts the tone string of the badge helpers (confidenceBadgeMetaI/preVerifyBadgeI) to the canonical
// Badge tone prop (unprefixed key). Mapping miss → 'neutral' (keeps the shell neutral).
const toneKeyI = (t) => String(t || "").replace(/^text-/, "") || "neutral";

function ScreenImprovement({ onNav }) {

	const [listState, setListState] = useSI(INITIAL_REGION_STATE);
	const [statsState, setStatsState] = useSI(INITIAL_REGION_STATE);
	const [learningLogState, setLearningLogState] = useSI(INITIAL_REGION_STATE);
	// review-reason rows — failure drops the segment row only; the KPI keeps its plain count
	const [reviewReasonState, setReviewReasonState] = useSI(INITIAL_REGION_STATE);
	const [loopEventsState, setLoopEventsState] = useSI(INITIAL_REGION_STATE);
	const [correctionState, setCorrectionState] = useSI(INITIAL_REGION_STATE);
	const [corpusAuditState, setCorpusAuditState] = useSI(INITIAL_REGION_STATE);
	// newest cycle report — feeds the spend row and the A/A state row, which each state their own failed read → outside the page's region list below
	const [cycleReportState, setCycleReportState] = useSI(INITIAL_REGION_STATE);
	const [drawerRow, setDrawerRow] = useSI(null);
	const [toast, setToast] = useSI(null);
	// id of the approve/reject in-flight card (scalar — card actions are serial, one at a time · no Set needed).
	// null = no action in progress · when it matches row.id, that card's buttons are disabled + spinner.
	const [pendingActionId, setPendingActionId] = useSI(null);
	const [refreshTick, setRefreshTick] = useSI(0);
	// Operating view ↔ instrumentation view — a toggle inside the screen, not a nav item. Both views share the same fetch-state,
	// so toggling itself triggers no refetch.
	const [view, setView] = useSI(() => getViewState(VIEW_STATE_I).view);
	useEI(() => { setViewState(VIEW_STATE_I, { view }); }, [view]);
	useEI(() => watchViewState(VIEW_STATE_I, (next) => setView(next.view)), []);
	// Data as-of — moves only when a payload lands. Stamping it at the moment refresh is pressed
	// would make a failed refresh look like fresh data.
	const [asOf, setAsOf] = useSI(null);

	const toastTimerRef = useRI(null);

	const triggerRefresh = useCI(() => setRefreshTick((t) => t + 1), []);

	const showToast = useCI((tone, message) => {
		setToast({ tone, message });
		if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		toastTimerRef.current = setTimeout(() => setToast(null), TOAST_DURATION_MS);
	}, []);

	// Approve/reject card actions.
	// Success → toast + triggerRefresh (the refetch moves the card to the applied/rejected column).
	// Failure → an explicit toast per status code (no silent fallback). approve is high-impact
	// (daemon-apply mutates agents .md), so the card stays disabled until the response (blocks duplicate clicks).
	// in-flight → pendingActionId disables that card's buttons + spinner.
	// Released in finally — the success return inside try (res.ok) skips an inline clear, so finally is required.
	const runAction = useCI(
		async (action, row) => {
			const id = row?.id;
			if (id === undefined || id === null) return;
			setPendingActionId(id);
			const url = action === "approve" ? APPROVE_URL(id) : REJECT_URL(id);
			try {
				const res = await fetch(url, {
					method: "POST",
					headers: { Accept: "application/json" },
				});
				const body = await res.json().catch(() => ({}));
				if (res.ok) {
					const toast = getSuccessToastI(action, id, body);
					showToast(toast.tone, toast.message);
					triggerRefresh();
					return;
				}
				// non-2xx — body.reason first, otherwise the HTTP status.
				const reason =
					body && body.reason ? String(body.reason) : `HTTP ${res.status}`;
				const tone = res.status === 409 ? "warn" : "crit";
				showToast(
					tone,
					`Couldn't ${action} suggestion #${id}: ${reason.slice(0, 80)}`,
				);
				// 409 (already terminal / noop) → the server state may already have changed, so refresh.
				if (res.status === 409) triggerRefresh();
			} catch (err) {
				const detail = err?.message || String(err);
				showToast(
					"crit",
					`Suggestion #${id} ${action} request error: ${detail.slice(0, 80)}`,
				);
			} finally {
				setPendingActionId(null);
			}
		},
		[showToast, triggerRefresh],
	);

	useEI(
		() => () => {
			if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		},
		[],
	);

	// one request per region → a failed or slow payload never blanks its neighbours, and held data stays through a refresh
	useEI(() => {
		const requests = [
			loadRegionI(IMPROVEMENT_LIST_URL, setListState, () => setAsOf(new Date().toISOString())),
			loadRegionI(IMPROVEMENT_STATS_URL, setStatsState),
			loadRegionI(REVIEW_REASON_ROWS_URL, setReviewReasonState),
			loadRegionI(LEARNING_LOG_URL, setLearningLogState),
			loadRegionI(LOOP_EVENTS_URL, setLoopEventsState),
			loadRegionI(CORRECTION_SIGNALS_URL, setCorrectionState),
			loadRegionI(CORPUS_AUDITS_URL, setCorpusAuditState),
			loadRegionI(CYCLE_REPORT_URL, setCycleReportState),
		];
		return () => {
			for (const request of requests) request.abort();
		};
	}, [refreshTick]);

	const regions = [
		{ source: "suggestions", state: listState },
		{ source: "loop stats", state: statsState },
		{ source: "review reasons", state: reviewReasonState },
		{ source: "pattern ledger", state: learningLogState },
		{ source: "loop events", state: loopEventsState },
		{ source: "correction signals", state: correctionState },
		{ source: "corpus audits", state: corpusAuditState },
	];
	const failures = getPageFailuresI(regions, view);
	const pageFailure = failures.banner;
	// a shared outage owns the one Retry → cards drop theirs
	const regionRetry = pageFailure ? undefined : triggerRefresh;
	const regionStates = regions.map(({ state }) => state);
	const { isBusy } = getRegionSummary(regionStates);

	const columnRows = useMI(() => {
		if (listState.status !== "ready" || !listState.data)
			return { safety: [], applied: [], rejected: [] };
		// The action column (Awaiting approval) consumes the actionable fetch (status pending/snoozed · unlimited recency)
		// · the terminal columns (Applied/Rejected) keep the recency-bounded proposals.
		// Grouping proposals alone would make the latest 50 rows all terminal → the action column permanently empty.
		// actionable_proposals absent → empty column via the || [] guard.
		const actionable = groupByColumnI(
			listState.data.actionable_proposals || [],
		);
		const terminal = groupByColumnI(listState.data.proposals || []);
		return {
			safety: actionable.safety,
			applied: terminal.applied,
			rejected: terminal.rejected,
		};
	}, [listState]);

	// Extract the learning chain (CTM/EPM) + outcome_summary + join_meta.
	const buckets = useMI(() => {
		if (listState.status !== "ready" || !listState.data) return null;
		return {
			ctm: Number(listState.data.ctm_epm_buckets?.ctm_count ?? 0),
			epm: Number(listState.data.ctm_epm_buckets?.epm_count ?? 0),
			outcome: listState.data.outcome_summary || null,
			joinMeta: listState.data.join_meta || null,
		};
	}, [listState]);

	// Parked loop state — banner only when capped_patterns>0. With K=0 the banner must not exist at all, so
	// it renders from the payload's rearm_hint rather than a constant string.
	const applyCapState = useMI(() => {
		if (learningLogState.status !== "ready" || !learningLogState.data)
			return null;
		return learningLogState.data.apply_cap_state || null;
	}, [learningLogState]);

	// Loop suppression breakdown — taken from the same payload as the banner but a separate state. The banner warns about one cap;
	// this value breaks down all five paths.
	const loopSuppression = useMI(() => {
		if (learningLogState.status !== "ready" || !learningLogState.data)
			return null;
		return learningLogState.data.loop_suppression_state || null;
	}, [learningLogState]);

	// prose-only-add per-agent rolling count — null-safe (empty array in periods with no verdict).
	const proseOnlyAdd = useMI(() => {
		if (listState.status !== "ready" || !listState.data) return null;
		return listState.data.prose_only_add_summary || null;
	}, [listState]);

	// Extract the style_ref telemetry — null-safe (every row may be NULL in the OPTIONAL stage).
	const styleRef = useMI(() => {
		if (listState.status !== "ready" || !listState.data) return null;
		return listState.data.style_ref_summary || null;
	}, [listState]);

	// Extract the 3-Tier baseline cohort split — fixed 30d window.
	// Before the migration is applied (column absent) → API 503 → the card hides automatically in the listState.error branch.
	const tierBreakdown = useMI(() => {
		if (listState.status !== "ready" || !listState.data) return null;
		return listState.data.tier_breakdown_30d || null;
	}, [listState]);

	// Extract the confidence_observed × promotion_tier distribution — null-safe (every row may be NULL).
	const confidenceDist = useMI(() => {
		if (listState.status !== "ready" || !listState.data) return null;
		return listState.data.confidence_distribution || null;
	}, [listState]);

	// Reason partition — one segment per row keyed on its reviewFlagReasons[0] (top priority)
	// (prevents double-counting rows with several reasons). Poisoned rows excluded → matches the KPI population (poisoned periods excluded).
	const reviewReasonSegments = useMI(() => {
		if (reviewReasonState.status !== "ready" || !reviewReasonState.data)
			return null;
		const fetchedRows = reviewReasonState.data.rows || [];
		const rows = fetchedRows.filter((r) => r.poisoned_window !== true);
		const byKey = new Map();
		for (const row of rows) {
			const first = reviewFlagReasons(row)[0];
			if (!first) continue;
			const entry = byKey.get(first.key) || { ...first, count: 0 };
			entry.count += 1;
			byKey.set(first.key, entry);
		}
		const items = REVIEW_FLAG_REASON_ORDER.map((key) =>
			byKey.get(key),
		).filter(Boolean);
		// When truncated at the limit=200 cap the sample is partial → the segment notes it is sample-based.
		const isTruncated =
			Number(reviewReasonState.data.total ?? 0) > fetchedRows.length;
		return { items, classifiedTotal: rows.length, isTruncated };
	}, [reviewReasonState]);

	// Derive the loop-events aggregate — change totals (T-IMP-1) + 2-series date trend (T-IMP-4)
	// + reject ratio in the first/second half of the window (T-IMP-6). All real data (no fake fill).
	const loopAggregate = useMI(() => {
		if (loopEventsState.status !== "ready" || !loopEventsState.data)
			return null;
		return deriveLoopAggregateI(loopEventsState.data);
	}, [loopEventsState]);

	return (
		<div className="h-full flex flex-col min-h-0">
			{/* Type scale tokens (ui.jsx SoT) — idempotent mount. Supplies .fs-* utilities + --fs-* CSS vars. */}
			<TypeScaleStyle />
			<style>{`
        @keyframes spinI { from{transform:rotate(0)} to{transform:rotate(360deg)} }
        @media (prefers-reduced-motion: reduce) { .i-act-spin { animation-duration:0.01ms !important; } }
        .i-row-card { cursor:pointer; }
        /* interactive tile — hover = raised-2 shadow step + faint ring, never a transform lift */
        .i-tile-hover { transition:box-shadow 120ms; }
        .i-tile-hover:hover { box-shadow:0 0 0 1px rgb(var(--faint)), var(--shadow-raised-2); }
        @media (prefers-reduced-motion: reduce) { .i-tile-hover { transition:none; } }
        /* board row — one line on the 32 control tier in every state; clipped text keeps its ellipsis, the full text rides in title and the drawer */
        .i-board-row { min-height:var(--ctl-min-h); }
        /* Card meta badges — all moved to the canonical Badge (.pill family) (screen-local badge CSS retired).
           Tone is carried by the status Badge's inner Icon (text-{tone}) · the shell is always neutral (no loud fill · keeps dual encoding). */
        /* Signature cell — 2-line clamp + minimum cell width (prevents crushing) + minimum row height (blocks the 1↔2 line jump). */
        /* line-clamp-2 = webkit box · word-break wraps even long single tokens → prevents horizontal overflow. */
        /* Spinner — replaced the text glyph (↻) with an inline <svg> (Icon 'refresh'). On an svg root the
           transform-origin/transform-box defaults differ by browser, risking an off-center wobble →
           fill-box + center pins the rotation to the icon's own centre (guarantees spinning in place). Stops under reduced-motion. */
        .i-act-spin { display:inline-block; transform-box:fill-box; transform-origin:center; animation:spinI 0.7s linear infinite; }
        /* T3 — asymmetric terminal grid (applied 2fr : rejected 1fr). No inline gridTemplateColumns
           (media queries cannot beat inline styles) → the class declaration + the <640px single-column collapse ship directly
           in the same block (base.css L607 is drawer-only → does not handle the board collapse · verified). */
        /* loop output — column template only (SplitRow owns gap + shared tracks, no three-column preset) · the third card spans the row until three fit */
        .i-loop-grid { --i-loop-metric-h:56px; }
        @media (min-width:768px) { .i-loop-grid { grid-template-columns:repeat(2, minmax(0,1fr)); } .i-loop-grid > :nth-child(3) { grid-column:1 / -1; } }
        @media (min-width:1280px) { .i-loop-grid { grid-template-columns:repeat(3, minmax(0,1fr)); } .i-loop-grid > :nth-child(3) { grid-column:auto; } }
        .i-loop-metric { flex:none; min-height:var(--i-loop-metric-h); display:flex; flex-wrap:wrap; align-items:center; }
        .i-loop-visual { flex:none; overflow:hidden; }
        /* plain ledger rows — one pattern | agent | date grid, each row a subgrid, so agent and date line up down the list */
        .i-plain-rows { display:grid; grid-template-columns:minmax(0,1fr) auto auto; }
        .i-plain-rows > li { display:grid; grid-column:1 / -1; grid-template-columns:subgrid; align-items:center; }
        .i-plain-rows > li > .i-row-note { grid-column:1 / -1; }
        .board-terminal-grid { display:grid; grid-template-columns:minmax(0,2fr) minmax(0,1fr); }
        @media (max-width:640px) { .board-terminal-grid { grid-template-columns:1fr; } }
        /* T6 — shared band for the APPLIED/REJECTED terminal-column headers. Both headers share min-height + vertical centring →
           the list below each header starts at the same Y (top/height synced across columns). */
        .i-col-header { min-height:26px; display:flex; align-items:center; }
      `}</style>

			<div className="flex-shrink-0">
				<PageHeader
					title="Learning"
					freshness={<FreshnessStamp at={asOf} regions={regionStates} />}
					refresh={
						<RefreshButton
							isBusy={isBusy}
							hasRead={asOf !== null}
							onRefresh={triggerRefresh}
							label="Refresh learning data"
						/>
					}
				/>
				<ViewTabsI view={view} onChange={setView} />
			</div>

			{/* Order of the five surfaces — alarm lane → status band → proposal board → pattern ledger → loop output.
          Alarms with a named subject sit above the band · the board, the only write surface, sits above the read-only
          ledger · loop output only means something after reading those three, so it comes last.
          The lane is outside the view branch — alarms must not be hidden in the instrumentation view either. */}
			<div className="space-y-section flex-1 min-h-0">
				<AlarmLaneI applyCap={applyCapState} />
				{pageFailure ? (
					<PageErrorBanner
						sources={pageFailure.sources}
						error={pageFailure.error}
						isBusy={isBusy}
						focusTargetId={getBannerFocusTargetI(view)}
						onRetry={triggerRefresh}
					/>
				) : null}
				<div className="space-y-section" {...getTabPanelProps(VIEW_TABS_ID_I, view)}>
				{view === "instrumentation" ? (
					<InstrumentationViewI
						listState={listState}
						correctionState={correctionState}
						statsState={statsState}
						corpusAuditState={corpusAuditState}
						styleRef={styleRef}
						proseOnlyAdd={proseOnlyAdd}
						tierBreakdown={tierBreakdown}
						confidenceDist={confidenceDist}
						reviewReasons={reviewReasonSegments}
						onNav={onNav}
						onRetry={regionRetry}
						failures={failures}
					/>
				) : (
					<>
						<StatusBandI
							asOf={asOf}
							statsState={statsState}
							listState={listState}
							learningLogState={learningLogState}
							suppression={loopSuppression}
							awaiting={columnRows.safety.length}
							failures={failures}
							styleRef={styleRef}
							corpusAuditState={corpusAuditState}
							onOpenInstrumentation={() => setView("instrumentation")}
						/>
						<div className="flex-1 min-h-0" id="improvement-board">
							<KanbanCardI
								state={listState}
								columnRows={columnRows}
								stats={statsState.data}
								loopAggregate={loopAggregate}
								onRowClick={setDrawerRow}
								onAction={runAction}
								pendingActionId={pendingActionId}
								onRetry={regionRetry}
								failures={failures}
							/>
						</div>
						<PatternLedgerCardI
							state={learningLogState}
							suppression={loopSuppression}
							onRowClick={setDrawerRow}
							onRetry={regionRetry}
							failures={failures}
						/>
						<LoopOutputGroupI
							statsState={statsState}
							cycleReportState={cycleReportState}
							loopEventsState={loopEventsState}
							loopAggregate={loopAggregate}
							listState={listState}
							buckets={buckets}
							onNav={onNav}
							onRetry={regionRetry}
							failures={failures}
						/>
					</>
				)}
				</div>
			</div>

			{drawerRow && (
				<DetailDrawerI row={drawerRow} onClose={() => setDrawerRow(null)} />
			)}
			{toast && <ToastI tone={toast.tone} message={toast.message} />}
		</div>
	);
}

// 2xx toast — an approve whose apply record was not written (exit 26) warns: the row is applied, the table copy is not
function getSuccessToastI(action, id, body) {
	if (action !== "approve") {
		return { tone: "ok", message: `Suggestion #${id} rejected (rejected)` };
	}
	if (body?.record_missing) {
		const reason = body.reason ? String(body.reason) : "apply record not written";
		return { tone: "warn", message: `Suggestion #${id} applied, but ${reason}` };
	}
	return { tone: "ok", message: `Suggestion #${id} approved and applied (applied)` };
}

const sumCountsI = (list) =>
	list.reduce((sum, b) => sum + Number(b.count ?? 0), 0);

// Loop status — only the counts that change the next action, one stat row; the alarm itself lives in the card that owns the rows (spec 44084 §3.1).
function StatusBandI({ asOf, statsState, listState, learningLogState, suppression, awaiting, failures, styleRef, corpusAuditState, onOpenInstrumentation }) {
	const chips = getDeviationChipsI({ styleRef, corpusAuditState, at: asOf });
	return (
		<section id={ANCHOR_ID_I.status} className="flex flex-col gap-list" aria-label="Loop status">
			<Card foot={chips.length > 0 ? <InstrumentationStripI chips={chips} onOpen={onOpenInstrumentation} /> : null}>
				<StatRow stats={getBandStatsI({ asOf, statsState, listState, learningLogState, suppression, awaiting, failures })} />
			</Card>
		</section>
	);
}

function getBandStatsI({ asOf, statsState, listState, learningLogState, suppression, awaiting, failures }) {
	const s = statsState.data || {};
	const noticeSources = failures?.banner?.sources ?? [];
	const appliedHeld = getHeldLabelI(asOf, statsState);
	// a waiting suggestion is news whatever the read's age; only the empty queue needs a fresh read
	const awaitingHeld = awaiting > 0 ? null : getHeldLabelI(asOf, listState);
	const heldBuckets = getSuppressionListI(suppression, "parked");
	const heldNeedingHuman = getHeldNeedingHumanI(suppression);
	return [
		buildBandStatI({ key: "awaiting", label: "Awaiting your decision", owner: "suggestion board", isCovered: noticeSources.includes("suggestions"), status: getBandStatStatusI(listState, listState.data),
			value: formatIntI(awaiting), context: getHeldTextI(awaitingHeld, "Pending or snoozed suggestions") }),
		buildBandStatI({ key: "applied", label: "Applied, 7d", owner: "loop output", isCovered: noticeSources.includes("loop stats"), status: getBandStatStatusI(statsState, statsState.data),
			value: formatIntI(Number(s.cycles_generated_applied_7d ?? 0)),
			context: getAppliedContextI(appliedHeld, s) }),
		buildBandStatI({ key: "held", label: "Held, needs a human", owner: "pattern ledger", isCovered: noticeSources.includes("pattern ledger"), status: getBandStatStatusI(learningLogState, suppression),
			value: heldNeedingHuman > 0 ? <JumpLinkI targetId={ANCHOR_ID_I.heldPatterns}>{formatIntI(heldNeedingHuman)}</JumpLinkI> : formatIntI(0),
			context: `of ${formatIntI(sumCountsI(heldBuckets))} held` }),
	];
}

// a read stats payload with no cycle in the week and none on record → the loop has never run
function hasNoCycleI(stats) {
	return Boolean(stats) && Number(stats.cycle_total_7d ?? 0) === 0 && !stats.latest_cycle_started_at;
}

// no cycle on record → one phrase, never "last None" inside a sentence (spec 44084 §2.2)
function getAppliedContextI(held, stats) {
	const total = Number(stats.cycle_total_7d ?? 0);
	if (hasNoCycleI(stats)) return getHeldTextI(held, "No cycles yet");
	return (
		<>
			{getHeldTextI(held, `of ${getCycleCountTextI(total)} · last `)}
			<NoWrap>{formatCycleStampI(stats.latest_cycle_started_at)}</NoWrap>
		</>
	);
}

function getHeldTextI(held, text) {
	return held ? `${held} · ${text}` : text;
}

// a value slot never shows a number it did not read → busy while in flight, Not loaded once failed or empty (spec 44084 §2.2)
const BAND_ABSENT_CONTEXT_I = {
	unavailable: () => "Not measured — this payload carried no value for it",
	// the value already reads Not loaded → the line is the pointer alone, to whichever surface states the cause
	announced: (owner, isCovered) => getNoticePointer(null, isCovered ? undefined : `the ${owner} below`),
};

function buildBandStatI({ key, label, owner, isCovered, status, value, context }) {
	if (status === "ready") return { key, label, value, context };
	if (status === "loading") return { key, label, isLoading: true };
	const cause = BAND_ABSENT_CONTEXT_I[status](owner, isCovered);
	return { key, label, value: <AbsentValue kind="not-loaded" title={cause} />, context: cause };
}

// in-page jump → scroll and focus the target, never a hash change (the app routes on the hash)
function JumpLinkI({ targetId, children }) {
	const onClick = (event) => {
		event.preventDefault();
		putCardFocus(targetId);
	};
	return <Link href={`#${targetId}`} onClick={onClick}>{children}</Link>;
}

// held count under a failed or aged read → its Last known label, null while fresh (shared verdict rule)
function getHeldLabelI(at, state) {
	if (!at) return null;
	const verdict = getFreshnessVerdict({ tone: "ok", at, regions: [state] });
	return verdict.tone === "ok" ? null : verdict.label;
}

const NOT_READ_CHIP_I = Object.freeze({
	symbol: "ℹ",
	tone: "text-faint",
	label: "not read",
	hint: "This gauge's payload has not been read yet",
});

// Gauge verdicts read the instrumentation view's rules as-is → a copy would let the two views disagree.
function getInstrumentationChipsI(verdicts, styleRef, corpusAuditState, at) {
	const audits =
		corpusAuditState?.status === "ready" ? corpusAuditState.data?.audits : null;
	const style = styleRef
		? verdicts.styleRefGradeBadgeI(
				styleRef.overall_emission_rate ?? null,
				styleRef.overall_uncorroborated_rate ?? null,
			)
		: NOT_READ_CHIP_I;
	const corpus = Array.isArray(audits)
		? getHeldChipI(verdicts.getCorpusGrowthVerdictI(audits[0] ?? null), corpusAuditState, at)
		: NOT_READ_CHIP_I;
	return [
		{ key: "style", name: "Graduation gate", ...style },
		{ key: "corpus", name: "Corpus growth", ...corpus },
	];
}

// A held reading under a failed or aged read takes the shared verdict: Last known, ok → neutral, warn/crit kept.
function getHeldChipI(chip, state, at) {
	if (!at) return chip;
	const verdict = getFreshnessVerdict({ tone: toneKeyI(chip.tone), label: chip.label, at, regions: [state] });
	if (verdict.label === chip.label) return chip;

	return verdict.tone === "neutral"
		? { ...chip, symbol: "ℹ", tone: "text-faint", label: verdict.label }
		: { ...chip, label: verdict.label, isLastKnown: true };
}

const DEVIATION_TONES_I = new Set(["warn", "crit"]);

// gauge key → tone → what the deviation holds up, said once on the Operator view
const DEVIATION_SENTENCE_I = {
	style: {
		warn: "Style check graduation held: too many unconfirmed claims",
		crit: "Style check graduation held: too few runs name a style source",
	},
	corpus: { warn: "Agent prompts grew past their word line" },
};

// the gauges that deviate; empty when no verdict rules are in place (a test sandbox that sets none)
function getDeviationChipsI({ styleRef, corpusAuditState, at }) {
	const verdicts = ImprovementInstrumentationVerdicts;
	if (!verdicts) return [];
	return getInstrumentationChipsI(verdicts, styleRef, corpusAuditState, at).filter((chip) =>
		DEVIATION_TONES_I.has(toneKeyI(chip.tone)),
	);
}

// stat card foot — one sentence per deviating gauge, on the card's text column, then the way to its view
function InstrumentationStripI({ chips, onOpen }) {
	return (
		<div className="flex flex-wrap items-center gap-x-block gap-y-stack" data-testid="instrumentation-strip">
			{chips.map((chip) => {
				const tone = toneKeyI(chip.tone);
				const sentence = DEVIATION_SENTENCE_I[chip.key]?.[tone] ?? `${chip.name} ${chip.label}`;
				return (
					<span key={chip.key} title={chip.hint}>
						<HeadStatus tone={tone}>{chip.isLastKnown ? `Last known: ${sentence}` : sentence}</HeadStatus>
					</span>
				);
			})}
			<button type="button" className="btn ghost sm" onClick={onOpen}>
				Instrumentation →
			</button>
		</div>
	);
}

// payload state → stat state. When ready but the value itself is missing, it is "not measured", not 0.
function getStatStatusI(state, value) {
	if (state.status === "loading") return "loading";
	if (state.status === "error") return "error";
	if (!value) return "unavailable";
	return "ready";
}

// Band stats do not announce failures — one banner only, in the group that owns the payload.
function getBandStatStatusI(state, value) {
	const status = getStatStatusI(state, value);
	return status === "error" ? "announced" : status;
}

// Last cycle time (MM-DD HH:mm, display tz) — no value gives the shared None. Never replaced by 0 or a stale stamp.
function formatCycleStampI(iso) {
	if (!iso || Number.isNaN(new Date(iso).getTime())) return <AbsentValue kind="none" title="No cycle recorded" />;
	return formatKstDateTime(iso);
}

function getCycleCountTextI(count) {
	return `${formatIntI(count)} ${count === 1 ? "cycle" : "cycles"}`;
}

const VIEW_TABS_ID_I = "improvement-view";

// View state in the address (design.md §12.13): #improvement?view=instrumentation
const VIEW_STATE_I = {
	screen: "improvement",
	keys: { view: { kind: "choice", values: ["operator", "instrumentation"], fallback: "operator" } },
};

// the view switch is a label-only tab row under the header → the segmented control in the head slot stays the range control on every screen
function ViewTabsI({ view, onChange }) {
	const tabs = [
		{ key: "operator", label: "Operator" },
		{ key: "instrumentation", label: "Instrumentation" },
	];
	return <Tabs id={VIEW_TABS_ID_I} label="Learning view" tabs={tabs} value={view} onChange={onChange} className="mt-header mb-section" />;
}

// ----- Rolling trend card (T-IMP-4) ------------------------------------------
//
// loop-events verified vs reject by date — one TrendChart per series (focus · read value · date ticks).

// Loop output group — the three cards answer one question ("what did the loop produce"), so the basis is written once in the group
// header. A card with a different basis states its own (CTM/EPM = whole period).
// reporting health is a link, not a card — this screen does not host that figure.
function TrendCardI({ state, aggregate, failures, onRetry }) {
	if (getRegionView(state) === "error") {
		return (
			<div className="card" id={ANCHOR_ID_I.trend}>
				<CardHead title="Verified vs rejected" />
				<div className="px-card-pad pb-card-pad">
					<ErrorBannerI
						focusTargetId={ANCHOR_ID_I.trend}
						source="loop events"
						region="trend"
						error={state.error}
						isBusy={state.busy}
						failures={failures}
						onRetry={onRetry}
					/>
				</div>
			</div>
		);
	}
	if (state.status === "loading" || !aggregate) {
		return (
			<div className="card" id={ANCHOR_ID_I.trend}>
				<CardHead title="Verified vs rejected" />
				{getLoopLoadingSlotI("the trend")}
			</div>
		);
	}

	const series = aggregate.trend || [];
	// under 2 days, or no scored cycle in the recent half → nothing to plot or rate → one line, no chart
	if (series.length < 2 || !aggregate.failAfter?.total) {
		return (
			<div className="card" id={ANCHOR_ID_I.trend}>
				<CardHead title="Verified vs rejected" />
				<EmptyState icon="chart-line" message="Not enough scored cycles to chart yet" hint="The chart draws once two cycles carry a score." />
			</div>
		);
	}

	// verified + rejected share one axis as the rejected share of scored cycles; unscored day → gap
	const points = series.map((d) => {
		const scored = d.verified + d.reject;
		return { label: formatDateI(d.date), value: scored > 0 ? d.reject / scored : null };
	});
	const basis = getLoopBasisI(aggregate);
	return (
		<div className="card" id={ANCHOR_ID_I.trend}>
			<CardHead title="Verified vs rejected" sub={<span title={basis.title}>{basis.text}</span>} />
			{getLoopSlotsI({
				metric: <RejectRateHeadlineI before={aggregate.failBefore} after={aggregate.failAfter} />,
				visual: (
					<TrendChart
						label="Share of scored cycles rejected, per day"
						kind="bars"
						h={112}
						yScale
						maxTicks={5}
						formatValue={(v) => formatPct(v * 100)}
						points={points}
					/>
				),
				foot: `${formatIntI(aggregate.verifiedTotal)} verified and ${formatIntI(aggregate.rejectTotal)} rejected across all ${formatIntI(series.length)} cycle days`,
			})}
		</div>
	);
}

// counts, never a percentage · each half names its cycle days so neither reads as the all-days total
function getRejectRatePhraseI(before, after) {
	if (!after || !after.total) return { recent: "No scored cycles yet", earlier: null };
	const recent = `${formatIntI(after.count)} of ${formatIntI(after.total)} rejected, last ${formatIntI(after.days)} ${after.days === 1 ? "cycle day" : "cycle days"}`;
	if (!before || !before.total) return { recent, earlier: null };
	return { recent, earlier: `${formatIntI(before.count)} of ${formatIntI(before.total)} in the ${formatIntI(before.days)} before` };
}

// the recent count leads, the earlier half on a dim line under it · what the two lines cover → the group head's ⓘ (LoopOutputNotesI)
function RejectRateHeadlineI({ before, after }) {
	const { recent, earlier } = getRejectRatePhraseI(before, after);
	const isMuted = isLowSample(after?.total);
	return (
		<span className="flex flex-col fs-meta">
			<span className={isMuted ? "text-faint" : "text-ink"}>{recent}</span>
			{earlier ? <span className="text-dim">{earlier}</span> : null}
		</span>
	);
}

// "How this is counted" drawer of the Loop output head — what the cycle spend row's amount means, then the reject headline's two lines,
// then what the A/A state row's state decides.
function LoopOutputNotesI() {
	return (
		<div className="flex flex-col gap-list fs-body">
			<p>
				<span className="text-ink font-semibold">{CYCLE_COST_LABEL_I}</span> — {CYCLE_COST_BOUND_NOTE_I}
			</p>
			<p>
				<span className="text-ink font-semibold">{REJECT_RATE_LABEL_I}</span> — {REJECT_RATE_NOTE_I}
			</p>
			<p>
				<span className="text-ink font-semibold">{CYCLE_AA_LABEL_I}</span> — {CYCLE_AA_NOTE_I}
			</p>
		</div>
	);
}

function LoopOutputGroupI({
	statsState,
	cycleReportState,
	loopEventsState,
	loopAggregate,
	listState,
	buckets,
	onNav,
	onRetry,
	failures,
}) {
	// the page notice speaks for loop stats → its one mark sits in the cycle row, the only part that read feeds
	const isStatsCovered = (failures?.banner?.sources ?? []).includes("loop stats");
	return (
		<section className="space-y-group-below" aria-label="Loop output" id={ANCHOR_ID_I.loopOutput}>
			<CardHead
				title="Loop output"
				info={<LoopOutputNotesI />}
				right={
					<button
						className="btn ghost sm"
						onClick={() => {
							if (typeof onNav === "function") onNav("outcomes");
						}}
						aria-label="Open the reporting-health card on the Task results screen"
					>
						Reporting health <Icon name="arrow-right" size={14} />
					</button>
				}
			/>
			{getRegionView(statsState) === "error" && !isStatsCovered ? (
				<ErrorBannerI
					className="px-card-pad"
					focusTargetId={ANCHOR_ID_I.loopOutput}
					source="loop stats"
					error={statsState.error}
					isBusy={statsState.busy}
					failures={failures}
					onRetry={onRetry}
				/>
			) : null}
			{(statsState.status === "ready" && statsState.data) || isStatsCovered ? (
				<CycleDecompositionRowI stats={statsState.data} />
			) : null}
			<CycleCostRowI state={cycleReportState} />
			<CycleAaStateRowI state={cycleReportState} />
			{/* The three cards are three answers to one question, so side by side in one row — stacking them would make the group header's basis
          read as attached to the first card only (wireframe Tier 4 = 3-col). */}
			<SplitRow layout="aligned" className="i-loop-grid">
				<ChangeSummaryCardI
					state={loopEventsState}
					aggregate={loopAggregate}
					failures={failures}
					onRetry={onRetry}
				/>
				<TrendCardI state={loopEventsState} aggregate={loopAggregate} failures={failures} onRetry={onRetry} />
				<BucketRowI state={listState} buckets={buckets} failures={failures} onRetry={onRetry} />
			</SplitRow>
		</section>
	);
}

// Cycle 3-way chip stat row — generated+applied / generated-not-applied / not generated (≤3 categories → chips instead of a chart).
// The three counts partition cycle_total_7d exactly (server partition guarantee).
// stats null → the read failed: the row keeps its label and reads Not loaded in place of the chips
function CycleDecompositionRowI({ stats }) {
	const chips = stats ? [
		["Suggested and applied", Number(stats.cycles_generated_applied_7d ?? 0)],
		["Suggested, not applied", Number(stats.cycles_generated_not_applied_7d ?? 0)],
		["No suggestion", Number(stats.cycles_nothing_generated_7d ?? 0)],
	] : [];

	// no chip states a line to judge against → no tone glyph; the words name each category, the neutral Badge its count
	return (
		<div className="flex items-center gap-list mt-label px-card-pad flex-wrap">
			<span className="fs-meta text-dim font-medium">
				Cycles, 7d
			</span>
			{!stats && <span className="fs-meta"><AbsentValue kind="not-loaded" /></span>}
			{chips.map(([label, count]) => (
				<span key={label} className="fs-meta inline-flex items-center gap-label-inline">
					<span>{label}</span>
					<Badge role="count">{formatIntI(count)}</Badge>
				</span>
			))}
		</div>
	);
}

// autoagent/daemon_cycle_parts/cycle_records.py UNLIMITED_AGENTS — the agent_cap a report carries when no cap was in force
const UNLIMITED_AGENT_CAP_I = 1_000_000;
// a USD amount as the cycle report writes it: digits with at most two decimals
const CYCLE_USD_PATTERN_I = /^\d{1,9}(\.\d{1,2})?$/;
// The amount is a bound, not a bill: the loop counts each call at its per-call budget cap and never reads a metered cost.
// What the bound means is the same in every state → the group head's ⓘ (LoopOutputNotesI), never a hover on the figure.
const CYCLE_COST_BOUND_NOTE_I = "Each call counts at its per-call budget cap, so the cycle spent no more than this";
const CYCLE_COST_LABEL_I = "Last cycle spend";
// the trend card's title and what its headline's two lines cover → the group head's ⓘ, never a hover on the headline
const REJECT_RATE_LABEL_I = "Verified vs rejected";
const REJECT_RATE_NOTE_I =
	"rejected cycles out of scored cycles. The first line covers the newer half of the cycle days, the line under it the older half.";

function readCycleCountI(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readCycleUsdI(value) {
	return typeof value === "string" && CYCLE_USD_PATTERN_I.test(value) ? value : null;
}

// The newest stored cycle report → its spend ledger (payload.cost_guard), or null when no report is stored or its ledger
// cannot be read. The charged amount, the call count, the budget-held count and the agent cap are read together: one missing
// or malformed → no ledger, so a report from before the ledger shows no figures rather than partial ones.
// A limit that was not in force reads null, never a number; a count the report does not carry reads null, never 0.
function getCycleCostI(data) {
	const entry = data?.entries?.[0];
	const guard = entry?.payload?.cost_guard;
	if (typeof guard !== "object" || guard === null || Array.isArray(guard)) return null;
	const chargedUsd = readCycleUsdI(guard.cycle_charged_usd);
	const calls = readCycleCountI(guard.cycle_calls);
	const budgetHeld = readCycleCountI(guard.cycle_deferred_agents);
	const agentCap = readCycleCountI(guard.agent_cap);
	if (chargedUsd === null || calls === null || budgetHeld === null || agentCap === null) return null;
	return {
		runDate: typeof entry.run_date === "string" ? entry.run_date : null,
		chargedUsd,
		calls,
		agentsStarted: readCycleCountI(guard.cycle_agents_started),
		budgetHeld,
		capHeld: readCycleCountI(guard.agent_cap_deferred_agents),
		// "" = no ceiling was set for that cycle
		budgetUsd: readCycleUsdI(guard.cycle_max_budget_usd),
		agentCap: agentCap === 0 || agentCap >= UNLIMITED_AGENT_CAP_I ? null : agentCap,
	};
}

// One cycle's spend ledger → the row's words. An absent limit reads None, never 0; an absent count is left out.
function getCycleCostPartsI(cost) {
	const waiting = cost.budgetHeld + (cost.capHeld ?? 0);
	return {
		label: cost.runDate ? `${CYCLE_COST_LABEL_I}, ${formatDateI(cost.runDate)}` : CYCLE_COST_LABEL_I,
		spend: `At most ${formatUsd(cost.chargedUsd)} for ${formatIntI(cost.calls)} ${cost.calls === 1 ? "call" : "calls"}`,
		counts: [
			...(cost.agentsStarted === null ? [] : [["Agents started", cost.agentsStarted]]),
			...(waiting > 0 ? [["Agents left for the next cycle", waiting]] : []),
		],
		limits: [
			["Cycle budget", cost.budgetUsd === null ? null : formatUsd(cost.budgetUsd)],
			["Agent cap", cost.agentCap === null ? null : formatIntI(cost.agentCap)],
		],
	};
}

// Latest cycle spend row — sits under the cycle chips on the same text column, fed by its own read of the newest cycle report.
// still loading, no stored report, or a report without the ledger → no row: a blank is not a zero
// the read failed → the row keeps its label and reads Not loaded, with the reason on hover
function CycleCostRowI({ state }) {
	const view = getRegionView(state);
	if (view === "error") {
		return (
			<div className="flex items-center gap-list mt-label px-card-pad flex-wrap">
				<span className="fs-meta text-dim font-medium">{CYCLE_COST_LABEL_I}</span>
				<span className="fs-meta"><AbsentValue kind="not-loaded" title={state.error} /></span>
			</div>
		);
	}
	const cost = view === "ready" ? getCycleCostI(state.data) : null;
	if (!cost) return null;
	const parts = getCycleCostPartsI(cost);
	return (
		<div className="flex items-center gap-list mt-label px-card-pad flex-wrap">
			<span className="fs-meta text-dim font-medium">{parts.label}</span>
			<span className="fs-meta text-ink tnum">{parts.spend}</span>
			{parts.counts.map(([label, count]) => (
				<span key={label} className="fs-meta inline-flex items-center gap-label-inline">
					<span>{label}</span>
					<Badge role="count">{formatIntI(count)}</Badge>
				</span>
			))}
			{parts.limits.map(([label, value]) => (
				<span key={label} className="fs-meta inline-flex items-center gap-label-inline">
					<span>{label}</span>
					{value === null ? (
						<AbsentValue kind="none" title={`No ${label.toLowerCase()} was in force`} />
					) : (
						<span className="text-ink tnum">{value}</span>
					)}
				</span>
			))}
		</div>
	);
}

const CYCLE_AA_LABEL_I = "A/A state";
const CYCLE_AA_NOTE_I =
	"The loop suggests nothing until an A/A has passed. The earliest finish holds only if nothing restarts the window.";
// autoagent/daemon_cycle_parts/aa_progress.py AA_PROGRESS.STATE → the words and the Badge tone of each state a report can name
const CYCLE_AA_STATES_I = new Map([
	["none", { text: "No A/A yet", tone: "neutral" }],
	["open", { text: "Open", tone: "info" }],
	["closed", { text: "Closed without a pass", tone: "warn" }],
	["passed", { text: "Passed", tone: "ok" }],
	["failed", { text: "Failed", tone: "warn" }],
	["unknown", { text: "Unknown", tone: "warn" }],
]);
const CYCLE_AA_OVERDUE_I = { text: "Overdue", tone: "warn" };
// a reason is a fault's type and message, cut by its writer near 160 characters → a longer text is cut here, never drawn whole
const CYCLE_AA_TEXT_MAX_I = 300;
// a window runs 14 or 28 days (aa_contract.py AA.DURATION) → a count past ten years is not a window
const CYCLE_AA_DAYS_MAX_I = 3660;
// an aware datetime's isoformat(), as aa_progress.py writes window_start and earliest_finish
const CYCLE_AA_STAMP_PATTERN_I = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const CYCLE_AA_DAY_PATTERN_I = /^\d{4}-\d{2}-\d{2}$/;
const CYCLE_AA_UNREADABLE_NOTE_I = "The cycle report's A/A state is not in a form this page reads";
const CYCLE_AA_NOT_REPORTED_NOTE_I = "The cycle report does not carry it";
const CYCLE_AA_NO_RESTART_NOTE_I = "No restart since the window opened";
// aa_progress.py AA_PROGRESS.REOPEN
const CYCLE_AA_REOPEN_NOTE_I = "The next A/A opens only by daemon_cycle.py --aa-start";

// The readers below answer null for a field the report leaves out or writes null, and undefined for a value outside the field's shape.
const isAbsentI = (value) => value === null || value === undefined;

function readAaTextI(value) {
	if (isAbsentI(value)) return null;
	if (typeof value !== "string") return undefined;
	const text = value.replace(/\p{Cc}+/gu, " ").trim();
	if (text === "") return null;
	return text.length > CYCLE_AA_TEXT_MAX_I ? `${text.slice(0, CYCLE_AA_TEXT_MAX_I - 1)}…` : text;
}

function readAaCountI(value, min, max) {
	if (isAbsentI(value)) return null;
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

// aa_progress.py AaWindowDays: no group reads like a group whose counts are null, one malformed count spoils the group
function readAaDaysI(value) {
	if (isAbsentI(value)) return { needed: null, left: null };
	if (typeof value !== "object" || Array.isArray(value)) return undefined;
	const days = { needed: readAaCountI(value.needed, 1, CYCLE_AA_DAYS_MAX_I), left: readAaCountI(value.left, 0, CYCLE_AA_DAYS_MAX_I) };
	return days.needed === undefined || days.left === undefined ? undefined : days;
}

function readAaStampI(value) {
	if (isAbsentI(value)) return null;
	const isStamp = typeof value === "string" && CYCLE_AA_STAMP_PATTERN_I.test(value) && !Number.isNaN(new Date(value).getTime());
	return isStamp ? value : undefined;
}

function readAaDayI(value) {
	if (isAbsentI(value)) return null;
	return typeof value === "string" && CYCLE_AA_DAY_PATTERN_I.test(value) ? value : undefined;
}

// The newest stored cycle report → its A/A state (payload.aa_state), or null when no report is stored or the report carries
// none: a report from before the cycle recorded the A/A and a no-write run both leave it out, and neither is an A/A state of "none".
// The report is data another process wrote → every field is checked against the shape aa_progress.py writes. A state name this
// page does not know, or one field of another type or outside its range → isReadable false and no field at all, never part of a state.
function getCycleAaStateI(data) {
	const entry = data?.entries?.[0];
	const payload = entry?.payload;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
	const raw = payload.aa_state;
	if (isAbsentI(raw)) return null;
	const runDate = typeof entry.run_date === "string" ? entry.run_date : null;
	const unreadable = { runDate, isReadable: false };
	if (typeof raw !== "object" || Array.isArray(raw)) return unreadable;
	if (typeof raw.state !== "string" || !CYCLE_AA_STATES_I.has(raw.state)) return unreadable;
	const isRestartedThisCycle = isAbsentI(raw.is_restarted_this_cycle) ? false : raw.is_restarted_this_cycle;
	const fields = {
		reason: readAaTextI(raw.reason),
		startId: readAaCountI(raw.start_id, 0, Number.MAX_SAFE_INTEGER),
		windowStart: readAaStampI(raw.window_start),
		days: readAaDaysI(raw.days),
		earliestFinish: readAaStampI(raw.earliest_finish),
		restartReason: readAaTextI(raw.restart_reason),
		restartedOn: readAaDayI(raw.restarted_on),
	};
	if (typeof isRestartedThisCycle !== "boolean" || Object.values(fields).some((value) => value === undefined)) return unreadable;
	return { runDate, isReadable: true, state: raw.state, ...fields, isRestartedThisCycle };
}

function getCycleAaLabelI(runDate) {
	return runDate ? `${CYCLE_AA_LABEL_I}, ${formatDateI(runDate)}` : CYCLE_AA_LABEL_I;
}

// The report's state is read after the cycle's A/A stage → an open A/A with no day left is one whose result did not land.
const isAaOverdueI = (aa) => aa.state === "open" && aa.days.left === 0;

// When an open A/A's result can land, as [label, value or null, what a null means]: a forecast, or the day it was due.
function getCycleAaFinishI(aa) {
	const finish = aa.earliestFinish === null ? null : formatKstDateTime(aa.earliestFinish);
	const isOverdue = isAaOverdueI(aa);
	const left = aa.days.left === null ? "" : `, ${formatIntI(aa.days.left)} ${aa.days.left === 1 ? "day" : "days"} left`;
	const value = finish === null ? null : `${finish}${isOverdue ? ", result not landed" : left}`;
	return [isOverdue ? "Due since" : "Earliest finish", value, CYCLE_AA_NOT_REPORTED_NOTE_I];
}

// An open window's four facts, each [label, value or null, what a null means]. The stamps read in the display zone like the
// page's other cycle times; the restart date is the cycle date its row carries.
function getCycleAaFactsI(aa) {
	const restartDay = aa.isRestartedThisCycle ? "This cycle" : aa.restartedOn === null ? null : formatDateI(aa.restartedOn);
	const restart = restartDay === null ? aa.restartReason : `${restartDay}, ${aa.restartReason}`;
	return [
		["Window from", aa.windowStart === null ? null : formatKstDateTime(aa.windowStart), CYCLE_AA_NOT_REPORTED_NOTE_I],
		["Days needed", aa.days.needed === null ? null : formatIntI(aa.days.needed), CYCLE_AA_NOT_REPORTED_NOTE_I],
		getCycleAaFinishI(aa),
		["Last restart", aa.restartReason === null ? null : restart, CYCLE_AA_NO_RESTART_NOTE_I],
	];
}

// What a state says beyond its name, as whole sentences: why it is unknown, what closed it, what opens the next one.
function getCycleAaNotesI(aa) {
	if (aa.state === "unknown") return [aa.reason === null ? "The trial ledger could not be read" : `The trial ledger could not be read: ${aa.reason}`];
	if (aa.state === "none") return ["A writing cycle opens an install's first A/A"];
	if (aa.state === "closed") return [...(aa.reason === null ? [] : [`Closed by: ${aa.reason}`]), CYCLE_AA_REOPEN_NOTE_I];
	if (aa.state === "failed") return [CYCLE_AA_REOPEN_NOTE_I];
	if (aa.state === "open" && aa.days.needed === null && aa.reason !== null) return [`Days needed not read: ${aa.reason}`];
	return [];
}

// One readable A/A state → the row's words. Only an open A/A has a window to state.
function getCycleAaPartsI(aa) {
	const meta = isAaOverdueI(aa) ? CYCLE_AA_OVERDUE_I : CYCLE_AA_STATES_I.get(aa.state);
	return {
		label: getCycleAaLabelI(aa.runDate),
		state: { text: aa.startId === null ? meta.text : `${meta.text}, A/A ${formatIntI(aa.startId)}`, tone: meta.tone },
		notes: getCycleAaNotesI(aa),
		facts: aa.state === "open" ? getCycleAaFactsI(aa) : [],
	};
}

// Latest A/A state row — under the spend row on the same text column, fed by the same read of the newest cycle report.
// still loading, no stored report, or a report that carries no A/A state → no row: a blank is not a state
// the read failed, or the state is not in a form this page reads → the row keeps its label and reads Not loaded, with the cause on hover
// every value is a text child → a reason that holds markup is printed as its characters
function CycleAaStateRowI({ state }) {
	const view = getRegionView(state);
	const aa = view === "ready" ? getCycleAaStateI(state.data) : null;
	if (view !== "error" && !aa) return null;
	if (view === "error" || !aa.isReadable) {
		return (
			<div className="flex items-center gap-list mt-label px-card-pad flex-wrap">
				<span className="fs-meta text-dim font-medium">{view === "error" ? CYCLE_AA_LABEL_I : getCycleAaLabelI(aa.runDate)}</span>
				<span className="fs-meta"><AbsentValue kind="not-loaded" title={view === "error" ? state.error : CYCLE_AA_UNREADABLE_NOTE_I} /></span>
			</div>
		);
	}
	const parts = getCycleAaPartsI(aa);
	return (
		<div className="flex items-center gap-list mt-label px-card-pad flex-wrap">
			<span className="fs-meta text-dim font-medium">{parts.label}</span>
			<Badge role="status" tone={parts.state.tone}>{parts.state.text}</Badge>
			{parts.facts.map(([label, value, absentNote]) => (
				<span key={label} className="fs-meta inline-flex items-center gap-label-inline">
					<span>{label}</span>
					{value === null ? (
						<AbsentValue kind={absentNote === CYCLE_AA_NO_RESTART_NOTE_I ? "none" : "not-loaded"} title={absentNote} />
					) : (
						<span className="text-ink tnum">{value}</span>
					)}
				</span>
			))}
			{parts.notes.map((note) => (
				<span key={note} className="fs-meta">{note}</span>
			))}
		</div>
	);
}

// ----- Kanban (Scan) — click opens the drawer. -----------------------

function KanbanCardI({
	state,
	columnRows = {},
	stats,
	loopAggregate,
	onRowClick,
	onAction,
	pendingActionId,
	onRetry,
	failures,
}) {
	const isLoading = state.status === "loading";
	const isError = getRegionView(state) === "error";
	const rejectBuckets = state.data?.reject_bucket_summary || null;
	const awaitingRows = columnRows.safety || [];
	const isBoardEmpty = KANBAN_COLUMNS.every((col) => !(columnRows[col.key] || []).length);

	// awaiting list above the applied 2fr / rejected 1fr grid · lanes cap at their slot, no inner scroll
	return (
		<section className="card flex flex-col" aria-label="Suggestion board" id={ANCHOR_ID_I.suggestionBoard}>
			<div className="flex-shrink-0">
				<CardHead
					title="Suggestion board"
					sub={<HeadStatusI count={isLoading || isError ? 0 : awaitingRows.length} words="awaiting" />}
					info={<BoardNotesI />}
				/>
			</div>
			{isError ? (
				<div className="p-card-pad">
					<ErrorBannerI
						focusTargetId={ANCHOR_ID_I.suggestionBoard}
						source="suggestions"
						region="suggestion board"
						error={state.error}
						isBusy={state.busy}
						failures={failures}
						onRetry={onRetry}
					/>
				</div>
			) : isLoading ? (
				<div className="flex flex-col p-card-pad flex-1 min-h-0">
					<LoadingPlaceholder label="suggestions" className="flex-1" />
				</div>
			) : isBoardEmpty ? (
				<EmptyState message={hasNoCycleI(stats) ? "No suggestions yet" : "No suggestions waiting"}
					hint={hasNoCycleI(stats) ? "The first improvement cycle has not run." : "The next improvement cycle adds its suggestions here."} />
			) : (
				<div className="flex flex-col gap-block p-card-pad">
					{awaitingRows.length > 0 ? (
						<AwaitingListI
							rows={awaitingRows}
							onRowClick={onRowClick}
							onAction={onAction}
							pendingActionId={pendingActionId}
						/>
					) : null}
					<div className="board-terminal-grid gap-x-block">
						{TERMINAL_COLUMNS.map((col) => (
							<KanbanColumnI
								key={col.key}
								column={col}
								rows={columnRows[col.key] || []}
								loopAggregate={loopAggregate}
								rejectBuckets={rejectBuckets}
								onRowClick={onRowClick}
							/>
						))}
					</div>
				</div>
			)}
		</section>
	);
}

// "How this is counted" drawer of the board head — the window the lanes read, then what each rejected cause and
// the rejected lane's "Not judged" word mean. The same in every state of the board → here, never a hover on the face.
// the awaiting card's badge states the pre-check's result in words; what a pre-check is → the board head's ⓘ
const PRE_CHECK_TERM_I = Object.freeze({ label: "Pre-check", desc: "a dry run of the suggestion before it is applied." });

function BoardNotesI() {
	return (
		<div className="flex flex-col gap-list fs-body">
			<p>{`Applied and rejected lanes read the latest ${BOARD_RECENT_LIMIT} suggestions. Awaiting shows every open one.`}</p>
			<p>
				<span className="text-ink font-semibold">{PRE_CHECK_TERM_I.label}</span> — {PRE_CHECK_TERM_I.desc}
			</p>
			{[...REJECT_CAUSES_I, NOT_JUDGED_TERM_I].map((term) => (
				<p key={term.label}>
					<span className="text-ink font-semibold">{term.label}</span> — {term.desc}
				</p>
			))}
		</div>
	);
}

// head Status in the card sub slot — the live region stays mounted so a count arriving later is announced (spec 44084 §3.1)
function HeadStatusI({ count, words }) {
	return (
		<span role="status" aria-live="polite" className="inline-flex">
			{count > 0 ? (
				<HeadStatus tone="warn">{`${formatIntI(count)} ${words}`}</HeadStatus>
			) : null}
		</span>
	);
}

// Awaiting suggestions — the only lane asking for an action, so it leads the board
function AwaitingListI({ rows, onRowClick, onAction, pendingActionId }) {
	return (
		<Stack gap="block">
			{rows.map((row) => (
				<ProposalCardI
					key={row.id}
					row={row}
					onClick={() => onRowClick(row)}
					onAction={onAction}
					pendingActionId={pendingActionId}
				/>
			))}
		</Stack>
	);
}

// Terminal lanes — variant routing: full → AppliedHistoryRowI · compact → CompactProposalCardI (full fallback).
// Both lane headers share the same one-line shape · only Rejected adds the cause split + reject spark.
function KanbanColumnI({
	column,
	rows,
	loopAggregate,
	rejectBuckets,
	onRowClick,
}) {
	const [isExpanded, setExpanded] = useSI(false);
	const isCompact = column.variant === "compact";
	// both lanes cap at the M slot → their show-all feet line up across the grid
	const { rows: cappedRows, hiddenCount } = getSlotRows(rows, "M");
	const shown = isExpanded ? rows : cappedRows;
	// an empty lane takes the shared EmptyState structure: what is missing, then what would fill it
	const emptyMessage =
		column.key === "applied" ? "Nothing applied yet" : "Nothing rejected";
	const emptyHint =
		column.key === "applied" ? "A suggestion moves here once it is applied." : "A rejected suggestion moves here.";
	return (
		<div className="flex flex-col min-w-0 gap-label">
			<div className="flex flex-col gap-stack">
				{column.key === "applied" ? (
					<AppliedHeroHeaderI
						count={rows.length}
						label={column.label}
						symbol={column.symbol}
					/>
				) : (
					<React.Fragment>
						<RejectedHeaderI
							rowCount={rows.length}
							summary={rejectBuckets}
							label={column.label}
							symbol={column.symbol}
						/>
						<RejectBucketSplitI summary={rejectBuckets} trend={loopAggregate?.trend} />
					</React.Fragment>
				)}
			</div>
			<div className="flex flex-col gap-list">
				{rows.length === 0 ? (
					<EmptyState message={emptyMessage} hint={emptyHint} />
				) : isCompact ? (
					<RejectedCompactListI rows={shown} onRowClick={onRowClick} />
				) : (
					<ul className="flex flex-col gap-stack">
						{shown.map((row) => (
							<li key={row.id}>
								<AppliedHistoryRowI row={row} onClick={() => onRowClick(row)} />
							</li>
						))}
					</ul>
				)}
			</div>
			{hiddenCount > 0 ? (
				<LaneMoreToggleI
					hiddenCount={hiddenCount}
					isExpanded={isExpanded}
					noun={isCompact ? "closed" : "applied"}
					onToggle={() => setExpanded((prev) => !prev)}
				/>
			) : null}
		</div>
	);
}

// Show N more — expands the lane in place; the accessible name adds the lane's noun
function LaneMoreToggleI({ hiddenCount, isExpanded, noun, onToggle }) {
	const label = isExpanded ? "Show fewer" : `Show ${formatIntI(hiddenCount)} more`;
	return (
		<QuietButton className="self-start" onClick={onToggle} aria-expanded={isExpanded} aria-label={`${label} ${noun} suggestions`}>
			{label}
		</QuietButton>
	);
}

// Applied history — one line (agent · date · pattern); the rationale opens in the drawer.
function AppliedHistoryRowI({ row, onClick }) {
	const label =
		patternNameI(row.pattern_label, row.target_agent) || `Proposal #${row.id}`;
	return (
		<BoardRowI
			onClick={onClick}
			title={row.rationale ? String(row.rationale) : undefined}
			ariaLabel={`View applied suggestion ${row.id} details`}
			lead={
				<>
					<AgentName
						name={row.target_agent}
						className="text-dim truncate shrink-0 max-w-[10rem]"
					/>
					<span className="text-faint tnum shrink-0">
						{row.cycle_date ? formatDateI(row.cycle_date) : <AbsentValue kind="none" title="No cycle date recorded" />}
					</span>
				</>
			}
			text={label}
			trail={<MachineString className="text-faint shrink-0">{`#${row.id}`}</MachineString>}
		/>
	);
}

// Board row atom shared by both lanes — sans prose cell flexes and ellipsises, mono only for ids and dates.
function BoardRowI({ onClick, title, ariaLabel, lead, text, trail }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="i-row-card i-board-row i-tile-hover w-full min-w-0 text-left flex items-center gap-label fs-meta"
			title={title}
			aria-label={ariaLabel}
		>
			{lead}
			<span className="text-ink fs-body truncate flex-1 min-w-0">{text}</span>
			{trail}
		</button>
	);
}

// applied lane header — the rejected head's one-line shape: ok ✓ glyph, dim label, ink count
function AppliedHeroHeaderI({ count, label, symbol }) {
	return (
		<div className="i-col-header gap-label-inline fs-meta whitespace-nowrap min-w-0">
			<SymI s={symbol} className="text-ok" size={13} />
			<span className="text-dim">{label}</span>
			<span className="text-ink tnum">{formatIntI(count)}</span>
		</div>
	);
}

// rejected lane header — crit on the ✕ glyph and the reject spark only · label dim, count ink
// count = the rows it heads (latest-50 list) · the server day window's total sits behind ⓘ
function RejectedHeaderI({ rowCount, summary, label, symbol }) {
	const windowDays = Number(summary?.window_days);
	const windowTotal = Number(summary?.total);
	const hasWindow = Number.isFinite(windowDays) && Number.isFinite(windowTotal);
	const basis = `of the latest ${formatIntI(BOARD_RECENT_LIMIT)}`;
	return (
		<div className="i-col-header gap-label-inline fs-meta whitespace-nowrap min-w-0">
			<SymI s={symbol} className="text-crit" size={13} />
			<span className="text-dim">{label}</span>
			<span className="text-ink tnum">{formatIntI(rowCount)}</span>
			<span className="text-faint truncate min-w-0" title={basis}>
				{basis}
			</span>
			{hasWindow ? (
				<CardInfo label="How the rejected count is counted">
					{`${formatIntI(windowTotal)} rejected in the last ${formatIntI(windowDays)} days — the window the cause split counts. The lane lists the rejected rows among the latest ${formatIntI(BOARD_RECENT_LIMIT)} suggestions.`}
				</CardInfo>
			) : null}
		</div>
	);
}

// The rejected lane's three causes: the chip's label, the summary field holding its count, and what the cause means (board ⓘ).
// Only quality is a substantive rejection — infra/lifecycle never even reached a quality verdict.
const REJECT_CAUSES_I = [
	{
		label: "Quality",
		field: "quality_count",
		desc: "A diff existed and was rejected on substance — the only bucket a reject rate may be read from",
	},
	{
		label: "Infra",
		field: "infra_count",
		desc: "Never judged — the model call yielded no usable diff (quota / transient / auth), or the loop closed the row without a verdict",
	},
	{
		label: "Lifecycle",
		field: "lifecycle_count",
		desc: "Superseded by a fresher same-agent proposal — terminated by the cycle, never judged",
	},
];
// a rejected-lane row the loop closed with no gate verdict: the word it leads with, and what that word means (board ⓘ)
const NOT_JUDGED_TERM_I = { label: "Not judged", desc: "Closed by the loop without a verdict — not a rejection" };

// T7 — REJECTED 3-way split (quality/infra/lifecycle) · shows the server aggregate (provenance filter included) as-is.
// No client re-aggregation/re-filtering — the row population differs from the server window, so the figures would disagree.
// summary absent (old payload) → null = renders as today · chrome neutral (--crit is header-only, T7 colour reservation).
function RejectBucketSplitI({ summary, trend }) {
	// no summary (older payload) or nothing rejected in the window → no split to show
	if (!summary || !(Number(summary.total) > 0)) return null;

	const cells = REJECT_CAUSES_I.map((cause) => [cause.label, summary[cause.field]]);
	// a flat line plots nothing
	const hasSpark = Array.isArray(trend) && trend.length >= 2 && trend.some((d) => Number(d.reject) > 0);
	// the header above counts the lane's rows → the split names its own day window, with its daily trend
	return (
		<div className="flex flex-wrap items-baseline gap-x-list gap-y-stack fs-meta">
			{[
				<span key="basis" className="text-faint">{`By cause, last ${formatIntI(Number(summary.window_days))} days`}</span>,
				...cells.map(([label, count]) => (
				<span
					key={label}
					className="inline-flex items-baseline gap-label-inline">
					<span className="text-dim font-medium">{label}</span>
					<span className="text-ink tnum">{formatIntI(Number(count ?? 0))}</span>
				</span>
			)),
				hasSpark ? (
					<span key="spark" className="ml-auto flex items-center gap-label-inline">
						<RejectSparkI trend={trend} />
						<span className="text-faint">rejections per day</span>
					</span>
				) : null,
			]}
		</div>
	);
}

// Small inline SVG spark of the single reject series · source = the reject series of loopAggregate.trend · fewer than 2 points → omitted (count stays)
// stroke = --data — the reject count is a quantity series, not a threshold-crossing marker → no severity colour (design.md §4.3)
function RejectSparkI({ trend }) {
	const reject = Array.isArray(trend)
		? trend.map((d) => Number(d.reject) || 0)
		: [];
	if (reject.length < 2) return null;

	const w = 48,
		h = 14;
	const max = Math.max(1, ...reject);
	const path = reject
		.map((v, i) => {
			const x = (i / (reject.length - 1)) * w;
			const y = h - (v / max) * h * 0.85 - 1;
			return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(" ");
	return (
		<svg
			width={w}
			height={h}
			viewBox={`0 0 ${w} ${h}`}
			preserveAspectRatio="none"
			role="img"
			aria-label={getRejectSparkNameI(reject)}
		>
			<path
				d={path}
				fill="none"
				stroke="rgb(var(--data))"
				strokeWidth="1.4"
				strokeLinecap="round"
				strokeLinejoin="round"
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
}

// accessible name → series length, latest day, peak and total (the drawn line itself carries no numbers)
function getRejectSparkNameI(reject) {
	const latest = reject[reject.length - 1];
	const peak = Math.max(...reject);
	const total = reject.reduce((sum, count) => sum + count, 0);
	return `Rejections per day over ${reject.length} days — latest ${latest}, peak ${peak}, ${total} in total`;
}

// Rejected-lane rows, grouped under their shared pattern label (the lane caps and expands them).
function RejectedCompactListI({ rows, onRowClick }) {
	return groupByLabelI(rows).map((group) => (
		<RejectedGroupI
			key={group.label}
			label={group.label}
			rows={group.rows}
			onRowClick={onRowClick}
		/>
	));
}

// Shared pattern label printed once as the group head, not on every row.
function RejectedGroupI({ label, rows, onRowClick }) {
	return (
		<div className="flex flex-col gap-stack">
			<div className="fs-meta text-faint truncate" title={label}>
				{label}
			</div>
			{rows.map((row) => (
				<CompactProposalCardI
					key={row.id}
					row={row}
					onClick={() => onRowClick(row)}
				/>
			))}
		</div>
	);
}

// first-seen order kept → the newest group still leads
function groupByLabelI(rows) {
	const groups = new Map();
	for (const row of rows) {
		const label =
			patternNameI(row.pattern_label, row.target_agent) || `Proposal #${row.id}`;
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label).push(row);
	}
	return [...groups].map(([label, groupRows]) => ({ label, rows: groupRows }));
}

// T5/T7 — REJECTED compact card. Single row · rationale hidden · minimal badges. Neutral chrome (grey).
// --crit only on the ✕ symbol (background/border are neutral --line/--elev — no lane wash).
function CompactProposalCardI({ row, onClick }) {
	// group head carries the pattern label → the row leads with its own reason
	const primary = row.rationale || "No rationale recorded";
	// closed by the loop with no gate verdict → shares the column, never reads as a reject
	const isJudged = row.status !== "unadjudicated";
	// No per-row ✕ — the column header ✕/--crit already encodes the rejected state
	return (
		<BoardRowI
			onClick={onClick}
			title={String(primary)}
			ariaLabel={
				isJudged
					? `View declined suggestion ${row.id} details`
					: `View suggestion ${row.id} details — closed without a verdict`
			}
			lead={
				isJudged ? null : (
					<span className="text-dim font-medium shrink-0">
						{NOT_JUDGED_TERM_I.label}
					</span>
				)
			}
			text={primary}
			trail={
				<>
					<MachineString className="text-faint shrink-0">#{row.id}</MachineString>
					{row.cycle_date && (
						<span className="text-faint tnum shrink-0">
							{formatDateI(row.cycle_date)}
						</span>
					)}
				</>
			}
		/>
	);
}

function ProposalCardI({ row, onClick, onAction, pendingActionId }) {
	const isSafety = (row.approval_tier || "auto") !== "auto";
	const title = row.pattern_label || `Proposal #${row.id}`;
	const preVerify = preVerifyBadgeI(
		row.pre_verify_status,
		row.pre_verify_passed,
	);
	const status = row.status || "pending";
	// Only pending/snoozed cards are actionable (terminal card buttons hidden).
	const isActionable = ACTIONABLE_STATUSES_FE.has(status);
	// Whether this card's action is in flight (derived boolean · raw pendingActionId not propagated).
	const isPending = pendingActionId === row.id;
	const isSnoozed = status === "snoozed";

	return (
		<div>
			<button
				type="button"
				onClick={onClick}
				className="i-row-card i-tile-hover text-left w-full block"
				aria-label={`View suggestion ${row.id} details`}
			>
				{/* Repeated meta merged into a single badge row (USER) — all rendered with the canonical Badge (.pill family).
            Order [agent][pre-check][NN%] … (ml-auto spacer) … [#id][date]. Tone is carried by the status Badge's
            inner Icon (text-{tone}) · the shell is always neutral (no loud green fill · keeps dual encoding).
            Neutral descriptive badges (agent·#id·date·snoozed) = metadata role, tone badges (pre-check·confidence) = status role. */}
				<div className="flex items-center gap-label-inline whitespace-nowrap overflow-hidden">
					{row.target_agent && (
						<Badge
							role="metadata"
							className="min-w-0 max-w-[10rem]"
							title={`Target agent: ${row.target_agent}`}
						>
							<AgentName name={row.target_agent} className="truncate min-w-0" />
						</Badge>
					)}
					<Badge
						role="status"
						tone={toneKeyI(preVerify.tone)}
						icon
						className="shrink-0"
					>
						{preVerify.label}
					</Badge>
					{/* confidence_observed (NN%) — not measured → no chip · the band colour only on the status Badge's inner Icon tone. */}
					<ConfidenceBadgeI value={row.confidence_observed} />
					{isSnoozed && (
						<Badge
							role="metadata"
							className="shrink-0"
							title="Snoozed — awaiting decision"
						>
							<Icon name="pause" size={11} />
							snoozed
						</Badge>
					)}
					{/* project_key (project partition hash, e.g. 6af0700947f5) judged a detail on the card face → removed (USER).
              Still not shown in the drawer either. #id right-aligned (ml-auto is the spacer) → date after it. */}
					<Badge role="metadata" className="shrink-0 ml-auto">
						#{row.id}
					</Badge>
					{row.cycle_date && (
						<Badge role="metadata" className="shrink-0">
							{formatDateI(row.cycle_date)}
						</Badge>
					)}
				</div>
				{/* rationale = promoted to primary content (USER) — fs-body · text-ink · medium weight · 2~3-line clamp. The strongest text on the card face. Gracefully not rendered when absent. */}
				{row.rationale && (
					<div
						className="fs-body text-ink font-medium mt-label line-clamp-3"
						title={String(row.rationale)}
					>
						{row.rationale}
					</div>
				)}
				{/* pattern_label = highly repetitive secondary category label → demoted to a tiny/faint tag under the rationale (USER: de-emphasized, no competition). */}
				<div
					className="fs-meta text-faint mt-stack line-clamp-1"
					title={String(title)}
				>
					{title}
				</div>
			</button>
			{/* Approve/reject actions (pending/snoozed only). */}
			{isActionable && onAction && (
				<ProposalActionsI
					row={row}
					isSafety={isSafety}
					onAction={onAction}
					isPending={isPending}
				/>
			)}
		</div>
	);
}

// a safety card's "Your call" leads the row · the content-width Reject / Approve pair sits at its end, words only.
// isPending → both buttons disabled + aria-busy + spinner until the answer lands (no double submit).
function ProposalActionsI({ row, isSafety, onAction, isPending }) {
	const stop = (fn) => (e) => {
		e.stopPropagation();
		if (!isPending) fn();
	};
	return (
		<div className="flex items-center gap-control mt-label">
			{isSafety && (
				<span className="fs-meta text-dim flex items-center gap-label-inline">
					<SymI s="⚠" className="text-warn" size={11} /> Your call
				</span>
			)}
			<div className="flex items-center gap-control ml-auto">
				<button
					type="button"
					className="btn sm"
					onClick={stop(() => onAction("reject", row))}
					disabled={isPending}
					aria-busy={isPending}
					aria-label={`Reject suggestion ${row.id}`}
				>
					{isPending ? <><SymI s="↻" className="i-act-spin" size={13} /> Rejecting…</> : "Reject"}
				</button>
				<button
					type="button"
					className="btn sm"
					onClick={stop(() => onAction("approve", row))}
					disabled={isPending}
					aria-busy={isPending}
					aria-label={`Approve suggestion ${row.id} (apply)`}
				>
					{isPending ? <><SymI s="↻" className="i-act-spin" size={13} /> Approving…</> : "Approve"}
				</button>
			</div>
		</div>
	);
}

// confidence_observed (NN%) badge — 0.0-1.0 value, no producer (always NULL).
// Rendered as the canonical status Badge (.pill) — the band tone is carried by the leading Icon (TONE_ICON[tone]), the shell is neutral.
// not measured → no chip (spec 44084 §2.2 has no n/a word) · the "Confidence " label prefix removed (percent only).
function ConfidenceBadgeI({ value }) {
	if (!isConfidenceMeasuredI(value)) return null;
	const badge = confidenceBadgeMetaI(value);
	const short = badge.label.replace("Confidence ", "");
	return (
		<Badge
			role="status"
			tone={toneKeyI(badge.tone)}
			icon
			className="shrink-0"
			title={`Measured confidence: ${badge.titleHint}`}
		>
			{short}
		</Badge>
	);
}

// pre_verify_status → canonical 4-badge dual-encoded mapping.
// Inputs: status (string|null) · passed (boolean|null) — fail-safe to ℹ pending.
// `kind` = stable identifier (for logic branching — so changing the display string never breaks logic)
//   · `label` = user-facing label · `titleHint` = the original status (diagnostic value verbatim) — null when the label already says that word.
function preVerifyBadgeI(status, passed) {
	// tone → symbol/icon has a single source in the registry (TONE_GLYPH/TONE_ICON) — local symbol map + hardcoded Tailwind fill removed
	// (same fold as the sibling confidenceBadgeMetaI/learningStatusBadgeI). Only kind/label/titleHint are mapped locally.
	const build = (kind, tone, label, status) => ({
		kind,
		tone: `text-${tone}`,
		symbol: TONE_GLYPH[tone],
		icon: TONE_ICON[tone],
		label,
		titleHint: status && !label.toLowerCase().includes(status.toLowerCase()) ? status : null,
	});
	if (passed === true) {
		return build("passed", "ok", "Pre-check passed", status);
	}
	if (typeof status === "string" && status.startsWith("error:")) {
		return build("budget-wall", "warn", "Budget hit", status);
	}
	if (passed === false || status === "failed") {
		return build("failed", "crit", "Pre-check failed", status);
	}
	return build("pending", "info", "Pending", status);
}

// ----- Bucket row (Read-bridge) — visualises CTM/EPM + outcome_summary + join_meta. ---

function BucketRowI({ state, buckets, failures, onRetry }) {
	if (getRegionView(state) === "error") {
		return (
			<div className="card" id={ANCHOR_ID_I.learningMemory}>
				<CardHead title="Learning memory" />
				<div className="p-card-pad">
					<ErrorBannerI
						focusTargetId={ANCHOR_ID_I.learningMemory}
						source="suggestions"
						region="learning memory"
						error={state.error}
						isBusy={state.busy}
						failures={failures}
						onRetry={onRetry}
					/>
				</div>
			</div>
		);
	}
	if (state.status === "loading" || !buckets) {
		return (
			<div className="card" id={ANCHOR_ID_I.learningMemory}>
				<CardHead title="Learning memory" sub="All time" />
				{getLoopLoadingSlotI("learning memory")}
			</div>
		);
	}

	const { ctm, epm } = buckets;
	// tallies with no stated line → no tone glyph
	const cards = [
		// The real CTM derivation = confidence high + metric_pass + done — a different basis than the learning pattern card (learning_log).
		["Confirmed wins", ctm, "Confidence high · check passed · done"],
		["Mistake patterns", epm, "Cases that failed or needed repeated rework"],
	];
	return (
		<div className="card" id={ANCHOR_ID_I.learningMemory}>
			<CardHead
				title="Learning memory"
				sub="All time"
				info={
					<div className="flex flex-col gap-list fs-body">
						{cards.map(([label, , hint]) => (
							<p key={label}>
								<span className="text-ink font-semibold">{label}</span> — {hint}
							</p>
						))}
					</div>
				}
			/>
			{getLoopSlotsI({
				metric: cards.map(([label, value]) => (
					<span key={label} className="inline-flex items-baseline gap-label-inline">
						<span className="fs-stat font-semibold text-ink tnum">{formatIntI(value)}</span>
						<span className="fs-meta text-dim">{label}</span>
					</span>
				)),
				foot: "All agents",
			})}
		</div>
	);
}

// Alarm lane — with no alarms at all, the lane itself is not rendered. An empty lane teaches
// "nothing to see here" every day, so people skip it even when a real alarm appears.
// Membership requires all 4 admission-test conditions (state change · named subject · action possible today ·
// a way to stop it) — the only fact passing today is the repeat-apply cap.
function AlarmLaneI({ applyCap }) {
	if (Number(applyCap?.capped_patterns ?? 0) <= 0) return null;
	return (
		<div className="flex flex-col gap-list" role="region" aria-label="Alarms">
			<ParkedLoopBannerI applyCap={applyCap} />
		</div>
	);
}

// The per-cause breakdown is handled by the pattern ledger (PatternLedgerCardI).
//
// Parked loop banner — the repeat-apply cap has no self re-arm, and reverting the learning_log status
// does not release it either (re-parked on the next cycle + park history lost). Until a real re-arm that cleans up the
// apply evidence lands, the loop stays stopped. With K=0 it does not render at all
// (a warning shown outside an operating state gets the banner ignored). The wording is the payload's rearm_hint —
// not recovery guidance but a warning that the recovery does not work. As a screen constant it would exist even at K=0,
// so it comes from the payload.
function ParkedLoopBannerI({ applyCap }) {
	if (!applyCap) return null;
	const capped = Number(applyCap.capped_patterns ?? 0);
	if (capped <= 0) return null;
	const agents = Number(applyCap.capped_agents ?? 0);
	const overwritten = Number(applyCap.overwritten_patterns ?? 0);
	// the hint stays in the wrapping body — a "do not do this" warning cannot hide behind a clamp or a hover
	return (
		<AlertCard
			tone="warn"
			title={`Repeat-apply cap — ${formatIntI(capped)} parked ${capped === 1 ? "pattern" : "patterns"} across ${formatIntI(agents)} ${agents === 1 ? "agent" : "agents"}${overwritten > 0 ? ` (${formatIntI(overwritten)} with a later reason stamped over the cap's)` : ""}`}
			body={applyCap.rearm_hint}
		/>
	);
}

// Suppression facts do not live apart from the ledger — if suppressed rows and the number counting them sit on different cards,
// only one of them gets read. The two populations (parked / per-cycle) render separately and are never
// summed: they are terminal rows and recurrence counts, so a sum is neither.

// Two groups of hold causes — causes a person can resolve today / design decisions to leave as they are.
const HELD_DESIGN_DECISION_CAUSES = new Set(["non-promptable", "other"]);

// held-cause groups in reading order — the first group's sum is the status band's held figure
const HELD_GROUPS_I = [
	{ label: "Needs a human", isHumanCause: true },
	{ label: "Set aside by design", isHumanCause: false },
];

// suppression list field → [] when the read is absent or malformed
function getSuppressionListI(suppression, key) {
	return Array.isArray(suppression?.[key]) ? suppression[key] : [];
}

// held rows a human can clear today — the status band and the ledger head read this one count
function getHeldNeedingHumanI(suppression) {
	return sumCountsI(getSuppressionListI(suppression, "parked").filter(isHumanCauseI));
}

function isHumanCauseI(bucket) {
	return !HELD_DESIGN_DECISION_CAUSES.has(bucket.cause);
}

// Held section — no window. A row parked weeks ago is still parked today,
// so applying a discovery window would leave an unreadable state where the number is non-zero but the section is empty.
// The server already sends rejected rows split by cause — collecting them separately from the 7-day list would show the same row twice.
function LedgerHeldSectionI({ suppression }) {
	const buckets = getSuppressionListI(suppression, "parked");
	if (buckets.length === 0) return null;
	return (
		<div id={ANCHOR_ID_I.heldPatterns}>
			<LedgerSectionHeadI label="Held" basis="all time" count={sumCountsI(buckets)} />
			<HeldCauseTableI buckets={buckets} rows={getSuppressionListI(suppression, "parked_patterns")} />
		</div>
	);
}

// Cause | Held | Agents ledger, one body per group, each led by its group row and sum
const HELD_COLUMNS_I = [
	{ key: "cause", label: "Cause" },
	{ key: "held", label: "Held", isNumeric: true },
	{ key: "agents", label: "Agents", isNumeric: true },
];

function HeldCauseTableI({ buckets, rows }) {
	const groups = HELD_GROUPS_I.map((group) => ({
		...group,
		buckets: buckets.filter((b) => isHumanCauseI(b) === group.isHumanCause),
	})).filter((group) => group.buckets.length > 0);
	const bodies = groups.map((group) => ({
		key: group.label,
		className: "tbl-compact",
		rows: (view) => [
			<TableRow key="group" view={view}>
				<TableCell view={view} kind="group-header">{`${group.label} (${formatIntI(sumCountsI(group.buckets))})`}</TableCell>
			</TableRow>,
			...group.buckets.map((b) => (
				<HeldCauseRowsI
					key={b.cause}
					view={view}
					bucket={b}
					rows={rows.filter((r) => r.cause === b.cause)}
					isHumanCause={group.isHumanCause}
				/>
			)),
		],
	}));
	return <Table caption="Held causes" isNested columns={HELD_COLUMNS_I} bodies={bodies} className="mb-stack" />;
}

// One cause: its name opens its rows (the house ledger expander) · its remedy is the line under the name
function HeldCauseRowsI({ view, bucket, rows, isHumanCause }) {
	const [isOpen, setOpen] = useSI(false);
	const listId = `${ANCHOR_ID_I.heldPatterns}-${bucket.cause}`;
	return (
		<TableRow view={view}>
			<TableCell view={view} className="text-ink">
				<span className="inline-flex items-center gap-label-inline">
					{/* glyph-size slot in every group → every name starts on one column */}
					<ToneGlyph tone={isHumanCause ? "warn" : null} label="Needs a human" />
					<button
						type="button"
						className="group inline-target gap-label-inline text-left"
						aria-expanded={isOpen}
						aria-controls={listId}
						onClick={() => setOpen((v) => !v)}
					>
						<DisclosureChevron isOpen={isOpen} />
						<span>{bucket.label}</span>
					</button>
				</span>
				<div className="flex items-start gap-label-inline">
					{/* the name's lead track, unseen → the remedy and the rows start on the name column */}
					<span className="invisible inline-flex items-center gap-label-inline" aria-hidden="true">
						<ToneGlyph tone={null} />
						<DisclosureChevron isOpen={false} />
					</span>
					<div className="min-w-0 flex-1">
						<div className="fs-meta text-dim">{bucket.hint}</div>
						<div id={listId} hidden={!isOpen}>
							<LedgerPlainRowsI rows={rows} />
						</div>
					</div>
				</div>
			</TableCell>
			<TableCell view={view} isNumeric className="text-ink tnum">{formatIntI(Number(bucket.count ?? 0))}</TableCell>
			<TableCell view={view} isNumeric className="text-dim tnum">{formatIntI(Number(bucket.agents ?? 0))}</TableCell>
		</TableRow>
	);
}

// List of inert rows inside the ledger — not click targets (only live candidates open the drawer).
// When the count exceeds the read limit and rows are empty, it says truncated rather than 0.
function LedgerPlainRowsI({ rows }) {
	if (rows.length === 0) {
		return (
			<EmptyState message="No row within the read limit" hint="Counted, but no row came back within the read limit." />
		);
	}
	return (
		<ul className="mt-stack i-plain-rows gap-x-label gap-y-stack">
			{rows.map((r) => (
				<li key={r.id} className="fs-body">
					<span
						className="text-ink truncate min-w-0"
						title={patternNameI(r.pattern_signature, r.agent)}
					>
						{truncateI(patternNameI(r.pattern_signature, r.agent), 120)}
					</span>
					<AgentName name={r.agent} className="text-dim whitespace-nowrap" />
					<span className="fs-meta text-faint shrink-0 tnum">
						{formatDateFullI(r.discovered_date)}
					</span>
					{getHeldRowNotesI(r).map((note) => (
						<span key={note} className="i-row-note fs-meta text-dim">{note}</span>
					))}
				</li>
			))}
		</ul>
	);
}

// Cause key of a closed row whose cap record a later reason was stamped over (server: APPLY_CAP_OVERWRITTEN_CAUSE).
const CAP_OVERWRITTEN_CAUSE_I = "repeat-apply-cap-overwritten";

// What a held row says under its name: an overwritten cap's own history and open decision. Any other row gets no line.
function getHeldRowNotesI(row) {
	const notes = [];
	const record = row.cap_record;
	if (row.cause === CAP_OVERWRITTEN_CAUSE_I && record) {
		const applied = Number(record.applied_proposals);
		const later = record.overwritten_by
			? `A later rule (${record.overwritten_by}) stamped its own reason over the cap's.`
			: "A later reason was stamped over the cap's.";
		notes.push(
			`The repeat-apply cap closed it after ${formatIntI(applied)} applied ${applied === 1 ? "fix" : "fixes"}. ${later} The owner decides whether the cap still holds.`,
		);
	}
	return notes;
}

// Ledger section header — <Name> · <window> (<count>); no number stands without its own population (period).
function LedgerSectionHeadI({ label, basis, count }) {
	return (
		<div className="fs-meta text-dim mb-stack">
			{label} · <DayTokens>{basis}</DayTokens>
			{count === undefined ? null : <span className="tnum">{` (${formatIntI(count)})`}</span>}
		</div>
	);
}

// one dim line under a section head — a reading of this window's data (on how many days cycles ran).
// What a section or a column means is a definition → the card's ⓘ (LEDGER_TERMS_I), never a line on the face.
function LedgerHeadLineI({ children }) {
	return <p className="fs-meta text-dim mb-stack">{children}</p>;
}

// Inert section — status is pending but intake skips it every time by label. Mixed into the live list,
// this is exactly where it would read as a healthy backlog → collapsed, one line per label.
function LedgerInertSectionI({ rows }) {
	if (rows.length === 0) return null;
	return (
		<details>
			<summary className="group disclosure select-none">
				<DisclosureChevron />
				<LedgerSectionHeadI label="Inert" basis="last 7 days" count={rows.length} />
			</summary>
			<InertLabelRowsI groups={getPatternGroupsI(rows)} />
		</details>
	);
}

// one line per label — row count past one · its agent, or how many · latest first-seen date
function InertLabelRowsI({ groups }) {
	return (
		<ul className="mt-stack i-plain-rows gap-x-label gap-y-stack">
			{groups.map(({ title, entries }) => {
				const agents = [...new Set(entries.map(({ pattern }) => pattern.agent))];
				const latest = entries.map(({ pattern }) => String(pattern.discovered_date ?? "")).sort().at(-1);
				return (
					<li key={title} className="fs-body">
						<span className="text-ink truncate min-w-0" title={title}>
							{truncateI(title, 120)}
							{entries.length > 1 ? <span className="text-dim tnum">{` ${formatIntI(entries.length)} rows`}</span> : null}
						</span>
						{agents.length === 1 ? (
							<AgentName name={agents[0]} className="text-dim whitespace-nowrap" />
						) : (
							<span className="text-dim whitespace-nowrap tnum" title={agents.join(", ")}>{`${formatIntI(agents.length)} agents`}</span>
						)}
						<span className="fs-meta text-faint shrink-0 tnum">{formatDateFullI(latest)}</span>
					</li>
				);
			})}
		</ul>
	);
}

// what the recurrence section counts — the same in every state it is drawn in → the card's ⓘ (LedgerNotesI), never a hover on its head
const RECURRENCE_TERM_I = {
	label: "Recurrence rates",
	desc: "Recurrences, not distinct patterns — these mechanisms write no lifecycle transition, so the same row is re-suppressed on every cycle.",
};

// Recurrence rate, kept open under held — stalling on the same cause every cycle is a loop-health signal.
function LedgerRecurrenceSectionI({ suppression }) {
	const buckets = getSuppressionListI(suppression, "per_cycle");
	if (buckets.length === 0) return null;
	const windowDays = Number(suppression.per_cycle_window_days ?? 0);
	const windowCycles = Number(suppression.per_cycle_window_cycles ?? 0);
	return (
		<div>
			<LedgerSectionHeadI label={RECURRENCE_TERM_I.label} basis={`last ${formatIntI(windowDays)} days`} />
			{windowCycles < windowDays ? (
				<LedgerHeadLineI>{`Cycles ran on ${formatIntI(windowCycles)} of the ${formatIntI(windowDays)} days.`}</LedgerHeadLineI>
			) : null}
			<RecurrenceRowsI buckets={buckets} windowCycles={windowCycles} />
		</div>
	);
}

// Recurrence row — affected agents + cycle coverage first, event count after (item volume never leads).
const RECURRENCE_COLUMNS_I = [
	{ key: "cause", label: "Cause" },
	{ key: "agents", label: "Agents affected", isNumeric: true },
	{ key: "cycles", label: "Cycle days", isNumeric: true },
	{ key: "events", label: "Events", isNumeric: true },
];

function RecurrenceRowsI({ buckets, windowCycles }) {
	const rows = (view) => buckets.map((b) => (
		<TableRow key={b.cause} view={view}>
			<TableCell view={view} className="text-ink" title={b.hint}>{b.label}</TableCell>
			<TableCell view={view} isNumeric className="text-ink tnum">{formatIntI(Number(b.agents ?? 0))}</TableCell>
			<TableCell view={view} isNumeric className="text-ink tnum">
				{formatIntI(Number(b.cycles ?? 0))} of {formatIntI(windowCycles)}
			</TableCell>
			<TableCell view={view} isNumeric className="text-dim tnum">{formatIntI(Number(b.count ?? 0))}</TableCell>
		</TableRow>
	));
	return <Table caption="Recurrence rates" isNested columns={RECURRENCE_COLUMNS_I} bodies={[{ key: "causes", className: "tbl-compact", rows }]} />;
}

// Ledger footer — whole-period pattern count; each section's header states its own window.
function LedgerFooterI({ total }) {
	return <div className="card-foot">{`${formatIntI(total)} patterns, all time`}</div>;
}

// what the two candidate sections and the count column mean — the same in every state of the card
const LEDGER_TERMS_I = [
	{ label: "Live", desc: "Patterns the loop can still propose a fix for." },
	{ label: "Inert", desc: "The loop skips these at intake every cycle." },
	{ label: "×N", desc: "Times seen, all time." },
];

// "How this is counted" drawer — the sections' and the count column's meaning, what the recurrence section counts
// and each recurring cause's remedy (both only while that section is drawn), the declined count and the figures' gates.
// declined = every rejected pattern row — wider than the Held head (rejected rows with a transition cause)
function LedgerNotesI({ suppression, declined }) {
	// held remedies sit under their names on the face → only the recurring causes' remedies live here
	const causes = new Map(getSuppressionListI(suppression, "per_cycle").map((b) => [b.cause, b]));
	const unpromptable = Number(suppression?.pending_unpromptable ?? 0);
	const pendingTotal = Number(suppression?.pending_total ?? 0);
	const offRegistry = Number(suppression?.off_registry_parked ?? 0);
	return (
		<div className="flex flex-col gap-list fs-body">
			{LEDGER_TERMS_I.map((term) => (
				<p key={term.label}>
					<span className="text-ink font-semibold">{term.label}</span> — {term.desc}
				</p>
			))}
			{causes.size > 0 ? (
				<p>
					<span className="text-ink font-semibold">{RECURRENCE_TERM_I.label}</span> — {RECURRENCE_TERM_I.desc}
				</p>
			) : null}
			{[...causes.values()].map((b) => (
				<p key={b.cause}>
					<span className="text-ink font-semibold">{b.label}</span> — {b.hint}
				</p>
			))}
			<p>
				<span className="text-ink font-semibold">Declined</span>
				{` — ${formatIntI(declined)} ${declined === 1 ? "pattern" : "patterns"}, all time`}
			</p>
			{suppression ? (
				<p>
					{formatIntI(unpromptable)} of {formatIntI(pendingTotal)} pending rows can never propose —
					counted across every agent, because the intake skip reads the label. The held figures are
					narrower: agents in agent-registry.json only.
				</p>
			) : null}
			{offRegistry > 0 ? (
				<p>
					{formatIntI(offRegistry)} parked {offRegistry === 1 ? "pattern is" : "patterns are"} excluded
					from every held figure: the agent is not in agent-registry.json. Still parked, still not
					proposing.
				</p>
			) : null}
		</div>
	);
}

// learning-aggregator status → dual-encoded badge (canonical 4-badge palette).
//   applied/proposed = in progress · identified = early · rejected = rejected · anything else fallback ℹ.
function learningStatusBadgeI(status) {
	// symbol has a single source in the registry (TONE_GLYPH) — local tone→symbol map removed. Only status → tone/label is mapped locally.
	const map = {
		applied: { tone: "ok", label: "Applied" },
		proposed: { tone: "warn", label: "Proposed" },
		rejected: { tone: "crit", label: "Declined" },
		identified: { tone: "info", label: "Spotted" },
	};
	const meta = map[status] || { tone: "info", label: status || EMPTY_VALUE_TEXT };
	return { tone: `text-${meta.tone}`, severity: meta.tone, symbol: TONE_GLYPH[meta.tone], label: meta.label };
}

// ----- Detail drawer (Read) — delegated to the shared DetailSurface (variant=drawer). -------
// Passes only open/onClose/children to the presentation-only shared surface — the selection
// state (row) and content (DetailBodyI) are owned by this screen. The shared delegation inherits the focus-trap +
// scroll-lock overlay contract from a single SoT (no per-screen reimplementation).
function DetailDrawerI({ row, onClose }) {

	// defensive guard — aligned with the sister modals (architecture/outcomes DetailModal).
	if (!row) return null;

	const isPattern = row?.kind === "pattern";
	const title = isPattern ? "Pattern details" : `Suggestion #${row?.id ?? "?"}`;

	return (
		<DetailSurface open={true} onClose={onClose} variant="drawer" title={title}>
			<DetailBodyI {...buildDetailPropsI(row)} />
		</DetailSurface>
	);
}

// Detail body — fields grid + 0..N text sections + pre-verify keyed block (shared by pattern / proposal).
function DetailBodyI({ fields, sections, preVerify }) {
	const labelCls = "fs-meta text-dim font-medium";
	return (
		<div className="flex flex-col gap-block">
			<Stack gap="list">
				{fields.filter(([, v]) => hasFieldValue(v)).map(([k, v, mono]) => (
					<DetailField key={k} label={k} value={typeof v === "object" ? v : String(v)} mono={mono} />
				))}
			</Stack>
			{sections
				.filter(([, v]) => v)
				.map(([label, value, mono]) => (
					<div key={label}>
						<div className={`${labelCls} mb-stack`}>{label}</div>
						{mono ? (
							<MachineString isBlock className="text-dim">{value}</MachineString>
						) : (
							<div className="fs-body text-ink whitespace-pre-wrap break-words">
								{value}
							</div>
						)}
					</div>
				))}
			{preVerify && <PreVerifyDetailI {...preVerify} labelCls={labelCls} />}
		</div>
	);
}

// Pre-verify drawer block — badge header + rationale + keyed axis rows (P10 · replaces raw JSON).
// axis value boolean → Passed/Failed state (glyph + word) · anything else → string.
function PreVerifyDetailI({ badge, rationale, axes, labelCls }) {
	return (
		<Stack gap="list">
			<div className={labelCls}>Pre-verify</div>
				<div className="flex items-center gap-label-inline fs-meta">
					<SymI s={badge.symbol} className={badge.tone} size={13} />
					<span className="text-dim">{badge.label}</span>
					{badge.titleHint && (
						<span className="text-faint">· {badge.titleHint}</span>
					)}
				</div>
				{rationale && (
					<div className="fs-body text-dim whitespace-pre-wrap break-words">
						{rationale}
					</div>
				)}
				{axes.length > 0 && (
					<dl
						className="grid gap-stack items-center"
						style={{ gridTemplateColumns: "1fr auto" }}>
						{axes.map(({ key, label, value }) => (
							<React.Fragment key={key}>
								<dt className="fs-meta text-dim">{label}</dt>
								<dd className="justify-self-end">
									{typeof value === "boolean" ? (
										<HeadStatus tone={value ? "ok" : "crit"}>
											{value ? "Passed" : "Failed"}
										</HeadStatus>
									) : (
										<span className="fs-meta text-ink">
											{String(value)}
										</span>
									)}
								</dd>
							</React.Fragment>
						))}
					</dl>
				)}
		</Stack>
	);
}

function buildDetailPropsI(row) {
	// defensive guard — aligned with the sister modals (architecture/outcomes DetailModal).
	if (row?.kind === "pattern") {
		// learning-log pattern (RankedCandidate) — exposes pattern_signature/agent/status/discovered_date.
		// Some fields (bucket/score/summary/example) are not in the learning-log schema → DetailBodyI hides empty values.
		const statusBadge = learningStatusBadgeI(row?.status);
		return {
			fields: [
				["ID", row?.id ?? row?.pattern_id, true],
				["Agent", row?.agent],
				[
					"Status",
					row?.status ? `${statusBadge.symbol} ${statusBadge.label}` : null,
				],
				[
					"Approval tier",
					row?.approval_tier ? getTierWordsI(row.approval_tier) : row?.bucket,
				],
				["Frequency", row?.frequency],
				// discovered_date = a display-zone day key → printed as stored, never zone-shifted
				[
					"First seen",
					row?.discovered_date ? <span className="tnum">{formatDateFullI(row.discovered_date)}</span> : null,
				],
				[
					"Last updated",
					row?.last_updated || row?.last_seen ? buildKstDateTimeI(row.last_updated || row.last_seen) : null,
				],
			],
			sections: [
				["Pattern", row?.pattern_signature || row?.summary, false],
				["Last transition", row?.last_transition_reason, false],
				["Example", row?.example, true],
			],
		};
	}
	// Proposal row — the contract is ImprovementProposalRow (monitor/src/server/types/improvement.ts),
	// built by improvement/proposals.ts rowToProposalSummary; it includes the provenance fields (rationale + pre_verify_*).
	const preVerify = preVerifyBadgeI(
		row?.pre_verify_status,
		row?.pre_verify_passed,
	);
	// pre-verify block: status badge + rationale + keyed axis rows (raw JSON removed · P10).
	const preVerifyDetail = composePreVerifyI(
		preVerify,
		row?.pre_verify_rationale,
		row?.pre_verify_axes,
	);

	return {
		fields: [
			["ID", row?.id, true],
			["Status", getDetailWordsI("status", row?.status)],
			["Approval tier", getTierWordsI(row?.approval_tier || "auto")],
			["Classification", getDetailWordsI("classification", row?.classification)],
			["Target agent", row?.target_agent],
			["Target file", row?.target_file, true],
			// cycle_date = date-only string → tz-safe formatDateFullI
			["Cycle date", row?.cycle_date ? formatDateFullI(row.cycle_date) : null],
			["Model check", getModelCheckWordsI(row?.haiku_status)],
			["Cost guard", getDetailWordsI("costGuard", row?.cost_guard_state)],
			["Reviewed at", row?.reviewed_at ? buildKstDateTimeI(row.reviewed_at) : null],
			["Status set by", getDetailWordsI("actor", row?.reviewed_by)],
		],
		sections: [
			["Pattern label", row?.pattern_label, false],
			["Rationale", row?.rationale, false],
		],
		preVerify: preVerifyDetail,
	};
}

// a UTC instant in a drawer → Day + time on the face, the full stamp on hover
function buildKstDateTimeI(iso) {
	return (
		<span className="tnum" title={formatKstFull(iso)}>
			{formatKstDateTime(iso)}
		</span>
	);
}

function getTierWordsI(tier) {
	return tier === "auto"
		? <HeadStatus tone="ok">Applies automatically</HeadStatus>
		: <HeadStatus tone="warn">{`Needs your approval (${tier})`}</HeadStatus>;
}

// stored machine keys → drawer words (cost guard: daemon_cycle.derive_cost_guard_state)
const DETAIL_WORDS_I = {
	status: {
		pending: "Awaiting approval",
		snoozed: "Snoozed",
		applied: "Applied",
		rejected: "Rejected",
	},
	classification: { apply: "Recommended to apply", reject: "Recommended to reject" },
	costGuard: { ok: "Clear", warn: "Quota or budget cap hit", infra_fault: "Auth fault" },
	modelCheck: { ok: "Passed", skipped: "Skipped", verified: "Verified", error: "Error" },
	// who moved the row to its status (token set: monitor/prisma/schema.prisma → AutoagentProposal)
	actor: {
		"monitor-user": "You, on this page",
		"daemon-apply-flip": "Automatic apply",
		"daemon-apply-drain": "Stale proposal clean-up",
		"daemon-cycle-parked-guard": "Parked proposal check",
		"daemon-cycle-supersede": "Newer proposal (replaced this one)",
		"daemon-cycle-trial-decision": "Live trial result",
		"daemon-cycle-push": "Improvement cycle",
		"updater-resolved-gap": "Updater",
		"status-backfill": "Status backfill",
	},
};

// an unmapped key still prints as words, never as the raw snake/kebab key
function getDetailWordsI(kind, value) {
	if (!hasFieldValue(value)) return null;
	const key = String(value).trim();
	return DETAIL_WORDS_I[kind][key] ?? getDisplayName("pattern", key);
}

// "<verdict>:<detail>" (skipped:quota-limit) → "Skipped — quota limit"
function getModelCheckWordsI(status) {
	if (!hasFieldValue(status)) return null;
	const [verdict, ...rest] = String(status).trim().split(":");
	const detail = rest.join(":").replace(/[-_]+/g, " ").trim();
	const head = getDetailWordsI("modelCheck", verdict);
	return detail ? `${head} — ${detail}` : head;
}

// pre_verify_axes 4-axis compliance dict {C1..C4} → human-readable labels (source: the daemon_cycle 4-axis gate).
const PRE_VERIFY_AXIS_LABELS = {
	C1: "Rule-loading policy",
	C2: "Global absolute rules",
	C3: "Scope absolute rules",
	C4: "Agent's own rules",
};

// snake/kebab key → Title Case fallback (for unknown axis keys).
function humanizeAxisKeyI(key) {
	return String(key)
		.replace(/[_-]+/g, " ")
		.replace(/\b\w/g, (c) => c.toUpperCase());
}

// axes JSON → array of [{key,label,value}] rows. Not an object → [] (blocks rendering raw JSON text).
function toAxisEntriesI(axes) {
	if (!axes || typeof axes !== "object" || Array.isArray(axes)) return [];
	return Object.keys(axes).map((k) => ({
		key: k,
		label: PRE_VERIFY_AXIS_LABELS[k] || humanizeAxisKeyI(k),
		value: axes[k],
	}));
}

// Structures the pre-verify drawer block — badge + rationale + keyed axis rows (raw JSON blob removed).
// empty status + empty rationale + empty axes → null (not rendered).
function composePreVerifyI(badge, rationale, axes) {
	const entries = toAxisEntriesI(axes);
	const hasContent =
		(badge && badge.kind !== "pending") || rationale || entries.length > 0;
	if (!hasContent) return null;
	return {
		badge,
		rationale: rationale ? String(rationale) : null,
		axes: entries,
	};
}

// ----- Change summary card (T-IMP-1 · T-IMP-6) -------------------------------
//
// Path A frontend-only summary — proposal rows have neither before/after statements nor a line-diff body
// (server/types ImprovementProposalRow), so the applied effect is expressed honestly only through the loop-events AGGREGATE
// cycle change totals. Reuses the .diff-line glyph+colour vocabulary only for the add/remove COUNT
// badges (not a two-column line diff). before/after fail_rate (T-IMP-6) is the reject ratio of the window's
// first/second half via formatPctWithDenominator — denominator 0 → '—' (blocks a fake 0%).

function ChangeSummaryCardI({ state, aggregate, onRetry, failures }) {
	if (getRegionView(state) === "error") {
		return (
			<div className="card" id={ANCHOR_ID_I.changeSummary}>
				<CardHead title="Applied changes" />
				<div className="px-card-pad pb-card-pad">
					<ErrorBannerI
						focusTargetId={ANCHOR_ID_I.changeSummary}
						source="loop events"
						region="applied changes"
						error={state.error}
						isBusy={state.busy}
						failures={failures}
						onRetry={onRetry}
					/>
				</div>
			</div>
		);
	}
	if (state.status === "loading" || !aggregate) {
		return (
			<div className="card" id={ANCHOR_ID_I.changeSummary}>
				<CardHead title="Applied changes" />
				{getLoopLoadingSlotI("applied changes")}
			</div>
		);
	}

	const { added, removed, changedCount, eventCount } = aggregate;

	// No data — 0 cycle events in the window → notice indicator (no fake zero fill).
	if (eventCount === 0) {
		return (
			<div className="card" id={ANCHOR_ID_I.changeSummary}>
				<CardHead title="Applied changes" />
				<EmptyState message="No improvement cycles recorded yet" hint="The first recorded cycle lists its applied changes here." />
			</div>
		);
	}

	const basis = getLoopBasisI(aggregate);
	return (
		<div className="card" id={ANCHOR_ID_I.changeSummary}>
			<CardHead
				title="Applied changes"
				sub={<span title={basis.title}>{basis.text}</span>}
			/>
			{getLoopSlotsI({
				// the reject rate is the trend card's sentence → this card leads with its own counts
				metric: (
					<div>
						<div className="fs-meta text-dim font-medium">
							Lines changed
						</div>
						<div className="mt-stack flex items-baseline gap-x-block gap-y-stack flex-wrap">
							<LineCountI
								symbol="＋"
								tone="text-ok"
								count={added}
								word="added"
								title={`${formatIntI(added)} rule/instruction ${added === 1 ? "line" : "lines"} added across ${getCycleCountTextI(eventCount)}`}
							/>
							<LineCountI
								symbol="−"
								tone="text-crit"
								count={removed}
								word="removed"
								title={`${formatIntI(removed)} rule/instruction ${removed === 1 ? "line" : "lines"} removed across ${getCycleCountTextI(eventCount)}`}
							/>
						</div>
					</div>
				),
				foot: `${formatIntI(changedCount)} of ${getCycleCountTextI(eventCount)} changed rule lines`,
			})}
		</div>
	);
}

// the metric slot box, read by a loaded and a loading card alike
const LOOP_METRIC_CLASS_I = "i-loop-metric px-card-pad mt-label gap-y-stack gap-x-block";

// One loop-card anatomy → metric, visual and foot start at the same offsets in all three cards; the foot keeps its day tokens whole.
// visual = a plot, in a plot-height slot · no plot → no slot, the card ends at its content
function getLoopSlotsI({ metric, visual, foot }) {
	return (
		<>
			<div className={LOOP_METRIC_CLASS_I}>{metric}</div>
			{visual ? (
				<div className="i-loop-visual px-card-pad mt-label" style={{ height: CARD_SLOTS.S.plotPx }}>
					{visual}
				</div>
			) : null}
			<div className="card-foot">
				<DayTokens>{foot}</DayTokens>
			</div>
		</>
	);
}

// a loading loop card → its line in the metric slot, so sibling cards draw it at one height
function getLoopLoadingSlotI(label) {
	return (
		<div className={LOOP_METRIC_CLASS_I}>
			<LoadingPlaceholder label={label} />
		</div>
	);
}

function LineCountI({ symbol, tone, count, word, title }) {
	return (
		// numeral and word share a baseline; the sign glyph centres on the numeral's line box (an svg would sit on the baseline by its bottom edge)
		<span className="inline-flex items-baseline gap-label-inline" title={title}>
			<SymI s={symbol} className={`${tone} self-center`} size={13} />
			<span className="fs-display font-semibold text-ink">{formatIntI(count)}</span>
			<span className="fs-meta text-dim">{word}</span>
		</span>
	);
}

// ----- Pattern ledger -------------------------------------------------------
//
// learning-aggregator patterns → candidate table by frequency desc · row click → DetailSurface drawer (reuses DetailDrawerI's pattern kind).

// Pattern ledger — one fact on one surface. If live candidates and suppressed rows lived on different cards, only one of them
// would get read, and the suppressed rows would always be the unread ones. Merged per row into three
// sections live / inert / held, each leaving its own gate in the footer.
function PatternLedgerCardI({ state, suppression, onRowClick, onRetry, failures }) {
	if (getRegionView(state) === "error") {
		return (
			<section className="card" aria-label="Pattern ledger" id={ANCHOR_ID_I.patternLedger}>
				<CardHead title="Pattern ledger" />
				<div className="p-card-pad">
					<ErrorBannerI
						focusTargetId={ANCHOR_ID_I.patternLedger}
						source="pattern ledger"
						error={state.error}
						isBusy={state.busy}
						failures={failures}
						onRetry={onRetry}
					/>
				</div>
			</section>
		);
	}
	if (state.status === "loading" || !state.data) {
		return (
			<section className="card" aria-label="Pattern ledger" id={ANCHOR_ID_I.patternLedger}>
				<CardHead title="Pattern ledger" />
				<div className="p-card-pad">
					<LoadingPlaceholder label="the pattern ledger" minHeight={44} />
				</div>
			</section>
		);
	}

	const patterns = Array.isArray(state.data.patterns) ? state.data.patterns : [];
	const dist = Array.isArray(state.data.status_distribution)
		? state.data.status_distribution
		: [];
	// The rejected count comes from status_distribution (whole period) — the backlog list below is a 7-day window,
	// so using its length as-is would put the drawer's gate and the list's gate out of step.
	const declinedAllTime = sumCountsI(
		dist.filter((d) => d.status === "rejected"),
	);
	const total = Number(state.data.total_patterns ?? patterns.length);

	// frequency desc (ties → latest discovered_date first).
	const sorted = [...patterns].sort(
		(a, b) =>
			Number(b.frequency ?? 0) - Number(a.frequency ?? 0) ||
			String(b.discovered_date || "").localeCompare(
				String(a.discovered_date || ""),
			),
	);
	const open = sorted.filter((p) => p.status !== "rejected");
	const live = open.filter((p) => p.intake_skipped !== true);
	const inert = open.filter((p) => p.intake_skipped === true);
	// Bar scale = the ledger's maximum frequency
	const maxFreq = Math.max(1, ...sorted.map((p) => Number(p.frequency ?? 0)));

	const candidates = [
		<LedgerLiveSectionI key="live" rows={live} maxFreq={maxFreq} onRowClick={onRowClick} />,
		<LedgerInertSectionI key="inert" rows={inert} />,
	];
	// held + recurrence = the problems a human acts on → they lead · none → the candidates take the whole card
	const hasProblems = ["parked", "per_cycle"].some((key) => getSuppressionListI(suppression, key).length > 0);
	const heldNeedingHuman = getHeldNeedingHumanI(suppression);

	return (
		<section className="card" aria-label="Pattern ledger" id={ANCHOR_ID_I.patternLedger} data-testid="pattern-ledger">
			<CardHead
				title="Pattern ledger"
				sub={<HeadStatusI count={heldNeedingHuman} words={heldNeedingHuman === 1 ? "needs a human" : "need a human"} />}
				info={<LedgerNotesI suppression={suppression} declined={declinedAllTime} />}
			/>
			<div className="p-card-pad">
				{hasProblems ? (
					<SplitRow ratio="1:1" layout="equal" className="i-ledger-cols">
						<SplitColumn>
							<LedgerHeldSectionI suppression={suppression} />
							<LedgerRecurrenceSectionI suppression={suppression} />
						</SplitColumn>
						<SplitColumn>{candidates}</SplitColumn>
					</SplitRow>
				) : (
					<Stack gap="block">{candidates}</Stack>
				)}
			</div>
			<LedgerFooterI total={total} />
		</section>
	);
}

// Live zone — proposal-eligible rows only, card kept when empty (held still reads) · same-title rows grouped, each led by its agent.
function LedgerLiveSectionI({ rows, maxFreq, onRowClick }) {
	const head = <LedgerSectionHeadI label="Live" basis="last 7 days" count={rows.length} />;
	if (rows.length === 0) {
		return (
			<div>
				{head}
				<EmptyState message="No candidate patterns" hint="None were detected in the last 7 days." />
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-list">
			{head}
			<CandidateTableI rows={rows} maxFreq={maxFreq} onRowClick={onRowClick} />
		</div>
	);
}

// Group by shared title — first-appearance order kept, rank stays the overall frequency rank.
function getPatternGroupsI(rows) {
	const groups = new Map();
	rows.forEach((pattern, i) => {
		const title = patternNameI(pattern.pattern_signature, pattern.agent);
		if (!groups.has(title)) groups.set(title, []);
		groups.get(title).push({ pattern, rank: i + 1 });
	});
	return [...groups].map(([title, entries]) => ({ title, entries }));
}

const CANDIDATE_COLUMNS_I = [
	{ key: "rank", label: "#", isNumeric: true },
	{ key: "agent", label: "Agent" },
	{ key: "seen", label: "Seen" },
	{ key: "count", label: "×N", isNumeric: true },
];

// one body, each title a group row over its agents · roving index = the row's place in that body, not its rank
function CandidateTableI({ rows, maxFreq, onRowClick }) {
	const [activeIndex, setActiveIndex] = useSI(0);
	const groups = getPatternGroupsI(rows);
	const entries = groups.flatMap((group) => group.entries);
	const openRow = (index) => onRowClick({ ...entries[index].pattern, kind: "pattern" });
	const getRowProps = (entry) => {
		const index = entries.indexOf(entry);
		const focusProps = getRowFocusProps({ index, activeIndex, count: entries.length, onActivate: openRow, onActiveChange: setActiveIndex });
		return { focusProps, onClick: () => openRow(index) };
	};
	const body = (view) => groups.flatMap((group) => getCandidateGroupRowsI({ view, group, maxFreq, getRowProps }));
	return <Table caption="Live candidates — open a row for its pattern" isNested columns={CANDIDATE_COLUMNS_I} bodies={[{ key: "live", className: "tbl-compact", rows: body }]} />;
}

// one title's group row, then a row per agent under it
function getCandidateGroupRowsI({ view, group, maxFreq, getRowProps }) {
	return [
		<TableRow key={`title-${group.title}`} view={view}>
			<TableCell view={view} kind="group-header" title={group.title}>{truncateI(group.title, 120)}</TableCell>
		</TableRow>,
		...group.entries.map((entry) => (
			<CandidateRowI key={entry.pattern.id} view={view} rank={entry.rank} pattern={entry.pattern} maxFreq={maxFreq} {...getRowProps(entry)} />
		)),
	];
}

// every live row reads Spotted → a status word prints only where it differs · bar length and ×N carry the frequency, no severity
function CandidateRowI({ view, rank, pattern, maxFreq, focusProps, onClick }) {
	const freq = Number(pattern.frequency ?? 0);
	const statusWord = pattern.status && pattern.status !== "identified" ? learningStatusBadgeI(pattern.status).label : null;
	const name = [`Candidate ${rank}: ${patternNameI(pattern.pattern_signature, pattern.agent)}`, pattern.agent, `seen ${freq} times`, statusWord];
	return (
		<TableRow view={view} {...focusProps} aria-label={name.filter(Boolean).join(" — ")} onClick={onClick}>
			<TableCell view={view} isNumeric className="text-faint">{rank}</TableCell>
			<TableCell view={view} className="whitespace-nowrap">
				<span className="inline-flex items-baseline gap-label-inline">
					{pattern.agent ? <AgentName name={pattern.agent} className="text-ink" /> : <span className="text-faint">no agent</span>}
					{statusWord ? <span className="text-dim">{statusWord}</span> : null}
				</span>
			</TableCell>
			<TableCell view={view} className="w-full" title="Times seen, relative to the most-seen live pattern">
				<Bar value={freq} max={maxFreq} tone="data" ariaLabel={`Seen ${freq} times; the most-seen live pattern ${maxFreq}`} />
			</TableCell>
			<TableCell view={view} isNumeric className="text-dim" title="Times this pattern was seen">×{formatIntI(freq)}</TableCell>
		</TableRow>
	);
}

// ----- Shared chrome --------------------------------------------------------

function ToastI({ tone, message }) {
	return (
		<div role="status" aria-live="polite" className={`doc-toast ${tone}`}>
			<span className="doc-toast-glyph" aria-hidden="true">{TONE_GLYPH[tone] || TONE_GLYPH.info}</span>
			{message}
		</div>
	);
}

// per-region failure: covered note when the page banner or an earlier slot speaks for this source, else its own card + Retry
function ErrorBannerI({ source, region, error, onRetry, isBusy, failures, focusTargetId, className }) {
	return (
		<RegionFailure
			className={className}
			source={source}
			region={region}
			error={error}
			isBusy={isBusy}
			failures={failures}
			focusTargetId={focusTargetId}
			onRetry={onRetry}
		/>
	);
}

// ----- Pure helpers ---------------------------------------------------------

// loop-events response → aggregate derivation (T-IMP-1/4/6). Raw event rows are discarded (aggregate only).
//   added/removed  = sum of changes_added/removed in the window (applied effect).
//   verifiedTotal/rejectTotal = sums by eval_result category.
//   trend          = date-ascending [{ date, verified, reject }] 2-series.
//   failBefore/After = reject ÷ (verified+reject) numerator/denominator of the chronological first/second-half split.
function deriveLoopAggregateI(data) {
	const events = Array.isArray(data.events) ? data.events : [];
	let added = 0,
		removed = 0,
		changedCount = 0;
	// verified/reject buckets per date.
	const byDate = new Map();
	for (const e of events) {
		const lines = {
			added: Number(e.changes_added ?? 0),
			removed: Number(e.changes_removed ?? 0),
		};
		added += lines.added;
		removed += lines.removed;
		if (lines.added + lines.removed > 0) changedCount += 1;
		const day = String(e.event_ts ?? "").slice(0, 10);
		if (!day) continue;
		const bucket = byDate.get(day) || { date: day, verified: 0, reject: 0 };
		if (e.eval_result === "verified") bucket.verified += 1;
		else if (TREND_REJECT_RESULTS.has(e.eval_result)) bucket.reject += 1;
		byDate.set(day, bucket);
	}
	const trend = Array.from(byDate.values()).sort((a, b) =>
		a.date.localeCompare(b.date),
	);
	const verifiedTotal = trend.reduce((s, d) => s + d.verified, 0);
	const rejectTotal = trend.reduce((s, d) => s + d.reject, 0);

	// First/second-half split — around the middle of the date series (odd → the middle goes to the second half). scored = verified+reject.
	const mid = Math.floor(trend.length / 2);
	const sum = (slice) =>
		slice.reduce(
			(acc, d) => {
				acc.reject += d.reject;
				acc.total += d.verified + d.reject;
				return acc;
			},
			{ reject: 0, total: 0 },
		);
	const before = sum(trend.slice(0, mid));
	const after = sum(trend.slice(mid));

	return {
		added,
		removed,
		changedCount,
		eventCount: events.length,
		verifiedTotal,
		rejectTotal,
		trend,
		failBefore: { count: before.reject, total: before.total, days: mid },
		failAfter: { count: after.reject, total: after.total, days: trend.length - mid },
	};
}

// loop-events carries no day window → the basis is the newest rows up to the request limit
// ~145px beside the longest title at the 1280 three-card row → the line keeps the count, the hover title adds the dates
function getLoopBasisI(aggregate) {
	const { eventCount } = aggregate;
	const trend = aggregate.trend || [];
	const qualifier = eventCount >= LOOP_EVENTS_LIMIT ? "Last" : "All";
	const text = `${qualifier} ${getCycleCountTextI(eventCount)}`;
	if (trend.length === 0) return { text, title: text };
	return { text, title: `${text} · ${getDateSpanI(trend[0].date, trend[trend.length - 1].date)}` };
}

// MM-DD drops the year → a span across a year boundary states its years instead
function getDateSpanI(first, last) {
	const firstYear = String(first).slice(0, 4);
	const lastYear = String(last).slice(0, 4);
	if (firstYear !== lastYear) return `${firstYear}–${lastYear}`;
	return `${formatDateI(first)} – ${formatDateI(last)}`;
}

// newest request per region setter → a superseded answer cannot move the stamp either
const latestRequestI = new WeakMap();

// starts one region request; superseded or aborted answers never land (request identity)
function loadRegionI(url, setState, onData) {
	const request = new AbortController();
	latestRequestI.set(setState, request);
	setState((state) => putRegionRequest(state, url, request));
	fetch(url, { signal: request.signal, headers: { Accept: "application/json" } })
		.then(async (res) => {
			if (!res.ok) throw await getFetchError(res);
			return res.json();
		})
		.then((data) => {
			if (request.signal.aborted || latestRequestI.get(setState) !== request) return;
			setState((state) => putRegionData(state, request, data));
			if (onData) onData();
		})
		.catch((err) =>
			setState((state) => putRegionFailure(state, request, err)),
		);
	return request;
}

// board view's failure slots in render order → the first slot a source feeds speaks for it
const BOARD_FAILURE_SLOTS_I = [
	["suggestions", "suggestion board"],
	["pattern ledger", "pattern ledger"],
	["loop stats", "loop stats"],
	["loop events", "applied changes"],
	["loop events", "trend"],
	["suggestions", "learning memory"],
];

// one card per failed read over the open view's slots; sources the view renders no slot for follow
function getPageFailuresI(regions, view) {
	const errors = new Map(regions.map(({ source, state }) => [source, state.error || null]));
	const slots = view === "instrumentation" ? [] : BOARD_FAILURE_SLOTS_I;
	const slotted = new Set(slots.map(([source]) => source));
	return getSourceFailures([
		...slots.map(([source, region]) => ({ source, region, error: errors.get(source) ?? null })),
		...regions
			.filter(({ source }) => !slotted.has(source))
			.map(({ source, state }) => ({ source, error: state.error || null })),
	]);
}

// APPLIED / REJECTED split + explicit snoozed routing.
//   applied / rejected → terminal-only columns (mixing retired).
//   unadjudicated → rejected column · a termination with no verdict → non-verdict marker on the card (never leaves the board).
//   non-terminal (pending / snoozed / approved) → safety actionable column.
//     The actionable feed is safety-tier only (auto terminalises at creation) → no tier branch needed.
//     snoozed stays in the actionable column to avoid polluting the terminal columns · can be terminated with the card buttons.
function groupByColumnI(proposals) {
	const out = { safety: [], applied: [], rejected: [] };
	for (const p of proposals) {
		const status = p.status || "pending";
		if (status === "applied") {
			out.applied.push(p);
			continue;
		}
		if (status === "rejected" || status === "unadjudicated") {
			out.rejected.push(p);
			continue;
		}
		// pending / snoozed / approved (non-terminal) → safety actionable column.
		out.safety.push(p);
	}
	return out;
}

// Delegates to the shared formatInt (ui.jsx SoT) — local reimplementation dropped. Inherits the promoted negative/NaN → '—' guard.
const formatIntI = formatInt;
// Only for date-only "YYYY-MM-DD" strings (cycle_date · discovered_date · window_start/end ·
// latest_window_end — serialised by the server's formatDateOnly). Only the day key goes to formatKstDay → MM-DD with no zone shift
// (interpreting a UTC-midnight string in the browser's local zone shifts it to the previous day at negative offsets).
function formatDateI(iso) {
	const s = String(iso ?? "");
	const m = s.match(/^\d{4}-\d{2}-\d{2}/);
	return m ? formatKstDay(m[0]) : s;
}
// Same tz-safe string extraction as formatDateI — including the year (YYYY-MM-DD, formatKstDate form).
// Only where the year must be identifiable (First seen column · drawer Cycle date).
function formatDateFullI(iso) {
	const s = String(iso ?? "");
	const m = s.match(/^\d{4}-\d{2}-\d{2}/);
	return m ? m[0] : s;
}
// signatures are "<label>|<agent>" — the agent already has its own cell
function patternLabelI(signature, agent) {
	const text = String(signature ?? "");
	const suffix = agent ? `|${agent}` : "";
	return suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

// updater-written labels name the decision on daemon-written lines only — whether it landed is the row's status
const PLAIN_PATTERN_NAMES_I = Object.freeze({
	"editable-region-arbiter-resolved": "Release update: a model settled clashes with daemon-written lines",
	"editable-region-resolved-release": "Release update: release text chosen over daemon-written lines",
});

// On-screen pattern name — agent suffix stripped, machine key read as words
function patternNameI(signature, agent) {
	const label = patternLabelI(signature, agent);
	if (Object.hasOwn(PLAIN_PATTERN_NAMES_I, label)) return PLAIN_PATTERN_NAMES_I[label];
	return getDisplayName("pattern", label) || "";
}

function truncateI(s, n) {
	const str = String(s || "");
	return str.length > n ? str.slice(0, n - 1) + "…" : str;
}

// Instrumentation view slot — the view is imported from improvement-instrumentation.js and rendered under the view's anchor.
// The guard keeps the slot empty in a test sandbox that puts no view in place.
function InstrumentationViewI(props) {
	const View = ImprovementInstrumentationView;
	return <div id={ANCHOR_ID_I.instrumentation}>{View ? <View {...props} /> : null}</div>;
}

// banner Retry hands focus to the open view's own anchor → the id must exist in whichever view is showing
// region keys sit on every branch root of their card → the node outlives recovery and takes the Retry's focus
const ANCHOR_ID_I = Object.freeze({
	status: "improvement-status",
	heldPatterns: "improvement-held-patterns",
	instrumentation: "improvement-instrumentation",
	loopOutput: "improvement-loop-output",
	trend: "improvement-trend",
	changeSummary: "improvement-change-summary",
	learningMemory: "improvement-learning-memory",
	suggestionBoard: "improvement-suggestion-board",
	patternLedger: "improvement-pattern-ledger",
});

function getBannerFocusTargetI(view) {
	return view === "instrumentation" ? ANCHOR_ID_I.instrumentation : ANCHOR_ID_I.status;
}

export { ScreenImprovement };
