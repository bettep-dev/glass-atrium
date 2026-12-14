// The instrumentation view of the Learning screen — a panel group for the second reader, who reads the loop's
// measuring devices rather than the loop itself. The surfaces the operating reader uses (alarm lane · status band · proposal board · pattern
// ledger) stay in improvement.jsx; this file is a view toggled inside that screen, not a separate nav
// item. Data arrives as props from the fetch-state the screen already received — fetching the same payload twice
// would make the two views show different points in time.

const formatIntI = window.UI.formatInt;

// Screen-shared atoms that improvement.jsx exposes as window.ImprovementShared. Resolving them at render time
// avoids binding to the bundle load order — badge/symbol verdicts live in one original place only.
function SymI(props) {
	return React.createElement(window.ImprovementShared.SymI, props);
}

const confidenceBadgeMetaI = (value) =>
	window.ImprovementShared.confidenceBadgeMetaI(value);

// Slot wrappers outlive the error ↔ card swap → a Retry unmounting on recovery hands focus to its own slot
const PAYLOAD_SLOT_ID_I = Object.freeze({
	flaggedResults: "improvement-flagged-results",
	corpusGrowth: "improvement-corpus-growth",
	correctionSignals: "improvement-correction-signals",
	proposalMeasurements: "improvement-proposal-measurements",
});

// one head per card in every state → its loading, data, empty and error forms read the same title, sub, ⓘ and head link
const CARD_HEAD_I = Object.freeze({
	flaggedResults: {
		title: "Flagged results (7 days)",
		sub: "Quarantined rows excluded",
		link: { href: "#outcomes", label: "Task results" },
	},
	corpusGrowth: { title: "Corpus growth", sub: "Per-cycle audit" },
	correctionSignals: {
		title: "Detection agreement",
		sub: "Correction signals",
		info: "Agreement = both + neither (the two stages concur) ÷ all signals.",
	},
	proposalMeasurements: { title: "Proposal measurements" },
});

function getCardHeadPropsI({ title, sub, info, link }) {
	const { Link } = window.UI;
	return { title, sub, info, right: link && <Link href={link.href}>{link.label}</Link> };
}

// One banner per failed payload, in place of the group that payload owns.
// `source` = the page's region name, so a shared outage banner naming it quiets this card
function PayloadErrorCardI({ head, source, state, onRetry, failures, focusTargetId }) {
	const { Card, RegionFailure } = window.UI;
	return (
		<Card {...getCardHeadPropsI(head)}>
			<RegionFailure
				source={source}
				error={state.error}
				isBusy={state.busy}
				failures={failures}
				focusTargetId={focusTargetId}
				onRetry={onRetry}
			/>
		</Card>
	);
}

// Flagged results — live in the instrumentation view, not the operating band. This number says what the grader
// filtered, not what the loop produced, and the flagged rows themselves are owned by Task results.
function FlaggedResultsCardI({ state, reviewReasons }) {
	const { Card, LoadingPlaceholder, Stack, StatRow } = window.UI;
	const head = getCardHeadPropsI(CARD_HEAD_I.flaggedResults);

	if (state.status === "error") return null;
	if (state.status === "loading" || !state.data) {
		return (
			<Card {...head}>
				<LoadingPlaceholder label="flagged results" minHeight={60} />
			</Card>
		);
	}

	return (
		<Card {...head}>
			<Stack gap="block">
				<StatRow stats={[{ key: "flagged", label: "Flagged rows", value: formatIntI(Number(state.data.review_flag_last_7d ?? 0)) }]} />
				<FlaggedReasonBarsI segments={reviewReasons} />
			</Stack>
		</Card>
	);
}

// Ranked reason bars — the dominant reason leads; bar length relative to the largest.
function FlaggedReasonBarsI({ segments }) {
	const { Bar } = window.UI;
	const ranked = getRankedReasonsI(segments);

	if (ranked.length === 0) return null;

	return (
		// subgrid → one label column as wide as the longest label (cap 14rem), each count right after it, the bar takes the rest
		<ul
			className="grid grid-cols-[fit-content(14rem)_auto_1fr] gap-x-control gap-y-list fs-meta"
			aria-label={`Why results were flagged — ${segments.classifiedTotal} rows classified`}
		>
			{ranked.map((s) => (
				<li key={s.key} className="col-span-full grid grid-cols-subgrid items-center" title={s.title}>
					<span className="truncate">{s.label}</span>
					<span className="tnum text-right">{formatIntI(s.count)}</span>
					<Bar
						value={s.count}
						max={ranked[0].count}
						ariaLabel={`${s.label} ${formatIntI(s.count)}`}
					/>
				</li>
			))}
		</ul>
	);
}

// Stable sort → ties keep the shared REVIEW_FLAG_REASON_ORDER the segments arrive in.
function getRankedReasonsI(segments) {
	if (!segments) return [];
	return [...segments.items].sort((a, b) => b.count - a.count);
}

