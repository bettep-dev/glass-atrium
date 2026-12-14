// Wiki screen — wiki.* + core.daemon_runs PG sources (decoupled from the filesystem). Alarm lane + tile band + open-state rows + detail disclosure.
const {
	useState: useStateW,
	useEffect: useEffectW,
	useCallback: useCallbackW,
	useMemo: useMemoW,
} = React;

// Cycle period allowlist — matches server ALLOWED_WIKI_DAYS (routes/wiki.ts).
const WIKI_CYCLE_DAYS = 30;

// Run table period allowlist — matches the server allowlist (routes/health.ts).
const WIKI_REPORT_DAYS_CHOICES = [
	{ key: 7, label: "7d" },
	{ key: 30, label: "30d" },
	{ key: 90, label: "90d" },
];

// View state in the address (design.md §12.13): #wiki?days=7 — the run table's range, the screen's one picked value
const VIEW_STATE_W = {
	screen: "wiki",
	keys: { days: { kind: "choice", values: WIKI_REPORT_DAYS_CHOICES.map((choice) => choice.key), fallback: 30 } },
};

// Shared sparse-data threshold — below this many non-zero points, a compact stat replaces a wide empty chart (A4 unified).
// Aligns the former KPI spark(≥2) · SparseTrendW(<3) · throughput(<3) mismatch on one criterion.
const SPARSE_MIN_NONZERO = 4;

function ScreenWiki() {
	const {
		PageHeader,
		TypeScaleStyle,
		FreshnessStamp,
		RefreshButton,
		PageErrorBanner,
		INITIAL_REGION_STATE,
		getRegionSummary,
	} = window.UI;

	const [summaryState, setSummaryState] = useStateW(INITIAL_REGION_STATE);
	const [cyclesState, setCyclesState] = useStateW(INITIAL_REGION_STATE);
	const [indexState, setIndexState] = useStateW(INITIAL_REGION_STATE);
	const [backlogState, setBacklogState] = useStateW(INITIAL_REGION_STATE);
	// Daily reports — /api/health/wiki-reports (route unchanged, only the calling screen moved). Comes with the period-selection state.
	const [reportState, setReportState] = useStateW(INITIAL_REGION_STATE);
	const [reportDays, setReportDays] = useStateW(() => window.UI.getViewState(VIEW_STATE_W).days);
	useEffectW(() => { window.UI.setViewState(VIEW_STATE_W, { days: reportDays }); }, [reportDays]);
	useEffectW(() => window.UI.watchViewState(VIEW_STATE_W, (view) => setReportDays(view.days)), []);

	const [refreshTick, setRefreshTick] = useStateW(0);
	const [settledAt, setSettledAt] = useStateW(null);

	const triggerRefresh = useCallbackW(() => setRefreshTick((t) => t + 1), []);

	const waveSections = [
		[summaryState, WIKI_FEEDERS.summary],
		[cyclesState, WIKI_FEEDERS.runHistory],
		[indexState, WIKI_FEEDERS.notesByType],
		[backlogState, WIKI_FEEDERS.backlog],
		[reportState, WIKI_FEEDERS.runTable],
	];
	const waveStates = waveSections.map(([state]) => state);
	const isBusy = getRegionSummary(waveStates).isBusy;
	const hasRead = settledAt != null || waveStates.some((st) => st.data != null);
	const outage = readWikiOutageW(waveSections);

	// Parallel reads — each region keeps its last payload until its own answer lands.
	useEffectW(() => {
		const request = new AbortController();

		const fetches = [
			["/api/wiki/summary", setSummaryState],
			[`/api/wiki/cycles?days=${WIKI_CYCLE_DAYS}`, setCyclesState],
			["/api/wiki/index-metrics", setIndexState],
			["/api/wiki/backlog", setBacklogState],
			[`/api/health/wiki-reports?days=${reportDays}`, setReportState],
		];

		const reads = fetches.map(([url, setState]) => {
			setState((st) => window.UI.putRegionRequest(st, url, request));
			return runFetchW(url, request, setState);
		});
		Promise.all(reads).then((results) => {
			if (!request.signal.aborted && results.includes(true)) setSettledAt(new Date().toISOString());
		});

		return () => request.abort();
	}, [refreshTick, reportDays]);

	return (
		<div className="flex flex-col">
			{/* Mounts the shared type scale (.fs-* / --fs-*) — where the wiki screen consumes font tokens. */}
			<TypeScaleStyle />
			<style>{`
        /* Status bar cell — status mix ratio bar (min-w 0 so even a zero-width cell keeps no border). */
        .w-mix-cell { min-width: 0; }
        /* fold summary = one full-width disclosure row (label left, count at the far end) → block flex over the atom's inline-flex */
        .w-disclosure > summary { display: flex; }
        /* base.css tints only status tones → a parked (neutral) glyph recedes locally. */
        .alarm-row[data-tone="neutral"] .alarm-row-glyph { color: rgb(var(--dim)); }
      `}</style>

			<div className="flex-shrink-0">
				<PageHeader
					title="Wiki"
					freshness={<FreshnessStamp at={settledAt} regions={waveStates} />}
					refresh={
						<RefreshButton
							isBusy={isBusy}
							hasRead={hasRead}
							onRefresh={triggerRefresh}
							label="Refresh wiki"
						/>
					}
				/>
			</div>

			{/* Always mounted — a region inserted with its text is not announced. */}
			<div className="sr-only" role="status" aria-live="polite">
				{describeWikiWaveW(waveSections)}
			</div>

			<div className="flex flex-col gap-section">
				{outage && (
					<PageErrorBanner
						sources={outage.sources}
						error={outage.error}
						onRetry={triggerRefresh}
						isBusy={isBusy}
						focusTargetId={WIKI_REGION_IDS.tiles}
					/>
				)}
				{/* Above the fold — what needs a hand, then the health band. */}
				<WikiAlarmLane
					summaryState={summaryState}
					indexState={indexState}
					backlogState={backlogState}
					cyclesState={cyclesState}
				/>
				<WikiTileBand
					summaryState={summaryState}
					indexState={indexState}
					backlogState={backlogState}
					at={settledAt}
					shared={outage}
					onRetry={triggerRefresh}
				/>
				<WikiStatusRow
					cyclesState={cyclesState}
					summaryState={summaryState}
					indexState={indexState}
					shared={outage}
					onRetry={triggerRefresh}
				/>

				{/* Behind the click — the per-run record and the working lists. */}
				<WikiRunTableSection
					reportState={reportState}
					days={reportDays}
					onChangeDays={setReportDays}
					shared={outage}
					onRetry={triggerRefresh}
				/>
				<WikiMaintenanceSection
					backlogState={backlogState}
					cyclesState={cyclesState}
					shared={outage}
					onRetry={triggerRefresh}
				/>
			</div>
		</div>
	);
}

// Changes only when the whole wave changes state, so settling reads are not announced one by one.
function describeWikiWaveW(sections) {
	if (sections.some(([state]) => state.status === "loading")) {
		return "Loading wiki…";
	}
	if (sections.some(([state]) => state.busy)) return "Refreshing wiki…";

	const failed = sections
		.filter(([state]) => state.error != null || state.status === "error")
		.map(([, name]) => name);
	if (failed.length === 0) return "Wiki loaded.";
	const failedList = failed.join(", ");
	return failed.length === sections.length
		? `Couldn't load ${failedList}.`
		: `Wiki partly loaded — couldn't load ${failedList}.`;
}

// Non-null when ≥2 sections failed for one cause → one page banner carries the only Retry.
function readWikiOutageW(sections) {
	return window.UI.getSharedFailure(
		sections.map(([state, source]) => ({ source, error: state.error ?? null })),
	);
}