// Instrumentation view — the panel order preserves the screen order from before the relocation.
function ImprovementInstrumentationViewI({
	statsState,
	listState,
	correctionState,
	corpusAuditState,
	styleRef,
	proseOnlyAdd,
	tierBreakdown,
	confidenceDist,
	reviewReasons,
	onRetry,
	failures,
}) {
	const { SplitRow, SplitColumn, getRegionView } = window.UI;
	const rowLayout = {
		signal: getRowLayoutI([
			isCorpusGrowthEmptyI(corpusAuditState.data),
			isCorrectionSignalsEmptyI(correctionState.data),
		]),
		measurement: getRowLayoutI([
			isProseOnlyAddEmptyI(proseOnlyAdd),
			isTierBreakdownEmptyI(tierBreakdown),
			isConfidenceDistEmptyI(confidenceDist),
		]),
	};

	return (
		<div className="flex flex-col gap-section">
			<div id={PAYLOAD_SLOT_ID_I.flaggedResults}>
				{getRegionView(statsState) === "error" ? (
					<PayloadErrorCardI
						focusTargetId={PAYLOAD_SLOT_ID_I.flaggedResults}
						head={CARD_HEAD_I.flaggedResults}
						source="loop stats"
						failures={failures}
						state={statsState}
						onRetry={onRetry}
					/>
				) : (
					<FlaggedResultsCardI
						state={statsState}
						reviewReasons={reviewReasons}
					/>
				)}
			</div>
			<SplitRow ratio="1:1" layout={rowLayout.signal}>
				<div id={PAYLOAD_SLOT_ID_I.corpusGrowth}>
					{getRegionView(corpusAuditState) === "error" ? (
						<PayloadErrorCardI
							focusTargetId={PAYLOAD_SLOT_ID_I.corpusGrowth}
							head={CARD_HEAD_I.corpusGrowth}
							source="corpus audits"
							failures={failures}
							state={corpusAuditState}
							onRetry={onRetry}
						/>
					) : (
						<CorpusGrowthCardI state={corpusAuditState} />
					)}
				</div>
				<div id={PAYLOAD_SLOT_ID_I.correctionSignals}>
					{getRegionView(correctionState) === "error" ? (
						<PayloadErrorCardI
							focusTargetId={PAYLOAD_SLOT_ID_I.correctionSignals}
							head={CARD_HEAD_I.correctionSignals}
							source="correction signals"
							failures={failures}
							state={correctionState}
							onRetry={onRetry}
						/>
					) : (
						<CorrectionSignalsCardI state={correctionState} />
					)}
				</div>
			</SplitRow>
			<div id={PAYLOAD_SLOT_ID_I.proposalMeasurements} className="flex flex-col gap-section">
				{getRegionView(listState) === "error" ? (
					<PayloadErrorCardI
						focusTargetId={PAYLOAD_SLOT_ID_I.proposalMeasurements}
						head={CARD_HEAD_I.proposalMeasurements}
						source="suggestions"
						failures={failures}
						state={listState}
						onRetry={onRetry}
					/>
				) : (
					<>
						<StyleRefCardI state={listState} styleRef={styleRef} />
						{/* two short gauges stack → the pair fills Confidence's height instead of stretching one half-empty */}
						<SplitRow ratio="1:1" layout={rowLayout.measurement}>
							<SplitColumn>
								<ProseOnlyAddCardI state={listState} summary={proseOnlyAdd} />
								<TierBreakdownCardI state={listState} tierBreakdown={tierBreakdown} />
							</SplitColumn>
							<ConfidenceDistCardI
								state={listState}
								confidenceDist={confidenceDist}
							/>
						</SplitRow>
					</>
				)}
			</div>
		</div>
	);
}

// a row stretches only while every card in it holds data → an empty card keeps its one-line height
function getRowLayoutI(emptyFlags) {
	return emptyFlags.some(Boolean) ? "content" : "equal";
}

// spec 44084 §2.2 Empty: head + the shared empty state · flush body → its own inset meets the title's
// every gauge here reads one window → an empty one says so unless it names what writes it
const EMPTY_WINDOW_HINT_I = "None were recorded in this window.";
function EmptyCardI({ title, sub, info, message, hint = EMPTY_WINDOW_HINT_I }) {
	const { Card, EmptyState } = window.UI;
	return (
		<Card title={title} sub={sub} info={info} isFlush>
			<EmptyState message={message} hint={hint} />
		</Card>
	);
}

// ----- TierBreakdown card ------------------
//
// 3-Tier Eval Grader rollout baseline cohort split. Fixed 30d window.
// one stat row, a hairline between stats:
//   - Code-Based PASS  (metric_pass=TRUE  AND baseline IS NULL)
//   - Code-Based FAIL  (metric_pass=FALSE AND baseline IS NULL)
//   - Pre-3Tier baseline (baseline_pre_3tier=TRUE)
//   - Total cohort = sum
//
// No-data branches:
//   - all counts 0 → one empty-card line (migration not applied OR an empty 30d cohort)
//   - error state → the view renders one list-payload error banner instead of the card

const TIER_BREAKDOWN_SUB_I = "30 days · self-reported";
const TIER_BREAKDOWN_INFO_I =
	"Pass and Fail are each task's self-reported result, recorded since automatic checking began; the pass rate uses these two only. Legacy counts tasks recorded before automatic checking.";