// RegionFailure matches its own label → feeders the banner covers are restated under this region's label.
function WikiRegionFailureW({ feeders, source, error, isBusy, shared, focusTargetId, onRetry }) {
	const isCovered = feeders.length > 0 && feeders.every((feeder) => shared?.sources?.includes(feeder));
	const regionShared = isCovered ? { ...shared, sources: [source] } : null;

	return (
		<window.UI.RegionFailure
			source={source}
			error={error}
			isBusy={isBusy}
			shared={regionShared}
			focusTargetId={focusTargetId}
			onRetry={onRetry}
		/>
	);
}

// Daily cycle plus a grace window — past this the cycle counts as missed.
const CYCLE_OVERDUE_HOURS = 36;

// A switched-off wiki-compile is not expected to run, so its silence is never a missed cycle.
function isCycleOverdueW(summary) {
	const hours = summary?.hours_since_last_cycle;
	return summary?.switched_off !== true && typeof hours === "number" && hours > CYCLE_OVERDUE_HOURS;
}

// Runs an unchanged proposal count must survive before the pair reads as parked.
const PROPOSAL_PARKED_RUNS = 7;

// Same threshold on the dated source — the cycle is daily, so a run and a day match.
const PROPOSAL_PARKED_DAYS = PROPOSAL_PARKED_RUNS;

// Element id of the merge-proposals fold — the backlog failure's Retry target.
const MERGE_PROPOSALS_ID = "wiki-merge-proposals";

// Wave section names = the regions' visible titles — the banner lists them, and a region is covered when its feeder is among them.
const WIKI_FEEDERS = Object.freeze({
	summary: "Health",
	runHistory: "Run history",
	notesByType: "Notes by type",
	backlog: "Merge proposals",
	runTable: "Runs",
});

// Region card ids — a covered region's slot names its card, so the banner's Retry lands there on recovery.
const WIKI_REGION_IDS = Object.freeze({
	tiles: "wiki-tiles",
	runHistory: "wiki-run-history",
	notesByType: "wiki-notes-by-type",
	runTable: "wiki-run-table",
});

// Alarm lane — domain facts awaiting a decision, in decision order: dirty index →
// missed daily cycle → proposals awaiting approval (parked ones last). A failed payload
// renders its banner at the group it feeds, never a lane row.

function WikiAlarmLane({ summaryState, indexState, backlogState, cyclesState }) {
	const { AlarmRow } = window.UI;

	const model = useMemoW(
		() =>
			buildAlarmLaneModel(
				summaryState,
				indexState,
				backlogState,
				cyclesState,
			),
		[summaryState, indexState, backlogState, cyclesState],
	);

	// Proposals live in their own fold, whose head carries count and tone; the lane keeps what needs a hand now.
	const rows = model.alarms.filter((alarm) => !alarm.proposal);

	// Empty lane and unloaded lane must not look alike — silence only once every feeder answered.
	if (rows.length === 0 && model.unchecked.length === 0) {
		return model.pending ? (
			<div className="fs-meta text-faint" aria-busy="true">
				Checking what needs attention…
			</div>
		) : null;
	}

	return (
		<div role="region" aria-label="Wiki alarms" className="card">
			{rows.map((alarm) => (
				<AlarmRow
					key={alarm.key}
					tone={alarm.tone}
					title={alarm.label}
					detail={alarm.detail}
				/>
			))}
			{model.unchecked.length > 0 && (
				<AlarmRow
					tone="neutral"
					title={`Alarms hidden: ${model.unchecked.join(", ")} unread.`}
				/>
			)}
		</div>
	);
}

// pending = a feeder is still loading, so "no alarms" cannot yet be told apart from
// "nothing loaded". An errored feeder is not pending — its group carries the banner.
function buildAlarmLaneModel(
	summaryState,
	indexState,
	backlogState,
	cyclesState,
) {
	const alarms = [];

	if (indexState.status === "ready" && indexState.data?.dirty === true) {
		alarms.push({
			key: "index-dirty",
			tone: "warn",
			label: "Search index is dirty",
			detail: "Run a wiki compile to regenerate the master index.",
		});
	}

	const summary = summaryState.status === "ready" ? summaryState.data : null;
	if (isCycleOverdueW(summary)) {
		alarms.push({
			key: "cycle-overdue",
			tone: "crit",
			label: "The daily cycle has not run",
			detail: `Last run ${describeRunDayW(summary.last_run_date)} · ${window.UI.formatRelativeTime(summary.last_cycle_started_at)} — inspect launchd.`,
		});
	}

	const proposals =
		backlogState.status === "ready"
			? readProposalsW(backlogState.data?.backlog)
			: null;
	if (proposals && proposals.length > 0) {
		alarms.push(
			...buildProposalAlarmsW(
				backlogState.data?.backlog,
				proposals,
				cyclesState,
			),
		);
	}

	const pending =
		window.UI.getRegionView(summaryState) === "loading" ||
		window.UI.getRegionView(indexState) === "loading" ||
		window.UI.getRegionView(backlogState) === "loading";

	// An errored feeder answers none of its checks, so the lane says so rather than reading clear.
	const unchecked = [
		[indexState, "search index"],
		[summaryState, "daily cycle"],
		[backlogState, "merge proposals"],
	]
		.filter(([state]) => window.UI.getRegionView(state) === "error")
		.map(([, label]) => label);

	return { alarms, pending, unchecked };
}

// One row per waiting proposal, each with its own age; rows sort by that age, so
// parked pairs land last and the longest-parked last of all.
function buildProposalAlarmsW(backlog, proposals, cyclesState) {
	// Undated rows share the run streak, read once for the whole lane.
	const runs = countUnchangedDedupRunsW(cyclesState);
	// Cycles still in flight → the streak is unknown, not absent.
	const checking = window.UI.getRegionView(cyclesState) === "loading";

	const rows = proposals.map((proposal, i) => {
		// No acknowledge path exists, so a parked pair is de-emphasised rather than hidden.
		const wait = readProposalWaitW(backlog, proposal);
		const age = wait ? wait.days : runs;
		const parked = wait
			? wait.days >= PROPOSAL_PARKED_DAYS
			: typeof runs === "number" && runs >= PROPOSAL_PARKED_RUNS;
		return {
			key: `proposal-${proposal?.cluster_hash || i}`,
			// cyan belongs to the chart series → a parked pair recedes to neutral, not info.
			tone: parked ? "neutral" : "warn",
			label: `Merge proposal waiting on approval · ${proposal?.target_slug || proposal?.cluster_hash || "unnamed pair"}`,
			detail: wait
				? describeProposalWaitW(wait, parked)
				: describeProposalAgeW(runs, parked, checking),
			parked,
			age: typeof age === "number" ? age : 0,
			proposal,
		};
	});
	return rows.sort((x, y) => Number(x.parked) - Number(y.parked) || x.age - y.age);
}

// The proposal's own first-seen date — the server's dated age source.
// Absent map, unhashed proposal or an unparseable date → null, and the run streak answers instead.
function readProposalWaitW(backlog, proposal) {
	const firstSeen = backlog?.proposal_first_seen;
	if (!firstSeen || typeof firstSeen !== "object") return null;

	const since = firstSeen[proposal?.cluster_hash];
	if (typeof since !== "string") return null;

	const days = ageInUtcDaysW(since);
	return typeof days === "number" ? { days, since } : null;
}

function describeProposalWaitW(wait, parked) {
	const span =
		wait.days === 0
			? `Waiting since today (${wait.since})`
			: `Waiting ${wait.days} ${wait.days === 1 ? "day" : "days"} (since ${wait.since})`;
	return describeParkedSpanW(span, parked);
}

// Fallback age source for a payload with no first-seen map: the streak of newest
// cycles carrying an unchanged dedup count, labelled as a count of runs.
function countUnchangedDedupRunsW(cyclesState) {
	if (cyclesState.status !== "ready") return null;

	const cycles = [...(cyclesState.data?.cycles || [])].sort((a, b) =>
		(b.run_date || "").localeCompare(a.run_date || ""),
	);
	const newest = cycles[0];
	if (!newest || typeof newest.dedup_count !== "number") return null;

	let runs = 0;
	for (const c of cycles) {
		if (c.dedup_count !== newest.dedup_count) break;
		runs += 1;
	}
	return runs;
}