function TierBreakdownCardI({ state, tierBreakdown }) {
	const { Card, LoadingPlaceholder, StatRow } = window.UI;
	const title = "Results by check status";
	if (state.status === "error") return null;
	if (state.status === "loading" || !tierBreakdown) {
		return (
			<Card title={title} sub={TIER_BREAKDOWN_SUB_I}>
				<LoadingPlaceholder label="check-status results" minHeight={68} />
			</Card>
		);
	}

	if (isTierBreakdownEmptyI(tierBreakdown)) {
		return <EmptyCardI title={title} sub={TIER_BREAKDOWN_SUB_I} info={TIER_BREAKDOWN_INFO_I} message="No task results" />;
	}
	const { passCnt, failCnt, baselineCnt, totalCnt } = getTierCountsI(tierBreakdown);

	// The pass-rate denominator excludes baseline (only code-based gives a meaningful ratio).
	const codeBasedTotal = passCnt + failCnt;
	const passRatePct =
		codeBasedTotal === 0 ? null : (passCnt / codeBasedTotal) * 100;

	const stats = [
		{
			key: "pass",
			label: <><SymI s="✓" className="text-ok" size={12} /> Pass</>,
			value: formatIntI(passCnt),
			context: passRatePct === null ? "nothing checked" : `pass rate ${passRatePct.toFixed(1)}%`,
		},
		{
			key: "fail",
			label: <><SymI s="✕" className="text-crit" size={12} /> Fail</>,
			value: formatIntI(failCnt),
			context: `${formatIntI(codeBasedTotal)} checked`,
		},
		{ key: "legacy", label: "Legacy", value: formatIntI(baselineCnt) },
		{ key: "total", label: "Total", value: formatIntI(totalCnt) },
	];

	return (
		<Card
			title={title}
			sub={TIER_BREAKDOWN_SUB_I}
			info={TIER_BREAKDOWN_INFO_I}
		>
			<StatRow stats={stats} />
		</Card>
	);
}

function isTierBreakdownEmptyI(tierBreakdown) {
	return tierBreakdown != null && getTierCountsI(tierBreakdown).totalCnt === 0;
}

function getTierCountsI(tierBreakdown) {
	const passCnt = Number(tierBreakdown.code_based_pass_30d ?? 0);
	const failCnt = Number(tierBreakdown.code_based_fail_30d ?? 0);
	const baselineCnt = Number(tierBreakdown.pre_3tier_baseline_count ?? 0);
	return { passCnt, failCnt, baselineCnt, totalCnt: passCnt + failCnt + baselineCnt };
}

// ----- ConfidenceDist card -------------------
//
// confidence_observed × promotion_tier distribution, 30-day window (proposal-side)
// headline stat + scale bar: overall confidence_observed (weighted mean of the measured lanes) + per-lane table (lane · proposal_count · confidence_avg)
// no buckets or no proposals in the window → empty state · error → the view renders one list-payload error banner instead of the card

function ConfidenceDistCardI({ state, confidenceDist }) {
	const { Card, BulletBar, LoadingPlaceholder, StatRow } = window.UI;
	const title = "Suggestion confidence";
	const sub = "Measured · 30 days";
	if (state.status === "error") return null;
	if (state.status === "loading" || !confidenceDist) {
		return (
			<Card title={title} sub={sub}>
				<LoadingPlaceholder label="suggestion confidence" minHeight={68} />
			</Card>
		);
	}

	// 0 proposals in the window → one empty-card line instead of hiding the card (data shows automatically once a proposal occurs)
	if (isConfidenceDistEmptyI(confidenceDist)) {
		return <EmptyCardI title={title} sub={sub} message="No suggestions" />;
	}

	const buckets = getConfidenceBucketsI(confidenceDist);
	const overallAvg = confidenceDist.overall_confidence_observed_avg;
	const totalProposals = getProposalCountI(buckets);
	// Measured denominator — the overall avg weights only lanes whose confidence_observed_avg is non-null
	// (NULL-avg lanes excluded). Measured = the sum of those lanes' proposal_count → the label shows measured/total together.
	const measuredProposals = buckets.reduce(
		(sum, b) =>
			sum +
			(b.confidence_observed_avg === null ||
			b.confidence_observed_avg === undefined
				? 0
				: Number(b.proposal_count ?? 0)),
		0,
	);

	const overallBadge = confidenceBadgeMetaI(overallAvg);
	// C5: shows the confidence_observed mean (0-1, no producer → always null) as a position on the scale (BulletBar) — the number stays.
	// zone bands = the same 0.4/0.7 cut-points as confidenceBadgeMetaI (low/medium/high).
	const hasOverall =
		overallAvg !== null &&
		overallAvg !== undefined &&
		!Number.isNaN(Number(overallAvg));
	const stats = [
		{
			key: "overall",
			label: <><SymI s={overallBadge.symbol} className={overallBadge.tone} size={12} /> Avg confidence (measured)</>,
			value: hasOverall ? formatRateI(overallAvg) : null,
			context: `Measured ${formatIntI(measuredProposals)}/${formatIntI(totalProposals)}`,
		},
	];

	return (
		<Card title={title} sub={sub} isFlush>
			<TableBodyI
				lead={<>
					<StatRow stats={stats} />
					{hasOverall && (
						<BulletBar
							value={Number(overallAvg)}
							zones={[
								{ upTo: 0.4, tone: "crit" },
								{ upTo: 0.7, tone: "warn" },
								{ upTo: 1, tone: "ok" },
							]}
							ariaLabel={`Average measured confidence ${(Number(overallAvg) * 100).toFixed(0)}%`}
						/>
					)}
				</>}
			>
				<ConfidenceLaneTableI buckets={buckets} />
			</TableBodyI>
		</Card>
	);
}

function isConfidenceDistEmptyI(confidenceDist) {
	return confidenceDist != null && getProposalCountI(getConfidenceBucketsI(confidenceDist)) === 0;
}