function describeProposalAgeW(runs, parked, checking) {
	if (typeof runs !== "number") {
		return checking
			? "Checking run history for the waiting time…"
			: "Waiting time unknown — no run history yet.";
	}

	const span = `Unchanged for ${runs} ${runs === 1 ? "run" : "runs"}`;
	return describeParkedSpanW(span, parked);
}

function describeParkedSpanW(span, parked) {
	return parked
		? `${span} — parked; run the curator merge or leave the pair.`
		: `${span}.`;
}

// dedup_proposals JSONB — { proposals, not_verified, errors, … }; the shape varies by
// cycle, so every read is guarded and a missing key stays null rather than an empty list.
function readDedupW(backlog) {
	const raw = backlog?.dedup_proposals;
	return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

function readProposalsW(backlog) {
	const list = readDedupW(backlog)?.proposals;
	return Array.isArray(list) ? list : null;
}

// Backlog figures are a per-cycle snapshot: past one cycle they are dated, and an
// undated or stale snapshot must not read as the current count.
function describeSnapshotAgeW(runDate) {
	if (!runDate) return "Run date not reported";

	const ageDays = ageInUtcDaysW(runDate);
	const stale = typeof ageDays === "number" && ageDays > BACKLOG_STALE_DAYS;
	return stale ? `Figures as of ${runDate}, cycle overdue` : null;
}

// One stat row — last run · compiled last cycle · search index · library totals.
// Steady state carries no tint (the last-run context still names the outcome); only an actionable state marks its value.

function WikiTileBand({ summaryState, indexState, backlogState, at, shared, onRetry }) {
	const { Card, StatRow, StatNotes } = window.UI;
	const tiles = useMemoW(
		() => buildTileBandModel(summaryState, indexState, backlogState, at),
		[summaryState, indexState, backlogState, at],
	);
	const failures = readTileBandFailuresW(summaryState, indexState);
	// a feeder the banner does not cover keeps its own sentence and Retry
	const uncovered = failures.filter((f) => !shared?.sources?.includes(f.feeder));
	const shown = uncovered.length > 0 ? uncovered : failures;
	const details = tiles.filter((tile) => tile.info);

	return (
		<div id={WIKI_REGION_IDS.tiles}>
			<Card title="Health" info={<StatNotes stats={details} />} infoLabel="How these figures are read">
				<window.UI.Stack gap="block">
					{shown.length > 0 && (
						<WikiRegionFailureW
							feeders={shown.map((f) => f.feeder)}
							source={`the ${shown.map((f) => f.label).join(" and ")}`}
							error={shown[0].state.error}
							isBusy={shown.some((f) => f.state.busy)}
							shared={shared}
							focusTargetId={WIKI_REGION_IDS.tiles}
							onRetry={onRetry}
						/>
					)}
					<div aria-busy={tiles.some((tile) => tile.state === "loading") ? "true" : undefined}>
						<StatRow stats={tiles.map(buildStatW)} />
					</div>
				</window.UI.Stack>
			</Card>
		</div>
	);
}

// The band's own feeders; the backlog's failure is announced by the maintenance group it feeds.
function readTileBandFailuresW(summaryState, indexState) {
	return [
		{ state: summaryState, feeder: WIKI_FEEDERS.summary, label: "daily cycle summary" },
		{ state: indexState, feeder: WIKI_FEEDERS.notesByType, label: "search index" },
	].filter((f) => window.UI.getRegionView(f.state) === "error");
}

// tile model → one StatRow stat; an empty read leaves the slot to the row's None, a Not loaded stat states its cause, the long form in its title
function buildStatW(tile) {
	const { key, label } = tile;
	if (tile.state === "loading") return { key, label, isLoading: true };
	if (tile.state === "empty") return { key, label, value: null };
	if (tile.state !== "ready") {
		const context = tile.state === "error" ? window.UI.getReadFailureCause(tile.error) : tile.sub ?? null;
		return { key, label, value: <window.UI.AbsentValue kind="not-loaded" title={tile.cause} />, context };
	}
	const context = tile.sub ? <span title={tile.hint || tile.sub}>{tile.sub}</span> : null;
	return { key, label, value: <WikiStatValueW tile={tile} />, context };
}

// Report surface → neutral chrome; a warn/crit stat carries its tone on a glyph beside the
// figure, leaving tinted containers to the alarm lane.
function WikiStatValueW({ tile }) {
	const { TONE_GLYPH } = window.UI;
	if (tile.tone !== "warn" && tile.tone !== "crit") return tile.value;
	return (
		<>
			<span className={`text-${tile.tone}`} aria-hidden="true" title={tile.toneLabel}>{`${TONE_GLYPH[tile.tone]} `}</span>
			{tile.toneLabel && <span className="sr-only">{`${tile.toneLabel}:`}</span>}
			{tile.value}
		</>
	);
}

function buildTileBandModel(summaryState, indexState, backlogState, at) {
	return [
		buildLastRunTileW(summaryState, at),
		buildCompiledTileW(summaryState, backlogState),
		buildIndexTileW(indexState),
		buildLibraryTileW(indexState, summaryState, backlogState),
	];
}

// Non-ready tile shapes carry no value, so a zero nobody loaded never renders; the cause rides the absent word's title.
const TILE_CAUSES_W = { error: "The read failed", unavailable: "Not reported yet" };

function tilePlaceholderW(key, label, state, error = null) {
	return { key, label, state, cause: TILE_CAUSES_W[state], error, tone: "neutral" };
}

// a source that never reported is no fetch failure → its own words, not the read-failure cause
function unreportedTileW(key, label, source) {
	return { ...tilePlaceholderW(key, label, "unavailable"), sub: `${source} not reported` };
}

function tileFetchStateW(state) {
	if (window.UI.getRegionView(state) === "loading") return "loading";
	if (window.UI.getRegionView(state) === "error") return "error";
	return null;
}

function buildLastRunTileW(state, at) {
	const label = "Last run";
	const pending = tileFetchStateW(state);
	if (pending) return tilePlaceholderW("last-run", label, pending, state.error);

	const d = state.data || {};
	if (!d.last_cycle_started_at) {
		return tilePlaceholderW("last-run", label, "empty");
	}

	const outcome = getLastRunOutcomeW(state, at, isCycleOverdueW(d));
	const tone = outcome.tone === "ok" ? "neutral" : outcome.tone;

	return {
		key: "last-run",
		label,
		state: "ready",
		value: window.UI.formatRelativeTime(d.last_cycle_started_at),
		sub: outcome.label,
		hint: d.last_run_date ? `Cycle ${d.last_run_date}` : undefined,
		tone,
	};
}

// A held summary under a failed or aged read takes the shared verdict: Last known, ok → neutral, warn/crit kept.
function getLastRunOutcomeW(state, at, overdue) {
	const status = state.data?.last_status;
	let outcome = { tone: wikiStatusToneW(status), label: wikiStatusLabelW(status) };
	if (state.data?.switched_off === true) outcome = { tone: window.UI.daemonStatusTone("disabled"), label: window.UI.daemonStatusLabel("disabled") };
	else if (overdue) outcome = { tone: "crit", label: "Overdue" };
	if (!at) return outcome;

	return window.UI.getFreshnessVerdict({ ...outcome, at, regions: [state] });
}

function describeP95W(ms) {
	return typeof ms === "number" ? ` · p95 ${window.UI.formatDuration(ms, "ms")}` : "";
}
// Day form MM-DD (spec §2.1); an unrecorded date reads unknown, never "undefined"
function describeRunDayW(date) {
	return date ? window.UI.formatKstDay(date) : "unknown";
}

// A zero names its cause: idle (nothing waiting) stays quiet, stalled (originals waiting) tints; the waiting count is Library notes' fact.
function buildCompiledTileW(state, backlogState = UNKNOWN_REGION_W) {
	const label = "Compiled last cycle";
	const pending = tileFetchStateW(state);
	if (pending) return tilePlaceholderW("compiled", label, pending, state.error);

	const count = state.data?.latest_compiled_count;
	if (typeof count !== "number") {
		return unreportedTileW("compiled", label, "Cycle");
	}

	const waiting =
		backlogState.status === "ready" ? backlogState.data?.backlog?.true_backlog : undefined;
	const isStalled = count === 0 && typeof waiting === "number" && waiting > 0;
	const cause =
		count !== 0 || typeof waiting !== "number" ? null : isStalled ? "Stalled" : "Idle";

	return {
		key: "compiled",
		label,
		state: "ready",
		value: formatCountW(count),
		sub: cause,
		info: isStalled
			? `${formatCountW(waiting)} saved originals are waiting and the last cycle compiled none.`
			: undefined,
		tone: isStalled ? "warn" : "neutral",
	};
}

function sumCompiledW(cyclesState) {
	if (cyclesState.status !== "ready") return null;
	return (cyclesState.data?.cycles || []).reduce(
		(sum, c) => sum + (Number(c.compiled_count) || 0),
		0,
	);
}

function buildIndexTileW(state) {
	const label = "Search index";
	const pending = tileFetchStateW(state);
	if (pending) return tilePlaceholderW("index", label, pending, state.error);

	const d = state.data || {};
	// The server states row presence outright; the timestamp inference covers a payload predating it.
	const flagMissing =
		d.has_dirty_flag === false ||
		(d.has_dirty_flag == null && d.dirty !== true && d.last_dirty_ms == null);
	if (flagMissing) {
		return {
			...unreportedTileW("index", label, "Index"),
			cause: "No dirty flag on record — the compiler has not written one, so cleanliness is unknown",
		};
	}
	if (d.dirty === true) {
		return {
			key: "index",
			label,
			state: "ready",
			value: "Dirty",
			sub:
				typeof d.last_dirty_ms === "number"
					? `Since ${window.UI.formatRelativeTime(new Date(d.last_dirty_ms).toISOString())}`
					: "Compile pending",
			tone: "warn",
		};
	}

	return {
		key: "index",
		label,
		state: "ready",
		value: "Clean",
		tone: "neutral",
	};
}

// the counting note rides every form of the tile → the Health ⓘ never leaves with the data
function buildLibraryTileW(indexState, summaryState, backlogState) {
	const tile = buildLibraryFiguresTileW(indexState, summaryState, backlogState);
	return { ...tile, info: [LIBRARY_COUNTING_NOTE_W, tile.info].filter(Boolean).join(" ") };
}

function buildLibraryFiguresTileW(indexState, summaryState, backlogState) {
	const label = "Library notes";
	const pending = tileFetchStateW(indexState) || tileFetchStateW(summaryState);
	if (pending) {
		const failed = [indexState, summaryState].find((state) => tileFetchStateW(state) === "error");
		return tilePlaceholderW("library", label, pending, failed?.error);
	}

	const total =
		typeof indexState.data?.notes_total === "number"
			? indexState.data.notes_total
			: summaryState.data?.notes_total;
	if (typeof total !== "number") {
		return unreportedTileW("library", label, "Index");
	}

	const payload =
		backlogState.status === "ready" ? backlogState.data?.backlog : null;
	const tile = { key: "library", label, state: "ready", value: formatCountW(total), tone: "neutral" };
	if (!payload) return { ...tile, sub: "Backlog not reported" };

	const figures = `${describeOriginalsW(payload.true_backlog)} · ${describeBrokenLinksW(payload.deadlink_dryrun)}`;
	const age = describeSnapshotAgeW(payload.run_date);
	if (!age) return { ...tile, sub: figures };

	// a stale snapshot's context names the warn glyph's cause; the figures ride the tooltip
	return {
		...tile,
		sub: payload.run_date ? `Stale snapshot ${window.UI.formatKstDay(payload.run_date)}` : figures,
		hint: `${figures} · ${age}`,
		info: `${age}.`,
		tone: "warn",
		toneLabel: payload.run_date ? "Stale snapshot" : "Undated snapshot",
	};
}

// A missing key reads as "unreported", never as zero.
function describeOriginalsW(backlog) {
	if (typeof backlog !== "number") return "Waiting unreported";
	return `${backlog === 0 ? "None" : formatCountW(backlog)} waiting`;
}

function describeBrokenLinksW(deadLinks) {
	if (!Array.isArray(deadLinks)) return "links unreported";
	const count = deadLinks.length;
	return `${formatCountW(count)} broken ${count === 1 ? "link" : "links"}`;
}

// Maintenance — one summary line above the fold, the working lists behind a click.
// The proposals list reports the cost-guard residue, since unverified candidate pairs
// make the proposal count a floor rather than a total.

function WikiMaintenanceSection({ backlogState, cyclesState, shared, onRetry }) {
	const { LoadingPlaceholder } = window.UI;
	const model = useMemoW(
		() => buildMaintenanceModel(backlogState, cyclesState),
		[backlogState, cyclesState],
	);

	return (
		<div className="flex flex-col gap-section">
			{/* Always present, so the backlog failure's Retry target and the page layout never lose it. */}
			<WikiDisclosureW
				id={MERGE_PROPOSALS_ID}
				label="Merge proposals"
				count={describeProposalCountW(model)}
				tone={model.proposalTone}
				bodyClassName="flex flex-col"
			>
				{model.state === "loading" ? (
					// the fold body is flush for the table → the loading line takes the card inset itself
					<div className="px-card-pad pb-card-pad">
						<LoadingPlaceholder label="merge proposals" />
					</div>
				) : model.state === "error" ? (
					// flush body → the failure block takes the card inset itself, as the Runs fold does
					<div className="px-card-pad pb-card-pad">
						<WikiRegionFailureW
							feeders={[WIKI_FEEDERS.backlog]}
							source="merge proposals"
							error={backlogState.error}
							isBusy={backlogState.busy}
							shared={shared}
							focusTargetId={MERGE_PROPOSALS_ID}
							onRetry={onRetry}
						/>
					</div>
				) : !model.proposals || model.proposals.length === 0 ? (
					// flush body → the empty line's host takes the card column, as the loading line's does
					<div className="px-card-pad">
						<window.UI.EmptyState
							message={model.proposals ? "No merge proposals waiting" : "No merge proposals reported"}
							hint={
								model.proposals
									? "The next wiki cycle lists any it finds here."
									: "The last cycle did not report merge proposals."
							}
						/>
					</div>
				) : (
					<window.UI.Stack gap="label">
						<window.UI.Stack gap="label" className="px-card-pad">
							{model.isDryRun && (
								<div className="fs-meta text-dim leading-tight">
									Dry run — nothing merges until you approve it.
								</div>
							)}
							<div className="fs-meta text-dim leading-tight">
								{/* suggested_action is this same instruction on every row (scripts/wiki_dedup.py) → stated once here */}
								Each proposal merges the absorbed notes into the kept note, then deletes them; links to them need updating.
							</div>
						</window.UI.Stack>
						<WikiProposalsTable proposals={model.proposals} />
						{model.residueLine && (
							<div className="px-card-pad pb-card-pad fs-meta text-faint leading-tight">
								{model.residueLine}
							</div>
						)}
					</window.UI.Stack>
				)}
			</WikiDisclosureW>

			{/* Dead-link lists appear only once the fixer has something to report. */}
			{model.deadLinks && model.deadLinks.length > 0 && (
				<WikiDisclosureW label="Broken links" count={model.deadLinks.length} bodyClassName="flex flex-col">
					<WikiBrokenLinksTable links={model.deadLinks} />
				</WikiDisclosureW>
			)}
			{model.linkFixes && model.linkFixes.length > 0 && (
				<BacklogExplorer
					label="Link fixes applied"
					count={model.linkFixes.length}
					payload={model.linkFixes}
				/>
			)}
		</div>
	);
}

// Waiting pairs lead, since they open the fold; a list nobody read is Not loaded, never None.
function describeProposalCountW(model) {
	if (model.state === "loading") return "Loading…";
	if (!model.proposalRows) return "Not loaded";
	if (model.proposalRows.length === 0) return "None";
	const parked = model.proposalRows.filter((row) => row.parked).length;
	const waiting = model.proposalRows.length - parked;
	return [waiting > 0 && `${formatCountW(waiting)} waiting`, parked > 0 && `${formatCountW(parked)} parked`]
		.filter(Boolean)
		.join(" · ");
}

const UNKNOWN_REGION_W = { status: "idle", data: null, error: null };

function buildMaintenanceModel(backlogState, cyclesState = UNKNOWN_REGION_W) {
	if (window.UI.getRegionView(backlogState) === "loading") {
		return { state: "loading" };
	}
	if (window.UI.getRegionView(backlogState) === "error") return { state: "error" };

	const backlog = backlogState.data?.backlog;
	if (!backlog) {
		return { state: "empty" };
	}

	const proposalRows = readProposalRowsW(backlog, readProposalsW(backlog), cyclesState);
	const deadLinks = Array.isArray(backlog.deadlink_dryrun)
		? backlog.deadlink_dryrun
		: null;
	const linkFixes = Array.isArray(backlog.deadlink_fixes)
		? backlog.deadlink_fixes
		: null;
	const notVerified = readDedupW(backlog)?.not_verified;

	const proposals = proposalRows && proposalRows.map((row) => row.proposal);

	return {
		state: "ready",
		proposals,
		proposalRows,
		isDryRun: Boolean(proposals?.some(isDryRunProposalW)),
		// A waiting pair → warn, so the fold holding it opens itself; parked pairs stay neutral.
		proposalTone: proposalRows && window.UI.getWorstTone(proposalRows.map((row) => row.tone)),
		deadLinks,
		linkFixes,
		residueLine:
			typeof notVerified === "number" && notVerified > 0
				? `${formatCountW(notVerified)} pairs unverified (cost guard); the count is a floor.`
				: null,
	};
}

// The lane's rows, so row N in the lane is row N in the list.
function readProposalRowsW(backlog, proposals, cyclesState) {
	if (!proposals) return proposals;
	return buildProposalAlarmsW(backlog, proposals, cyclesState);
}

// Status row — the compile trend and the library's composition, open side by side.
function WikiStatusRow({ cyclesState, summaryState, indexState, shared, onRetry }) {
	const { SplitRow } = window.UI;

	return (
		<SplitRow ratio="2:1" layout="content">
			<WikiRunHistorySection
				cyclesState={cyclesState}
				summaryState={summaryState}
				shared={shared}
				onRetry={onRetry}
			/>
			<WikiNotesByTypeSection state={indexState} shared={shared} onRetry={onRetry} />
		</SplitRow>
	);
}

// Run history — the notes-per-day trend as an open status strip on the fixed cycles window.
function WikiRunHistorySection({ cyclesState, summaryState, shared, onRetry }) {
	const { LoadingPlaceholder } = window.UI;
	const model = useMemoW(
		() => buildThroughputModel(cyclesState),
		[cyclesState],
	);

	return (
		<div id={WIKI_REGION_IDS.runHistory} className="min-w-0">
			<window.UI.Card
				size={STATUS_CARD_SIZE_W}
				title="Run history"
				sub={describeRunHistoryW(cyclesState, model, summaryState)}
			>
				{window.UI.getRegionView(cyclesState) === "loading" ? (
					<LoadingPlaceholder label="run history" minHeight={120} />
				) : window.UI.getRegionView(cyclesState) === "error" ? (
					<WikiRegionFailureW
						feeders={[WIKI_FEEDERS.runHistory]}
						source="run history"
						error={cyclesState.error}
						isBusy={cyclesState.busy}
						shared={shared}
						focusTargetId={WIKI_REGION_IDS.runHistory}
						onRetry={onRetry}
					/>
				) : model.rows.length === 0 ? (
					<window.UI.EmptyState {...describeRunHistoryEmptyW(summaryState)} />
				) : (
					<window.UI.Stack gap="block">
						<SparseTrendW
							label="Notes per day"
							series={model.compiledSeries}
							dates={model.compiledDates}
							stat={describeNotesStatW(model)}
						/>
						{/* A near-uniform mix carries no information — only a mixed run set earns the bar. */}
						{!model.isMixUniform && <WikiStatusMixW mix={model.mix} />}
					</window.UI.Stack>
				)}
			</window.UI.Card>
		</div>
	);
}

// The window and its run count are the card head's facts → the stat line names notes and days only.
function describeNotesStatW(model) {
	const notes = `${formatCountW(model.total)} ${model.total === 1 ? "note" : "notes"}`;
	return `${notes} · ${model.activeDays} active ${model.activeDays === 1 ? "day" : "days"}`;
}

// Never-run and quiet-window are different facts → the summary's last run tells them apart.
function describeRunHistoryEmptyW(summaryState) {
	const summary = summaryState.status === "ready" ? summaryState.data : null;
	if (summary && !summary.last_cycle_started_at) {
		return { message: "No runs yet", hint: "The first wiki cycle has not started." };
	}
	return {
		message: `No runs in the last ${WIKI_CYCLE_DAYS} days`,
		hint: summary?.last_run_date ? `Last run ${describeRunDayW(summary.last_run_date)}` : "No run was recorded in this window.",
	};
}

// Per-run record — a detail fold whose summary line states the run streak without a click.
function WikiRunTableSection({ reportState, days, onChangeDays, shared, onRetry }) {
	const { CardInfo } = window.UI;

	return (
		<WikiDisclosureW
			id={WIKI_REGION_IDS.runTable}
			label="Runs"
			count={describeRunTableW(reportState, days)}
			bodyClassName="flex flex-col"
		>
			{/* flush body → the table's edge cells carry the card-pad column once (spec §1 O4); controls ride the card bar */}
			<window.UI.Cluster gap="control" className="card-bar">
				<CardInfo label="How a change is counted" describedBy={`${WIKI_REGION_IDS.runTable}-title`}>
					A change is a run whose status or backlog differs from the run before.
				</CardInfo>
				<window.UI.Segmented
					label="Run table time range"
					options={WIKI_REPORT_DAYS_CHOICES}
					value={days}
					onChange={onChangeDays}
					className="ml-auto"
				/>
			</window.UI.Cluster>
			<WikiReportsBody state={reportState} shared={shared} onRetry={onRetry} />
		</WikiDisclosureW>
	);
}

// header meta ≤ 32 chars → "30 · all healthy" or "30 · 12 changes"; the body ⓘ defines a change.
function describeRunTableW(state, days) {
	if (window.UI.getRegionView(state) === "loading") return "Loading…";
	if (window.UI.getRegionView(state) === "error") return "Not loaded";

	const reports = state.data?.reports || [];
	if (reports.length === 0) return `No runs in ${days}d`;

	const groups = groupConstantRunsW(sortRunsNewestFirstW(reports));
	if (groups.length > 1) {
		const changes = groups.length - 1;
		return `${reports.length} · ${changes} ${changes === 1 ? "change" : "changes"}`;
	}

	const [only] = groups;
	const status = wikiStatusLabelW(only.newest.status).toLowerCase();
	return only.count === 1 ? `1 · ${status}` : `${only.count} · all ${status}`;
}

// The server returns runs ascending by run_date.
function sortRunsNewestFirstW(reports) {
	return [...reports].sort((a, b) =>
		(b.run_date || "").localeCompare(a.run_date || ""),
	);
}

// The server's p95 shares the cycles window, so it rides the same summary line.
// No runs or a failed read → the body states it, so the head stays silent.
function describeRunHistoryW(cyclesState, model, summaryState) {
	if (window.UI.getRegionView(cyclesState) !== "ready" || model.rows.length === 0) return null;

	const p95 =
		summaryState.status === "ready" ? summaryState.data?.cycle_p95_ms : null;
	const runs = model.rows.length === 1 ? "run" : "runs";
	return `${model.rows.length} ${runs} in ${model.spanDays}d${describeP95W(p95)}`;
}

/**
 * Collapsible section shell — label left, count right, body below the summary.
 * h2 inside the summary (HTML allows one heading there) → heading navigation lands on the toggle.
 * Follows UI.Disclosure's detail rule: a warn/crit `tone` opens it; a later recovery never force-closes it.
 */
function WikiDisclosureW({
	id,
	label,
	count,
	tone,
	bodyClassName = "px-card-pad pb-card-pad",
	children,
}) {
	const isAlerting = window.UI.getDisclosureOpen("detail", tone);
	// Latched → the `open` prop never flips back to false, so React never closes a fold the reader left open.
	const [hasAlerted, setAlerted] = useStateW(isAlerting);

	useEffectW(() => {
		if (isAlerting) setAlerted(true);
	}, [isAlerting]);

	// The fold is itself the card (spec §6) → its body holds content directly, never a second box.
	// Hand-built shell: UI.Disclosure has no id anchor or count slot, which Retry focus and the h2 describedBy need.
	return (
		<div className="card">
			<details
				id={id}
				open={hasAlerted || undefined}
				onFocus={id ? openOnOwnFocusW : undefined}
				className="w-disclosure"
			>
				<summary className="group disclosure select-none px-card-pad flex-wrap">
					<window.UI.DisclosureChevron />
					<h2 id={id ? `${id}-title` : undefined} className="fs-body text-ink font-medium">{label}</h2>
					<span className="ml-auto fs-meta text-dim">{count}</span>
				</summary>
				<div className={bodyClassName}>{children}</div>
			</details>
		</div>
	);
}

// A chip focusing the fold itself opens it; Tab landing on the summary does not.
function openOnOwnFocusW(event) {
	if (event.target === event.currentTarget) event.currentTarget.open = true;
}

// Status-row peers take one card slot size; the content layout lets each end at its rows.
const STATUS_CARD_SIZE_W = "S";

// Notes by type — the library's composition as a caption-only table; the card ends at its rows.
function WikiNotesByTypeSection({ state, shared, onRetry }) {
	const { LoadingPlaceholder } = window.UI;
	const view = window.UI.getRegionView(state);
	const rows =
		state.status === "ready" && Array.isArray(state.data?.by_type)
			? buildNoteTypeRowsW(state.data.by_type)
			: [];
	const hasTable = view !== "loading" && view !== "error" && rows.length > 0;

	return (
		<div id={WIKI_REGION_IDS.notesByType} className="min-w-0">
			<window.UI.Card size={STATUS_CARD_SIZE_W} title="Notes by type" isFlush={hasTable}>
				{view === "loading" ? (
					<LoadingPlaceholder label="note types" />
				) : view === "error" ? (
					<WikiRegionFailureW
						feeders={[WIKI_FEEDERS.notesByType]}
						source="notes by type"
						error={state.error}
						isBusy={state.busy}
						shared={shared}
						focusTargetId={WIKI_REGION_IDS.notesByType}
						onRetry={onRetry}
					/>
				) : hasTable ? (
					<WikiNoteTypesTable rows={rows} />
				) : (
					<window.UI.EmptyState message="No notes indexed yet" hint="Note types appear here once the wiki indexes a note." />
				)}
			</window.UI.Card>
		</div>
	);
}

// flush card body → the table's edge cells hold the card-pad column once
function WikiNoteTypesTable({ rows }) {
	const { Table, TableRow, TableCell } = window.UI;

	return (
		<Table caption="Notes by type, one row per type">
			{(view) => rows.map((t) => (
				<TableRow key={t.type} view={view} title={t.type}>
					<TableCell view={view} kind="row-header">{t.label}</TableCell>
					<TableCell view={view} isNumeric>{formatCountW(t.count)}</TableCell>
				</TableRow>
			))}
		</Table>
	);
}

// Internal note_type → reader label; an unlisted type keeps its name after "Other".
const NOTE_TYPE_LABELS = { raw: "Saved originals", "source-summary": "Summary notes" };

function buildNoteTypeRowsW(rows) {
	return rows.map((t) => ({
		type: t.note_type,
		label: NOTE_TYPE_LABELS[t.note_type] || `Other · ${t.note_type}`,
		count: Number(t.count) || 0,
	}));
}

// Backlog stale threshold (days) — the wiki daemon cycle is daily → stale once run_date is more than 1 day old.
// Matches CYCLE_FRESH_OK_HOURS (24h), but run_date is date-granular so it compares by day count.
const BACKLOG_STALE_DAYS = 1;
const LIBRARY_COUNTING_NOTE_W =
	"Waiting: originals not yet compiled. Broken links: last dry run.";

// 'YYYY-MM-DD' (UTC) run_date → days elapsed vs today (UTC). Invalid/null → null (stale branch withheld).
// The daemon run_date is a UTC date, so today is also taken in UTC for the comparison (mirrors the outcomes.isoDayKeyO pattern).
function ageInUtcDaysW(runDate) {
	if (typeof runDate !== "string" || runDate.length < 10) return null;
	const runMs = Date.parse(`${runDate.slice(0, 10)}T00:00:00Z`);
	if (!Number.isFinite(runMs)) return null;
	const now = new Date();
	const todayMs = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate(),
	);
	const ageDays = Math.floor((todayMs - runMs) / 86400000);
	return ageDays >= 0 ? ageDays : null;
}