function getConfidenceBucketsI(confidenceDist) {
	return Array.isArray(confidenceDist.buckets) ? confidenceDist.buckets : [];
}

function getProposalCountI(buckets) {
	return buckets.reduce((sum, b) => sum + Number(b.proposal_count ?? 0), 0);
}

// flush body for a table under lead blocks — the leads take the card-pad inset, the table's edge cells already carry it
function TableBodyI({ lead, children }) {
	const { Stack } = window.UI;
	return (
		<Stack gap="block" className="pt-card-pad">
			<Stack gap="block" className="px-card-pad">{lead}</Stack>
			{children}
		</Stack>
	);
}

// raw COALESCE fallback 'unassigned' (promotion_tier NULL) → user-friendly label.
// Blocks exposing the raw string · other tiers keep their original form.
function laneLabelI(promotionTier) {
	if (promotionTier === "unassigned") return "Unassigned";
	return promotionTier;
}

// Per-lane distribution table — rows = lane (variable) / columns = 3 (lane · proposal_count · confidence_avg).
const LANE_COLUMNS_I = Object.freeze([
	{ key: "group", label: "Group" },
	{ key: "suggestions", label: "Suggestions", isNumeric: true },
	{ key: "avg", label: "Avg confidence", isNumeric: true },
]);

function ConfidenceLaneTableI({ buckets }) {
	const { AbsentValue, Table, TableRow, TableCell } = window.UI;
	return (
		<Table caption="Suggestion confidence by group" columns={LANE_COLUMNS_I}>
			{(view) => buckets.map((b) => {
				const avg = b.confidence_observed_avg;
				const isMeasured = avg !== null && avg !== undefined;
				const badge = confidenceBadgeMetaI(avg);
				return (
					<TableRow key={b.promotion_tier} view={view}>
						<TableCell view={view}>{laneLabelI(b.promotion_tier)}</TableCell>
						<TableCell view={view} textRole="meta" label="Suggestions" isNumeric>
							{formatIntI(Number(b.proposal_count ?? 0))}
						</TableCell>
						<TableCell view={view} textRole="meta" label="Avg confidence" isNumeric>
							{isMeasured ? (
								<><SymI s={badge.symbol} className={badge.tone} size={11} /> {formatRateI(avg)}</>
							) : (
								<AbsentValue kind="none" />
							)}
						</TableCell>
					</TableRow>
				);
			})}
		</Table>
	);
}

// Add-only patches stacks with Results by check status beside Suggestion confidence → a short S slot keeps that pair level
const PROSE_ONLY_ADD_CARD_SIZE_I = "S";
const ADD_ONLY_TITLE_I = "Add-only patches";

// prose-only-add per-agent rolling count. Why the card must always exist: 0 reads as
// "there were no add-only patches", while a missing card reads as "not measured" — different meanings.
const ADD_ONLY_COLUMNS_I = Object.freeze([
	{ key: "agent", label: "Agent" },
	{ key: "count", label: "Add-only", isNumeric: true },
]);

function ProseOnlyAddCardI({ state, summary }) {
	const { AgentName, Card, CARD_SLOTS, LoadingPlaceholder, QuietButton, Table, TableRow, TableCell, getSlotRows } = window.UI;
	const [isShowingAll, setShowingAll] = React.useState(false);
	if (state.status === "error") return null;
	if (state.status === "loading" || !summary) {
		// no sub → the window comes from the read · 68 = the check-status card below it in the column
		return (
			<Card size={PROSE_ONLY_ADD_CARD_SIZE_I} title={ADD_ONLY_TITLE_I}>
				<LoadingPlaceholder label="add-only patches" minHeight={68} />
			</Card>
		);
	}
	const sub = `${formatIntI(Number(summary.window_days ?? 0))} days`;
	const info = summary.truncation_caveat || null;
	if (isProseOnlyAddEmptyI(summary)) {
		return <EmptyCardI title={ADD_ONLY_TITLE_I} sub={sub} info={info} message="No add-only patches" />;
	}
	// server orders by agent name → rank by count before the slot cut, so the collapsed rows are the top ones
	const agents = (Array.isArray(summary.agents) ? [...summary.agents] : []).sort(
		(a, b) =>
			Number(b.count ?? 0) - Number(a.count ?? 0) ||
			String(a.agent).localeCompare(String(b.agent)),
	);
	const total = Number(summary.total ?? 0);
	// S slot → the stacked column stays bounded whatever the roster length
	const { rows: slotRows, hiddenCount } = getSlotRows(agents, PROSE_ONLY_ADD_CARD_SIZE_I);
	const rows = isShowingAll ? agents : slotRows;
	const foot = (hiddenCount > 0 || isShowingAll) ? (
		<QuietButton className="ml-auto shrink-0" aria-expanded={isShowingAll} onClick={() => setShowingAll((v) => !v)}>
			{isShowingAll ? `Show top ${CARD_SLOTS[PROSE_ONLY_ADD_CARD_SIZE_I].rowCount}` : `Show all ${agents.length}`}
		</QuietButton>
	) : null;
	return (
		<Card
			size={PROSE_ONLY_ADD_CARD_SIZE_I}
			title={ADD_ONLY_TITLE_I}
			sub={sub}
			info={info}
			foot={foot}
			isFlush
		>
			<Table
				caption="Add-only patches by agent"
				columns={ADD_ONLY_COLUMNS_I}
				foot={(view) => (
					<TableRow view={view}>
						<TableCell view={view} kind="row-header">Total</TableCell>
						<TableCell view={view} textRole="meta" label="Add-only" isNumeric>{formatIntI(total)}</TableCell>
					</TableRow>
				)}
			>
				{(view) => rows.map((r) => (
					<TableRow key={r.agent} view={view}>
						<TableCell view={view}><AgentName name={r.agent} /></TableCell>
						<TableCell view={view} textRole="meta" label="Add-only" isNumeric>
							{formatIntI(Number(r.count ?? 0))}
						</TableCell>
					</TableRow>
				))}
			</Table>
		</Card>
	);
}