// Status mix bar + legend — colour-blind-safe 4-cell proportion with a text legend.
function WikiStatusMixW({ mix }) {
	const { Icon, TONE_ICON } = window.UI;

	return (
		<>
			<div
				className="flex w-full h-2.5 rounded-sm overflow-hidden bg-sunken"
				role="img"
				aria-label={`Run status mix: healthy ${mix.ok}%, warning ${mix.partial}%, down ${mix.error}%, usage limit ${mix.quota}%`}
			>
				<span
					className="w-mix-cell"
					style={{ width: `${mix.ok}%`, background: "rgb(var(--ok))" }}
				/>
				<span
					className="w-mix-cell"
					style={{ width: `${mix.partial}%`, background: "rgb(var(--warn))" }}
				/>
				<span
					className="w-mix-cell"
					style={{ width: `${mix.error}%`, background: "rgb(var(--crit))" }}
				/>
				<span
					className="w-mix-cell"
					style={{ width: `${mix.quota}%`, background: "rgb(var(--faint))" }}
				/>
			</div>
			<window.UI.Cluster gap="control" className="fs-meta text-faint mt-label">
				{["ok", "partial", "error", "quota"].map((k) => (
					<span key={k} className="inline-flex items-center gap-label-inline">
						{/* tone shape per status (faint usage limit has none → neutral dot) — the key reads without colour */}
						<Icon
							name={TONE_ICON[STATUS_CHIP_META[k].tone] ?? "circle"}
							size={9}
							className={`text-${STATUS_CHIP_META[k].tone}`}
						/>
						{STATUS_CHIP_META[k].label} {mix[k]}%
					</span>
				))}
			</window.UI.Cluster>
		</>
	);
}