function isProseOnlyAddEmptyI(summary) {
	return summary != null && !(Array.isArray(summary.agents) && summary.agents.length > 0);
}

// OPTIONAL stage — every row may be NULL:
//   - overall emission rate NULL → one empty-card line → blocks a NaN%/0/0 render
//   - per-agent rate null → shows None (denominator = 0)
//
// graduation gate: overall_emission_rate ≥ 0.50 AND
//   overall_uncorroborated_rate < 0.10 — the uncorroborated share of the rows the
//   cross-check ADJUDICATED. Route-side denominator excludes the unverifiable rows,
//   so this gate cannot be passed by widening the blind spot; the unverifiable count
//   is rendered beside it as the coverage reading.
// dual-encoded indicator.

// ----- StyleRef telemetry card ----------------
//
// Surfaces Project Convention Probe telemetry:
//   - per-agent emission rate (compliance with the sibling Read obligation, 7d rolling)
//   - per-agent verified rate (Gaming-the-Judge cross-verify pass rate)
//   - overall rollup → indicator that the MANDATORY graduation condition is met
//
// The headline is the mechanism's name, not "Loop parked". The cap is one of five suppression paths and
// the rarest by measurement (ratios in the routes/improvement.ts header). Writing that one as "the loop stopped"
// leaves the banner already in a warning state while the other four suppress silently, so nobody looks again at the whole.

const STYLE_REF_INFO_I =
	"Uncorroborated share = uncorroborated ÷ (corroborated + uncorroborated) — adjudicated rows only, unverifiable excluded (graduation gate under 10%).";

function StyleRefCardI({ state, styleRef }) {
	const { Card, BulletBar, LoadingPlaceholder, StatRow } = window.UI;
	const title = "Style-check rate";
	const sub = "7 days · checked before coding";
	if (state.status === "error") return null;
	if (state.status === "loading" || !styleRef) {
		return (
			<Card title={title} sub={sub}>
				<LoadingPlaceholder label="style-check rates" minHeight={68} />
			</Card>
		);
	}

	const overallEmission = styleRef.overall_emission_rate;
	const overallUncorroborated = styleRef.overall_uncorroborated_rate;
	const agentRows = Array.isArray(styleRef.agents) ? styleRef.agents : [];

	// C3: rate against the graduation threshold as a BulletBar (position on the scale + target marker) — the % text stays.
	//   - emission: target=0.5 (graduation gate ≥50%) · the ≥0.5 range is the ok band.
	//   - uncorroborated: target=0.1 (graduation gate < 10%) · <0.1 is the ok band, above it warn.
	//     Not flipped to verified — a flipped value hides the adjudicated denominator and makes unverifiable read along with it.
	const hasEmission =
		overallEmission !== null &&
		overallEmission !== undefined &&
		!Number.isNaN(Number(overallEmission));
	// no rate = no task result in the window (the gate's own No outcomes case) · a known 0 keeps the data form
	if (!hasEmission) {
		return <EmptyCardI title={title} sub={sub} info={STYLE_REF_INFO_I} message="No task results" />;
	}
	const gradeBadge = styleRefGradeBadgeI(overallEmission, overallUncorroborated);
	const hasUncorroborated =
		overallUncorroborated !== null &&
		overallUncorroborated !== undefined &&
		!Number.isNaN(Number(overallUncorroborated));
	const emissionBar = (
		<BulletBar
			value={Number(overallEmission)}
			target={0.5}
			zones={[
				{ upTo: 0.5, tone: "crit" },
				{ upTo: 1, tone: "ok" },
			]}
			ariaLabel={`Reported rate ${(Number(overallEmission) * 100).toFixed(0)}% (graduation target 50%)`}
		/>
	);
	const uncorroboratedBar = hasUncorroborated ? (
		<BulletBar
			value={Number(overallUncorroborated)}
			target={0.1}
			zones={[
				{ upTo: 0.1, tone: "ok" },
				{ upTo: 1, tone: "warn" },
			]}
			ariaLabel={`Uncorroborated share ${(Number(overallUncorroborated) * 100).toFixed(0)}% of adjudicated rows (graduation target under 10%)`}
		/>
	) : null;

	const stats = [
		{
			key: "gate",
			label: "Graduation gate",
			value: <><SymI s={gradeBadge.symbol} className={gradeBadge.tone} size={12} /> {gradeBadge.label}</>,
			context: gradeBadge.hint,
		},
		{ key: "reported", label: "Reported rate (overall)", value: formatRateI(overallEmission), context: emissionBar },
		{
			key: "uncorroborated",
			label: "Uncorroborated share",
			value: hasUncorroborated ? formatRateI(overallUncorroborated) : null,
			context: <>{uncorroboratedBar}<div>of adjudicated rows only</div></>,
		},
	];

	return (
		<Card
			title={title}
			sub={sub}
			info={STYLE_REF_INFO_I}
			isFlush
		>
			<TableBodyI
				lead={<>
					<StatRow stats={stats} />
					<StyleRefSplitI
						corroborated={styleRef.overall_corroborated_count}
						uncorroborated={styleRef.overall_uncorroborated_count}
						unverifiable={styleRef.overall_unverifiable_count}
						greenfield={styleRef.overall_greenfield_count}
					/>
				</>}
			>
				<StyleRefAgentTableI rows={agentRows} />
			</TableBodyI>
		</Card>
	);
}