function buildThroughputModel(state) {
	if (state.status !== "ready") {
		return {
			rows: [],
			compiledSeries: [],
			compiledDates: [],
			mix: EMPTY_MIX,
			spanDays: 0,
		};
	}

	const rows = state.data?.cycles || [];
	if (rows.length === 0) {
		return {
			rows: [],
			compiledSeries: [],
			compiledDates: [],
			mix: EMPTY_MIX,
			spanDays: 0,
		};
	}

	// Server order is descending (newest first) → the mini bars are rearranged ascending, oldest→newest.
	const ascending = [...rows].sort((a, b) =>
		(a.run_date || "").localeCompare(b.run_date || ""),
	);
	const { dates: compiledDates, series: compiledSeries } = fillRunDaysW(ascending);
	// Non-zero point count — the caption's active-days figure · SparseTrendW computes the sparse verdict itself.
	const nonZeroCount = compiledSeries.filter((v) => v > 0).length;

	const mix = computeStatusMix(rows);

	return {
		rows,
		compiledSeries,
		compiledDates,
		mix,
		isMixUniform: isNearUniformMixW(mix),
		activeDays: nonZeroCount,
		total: sumCompiledW(state),
		spanDays: compiledSeries.length,
	};
}

const EMPTY_MIX = { ok: 0, partial: 0, error: 0, quota: 0 };

const DAY_MS_W = 86_400_000;

// Every calendar day first run → last run; a day without a run reads zero, so bars sit on an even date axis.
function fillRunDaysW(ascending) {
	const compiledByDate = new Map();
	for (const r of ascending) {
		compiledByDate.set(r.run_date, (compiledByDate.get(r.run_date) || 0) + (Number(r.compiled_count) || 0));
	}
	const first = Date.parse(`${ascending[0].run_date}T00:00:00Z`);
	const last = Date.parse(`${ascending[ascending.length - 1].run_date}T00:00:00Z`);
	if (Number.isNaN(first) || Number.isNaN(last)) {
		return { dates: [...compiledByDate.keys()].map((d) => d || ""), series: [...compiledByDate.values()] };
	}

	const dates = [];
	for (let t = first; t <= last; t += DAY_MS_W) dates.push(new Date(t).toISOString().slice(0, 10));
	return { dates, series: dates.map((d) => compiledByDate.get(d) ?? 0) };
}

// ui.jsx CHART_MAX_TICKS — the chart's own tick ceiling.
const TREND_MAX_TICKS_W = 7;

// Largest tick cap that splits the count−1 day gaps into equal steps (first + last alone always do).
function getEvenTickCapW(count) {
	for (let cap = Math.min(TREND_MAX_TICKS_W, Math.max(2, count)); cap > 2; cap--) {
		if ((count - 1) % (cap - 1) === 0) return cap;
	}
	return 2;
}