const STYLE_REF_COLUMNS_I = Object.freeze([
	{ key: "agent", label: "Agent" },
	{ key: "reported", label: "Reported", isNumeric: true },
	{ key: "rate", label: "Rate", isNumeric: true },
	{ key: "corroborated", label: "Corroborated", isNumeric: true },
	{ key: "uncorroborated", label: "Uncorroborated", isNumeric: true },
	{ key: "unverifiable", label: "Unverifiable", isNumeric: true },
]);
// fixed numeric columns → a column holds still whatever its cells read · 140 = "Uncorroborated" on one line after 12 + 12 interior padding
const STYLE_REF_COL_WIDTHS_I = ["auto", ...Array(STYLE_REF_COLUMNS_I.length - 1).fill("calc(4 * var(--space-8) + var(--space-3))")];

function StyleRefAgentTableI({ rows }) {
	// rows = agent (variable) / columns = 6 (agent · reported · rate · corroborated · uncorroborated · unverifiable)
	// No per-agent rate column — folding the three buckets into one ratio loses whether a row was adjudicated.
	const { AbsentValue, AgentName, Table, TableRow, TableCell } = window.UI;
	return (
		<Table caption="Style-check rate by agent" columns={STYLE_REF_COLUMNS_I} widths={STYLE_REF_COL_WIDTHS_I} className="table-fixed">
			{(view) => rows.map((r) => {
				const emCount = Number(r.emission_count ?? 0);
				const emTotal = Number(r.emission_total ?? 0);
				const corroborated = Number(r.corroborated_count ?? 0);
				const uncorroborated = Number(r.uncorroborated_count ?? 0);
				const unverifiable = Number(r.unverifiable_count ?? 0);
				const eligible = Number(r.eligible_count ?? 0);
				const hasRate = r.emission_rate !== null && r.emission_rate !== undefined;
				return (
					<TableRow key={r.agent} view={view}>
						<TableCell view={view}><AgentName name={r.agent} /></TableCell>
						<TableCell view={view} textRole="meta" label="Reported" isNumeric>
							{formatIntI(emCount)} / {formatIntI(emTotal)}
						</TableCell>
						<TableCell view={view} textRole="meta" label="Rate" isNumeric>
							{hasRate ? formatRateI(r.emission_rate) : <AbsentValue kind="none" />}
						</TableCell>
						<TableCell view={view} textRole="meta" label="Corroborated" isNumeric>
							{formatIntI(corroborated)} / {formatIntI(eligible)}
						</TableCell>
						<TableCell view={view} textRole="meta" label="Uncorroborated" isNumeric>
							{formatIntI(uncorroborated)}
						</TableCell>
						<TableCell view={view} textRole="meta" label="Unverifiable" isNumeric>
							{formatIntI(unverifiable)}
						</TableCell>
					</TableRow>
				);
			})}
		</Table>
	);
}

// corroborated / uncorroborated / unverifiable counts + greenfield
// never folded into one rate → judged rows and never-seen rows would mix in one number; the rate shows once, on the headline stat
function StyleRefSplitI({ corroborated, uncorroborated, unverifiable, greenfield }) {
	const { Cluster } = window.UI;
	const cells = [
		["Corroborated", corroborated, "✓", "text-ok"],
		["Uncorroborated", uncorroborated, "⚠", "text-warn"],
		["Unverifiable", unverifiable, "○", "text-faint"],
		["Greenfield", greenfield, "ℹ", "text-info"],
	];
	return (
		<Cluster gap="control-group" className="items-baseline fs-meta">
			{cells.map(([label, count, symbol, tone]) => (
				<span key={label}>
					<SymI s={symbol} className={tone} size={11} />{" "}
					<span className="text-dim">{label}</span>{" "}
					<span className="text-ink tnum">{formatIntI(Number(count ?? 0))}</span>
				</span>
			))}
		</Cluster>
	);
}