// One status above this share of runs → the mix is near-uniform.
const STATUS_UNIFORM_PCT = 95;

function isNearUniformMixW(mix) {
	return Object.values(mix).some((pct) => pct > STATUS_UNIFORM_PCT);
}

const STATUS_CHIP_META = {
	ok: { tone: "ok", label: "Healthy" },
	partial: { tone: "warn", label: "Warning" },
	error: { tone: "crit", label: "Down" },
	quota: { tone: "faint", label: "Usage limit" },
};

// status distribution → percentages. Statuses other than ok/partial/error/quota_exceeded are summed into error (conservative).
function computeStatusMix(rows) {
	const total = rows.length;
	if (total === 0) return EMPTY_MIX;

	let ok = 0,
		partial = 0,
		error = 0,
		quota = 0;
	for (const r of rows) {
		const s = r.status;
		if (s === "ok") ok += 1;
		else if (s === "partial") partial += 1;
		else if (s === "quota_exceeded") quota += 1;
		else error += 1;
	}
	const pct = (n) => Math.round((n / total) * 100);
	return {
		ok: pct(ok),
		partial: pct(partial),
		error: pct(error),
		quota: pct(quota),
	};
}

// Shows the payload JSON dump (<pre>) as-is — link-fix list only.
function BacklogExplorer({ label, count, payload }) {
	return (
		<WikiDisclosureW label={label} count={count}>
			<pre className="fs-meta text-dim whitespace-pre-wrap max-h-64 overflow-y-auto">
				<window.UI.MachineString>{stringifyPayloadW(payload)}</window.UI.MachineString>
			</pre>
		</WikiDisclosureW>
	);
}

const WIKI_PROPOSAL_COLUMNS = [
	{ key: "target", label: "Kept note" },
	{ key: "sources", label: "Absorbs" },
	{ key: "similarity", label: "Similarity", isNumeric: true },
	{ key: "reason", label: "Reason" },
];

// One row per proposal on the fold's flush body; the column heads say which note absorbs which.
function WikiProposalsTable({ proposals }) {
	const { Table } = window.UI;

	return (
		<Table caption="Merge proposals, one row per kept note" columns={WIKI_PROPOSAL_COLUMNS}>
			{(view) => proposals.map((proposal, i) => (
				<MergeSuggestionItem key={proposal.cluster_hash || i} proposal={proposal} view={view} />
			))}
		</Table>
	);
}

function MergeSuggestionItem({ proposal, view }) {
	const { TableRow, TableCell } = window.UI;
	const sources = Array.isArray(proposal.source_slugs) ? proposal.source_slugs.join(", ") : "";
	const similarity =
		typeof proposal.similarity_score === "number" ? `${Math.round(proposal.similarity_score * 100)}%` : null;

	return (
		<TableRow view={view}>
			<TableCell view={view} kind="row-header">
				<WikiMachineCellW value={proposal.target_slug} />
			</TableCell>
			<TableCell view={view} textRole="meta" label="Absorbs">
				<WikiMachineCellW value={sources} />
			</TableCell>
			<TableCell view={view} textRole="meta" label="Similarity" isNumeric>
				{similarity ?? <window.UI.AbsentValue kind="none" />}
			</TableCell>
			<TableCell view={view} textRole="meta" label="Reason" className="break-words whitespace-pre-wrap">
				{proposal.llm_rationale?.trim() || <window.UI.AbsentValue kind="none" />}
			</TableCell>
		</TableRow>
	);
}

const WIKI_BROKEN_LINK_COLUMNS = [
	{ key: "source", label: "Source" },
	{ key: "target", label: "Target" },
];

// records from scripts/wiki_deadlinks.py → DeadlinkRecord: the note holding the link, and the slug it points at
function WikiBrokenLinksTable({ links }) {
	const { Table, TableRow, TableCell } = window.UI;

	return (
		<Table caption="Broken links, one row per link" columns={WIKI_BROKEN_LINK_COLUMNS}>
			{(view) => links.map((link, i) => (
				<TableRow key={i} view={view}>
					<TableCell view={view} kind="row-header">
						<WikiMachineCellW value={link?.source_slug} />
					</TableCell>
					<TableCell view={view} textRole="meta" label="Target">
						<WikiMachineCellW value={link?.link_target} />
					</TableCell>
				</TableRow>
			))}
		</Table>
	);
}

// a slug or path cell: a non-empty string reads in machine type, anything else as the shared None
function WikiMachineCellW({ value }) {
	const { AbsentValue, MachineString } = window.UI;
	return typeof value === "string" && value ? <MachineString>{value}</MachineString> : <AbsentValue kind="none" />;
}

// The cleaner tags every action DRY-RUN → the list states it once above the table.
const DRY_RUN_TAIL_W = /\s*DRY-RUN\b[\s\S]*$/;

function isDryRunProposalW(proposal) {
	return DRY_RUN_TAIL_W.test(proposal.suggested_action || "");
}

function WikiReportsBody({ state, shared, onRetry }) {
	if (window.UI.getRegionView(state) === "loading") {
		return <WikiReportsTable reports={[]} isLoading />;
	}
	if (window.UI.getRegionView(state) === "error") {
		// the fold body is flush for the table → the failure block takes the card inset itself
		return (
			<div className="px-card-pad pb-card-pad">
				<WikiRegionFailureW
					feeders={[WIKI_FEEDERS.runTable]}
					source="runs"
					error={state.error}
					isBusy={state.busy}
					shared={shared}
					focusTargetId={WIKI_REGION_IDS.runTable}
					onRetry={onRetry}
				/>
			</div>
		);
	}
	const reports = state.data?.reports || [];
	// the fold count already says no runs in the window
	if (reports.length === 0) return null;

	const sortedDesc = sortRunsNewestFirstW(reports);

	// deadlinks/dedup = unresolved backlog snapshot (re-stamped with the same value every run, not a per-cycle delta) → show only the latest one to avoid double-counting over the period.
	const latestReport = sortedDesc[0];
	const latestDeadlinks = latestReport?.deadlinks_count ?? 0;
	const latestDedup = latestReport?.dedup_count ?? 0;

	// Per-cycle backlog trend series — run_date asc (oldest→newest, newest on the right) · unrecorded rows are 0 (supports the MiniBars dual encoding).
	const ascReports = [...sortedDesc].reverse();
	const deadSeries = ascReports.map((r) =>
		typeof r.deadlinks_count === "number" ? r.deadlinks_count : 0,
	);
	const dedupSeries = ascReports.map((r) =>
		typeof r.dedup_count === "number" ? r.dedup_count : 0,
	);

	// deadlinks/dedup = cumulative backlog snapshot → fixed info tone (a static value as a permanent warn = diluted signal).
	return (
		<div>
			{/* Per-run reports are N homogeneous cards → shown as a RECORD table (.tbl), not a sloppy card-grid (S1/S6).
          Newest first · numeric cells .num · start HH:mm · status DAEMON_STATUS_TONE · the status tone is carried by the tone glyph after the date plus the status word. */}
			<WikiReportsTable reports={sortedDesc} />
		</div>
	);
}