// graduation-gate verdict, null-safe — symbol = the shared severity glyph of its tone
// PASS: emission ≥ 0.50 AND uncorroborated < 0.10 → ✓ + text-ok
// WARN: emission ≥ 0.50 AND uncorroborated ≥ 0.10 → ⚠ + text-warn
// BLOCK: emission < 0.50                          → ✕ + text-crit
// PEND: no reading                                → ℹ + text-info
function styleRefGradeBadgeI(emissionRate, uncorroboratedRate) {
	if (emissionRate === null && uncorroboratedRate === null) {
		return {
			symbol: "ℹ",
			tone: "text-info",
			label: "Pending",
			hint: "Collecting data (7 d window)",
		};
	}
	if (emissionRate === null) {
		return {
			symbol: "ℹ",
			tone: "text-info",
			label: "Pending",
			hint: "No outcomes in 7 d",
		};
	}
	if (emissionRate < 0.5) {
		return {
			symbol: "✕",
			tone: "text-crit",
			label: "Block",
			hint: `emission ${formatRateI(emissionRate)} < 50%`,
		};
	}
	// emission ≥ 50% — evaluate the uncorroborated share.
	if (uncorroboratedRate === null) {
		// adjudicated = 0 · every emission is STYLE_REF_GREENFIELD (cross-layer SoT — routes/improvement.ts)
		// or all unverifiable → no basis for a verdict · graduation withheld.
		return {
			symbol: "ℹ",
			tone: "text-info",
			label: "Pending",
			hint: "Adjudicated: 0 (greenfield or unverifiable)",
		};
	}
	if (uncorroboratedRate < 0.1) {
		return {
			symbol: "✓",
			tone: "text-ok",
			label: "Pass",
			hint: `emission ${formatRateI(emissionRate)} · uncorroborated ${formatRateI(uncorroboratedRate)}`,
		};
	}
	return {
		symbol: "⚠",
		tone: "text-warn",
		label: "Warn",
		hint: `uncorroborated ${formatRateI(uncorroboratedRate)} ≥ 10%`,
	};
}

// a known rate only — callers branch on null first (spec 44084 §2.2), so a 0 is a measured zero
function formatRateI(rate) {
	return `${(Number(rate) * 100).toFixed(1)}%`;
}

// correction_signals AGGREGATE card — stage1 (regex) vs stage2 (agent-emit) detection agreement rate
// + revision_count delta. An orphan table (not deployed / empty data) is shown as an honest empty state —
// no fake 0. error (503 / table missing) → the view renders a retryable error banner instead of the card.
function CorrectionSignalsCardI({ state }) {
	const { Card, Cluster, formatKstDay, LoadingPlaceholder, Stack, StatRow } = window.UI;
	const head = CARD_HEAD_I.correctionSignals;

	if (state.status === "error") return null;
	if (state.status === "loading" || !state.data) {
		return (
			<Card {...getCardHeadPropsI(head)}>
				<LoadingPlaceholder label="correction signals" minHeight={60} />
			</Card>
		);
	}

	const d = state.data;
	// Empty table → one honest empty-card line (with the condition that fills it). No fake 0%.
	if (isCorrectionSignalsEmptyI(d)) {
		return <EmptyCardI {...head} message="No correction signals yet" hint="Each detection logs one." />;
	}

	const agr = d.agreement;
	const total = agr.total || 0;
	// The share where stage1 and stage2 concur (both OR neither) — detector agreement.
	const agreePct = total > 0 ? ((agr.agreement_count / total) * 100).toFixed(1) : "0.0";
	const latest = d.latest_event_ts ? formatKstDay(d.latest_event_ts) : null;

	return (
		<Card {...getCardHeadPropsI(head)}>
			<Stack gap="label">
				<StatRow
					stats={[{
						key: "agreement",
						label: "Stage1/stage2 agreement",
						value: `${agreePct}%`,
						context: `${formatIntI(total)} signals${latest ? ` · latest ${latest}` : ""}`,
					}]}
				/>
				{/* 4-way disjoint breakdown — both / stage1-only / stage2-only / neither. */}
				<Cluster gap="control-group" className="fs-meta text-faint tnum">
					<span>
						<SymI s="✓" className="text-ok" size={11} /> <span className="text-dim">both</span>{" "}
						{formatIntI(agr.both_matched)}
					</span>
					<span>
						<SymI s="⚠" className="text-warn" size={11} /> <span className="text-dim">stage1 only</span>{" "}
						{formatIntI(agr.stage1_only)}
					</span>
					<span>
						<SymI s="⚠" className="text-warn" size={11} /> <span className="text-dim">stage2 only</span>{" "}
						{formatIntI(agr.stage2_only)}
					</span>
					<span>
						<span className="text-faint">neither</span>{" "}
						{formatIntI(agr.neither_matched)}
					</span>
				</Cluster>
				<div className="fs-meta text-faint tnum">
					revision delta Σ {formatIntI(d.revision_delta_sum)} · peak{" "}
					{formatIntI(d.revision_delta_max)}
				</div>
			</Stack>
		</Card>
	);
}

function isCorrectionSignalsEmptyI(data) {
	return data != null && !data.total_signals;
}