const WIKI_REPORT_COLUMNS = [
	{ key: "run_date", label: "Run date" },
	{ key: "started", label: "Started" },
	{ key: "deadlinks", label: "Broken links", isNumeric: true },
	{ key: "dedup", label: "Duplicates", isNumeric: true },
];
// the run date takes the slack; fixed layout → no column moves with what a run's cells hold
const WIKI_REPORT_WIDTHS_W = Object.freeze([undefined, "6rem", "8rem", "8rem"]);
const WIKI_REPORT_TABLE_CLASS_W = "table-fixed";

// Rows flow in page scroll; the Table wrapper clips, so a narrow pane never scrolls the run table sideways.
function WikiReportsTable({ reports, isLoading = false }) {
	const { Table, SkeletonRows } = window.UI;

	return (
		<Table
			caption="Wiki compile runs, newest first, one row per run"
			columns={WIKI_REPORT_COLUMNS}
			widths={WIKI_REPORT_WIDTHS_W}
			className={WIKI_REPORT_TABLE_CLASS_W}
		>
			{isLoading
				? <SkeletonRows rows={5} columns={WIKI_REPORT_COLUMNS.length} rowHeight={36} />
				: (view) => reports.map((report) => <WikiReportRow key={report.run_date} report={report} view={view} />)}
		</Table>
	);
}

// a healthy run shows its date alone (the fold count says all healthy); any other states its glyph + word after the date
function WikiReportRow({ report, view }) {
	const { AbsentValue, TableRow, TableCell, TONE_GLYPH } = window.UI;
	const tone = wikiStatusToneW(report.status);

	return (
		<TableRow view={view}>
			<TableCell view={view} kind="row-header" className="tabular-nums">
				{describeRunDayW(report.run_date)}
				{tone !== "ok" && (
					<>
						{" "}
						<span className={tone === "neutral" ? "text-dim" : `text-${tone}`} aria-hidden="true">{`${TONE_GLYPH[tone]} `}</span>
						{wikiStatusLabelW(report.status)}
					</>
				)}
			</TableCell>
			<TableCell view={view} textRole="meta" label="Started" className="tabular-nums" title={report.started_at ? window.UI.formatKstFull(report.started_at) : undefined}>
				{report.started_at ? window.UI.formatKstTime(report.started_at) : <AbsentValue kind="none" />}
			</TableCell>
			<TableCell view={view} textRole="meta" label="Broken links" isNumeric>
				{report.deadlinks_count ?? <AbsentValue kind="none" />}
			</TableCell>
			<TableCell view={view} textRole="meta" label="Duplicates" isNumeric>
				{report.dedup_count ?? <AbsentValue kind="none" />}
			</TableCell>
		</TableRow>
	);
}

// Newest-first runs → one group per streak of equal status and backlog snapshot.
function groupConstantRunsW(reports) {
	const groups = [];
	for (const report of reports) {
		const current = groups[groups.length - 1];
		if (current && isSameRunW(current.oldest, report)) {
			current.oldest = report;
			current.count += 1;
		} else {
			groups.push({ newest: report, oldest: report, count: 1 });
		}
	}
	return groups;
}

function isSameRunW(a, b) {
	return (
		a.status === b.status &&
		a.deadlinks_count === b.deadlinks_count &&
		a.dedup_count === b.dedup_count
	);
}

// Shared render for sparse trends (non-zero points < SPARSE_MIN_NONZERO) — avoids a lone bar on a wide track reading as a "broken chart".
//   sparse → one-line notice instead of TrendChart · headline figures (total · active days · peak) always above the chart.
//   Well-filled series (non-zero ≥ SPARSE_MIN_NONZERO) → panel-width TrendChart (per-bar date·value readout).
function SparseTrendW({ label, series, dates, stat }) {
	const { TrendChart, formatKstDay } = window.UI;
	const sparse = series.filter((v) => v > 0).length < SPARSE_MIN_NONZERO;
	const days = dates.map((date) => (date ? formatKstDay(date) : ""));
	const headline = [stat, describePeakW(series, days)].filter(Boolean).join(" · ");

	return (
		<window.UI.Stack gap="label">
			<window.UI.Stack gap="stack">
				<div className="fs-body text-ink">{headline}</div>
				<div className="card-sub">{label}</div>
			</window.UI.Stack>
			{sparse ? (
				<window.UI.EmptyState icon="chart-line" message="Too few active days" hint="Too few active days to draw a trend." />
			) : (
				<TrendChart
					label={label}
					kind="bars"
					points={series.map((value, i) => ({ label: days[i] ?? "", value }))}
					formatValue={formatCountW}
					yScale
					maxTicks={getEvenTickCapW(series.length)}
					h={112}
				/>
			)}
		</window.UI.Stack>
	);
}

// First-occurring maximum and the day it fell on; an empty series names nothing.
function describePeakW(series, dates) {
	if (series.length === 0) return "";

	const peakIndex = series.indexOf(Math.max(...series));
	return `peak ${formatCountW(series[peakIndex])} on ${dates[peakIndex] || "an unknown day"}`;
}

// Pure helpers (wiki-scoped — mirrors health.jsx).

async function fetchJsonW(url, signal) {
	const res = await fetch(url, {
		signal,
		headers: { Accept: "application/json" },
	});
	if (!res.ok) throw await window.UI.getFetchError(res);
	return res.json();
}

// resolves true only on a successful read → only those advance the header stamp
function runFetchW(url, request, setState) {
	const { putRegionData, putRegionFailure } = window.UI;
	return fetchJsonW(url, request.signal)
		.then((data) => {
			setState((st) => putRegionData(st, request, data));
			return true;
		})
		.catch((err) => {
			setState((st) => putRegionFailure(st, request, err));
			return false;
		});
}

// Delegates to the shared formatter (ui.jsx SoT) — local reimplementation dropped. formatInt carries the promoted wiki guard (negative/NaN → '—').
const formatCountW = window.UI.formatInt;

// JSONB payload serialisation — safe fallback on circular references / unserialisable values.
function stringifyPayloadW(payload) {
	try {
		return JSON.stringify(payload, null, 2);
	} catch (_e) {
		return "[unreadable data]";
	}
}

// wiki last_status → tone. Goes through the canonical DAEMON_STATUS_TONE (enum SoT, S4) — no local status→color map.
// fail is outside the server enum so DAEMON_STATUS_TONE lacks it → filled in as crit (same urgency as a daemon failure).
function wikiStatusToneW(status) {
	if (status === "fail") return "crit";
	return window.UI.daemonStatusTone(status);
}

// wiki last_status → display label. Mirrors DAEMON_STATUS_TONE (Healthy/Warning/Down/Usage limit) — same vocabulary across screens.
function wikiStatusLabelW(status) {
	if (status === "fail") return "Failed";
	if (!status) return "No data";
	return window.UI.daemonStatusLabel(status);
}

window.ScreenWiki = ScreenWiki;