// Corpus growth card — core.autoagent_corpus_audits series (one row per cycle_date).
// null is "unreadable" and 0 is "a measured 0" — different readings → null is never folded into 0.
function CorpusGrowthCardI({ state }) {
	const { Card, Cluster, formatKstDay, Sparkline, LoadingPlaceholder, Stack, StatRow } = window.UI;
	const head = CARD_HEAD_I.corpusGrowth;

	if (state.status === "error") return null;
	if (state.status === "loading" || !state.data) {
		return (
			<Card {...getCardHeadPropsI(head)}>
				<LoadingPlaceholder label="corpus audits" minHeight={60} />
			</Card>
		);
	}

	if (isCorpusGrowthEmptyI(state.data)) {
		return <EmptyCardI {...head} message="No corpus readings yet" hint="Each daemon cycle writes one." />;
	}
	const rows = state.data.audits;
	const latest = rows[0];

	// The response is cycle_date DESC → the spark is flipped into time order.
	const wordSeries = rows.map((r) => Number(r.word_count ?? 0)).reverse();
	const delta = latest.trend_delta;
	const hasDelta = typeof delta === "number";
	// ▲/▼/= glyph carries the direction and the tone · the words stay dim
	const deltaSymbol = !hasDelta ? "·" : delta > 0 ? "▲" : delta < 0 ? "▼" : "=";
	const deltaTone =
		!hasDelta || delta === 0
			? "text-faint"
			: delta > 0
				? "text-warn"
				: "text-ok";
	const deltaLabel = hasDelta
		? `${delta > 0 ? "+" : ""}${formatIntI(delta)} words vs previous`
		: "no baseline yet";
	const threshold = latest.seeded_threshold;
	const auditCount = Number(state.data.total_audits ?? 0);
	const stats = [
		{
			key: "words",
			label: "Corpus size",
			value: formatIntI(Number(latest.word_count ?? 0)),
			unit: threshold == null ? "words" : `of ${formatIntI(Number(threshold))} words`,
			context: <><SymI s={deltaSymbol} className={deltaTone} /> {deltaLabel}</>,
		},
	];

	return (
		<Card {...getCardHeadPropsI(head)}>
			<Stack gap="label">
				<Cluster gap="control-group" className="items-end justify-between">
					<StatRow stats={stats} />
					{/* The spark duplicates the text figures → hidden from screen readers. */}
					{wordSeries.length > 1 && (
						<span aria-hidden="true">
							<Sparkline
								data={wordSeries}
								w={90}
								h={26}
								color="rgb(var(--dim))"
							/>
						</span>
					)}
				</Cluster>
				<CorpusFactsI latest={latest} />
				{/* cycle_date is already a display-zone day key in the YYYY-MM-DD form formatKstDate prints → no zone shift */}
				<div className="fs-meta text-faint tnum">
					{formatIntI(auditCount)} {auditCount === 1 ? "audit" : "audits"} · latest {formatKstDay(latest.cycle_date)}
				</div>
			</Stack>
		</Card>
	);
}

// one fact list, one meaning per line: size, then gate
function CorpusFactsI({ latest }) {
	return (
		// three term-value pairs per line → two lines, the paired card's row keeps its 75% fill floor
		<dl className="grid grid-cols-[repeat(3,auto_minmax(max-content,1fr))] gap-x-label gap-y-list fs-meta tnum">
			{getCorpusFactLinesI(latest).map((line) => line.map(([term, value], index) => (
				<React.Fragment key={term}>
					{/* col-start-1 → each line opens on the first column, so a missing Alert never pulls the gate line up */}
					<dt className={index === 0 ? "col-start-1 text-dim" : "text-dim"}>{term}</dt>
					<dd className="text-ink">{value}</dd>
				</React.Fragment>
			)))}
		</dl>
	);
}

// [size facts + a raised alert, gate facts]
function getCorpusFactLinesI(latest) {
	const verdict = getCorpusGrowthVerdictI(latest);
	const trip = Number(latest.gate_trip_count ?? 0);
	const facts = {
		size: [
			["Files", formatIntI(Number(latest.file_count ?? 0))],
			["Tokens", `~${formatIntI(Number(latest.token_estimate ?? 0))}`],
		],
		gate: [
			// the pass count already reads as Compliance (pass ÷ total)
			["Gate checks", `${formatIntI(trip)} ${trip === 1 ? "trip" : "trips"} in ${formatIntI(Number(latest.gate_total_count ?? 0))}`],
			["Compliance", getCorpusRateI(latest.compliance_rate)],
			["Override", getCorpusRateI(latest.override_rate)],
		],
	};
	if (verdict.tone === "text-warn") {
		// the Alert term already says alert → the value names the kinds only
		facts.size.push(["Alert", <><SymI s={verdict.symbol} className={verdict.tone} size={11} /> {verdict.kinds}</>]);
	}
	return [facts.size, facts.gate];
}

function isCorpusGrowthEmptyI(data) {
	return data != null && !(Array.isArray(data.audits) && data.audits.length > 0);
}

// null = insufficient data, never a measured zero → None, not 0.0%
function getCorpusRateI(rate) {
	const { AbsentValue } = window.UI;
	return rate == null ? <AbsentValue kind="none" /> : formatRateI(rate);
}

// Same shape as styleRefGradeBadgeI → the Operator view renders every gauge chip alike.
function getCorpusGrowthVerdictI(latest) {
	if (!latest) {
		return {
			symbol: "ℹ",
			tone: "text-info",
			label: "pending",
			hint: "No corpus reading yet",
		};
	}
	const hint = `threshold ${formatIntI(Number(latest.seeded_threshold ?? 0))} words`;
	const alerts = [
		latest.trend_alert ? "trend" : null,
		latest.absolute_alert ? "absolute" : null,
	].filter(Boolean);
	if (alerts.length > 0) {
		const kinds = alerts.join(" + ");
		return {
			symbol: "⚠",
			tone: "text-warn",
			label: `${kinds} alert`,
			kinds,
			hint,
		};
	}
	return {
		symbol: "✓",
		tone: "text-ok",
		label: "within threshold",
		hint,
	};
}

window.ImprovementInstrumentationView = ImprovementInstrumentationViewI;
// Per-gauge verdicts, read by improvement.jsx at render time instead of copying the rules.
window.ImprovementInstrumentationVerdicts = Object.freeze({
	styleRefGradeBadgeI,
	getCorpusGrowthVerdictI,
});
