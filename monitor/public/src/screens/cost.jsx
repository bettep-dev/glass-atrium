// Screen 02 — Cost / Token (live data via /api/dashboard/* + /api/cost/*).
// Decision tier: Spend stat card (its alarm rows first) → cost trend → model ledger → session list.
// Instrumentation tier: three closed disclosures — token volume, turn statistics, log integrity.
// A single global period toggle drives the days parameter of every fetch (one AbortController per wave).
// Hooks C-suffix aliased — prevents window-scope collisions.
const {
  useState: useStateC,
  useEffect: useEffectC,
  useRef: useRefC,
  useCallback: useCallbackC,
  useMemo: useMemoC,
} = React;

// Number formatting — consumes the shared ui.jsx SoT (ui.js loads before cost.js → window.UI available).
// Keeps the C-suffix local aliases — preserves the identifiers at many call sites such as chart tickFormatter.
const formatUsdC = window.UI.formatUsdCompact;
const formatTokenCompactC = window.UI.formatTokenCompact;
const formatIntC = window.UI.formatInt;

// Must stay in sync with the server allowlist (routes/cost.ts + dashboard.ts).
const COST_PERIODS = [
  { value: 7,  label: '7d'  },
  { value: 30, label: '30d' },
  { value: 90, label: '90d' },
];

// View state in the address (design.md §12.13): #cost?days=7
const VIEW_STATE_C = {
  screen: 'cost',
  keys: { days: { kind: 'choice', values: COST_PERIODS.map((p) => p.value), fallback: 30 } },
};

// Token categories (legend order; the chart stacks by window total) — a single --cat-1~4 token set.
// Aligned 1:1 with ModelCostCard's cost_cache_creation→--cat-1 … cost_output→--cat-4 mapping
// → consistent legend colours across ledger category rows · Token volume stack · model sub-bars.
const TOKEN_CATEGORIES = [
  { key: 'cache_creation_tokens', label: 'Cache write', colorVar: '--cat-1' },
  { key: 'cache_read_tokens',     label: 'Cache read', colorVar: '--cat-2' },
  { key: 'input_tokens',          label: 'Input',      colorVar: '--cat-3' },
  { key: 'output_tokens',         label: 'Output',      colorVar: '--cat-4' },
];

// Session cost distribution histogram bins. Last bin = open-ended outlier ($100+, --warn).
const SESSION_COST_BINS = [
  { label: '$0–0.01',   min: 0,    max: 0.01,        isOutlier: false },
  { label: '$0.01–0.05',min: 0.01, max: 0.05,        isOutlier: false },
  { label: '$0.05–0.1', min: 0.05, max: 0.1,         isOutlier: false },
  { label: '$0.1–0.5',  min: 0.1,  max: 0.5,         isOutlier: false },
  { label: '$0.5–1',    min: 0.5,  max: 1,           isOutlier: false },
  { label: '$1–5',      min: 1,    max: 5,           isOutlier: false },
  { label: '$5–10',     min: 5,    max: 10,          isOutlier: false },
  { label: '$10–50',    min: 10,   max: 50,          isOutlier: false },
  { label: '$50–100',   min: 50,   max: 100,         isOutlier: true  },
  { label: '$100+',     min: 100,  max: Infinity,    isOutlier: true  },
];

// parse_error_ratio threshold — bars on days above it get --crit emphasis.
const PARSE_ERROR_CRIT_THRESHOLD = 0.05;

// 7d window = absorbs a week's usage pattern · ±2σ = 95% CI of a normal distribution → outside the band = anomaly (RED method).
const ROLLING_WINDOW = 7;
const ANOMALY_SIGMA = 2;

function ScreenCost() {
  const {
    PageHeader, TypeScaleStyle, FreshnessStamp, RefreshButton, PageErrorBanner, INITIAL_REGION_STATE, getRegionSummary,
    SplitRow, Disclosure,
  } = window.UI;

  const [days, setDays] = useStateC(() => window.UI.getViewState(VIEW_STATE_C).days);
  useEffectC(() => { window.UI.setViewState(VIEW_STATE_C, { days }); }, [days]);
  useEffectC(() => window.UI.watchViewState(VIEW_STATE_C, (view) => setDays(view.days)), []);
  const [refreshTick, setRefreshTick] = useStateC(0);
  // "As of" = client receive time of the LATEST successful fetch → one stamp per screen, kept across waves.
  const [asOfAt, setAsOfAt] = useStateC(null);

  // Separate fetch state per panel — so one failed fetch does not blank the whole screen.
  const [kpiState,      setKpiState]      = useStateC(INITIAL_REGION_STATE); // KPI band (fixed window — independent of days)
  const [tokenState,    setTokenState]    = useStateC(INITIAL_REGION_STATE);
  const [modelState,    setModelState]    = useStateC(INITIAL_REGION_STATE);
  const [cacheState,    setCacheState]    = useStateC(INITIAL_REGION_STATE);
  const [sessionState,  setSessionState]  = useStateC(INITIAL_REGION_STATE);
  const [errorState,    setErrorState]    = useStateC(INITIAL_REGION_STATE);
  const [turnState,     setTurnState]     = useStateC(INITIAL_REGION_STATE); // Turn statistics (stop_reason distribution + turns aggregate)

  // A single AbortController per wave — cancels in-flight requests on period change / refresh.
  const abortRef = useRefC(null);

  const triggerRefresh = useCallbackC(() => setRefreshTick((t) => t + 1), []);

  // One derivation, two readers — the Today stat's tone glyph and the Spend card's alarm rows.
  const hotVerdict = computeHotVerdict(kpiState.status === 'ready' ? (kpiState.data || {}) : {});
  const alarmRows = computeAlarmRows({
    hot: hotVerdict,
    outsideDay: getLatestOutsideBandC(tokenState),
    parseError: getParseErrorDayCounts(errorState),
    heldReads: { kpi: isRegionHeldC(kpiState), trend: isRegionHeldC(tokenState), parseError: isRegionHeldC(errorState) },
  });

  useEffectC(() => {
    const ctrl = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ctrl;

    const markReceived = () => setAsOfAt(new Date().toISOString());

    // day window = server buildDayWindow (last N bucket-tz days, today included) → FE sends only days (+ prior_window); /api/cost/kpi has fixed windows, so no days
    runFetchC('/api/cost/kpi',                               ctrl, setKpiState, markReceived);
    runFetchC(`/api/dashboard/cost-timeseries?days=${days}&prior_window=1`, ctrl, setTokenState, markReceived);
    runFetchC(`/api/cost/by-model?days=${days}`,             ctrl, setModelState, markReceived);
    runFetchC(`/api/cost/cache-hit?days=${days}`,            ctrl, setCacheState, markReceived);
    runFetchC(`/api/cost/session-distribution?days=${days}`, ctrl, setSessionState, markReceived);
    runFetchC(`/api/cost/parse-errors?days=${days}`,         ctrl, setErrorState, markReceived);
    runFetchC(`/api/cost/turn-stats?days=${days}`,           ctrl, setTurnState, markReceived);

    return () => ctrl.abort();
  }, [days, refreshTick]);

  // Disable the period toggle while panels load — blocks an abort storm from rapid clicks.
  // Every payload counts: a gate reading a subset lets the toggle fire while a panel is still in flight.
  const panelStates = [kpiState, tokenState, modelState, cacheState, sessionState, errorState, turnState];
  const freshnessInput = getFreshnessInputC(asOfAt, panelStates);
  const isBusy = getRegionSummary(panelStates).isBusy;

  const sourceFailures = getCostSourceFailuresC({ kpiState, tokenState, modelState, cacheState, sessionState, errorState, turnState });
  // busy only while a failed region is being re-read — another panel's first load is not this Retry
  const isRetrying = panelStates.some((state) => state.error != null && state.busy);

  return (
    <div className="cost-screen flex flex-col">
      {/* Mounts the shared type scale (--fs tokens + fs classes) — single-screen SPA model: makes tokens and classes available while cost is active (consumes the ui.jsx definitions; blocks the classes regressing to no-ops when undefined). */}
      <TypeScaleStyle/>
      <div className="flex-shrink-0">
        <PageHeader
          title="Cost & usage"
          freshness={<FreshnessStamp {...freshnessInput}/>}
          range={
            <div className="seg" role="group" aria-label="Time range">
              {COST_PERIODS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  className={days === p.value ? 'active' : ''}
                  disabled={isBusy && days !== p.value}
                  onClick={() => setDays(p.value)}
                  aria-pressed={days === p.value}
                  aria-label={`Last ${p.label}`}>
                  {p.label}
                </button>
              ))}
            </div>
          }
          refresh={<RefreshButton isBusy={isBusy} hasRead={asOfAt !== null} onRefresh={triggerRefresh} label="Refresh cost data"/>}
        />
      </div>

      {/* Decision tier — the facts a spend decision is made on, in priority order; the spend state reads on tile 1 and the Spend card's alarm rows */}
      <div className="flex flex-col gap-section">
        {sourceFailures.banner && (
          <PageErrorBanner sources={sourceFailures.banner.sources} error={sourceFailures.banner.error} onRetry={triggerRefresh}
            isBusy={isRetrying} focusTargetId={COST_REGION_IDS.kpis}/>
        )}

        <RefreshingRegionC id={COST_REGION_IDS.kpis} states={[kpiState, tokenState, modelState]}>
          <SpendCardC
            kpiState={kpiState}
            hot={hotVerdict}
            alarmRows={alarmRows}
            trendState={tokenState}
            modelState={modelState}
            days={days}
            onRetry={triggerRefresh}
            failures={sourceFailures}
          />
        </RefreshingRegionC>

        <RefreshingRegionC id={COST_REGION_IDS.trend} states={[tokenState]}>
          <CostTrendCard state={tokenState} days={days} onRetry={triggerRefresh} failures={sourceFailures}/>
        </RefreshingRegionC>

        <SplitRow ratio="1:1" layout="equal">
          <RefreshingRegionC id={COST_REGION_IDS.models} states={[modelState]}>
            <ModelCostCard state={modelState} days={days} onRetry={triggerRefresh} failures={sourceFailures}/>
          </RefreshingRegionC>
          <RefreshingRegionC id={COST_REGION_IDS.sessions} states={[sessionState]}>
            <SessionDistributionCard state={sessionState} days={days} onRetry={triggerRefresh} failures={sourceFailures}/>
          </RefreshingRegionC>
        </SplitRow>
      </div>

      {/* Instrumentation tier — status summaries, open by default and foldable. */}
      <InstrumentationTierC>
        <Disclosure kind="status" level={3} title="Token volume" sub="By category, with cache hit rate"
          className="cost-inst">
          <RefreshingRegionC id={COST_REGION_IDS.tokens} states={[tokenState]}>
            <TokenStackedBody state={tokenState} days={days} onRetry={triggerRefresh}
              failures={sourceFailures}/>
          </RefreshingRegionC>
          <RefreshingRegionC id={COST_REGION_IDS.cache} states={[cacheState]} className="mt-block">
            <CacheHitBody state={cacheState} days={days} onRetry={triggerRefresh} failures={sourceFailures}/>
          </RefreshingRegionC>
        </Disclosure>

        {/* both cards fit the 920px lg column at 2:1 → split from lg (a 1:1 half overlaps the stop-reason table); the decision pair's session table does not, so it keeps xl */}
        <SplitRow ratio="2:1" layout="equal" className="lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Disclosure kind="status" level={3} title="Turn statistics" sub="Stop reasons and turn counts"
            isFlush={window.UI.hasRegionRows(turnState, turnState.data?.stop_reasons ?? [])} className="cost-inst">
            <RefreshingRegionC id={COST_REGION_IDS.turns} states={[turnState]}>
              <TurnStatsBody state={turnState} days={days} onRetry={triggerRefresh} failures={sourceFailures}/>
            </RefreshingRegionC>
          </Disclosure>
          <Disclosure kind="status" level={3} title="Log integrity" sub="Unreadable / day"
            className="cost-inst">
            <RefreshingRegionC id={COST_REGION_IDS.log} states={[errorState]}>
              <ParseErrorBody state={errorState} days={days} onRetry={triggerRefresh} failures={sourceFailures}/>
            </RefreshingRegionC>
          </Disclosure>
        </SplitRow>
      </InstrumentationTierC>
    </div>
  );
}

// the stamp derives loading / refreshing / partial from the region states themselves
function getFreshnessInputC(asOfAt, panelStates) {
  return { at: asOfAt, regions: panelStates };
}

// Render order, one entry per region → the trend payload drawn twice counts once and speaks from its first region.
function getCostSourceFailuresC({ kpiState, tokenState, modelState, cacheState, sessionState, errorState, turnState }) {
  return window.UI.getSourceFailures([
    { source: 'cost KPIs', error: kpiState.error },
    { source: 'cost trend', error: tokenState.error },
    { source: 'cost by model', error: modelState.error },
    { source: 'session costs', error: sessionState.error },
    { source: 'cost trend', region: 'token trend', error: tokenState.error },
    { source: 'cache hit rate', error: cacheState.error },
    { source: 'turn statistics', error: turnState.error },
    { source: 'unreadable log entries', error: errorState.error },
  ]);
}

// region wrapper ids → a recovered Retry hands focus to its own region, never to BODY
const COST_REGION_IDS = {
  kpis: 'cost-region-kpis', trend: 'cost-region-trend', models: 'cost-region-models', sessions: 'cost-region-sessions',
  tokens: 'cost-region-tokens', cache: 'cost-region-cache', turns: 'cost-region-turns', log: 'cost-region-log',
};

/** Held payloads stay rendered during a refresh, dimmed and marked busy until the answer settles. */
function RefreshingRegionC({ id, states, className = '', children }) {
  const isRefreshing = states.some((state) => state.busy && state.data != null);
  const busyClass = isRefreshing ? 'opacity-60 motion-safe:transition-opacity motion-safe:duration-[120ms]' : '';
  return (
    <div id={id} className={`${className} ${busyClass}`.trim() || undefined} aria-busy={isRefreshing ? 'true' : undefined}>
      {children}
    </div>
  );
}

function InstrumentationTierC({ children }) {
  const { SectionLabel } = window.UI;

  return (
    <section aria-labelledby="cost-instrumentation" className="mt-group-above">
      <SectionLabel id="cost-instrumentation" className="mb-group-below">Instrumentation</SectionLabel>
      <div className="flex flex-col gap-section">{children}</div>
    </section>
  );
}

/**
 * Spend alarm rows — the Spend card's first rows, none when nothing fires.
 * One spend row (today so far, its pace, or the latest day outside its own band)
 * + a conditional parse-error row.
 * A payload FAILURE is never an alarm row — that stays a banner at its owning group.
 * @param outsideDay - the newest trend day when it left its rolling band, else null
 * @param heldReads - per read, whether its loaded data stands beside a failed refresh → the row it feeds reads Last known (required: no default reads a row as current)
 */
function computeAlarmRows({ hot, outsideDay, parseError, heldReads }) {
  const rows = [];
  const hotTone = getHotToneC(hot, outsideDay);

  if (hotTone !== null) {
    rows.push({ key: 'hot', tone: hotTone, ...getSpendAlarmCopyC(hot, outsideDay), isHeld: isSpendRowHeldC(hot, outsideDay, heldReads) });
  }
  if (parseError.crit > 0) {
    rows.push({
      key: 'parse-error',
      tone: 'warn',
      title: `${parseError.crit} of ${parseError.total} days over the unreadable-log threshold`,
      detail: 'Some spend may be unrecorded',
      isHeld: heldReads.parseError,
    });
  }

  return rows;
}

// held when a read the row's sentence states is held — the kpi behind a spend leg, the trend behind the range fact
function isSpendRowHeldC(hot, outsideDay, heldReads) {
  return (isSpendLegHotC(hot) && heldReads.kpi) || (outsideDay !== null && heldReads.trend);
}

// loaded data still on screen while its latest refresh failed (ui.jsx putRegionFailure keeps both)
function isRegionHeldC(state) {
  return state.status === 'ready' && state.error != null;
}

// Spend-trigger tone, or null when none fires — one warning glyph for every leg
function getHotToneC(hot, outsideDay) {
  return isSpendLegHotC(hot) || outsideDay !== null ? 'warn' : null;
}

function isSpendLegHotC(hot) {
  return hot.isHot || hot.isPaceHot;
}

const OUTSIDE_RANGE_C = 'outside its 7-day normal range';

/**
 * Spend row copy, amount first: the title holds today's figure (and where the day lands, when paced),
 * the detail its multiple of the 7-day average.
 * No spend leg at the cut → only the range trigger fired, so the day that tripped it leads, its band as the detail:
 * a below-average today must not head a firing row.
 */
function getSpendAlarmCopyC(hot, outsideDay) {
  if (!isSpendLegHotC(hot)) {
    const day = window.UI.formatKstDay(outsideDay.fullDate);
    return { title: `${formatUsdC(outsideDay.actual)} on ${day}, ${OUTSIDE_RANGE_C}`, detail: formatNormalRangeC(outsideDay) };
  }
  const { formatSpendSoFar, formatSpendMultiple } = window.UI;
  const isPaced = hot.paceCost !== null;
  const soFar = formatSpendSoFar(hot.todayCost);
  const title = isPaced ? `${soFar}, on pace for ${formatUsdC(hot.paceCost)} by end of day` : soFar;
  const basis = formatSpendMultiple(isPaced ? hot.paceRatio : hot.ratio, hot.normalDaily);
  return { title, detail: outsideDay !== null ? `${basis} \u00b7 the latest day is ${OUTSIDE_RANGE_C}` : basis };
}

// a trend day's band in words, "Normal range $a – $b" — the alarm detail, the keyboard readout and the hover tooltip read one form; both bounds one precision
function formatNormalRangeC(row) {
  const formatBound = window.UI.getMoneyColumnFormat([row.lowerBand, row.upperBand]);
  return `Normal range ${formatBound(row.lowerBand)} \u2013 ${formatBound(row.upperBand)}`;
}

/**
 * The newest trend day when it lies outside its own rolling band, else null.
 * Below the rolling window the question has no answer, and "no answer" must not fire a spend row.
 */
function getLatestOutsideBandC(trendState) {
  const points = getTrendPoints(trendState);
  if (points.length < ROLLING_WINDOW) return null;
  const rows = computeAnomalyRows(points, ROLLING_WINDOW, ANOMALY_SIGMA);
  const latest = rows[rows.length - 1];
  return latest?.isAnomaly ? latest : null;
}

// The cost-timeseries response is `points` (keeps the old `rows` fallback) · state not loaded → empty array.
function getTrendPoints(trendState) {
  if (trendState.status !== 'ready') return [];
  return trendState.data?.points ?? trendState.data?.rows ?? [];
}

// Crit days travel with the population they came from — the alarm row never states a count alone.
function getParseErrorDayCounts(errorState) {
  const rows = errorState.status === 'ready' ? (errorState.data?.rows ?? []) : [];
  const crit = rows.filter(isParseErrorCritDay).length;
  return { crit, total: rows.length };
}

function isParseErrorCritDay(row) {
  return (Number(row.error_ratio) || 0) > PARSE_ERROR_CRIT_THRESHOLD;
}

// the Spend card's alarm rows under its head; a hairline closes the list above the stats
function SpendAlarmRowsC({ rows }) {
  const { AlarmRow } = window.UI;

  if (rows.length === 0) {
    return null;
  }

  return (
    <div className="border-b border-line">
      {rows.map((r) => <AlarmRow key={r.key} role="alert" tone={r.tone} title={r.title} detail={r.detail} isHeld={r.isHeld}/>)}
    </div>
  );
}

// Spend stats — today vs the 7-day average · window total + trend · cost per task · cache share.

// "Running hot" cut — today ≥ 1.25x the 7-day average.
const HOT_RATIO_CUT = 1.25;

// Finite number or null — a missing or NaN payload field stays distinguishable from a real 0.
function toFiniteOrNull(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Stat state contract — loading · error · empty (payload arrived, window holds nothing) ·
 * unavailable (payload arrived, this measure is not derivable) · ready.
 */
function getStatStatus(state, value, isEmpty) {
  // same branch as the payload's error card → a cold error stays 'error' while its Retry is in flight
  if (window.UI.getRegionView(state) === 'error') return 'error';
  if (state.status === 'loading') return 'loading';
  if (state.status === 'error') return 'error';
  if (isEmpty) return 'empty';
  return value === null || value === undefined ? 'unavailable' : 'ready';
}

// Non-ready stats say why in words; the value slot holds None or Not loaded so it never reads as measured.
function getStatNote(status, unavailableNote) {
  if (status === 'empty') return 'No cost recorded in this window.';
  if (status === 'unavailable') return unavailableNote || 'Not available for this window.';
  return '';
}

/**
 * Today so far against the operator's own 7-day average.
 * isHot follows the so-far ratio ALONE — pace is its own trigger, never folded into it.
 */
function computeHotVerdict(kpi) {
  const todayCost = toFiniteOrNull(kpi.today_cost_usd);
  const week7Cost = toFiniteOrNull(kpi.window_7d_cost_usd);
  const burnRate = toFiniteOrNull(kpi.burn_rate_3h_usd_per_hour);
  const normalDaily = week7Cost !== null && week7Cost > 0 ? week7Cost / 7 : null;

  const hoursLeft = getDayHoursLeft(kpi.fetched_at, kpi.day_bucket_timezone);

  const ratio = normalDaily !== null && todayCost !== null ? todayCost / normalDaily : null;
  // Where today lands: spend so far + the 3h burn held for the rest of the bucket day.
  const paceCost = ratio !== null && burnRate !== null && hoursLeft !== null ? todayCost + burnRate * hoursLeft : null;
  const paceRatio = paceCost === null ? null : paceCost / normalDaily;

  return {
    todayCost,
    normalDaily,
    ratio,
    paceCost,
    paceRatio,
    isHot: ratio !== null && ratio >= HOT_RATIO_CUT,
    isPaceHot: paceRatio !== null && paceRatio >= HOT_RATIO_CUT,
  };
}

// Hours left in the day bucket at the kpi's own fetch instant; an unreadable instant or zone → null, never a guess.
function getDayHoursLeft(fetchedAt, timeZone) {
  const ms = Date.parse(fetchedAt);
  if (!Number.isFinite(ms) || typeof timeZone !== 'string') return null;

  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
      .formatToParts(new Date(ms));
  } catch (err) {
    return null; // unknown zone → RangeError → the pace clause drops rather than guessing a zone
  }
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;

  return 24 - hour - minute / 60;
}

// Window total + its change against the server's prior window over the period the toggle selects.
function computeWindowTotal(trendState) {
  const ready = trendState.status === 'ready';
  const points = getTrendPoints(trendState);
  if (points.length === 0) {
    return { total: null, delta: null, prior: null, avgDaily: null, peakCost: null, isEmpty: ready };
  }
  const series = points.map((p) => toFiniteOrNull(p.cost_usd) ?? 0);
  const total = series.reduce((s, v) => s + v, 0);
  return {
    total,
    ...computePriorDelta(total, getPriorWindow(trendState), (block) => block.cost_usd),
    avgDaily: total / points.length,
    peakCost: Math.max(...series),
    isEmpty: false,
  };
}

// The prior block of the payload the figures came from → a held payload names its own window.
function getPriorWindow(trendState) {
  const data = trendState.data;
  const block = data?.prior_window;
  if (!block || typeof block.period_end !== 'string') return null;
  return { ...block, days: data.days };
}

/**
 * Change of a window figure against the same span before it, its last day cut at this time of day.
 * A zero prior keeps its window but yields no delta — computeSparkDeltaC reads any rise from 0 as +100%.
 */
function computePriorDelta(current, prior, getPriorValue) {
  const priorValue = prior ? toFiniteOrNull(getPriorValue(prior)) : null;
  if (priorValue === null) return { delta: null, prior: null };
  if (priorValue === 0) return { delta: null, prior };
  return { delta: computeSparkDeltaC([priorValue, current]), prior };
}

/**
 * Cache share of cost — both cache categories over the window total, from the per-model price split.
 * A zero-cost window yields null: 0% would read as "cache is free".
 */
function computeCacheShare(modelState) {
  const ready = modelState.status === 'ready';
  const rows = ready ? (modelState.data?.rows ?? []) : [];
  if (rows.length === 0) {
    return { share: null, cacheCost: null, totalCost: null, isEmpty: ready };
  }
  const split = buildModelCostRows(rows);
  const totalCost = split.reduce((s, r) => s + r.cost_usd, 0);
  const cacheCost = split.reduce((s, r) => s + r.cost_cache_read + r.cost_cache_creation, 0);
  return {
    share: totalCost > 0 ? cacheCost / totalCost : null,
    cacheCost: totalCost > 0 ? cacheCost : null,
    totalCost: totalCost > 0 ? totalCost : null,
    isEmpty: false,
  };
}

// the read behind the Today and per-task stats — its failure notice leads the Spend card body
const KPI_SOURCE_C = 'cost KPIs';

function SpendCardC({ kpiState, hot, alarmRows = [], trendState, modelState, days, failures, onRetry }) {
  const { getRegionView, RegionFailure, Card, Stack, StatRow, StatNotes } = window.UI;
  const stats = buildSpendStatsC({ kpiState, hot, trendState, modelState, days });
  const notes = stats.filter((stat) => stat.info);

  // flush body → the alarm rows span the card under its head; the stat row keeps the card padding
  return (
    <Card title="Spend" info={notes.length > 0 && <StatNotes stats={notes}/>} infoLabel="How these figures are read" isFlush>
      <SpendAlarmRowsC rows={alarmRows}/>
      <div className="p-card-pad" aria-busy={stats.some((stat) => stat.status === 'loading') ? 'true' : undefined}>
        <Stack>
          {/* the /api/cost/kpi read feeds stats 1 and 3 → its cause leads the card it blanks */}
          {getRegionView(kpiState) === 'error' && (
            <RegionFailure source={KPI_SOURCE_C} error={kpiState.error} isBusy={kpiState.busy}
              focusTargetId={COST_REGION_IDS.kpis} onRetry={onRetry} failures={failures}/>
          )}
          <StatRow stats={stats.map(buildStatC)}/>
        </Stack>
      </div>
    </Card>
  );
}

// Four spend stats — each window rides its label, so the windows compare at one glance; a fixed window is named in ⓘ.
function buildSpendStatsC({ kpiState, hot, trendState, modelState, days }) {
  const kpi = kpiState.status === 'ready' ? (kpiState.data || {}) : {};
  const windowTotal = computeWindowTotal(trendState);
  const cacheShare = computeCacheShare(modelState);
  const costPerDone = toFiniteOrNull(kpi.cost_per_done_usd);
  const doneCount = toFiniteOrNull(kpi.done_count_7d) ?? 0;
  const trendDays = getShownDays(trendState, days);
  const modelDays = getShownDays(modelState, days);
  return [
    {
      key: 'today', label: 'Spend today', tone: getHotToneC(hot, null),
      source: KPI_SOURCE_C, isHeld: isRegionHeldC(kpiState), error: kpiState.error,
      status: getStatStatus(kpiState, hot.ratio, false),
      value: formatUsdC(hot.todayCost),
      // a firing stat is value + glyph → its alarm row above already states the average
      hint: hot.normalDaily === null || getHotToneC(hot, null) !== null ? '' : `7-day average ${formatUsdC(hot.normalDaily)}/day`,
      unavailableNote: 'No cost in the last 7 days — no average to compare against.',
    },
    {
      key: 'window', label: `Cost, ${trendDays}d`,
      source: 'cost trend', isHeld: isRegionHeldC(trendState), error: trendState.error,
      status: getStatStatus(trendState, windowTotal.total, windowTotal.isEmpty),
      value: formatUsdC(windowTotal.total),
      context: <TrendDeltaTextC delta={windowTotal.delta} prior={windowTotal.prior} noun="cost"/>,
      info: [
        WINDOW_COST_RULE_C,
        windowTotal.total === null ? null : `Average ${formatUsdC(windowTotal.avgDaily)}/day · peak day ${formatUsdC(windowTotal.peakCost)}.`,
        windowTotal.prior ? getPriorCutTextC(windowTotal.prior) : null,
      ].filter(Boolean).join(' '),
      unavailableNote: 'Trend payload carries no cost figure.',
    },
    {
      key: 'per-task', label: 'Cost per finished task, 7d',
      source: KPI_SOURCE_C, isHeld: isRegionHeldC(kpiState), error: kpiState.error,
      status: getStatStatus(kpiState, costPerDone, false),
      value: formatUsdC(costPerDone),
      hint: `${formatIntC(doneCount)} finished tasks`,
      info: <window.UI.DayTokens>Fixed 7-day window — the range above does not change it.</window.UI.DayTokens>,
      unavailableNote: 'No finished task in the last 7 days.',
    },
    {
      key: 'cache', label: `Cache share, ${modelDays}d`,
      source: 'cost by model', isHeld: isRegionHeldC(modelState), error: modelState.error,
      status: getStatStatus(modelState, cacheShare.share, cacheShare.isEmpty),
      value: cacheShare.share === null ? null : window.UI.formatPct(cacheShare.share * 100),
      hint: cacheShare.cacheCost === null ? '' : `${formatUsdC(cacheShare.cacheCost)} on cache reads + writes`,
      // the window ("30 days") stays one token; the sentence wraps around it
      info: cacheShare.totalCost === null ? null : (
        <window.UI.DateRange range={getDaySpanC(modelDays)}>
          {getCacheTotalNoteC({ listTotal: cacheShare.totalCost, days: modelDays })}
        </window.UI.DateRange>
      ),
      unavailableNote: 'No priced model cost in this window.',
    },
  ];
}

const WINDOW_COST_RULE_C = 'Sum of recorded cost per day, today so far included.';

// a day count + its unit — one unbreakable token in the copy that names it
function getDaySpanC(days) {
  return `${days} days`;
}

// one sum, no reconciling clause → the list-price and recorded totals differ only by the window's edge-day cut (spec 44084 §9.2)
function getCacheTotalNoteC({ listTotal, days }) {
  return `of ${formatUsdC(listTotal)} at list token prices, last ${getDaySpanC(days)}.`;
}

/**
 * The range a region's figures were read for — held data keeps its own window while a new range loads.
 * Nothing landed yet → the requested range, since no figure is on screen to mislabel.
 */
function getShownDays(state, requestedDays) {
  const match = /[?&]days=(\d+)/.exec(state?.key ?? '');
  return match ? Number(match[1]) : requestedDays;
}

// stat model → one StatRow stat; a non-ready stat says why on its context line, under its None or Not loaded word
function buildStatC(stat) {
  const { DayTokens, LAST_KNOWN_TEXT, getHeldCause } = window.UI;
  // an empty source → the loader reads Loading… alone; the stat label above already names the figure
  if (stat.status === 'loading') return { key: stat.key, label: stat.label, isLoading: true, source: '' };
  const value = <SpendStatValueC stat={stat}/>;
  // held figures stand, the line says so in the Dashboard's word; the failed refresh rides the hover
  if (stat.status === 'ready' && stat.isHeld) {
    return { key: stat.key, label: stat.label, value, context: <span title={getHeldCause(stat.source)}>{LAST_KNOWN_TEXT}</span> };
  }
  if (stat.status === 'ready' && stat.context) return { key: stat.key, label: stat.label, value, context: stat.context };
  // the hint or the state note, one plain string → its title carries it whole, and its day tokens stay whole
  const note = getStatContextNoteC(stat);
  return { key: stat.key, label: stat.label, value, context: note ? <span title={note}><DayTokens>{note}</DayTokens></span> : null };
}

// a failed read states its cause under Not loaded (spec 44084 §2.2) — the notice carries the next step
function getStatContextNoteC(stat) {
  if (stat.status === 'ready') return stat.hint || null;
  if (stat.status !== 'error') return getStatNote(stat.status, stat.unavailableNote);
  return window.UI.getReadFailureCause(stat.error);
}

// Report surface → neutral chrome; a hot day carries its tone on a glyph beside the figure, the alarm rows hold the words.
function SpendStatValueC({ stat }) {
  const { AbsentValue, ToneGlyph } = window.UI;
  // a failed read is Not loaded, a read that holds nothing is None → the context line names the cause
  if (stat.status !== 'ready') return <AbsentValue kind={stat.status === 'error' ? 'not-loaded' : 'none'}/>;
  if (!stat.tone) return stat.value;
  const toneLabel = 'Running hot';
  return <><ToneGlyph tone={stat.tone} label={toneLabel} title={toneLabel}/>{stat.value}</>;
}

// Window change on its own block line — the token card's foot; the cut it compares at rides the hover.
function TrendDeltaC({ delta, prior, noun }) {
  return (
    <div className="fs-meta text-dim mt-stack" title={prior ? getPriorCutTextC(prior) : undefined}>
      <TrendDeltaTextC delta={delta} prior={prior} noun={noun}/>
    </div>
  );
}

// the comparison's cut, one sentence → the window stat's ⓘ and the token foot's hover
function getPriorCutTextC(prior) {
  return `Compared with the ${prior.days} days before ${prior.period_end.slice(5)}, same time of day.`;
}

// Window change — direction rides on the glyph, never on the text colour; an equal window reads level, with no glyph.
function TrendDeltaTextC({ delta, prior, noun }) {
  const { DayTokens } = window.UI;
  if (!prior) return 'No comparison — the prior window did not arrive with this range.';
  const span = `the previous ${prior.days} days`;
  if (delta === null) return <DayTokens>{`No comparison — ${span} held no ${noun}.`}</DayTokens>;
  if (delta === 0) return <DayTokens>{`Level with ${span}`}</DayTokens>;
  const [glyph, direction] = delta > 0 ? ['\u25b2', 'up'] : ['\u25bc', 'down'];
  return (
    <>
      <span className="mr-label-inline" aria-hidden="true">{glyph}</span>
      <span className="sr-only">{direction} </span>
      <DayTokens>{`${window.UI.formatPct(Math.abs(delta))} on ${span}`}</DayTokens>
    </>
  );
}

/**
 * Daily cost as a single-axis line — one magnitude, so no stacking.
 * The ±2σ band is a toggle here rather than a second card: it asks "is this day unusual" about
 * the very series already drawn.
 */
function CostTrendCard({ state, days, failures, onRetry }) {
  const { Card, QuietButton } = window.UI;
  const [bandOn, setBandOn] = useStateC(false);

  const points = getTrendPoints(state);
  const bandAvailable = points.length >= ROLLING_WINDOW;

  return (
    <Card
        title="Cost over time"
        right={
          <QuietButton
            className="sm"
            disabled={!bandAvailable}
            aria-pressed={bandOn}
            title={bandAvailable
              ? 'Overlay the 7-day average and the range most days fall inside'
              : `Needs ${ROLLING_WINDOW} days of cost to compute a rolling band`}
            onClick={() => setBandOn((v) => !v)}>
            Normal range
          </QuietButton>
        }>
      <CostTrendBody state={state} days={days} bandOn={bandOn && bandAvailable} onRetry={onRetry} failures={failures}/>
    </Card>
  );
}

function CostTrendBody({ state, days, bandOn, failures, onRetry }) {
  const { getRegionView, LoadingPlaceholder, RegionFailure } = window.UI;

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="cost trend" minHeight={260}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="cost trend" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.trend}
      onRetry={onRetry} failures={failures} minHeight={260}/>;
  }

  const points = getTrendPoints(state);
  if (points.length === 0) {
    return <EmptyStateC message="No cost events" hint={`None were recorded in the last ${days} days.`}/>;
  }

  // Band rows extend buildTrendRow, so both chart modes read one row shape.
  const rows = markPartialDay(bandOn
    ? computeAnomalyRows(points, ROLLING_WINDOW, ANOMALY_SIGMA)
    : points.map((p) => buildTrendRow(p)));

  return <CostTrendChart rows={rows} bandOn={bandOn}/>;
}

// The newest row is today → drawn apart as a dashed "so far" segment, never as a finished day.
function markPartialDay(rows) {
  const last = rows.length - 1;
  return rows.map((row, i) => ({
    ...row,
    isPartial: i === last,
    completeCost: i === last ? null : row.actual,
    partialCost: i >= last - 1 ? row.actual : null,
  }));
}

// One precision per axis (design.md §12.2 Axis precision) → "$0" never sits beside "$0.00"; under $100 ticks step in cents.
function getUsdAxisFormatter(maxValue) {
  const decimals = maxValue >= 100 ? 0 : 2;
  return (value) => '$' + (Number(value) || 0).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

// Zero-based 1/2/5 steps, top tick at or above the peak → no $550-style steps.
function getUsdTicksC(maxValue) {
  const top = maxValue > 0 ? maxValue : 1;
  const step = getRoundStepC(top / 5);
  const count = Math.ceil(top / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, i) => Number((i * step).toFixed(6)));
}

function getTrendMax(rows) {
  return rows.reduce((max, row) => Math.max(max, row.actual || 0, row.upperBand || 0), 0);
}

function toTrendReadoutPoint(row) {
  return { label: row.isPartial ? `${row.fullDate} so far` : row.fullDate, value: row.actual };
}

// Focus/arrow readout carries the same normal range the hover tooltip shows → keyboard users get the σ context too.
function getTrendReadout(row, bandOn) {
  const base = window.UI.getChartReadout(toTrendReadoutPoint(row), formatUsdC);
  const hasBand = bandOn && Number.isFinite(row.lowerBand) && Number.isFinite(row.upperBand);
  return hasBand ? `${base}, ${formatNormalRangeC(row).toLowerCase()}` : base;
}

// a day's band as a range Area value — a day with no lower bound draws no band
function getBandRangeC(row) {
  return Number.isFinite(row.lowerBand) && Number.isFinite(row.upperBand) ? [row.lowerBand, row.upperBand] : null;
}

/**
 * Single Y axis, faint horizontal gridlines only.
 * Band on → rolling mean + ±2σ envelope ride the same chart, the envelope one range Area.
 */
function CostTrendChart({ rows, bandOn }) {
  const { ResponsiveContainer, ComposedChart, Line, Area, XAxis, YAxis, Tooltip, CartesianGrid, ReferenceLine } = window.Recharts;
  const { getChartImageProps, getRovingIndex } = window.UI;
  const [activeIndex, setActiveIndex] = useStateC(null);

  const points = rows.map(toTrendReadoutPoint);
  const trendMax = getTrendMax(rows);
  const yTicks = getUsdTicksC(trendMax);
  const activeRow = activeIndex === null ? null : rows[activeIndex];

  // no active day → the first arrow press lands on the latest day, as the shared chart atom does
  const onKeyDown = (event) => {
    const next = getRovingIndex(event.key, activeIndex, rows.length, 'horizontal', 'last');
    if (next === undefined) return;
    event.preventDefault();
    setActiveIndex(next);
  };
  const onChartMove = (chartState) => {
    const index = chartState?.activeTooltipIndex;
    setActiveIndex(Number.isInteger(index) ? index : null);
  };

  return (
    <figure style={{ minWidth: 0 }}>
      <div
        {...getChartImageProps(getGapNameC('Daily cost', points), points, formatUsdC)}
        style={{ width: '100%', height: 260, cursor: 'crosshair' }}
        onKeyDown={onKeyDown}
        onFocus={() => setActiveIndex((index) => (index === null ? rows.length - 1 : index))}
        onBlur={() => setActiveIndex(null)}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={rows}
            margin={{ top: 6, right: 8, left: 0, bottom: 0 }}
            onMouseMove={onChartMove}
            onMouseLeave={() => setActiveIndex(null)}>
            <CartesianGrid stroke="rgb(var(--line) / 0.6)" strokeDasharray="2 4" vertical={false}/>
            <XAxis
              dataKey="date"
              {...getDayAxisPropsC(rows)}
              axisLine={anomalyAxisLineStyle}
              tickLine={false}
            />
            <YAxis
              domain={[0, yTicks[yTicks.length - 1]]}
              ticks={yTicks}
              tickFormatter={getUsdAxisFormatter(trendMax)}
              tick={axisTickStyle}
              axisLine={anomalyAxisLineStyle}
              tickLine={false}
              width={56}
            />
            <Tooltip content={<CostTrendTooltipC bandOn={bandOn}/>} isAnimationActive={false}/>
            {bandOn && (
              <Area
                type="linear"
                dataKey={getBandRangeC}
                stroke="none"
                fill="rgb(var(--faint) / 0.18)"
                isAnimationActive={false}
                connectNulls={false}
              />
            )}
            {bandOn && (
              <Line
                type="linear"
                dataKey="rollingMean"
                stroke="rgb(var(--faint))"
                strokeDasharray="4 4"
                strokeWidth={1}
                dot={false}
                isAnimationActive={false}
                connectNulls={false}
              />
            )}
            <Line
              type="linear"
              dataKey="completeCost"
              stroke="rgb(var(--data))"
              strokeWidth={2}
              dot={{ r: 2, fill: 'rgb(var(--data))', stroke: 'none' }}
              activeDot={{ r: 4, fill: 'rgb(var(--ink))', stroke: 'none' }}
              isAnimationActive={false}
              connectNulls={false}
            />
            <Line
              type="linear"
              dataKey="partialCost"
              stroke="rgb(var(--data))"
              strokeWidth={2}
              strokeDasharray="4 3"
              dot={renderPartialDot}
              activeDot={false}
              isAnimationActive={false}
              connectNulls={false}
            />
            {activeRow && (
              <ReferenceLine x={activeRow.date} stroke="rgb(var(--dim))" strokeDasharray="2 2"/>
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <CostTrendLegendC bandOn={bandOn} rows={rows}/>
      <div aria-live="polite" className="sr-only">
        {activeRow ? getTrendReadout(activeRow, bandOn) : ''}
      </div>
    </figure>
  );
}

// Hollow ring on today's point only → the partial day never reads as a finished low day.
function renderPartialDot({ cx, cy, index, payload }) {
  return (
    <circle
      key={`partial-${index}`}
      cx={cx}
      cy={cy}
      r={payload && payload.isPartial ? 3.5 : 0}
      fill="rgb(var(--elev))"
      stroke="rgb(var(--data))"
      strokeWidth={1.5}
    />
  );
}

function CostTrendLegendC({ bandOn, rows }) {
  const gapLabel = getNoDataLabelC(rows.map((row) => row.actual));
  return (
    <div className="flex items-center gap-x-block gap-y-list flex-wrap mt-label fs-meta text-dim">
      <span className="flex items-center gap-label-inline">
        <span aria-hidden="true" style={{ width: 14, height: 2, background: 'rgb(var(--data))' }}/>
        Daily cost
      </span>
      <span className="flex items-center gap-label-inline">
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', border: '1.5px solid rgb(var(--data))' }}/>
        Today so far
      </span>
      {bandOn && (
        <span className="flex items-center gap-label-inline">
          <span aria-hidden="true" style={{ width: 14, borderTop: '1px dashed rgb(var(--faint))' }}/>
          7-day average
        </span>
      )}
      {bandOn && (
        <span className="flex items-center gap-label-inline">
          <span aria-hidden="true" className="w-2.5 h-2.5 rounded-sm" style={{ background: 'rgb(var(--faint) / 0.35)' }}/>
          Normal range (7-day)
        </span>
      )}
      {gapLabel && <span className="text-faint">{gapLabel}</span>}
    </div>
  );
}

function CostTrendTooltipC({ active, payload, bandOn }) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const row = payload[0].payload;
  const hasBand = bandOn && row.rollingMean !== null && row.rollingMean !== undefined;

  return (
    <div className={tooltip.className} style={tooltip.style}>
      <div className="mb-label text-ink font-semibold">{row.fullDate}</div>
      <div className={tooltip.rowClassName}>
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: 'rgb(var(--data))' }}/>
        {row.isPartial ? 'Today so far' : 'Daily cost'} {row.actual === null ? 'no data' : formatUsdC(row.actual)}
      </div>
      {hasBand && (
        <div className="mt-stack text-faint">{formatNormalRangeC(row)}</div>
      )}
      {typeof row.session_count === 'number' && (
        <div className="text-dim">Sessions {formatIntC(row.session_count)}</div>
      )}
    </div>
  );
}

function TokenStackedBody({ state, days, failures, onRetry }) {
  const { getRegionView, LoadingPlaceholder, RegionFailure, Stack } = window.UI;

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="token trend" minHeight={300}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="cost trend" region="token trend" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.tokens}
      onRetry={onRetry} failures={failures} minHeight={300}/>;
  }

  const points = getTrendPoints(state);
  if (points.length === 0) {
    return <EmptyStateC message="No cost events" hint={`None were recorded in the last ${days} days.`}/>;
  }

  const shares = computeTokenShares(points);
  const totalTokens = (shares ?? []).reduce((s, r) => s + r.total, 0);
  const order = shares ? getTokenStackOrder(shares) : TOKEN_CATEGORIES;
  const dayPoints = getTokenDayPoints(points);

  return (
    <Stack gap="block">
      <div className="flex items-start gap-block">
        <div>
          <div className="fs-meta text-dim">Tokens</div>
          <div className="fs-display text-dim tabular-nums">{formatTokenCompactC(totalTokens)}</div>
          <TrendDeltaC {...computeTokenWindowDelta(state, totalTokens)} noun="tokens"/>
        </div>
      </div>
      {shares && <TokenShareRowC shares={shares}/>}
      {/* 7d = stacked column · 30d/90d = stacked area. */}
      <div style={{ width: '100%', height: 280 }}
        {...window.UI.getChartImageProps(getGapNameC('Daily tokens', dayPoints), dayPoints, formatTokenCompactC)}>
        {days === 7 ? <TokenStackedColumn points={points} order={order}/> : <TokenStackedArea points={points} order={order}/>}
      </div>
    </Stack>
  );
}

function computeTokenWindowDelta(trendState, totalTokens) {
  return computePriorDelta(totalTokens, getPriorWindow(trendState), getTokenTotal);
}

// missing or null category (gap-day chart row) → 0
function getTokenTotal(row) {
  return TOKEN_CATEGORIES.reduce((sum, cat) => sum + (Number(row[cat.key]) || 0), 0);
}

// Row builder for the cumulative token chart (shared by Area and Column).
function toTokenChartRows(points) {
  return points.map((p) => {
    const isNoData = isNoDataPointC(p);
    const getCount = (value) => (isNoData ? null : Number(value) || 0);
    return {
      date: typeof p.date === 'string' ? p.date.slice(5) : '',
      fullDate: p.date,
      isNoData,
      cost_usd: getCount(p.cost_usd),
      session_count: Number(p.session_count) || 0,
      cache_creation_tokens: getCount(p.cache_creation_tokens),
      cache_read_tokens:     getCount(p.cache_read_tokens),
      input_tokens:          getCount(p.input_tokens),
      output_tokens:         getCount(p.output_tokens),
    };
  });
}

// Daily token total per chart day, a gap day kept as a gap → the chart name reads the same days the stack draws.
function getTokenDayPoints(points) {
  return toTokenChartRows(points).map((r) => ({
    label: r.fullDate,
    value: r.isNoData ? null : getTokenTotal(r),
  }));
}

const TOKEN_AXIS_UNITS = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];

// Unit + decimals fixed by the data max (design.md §12.2 Axis precision) → one unit per axis, ≤5 chars inside the 48px axis.
function getTokenAxisFormatter(maxValue) {
  const [unit, suffix] = TOKEN_AXIS_UNITS.find(([u]) => maxValue >= u) || [1, ''];
  const decimals = maxValue / unit >= 10 ? 0 : 1;
  return (value) => {
    const n = Number(value) || 0;
    return n === 0 ? '0' : (n / unit).toFixed(decimals) + suffix;
  };
}

function getTokenStackMax(rows) {
  return rows.reduce((m, r) => Math.max(m, getTokenTotal(r)), 0);
}

// Window total + share per category, legend order; null when the window holds no token.
function computeTokenShares(points) {
  const totals = TOKEN_CATEGORIES.map((cat) => ({
    ...cat,
    total: points.reduce((s, p) => s + (Number(p[cat.key]) || 0), 0),
  }));
  const sum = totals.reduce((s, r) => s + r.total, 0);
  if (sum <= 0) return null;
  return totals.map((r) => ({ ...r, share: r.total / sum }));
}

// Ascending by total → the dominant series stacks last, so the top edge carries its own stroke
// rather than a near-zero series' stroke drawn over it.
function getTokenStackOrder(shares) {
  return shares.slice().sort((a, b) => a.total - b.total);
}

function formatTokenShareC(share) {
  return window.UI.formatPct(share * 100, 1);
}

// Input/Output are invisible against cache read on the shared axis → their shares stated as text.
function TokenShareRowC({ shares }) {
  return (
    <div className="flex items-center gap-x-block gap-y-stack flex-wrap">
      {shares.map((r) => (
        <span key={r.key} className="flex items-center gap-label-inline fs-meta text-dim">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: `rgb(var(${r.colorVar}))` }}/>
          {r.label} <span className="tabular-nums">{formatTokenShareC(r.share)}</span> · {formatTokenCompactC(r.total)}
        </span>
      ))}
    </div>
  );
}

function TokenStackedArea({ points, order }) {
  const { ResponsiveContainer, AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid } = window.Recharts;

  const rows = toTokenChartRows(points);
  const formatAxis = getTokenAxisFormatter(getTokenStackMax(rows));

  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={rows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
        <defs>
          {TOKEN_CATEGORIES.map((cat) => (
            <linearGradient key={cat.key} id={`tokGradC-${cat.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor={`rgb(var(${cat.colorVar}))`} stopOpacity={0.55}/>
              <stop offset="100%" stopColor={`rgb(var(${cat.colorVar}))`} stopOpacity={0.05}/>
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid stroke="rgb(var(--line))" strokeDasharray="3 3" vertical={false}/>
        <XAxis
          dataKey="date"
          {...getDayAxisPropsC(rows)}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
        />
        <YAxis
          tickFormatter={formatAxis}
          tick={axisTickStyle}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
          width={48}
        />
        <Tooltip content={<TokenTooltipC/>} isAnimationActive={false}/>
        {order.map((cat) => (
          <Area
            key={cat.key}
            type="linear"
            dataKey={cat.key}
            stackId="tokens"
            stroke={`rgb(var(${cat.colorVar}))`}
            strokeWidth={1.5}
            fill={`url(#tokGradC-${cat.key})`}
            isAnimationActive={false}
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  );
}

function TokenStackedColumn({ points, order }) {
  const { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid } = window.Recharts;

  const rows = toTokenChartRows(points);
  const formatAxis = getTokenAxisFormatter(getTokenStackMax(rows));

  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={rows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="rgb(var(--line))" strokeDasharray="3 3" vertical={false}/>
        <XAxis
          dataKey="date"
          {...getDayAxisPropsC(rows)}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
        />
        <YAxis
          tickFormatter={formatAxis}
          tick={axisTickStyle}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
          width={48}
        />
        <Tooltip content={<TokenTooltipC/>} cursor={{ fill: 'rgb(var(--ink) / 0.06)' }} isAnimationActive={false}/>
        {order.map((cat) => (
          <Bar
            key={cat.key}
            dataKey={cat.key}
            stackId="tokens"
            fill={`rgb(var(${cat.colorVar}) / 0.85)`}
            isAnimationActive={false}
          />
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}

function TokenTooltipC({ active, payload }) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const row = payload[0].payload;
  if (row.isNoData) {
    return <div className={tooltip.className} style={tooltip.style}><div className="mb-label text-ink font-semibold">{row.fullDate}</div>No data</div>;
  }
  const totalTokens =
    row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_creation_tokens;

  return (
    <div className={tooltip.className} style={tooltip.style}>
      <div className="mb-label text-ink font-semibold">{row.fullDate}</div>
      <div className="text-dim">
        Cost {formatUsdC(row.cost_usd)} · sessions {formatIntC(row.session_count)}
      </div>
      <div className="mb-label text-dim">
        Total tokens {formatTokenCompactC(totalTokens)}
      </div>
      {TOKEN_CATEGORIES.slice().reverse().map((cat) => (
        <div key={cat.key} className={tooltip.rowClassName}>
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: `rgb(var(${cat.colorVar}))` }}/>
          {cat.label} {formatTokenCompactC(row[cat.key])}
        </div>
      ))}
    </div>
  );
}

/**
 * Token-category cost split — the ledger's row 0.
 * Sums buildModelCostRows' price-weighted cost_* splits (tokens x rate/1M) → the split sums back to
 * the ledger total; a token-COUNT ratio would ignore the ~50x output/cache_read price gap and
 * under-report output. A model with no catalog price falls back to that count ratio.
 */
function computeCategoryCostRows(modelCostRows) {
  const categoryRates = window.TOKEN_CATEGORY_RATES || [];
  const acc = new Map(categoryRates.map((cat) => [cat.key, { tokens: 0, cost: 0 }]));

  for (const m of modelCostRows) {
    for (const cat of categoryRates) {
      const bucket = acc.get(cat.key);
      bucket.tokens += m[cat.key];
      bucket.cost += m[`cost_${cat.rateKey}`];
    }
  }

  const totalCost = categoryRates.reduce((s, cat) => s + acc.get(cat.key).cost, 0);
  return categoryRates.map((cat) => ({
    key: cat.key,
    label: cat.label,
    colorVar: cat.colorVar,
    tokens: acc.get(cat.key).tokens,
    cost: acc.get(cat.key).cost,
    pct: totalCost > 0 ? acc.get(cat.key).cost / totalCost : 0,
  }));
}

// Row 0 of the ledger — where the money goes by token category, as one 100% bar plus its legend.
function CategoryShareRowC({ rows }) {
  const total = rows.reduce((s, r) => s + r.cost, 0);
  const formatCost = window.UI.getMoneyColumnFormat(rows.map((r) => r.cost));
  if (total <= 0) {
    return <div role="note" className="fs-meta text-dim">No priced token cost in this window — category split unavailable.</div>;
  }

  return (
    <div>
      <div
        className="flex h-2 rounded-sm overflow-hidden bg-sunken"
        role="img"
        aria-label={rows.map((r) => `${r.label} ${window.UI.formatPct(r.pct * 100)}`).join(', ')}>
        {rows.map((r) => (
          <div key={r.key} style={{ width: `${r.pct * 100}%`, background: `rgb(var(${r.colorVar}) / 0.8)` }}/>
        ))}
      </div>
      <div className="flex items-center gap-x-block gap-y-stack flex-wrap mt-label">
        {rows.map((r) => (
          <span key={r.key} className="flex items-center gap-label-inline fs-meta text-dim">
            <span className="w-2.5 h-2.5 rounded-sm" style={{ background: `rgb(var(${r.colorVar}))` }}/>
            {r.label} {window.UI.formatPct(r.pct * 100)} · {formatCost(r.cost)}
          </span>
        ))}
      </div>
    </div>
  );
}

// ModelCostCard — cumulative cost per model (stacked bar breaking down the 4-category contribution).

// Non-real-model buckets — 'unknown' = legacy rows not attributed by COALESCE(model,'unknown') ·
// '<synthetic>' = subagent-scan sentinel (the server excludes zero-token rows; leftover rows are not real models either).
const UNATTRIBUTED_MODEL_KEYS = new Set(['unknown', '<synthetic>']);
const UNATTRIBUTED_MODEL_LABEL = 'Unattributed';

function isUnattributedModel(model) {
  return UNATTRIBUTED_MODEL_KEYS.has(model);
}

function ModelCostCard({ state, days, failures, onRetry }) {
  const { Card, Link } = window.UI;
  const [isShowingAll, setShowingAll] = useStateC(false);

  const rows = state.status === 'ready' ? (state.data?.rows ?? []) : [];
  // Separate pill counts — N real models + 1 unattributed legacy bucket are not summed into one figure.
  const unattributedCount = rows.reduce((s, r) => s + (isUnattributedModel(r.model) ? 1 : 0), 0);
  const realModelCount = rows.length - unattributedCount;
  // Real models missing from the price catalogue — makes the COUNT fallback distribution visible at card level (F28).
  // getTokenRate = exact + family-prefix → date-suffixed ids resolve to the family price, so only real misses count.
  const fallbackCount = rows.reduce(
    (s, r) => s + (!isUnattributedModel(r.model) && !window.getTokenRate(r.model) ? 1 : 0), 0);
  const modelRows = buildModelCostRows(rows);
  const { other } = rollupModelRows(modelRows, getListBudgetC(CARD_SIZE.MODEL));
  const fallbackNote = fallbackCount > 0
    ? ` est. rate — ${fallbackCount} model${fallbackCount === 1 ? '' : 's'} without a catalog price, so the cost split falls back to the token-count ratio.`
    : '';

  return (
    <Card
      size={CARD_SIZE.MODEL}
      title="Cost by model"
      isFlush={window.UI.hasRegionRows(state, state.data?.rows ?? [])}
      info={`Cost per agent is not available — cost events carry a model, not an agent. A session using several models counts under each, so the Total row carries no session count.${fallbackNote}`}
      foot={other && (
        <ModelCostFootC modelCount={modelRows.length} isShowingAll={isShowingAll} onToggle={() => setShowingAll((v) => !v)}/>
      )}
      right={
          <div className="flex items-center gap-control">
            {/* the reason sits behind the card's ⓘ → the attribute stays plain text */}
            {fallbackCount > 0 && <span className="fs-meta text-dim">{fallbackCount} est. rate</span>}
            <Link href="#model-config">Models &amp; budgets</Link>
          </div>
        }>
      <ModelCostBody state={state} days={days} onRetry={onRetry} failures={failures} isShowingAll={isShowingAll}/>
    </Card>
  );
}

// Rows past the M budget fold into the ledger's Other row; "Show all" opens them in the ledger itself.
function ModelCostFootC({ modelCount, isShowingAll, onToggle }) {
  return (
    <>
      {isShowingAll && <span className="truncate">{`All ${modelCount} models`}</span>}
      <button type="button" className="btn ghost sm ml-auto shrink-0" aria-expanded={isShowingAll} onClick={onToggle}>
        {isShowingAll ? `Show top ${getListBudgetC(CARD_SIZE.MODEL)}` : `Show all ${modelCount}`}
      </button>
    </>
  );
}

// Slot per decision card: the ledger's share bar, Total row and footnote cost about four rows,
// so sessions take the L budget and both bodies fill one stretched row without a half-empty card.
const CARD_SIZE = Object.freeze({ MODEL: 'M', SESSION: 'L' });

function getListBudgetC(size) {
  return window.UI.CARD_SLOTS[size].rowCount;
}

// Top-N real models + the rest rolled up as 'Other' (T-CST-3 — NOT pie). Unattributed/unknown-price rows sort by cost desc
// in the same pool as normal real models → everything outside the top N is summed into one Other bucket — N = card row budget, never exceeded.
function rollupModelRows(modelRows, topN) {
  const sorted = modelRows.slice().sort((a, b) => b.cost_usd - a.cost_usd);
  if (sorted.length <= topN) {
    return { top: sorted, other: null };
  }
  const top = sorted.slice(0, topN);
  const rest = sorted.slice(topN);
  const other = rest.reduce(
    (acc, r) => ({
      cost_usd: acc.cost_usd + r.cost_usd,
      count: acc.count + 1,
    }),
    { cost_usd: 0, count: 0 },
  );
  return { top, other };
}

function ModelCostBody({ state, days, failures, onRetry, isShowingAll = false }) {
  const { getRegionView, LoadingPlaceholder, RegionFailure, SectionLabel, Stack, Table, TableRow, TableCell } = window.UI;

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="cost by model" minHeight={300}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="cost by model" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.models}
      onRetry={onRetry} failures={failures} minHeight={300}/>;
  }

  const rows = state.data?.rows ?? [];
  if (rows.length === 0) {
    return <EmptyStateC message="No per-model cost events" hint={`None were recorded in the last ${days} days.`}/>;
  }

  const modelRows = buildModelCostRows(rows);
  const { top, other } = rollupModelRows(modelRows, isShowingAll ? modelRows.length : getListBudgetC(CARD_SIZE.MODEL));
  const totalCost = modelRows.reduce((s, r) => s + r.cost_usd, 0);
  const formatCost = window.UI.getMoneyColumnFormat([...top.map((r) => r.cost_usd), ...(other ? [other.cost_usd] : []), totalCost]);
  const formatAvg = window.UI.getMoneyColumnFormat(top.map(getAvgPerSessionC).filter((v) => v !== null));

  return (
    // the body is flush for the ledger → the labels and the share block take the card padding themselves
    <Stack gap="block" className="pt-card-pad">
      <Stack gap="label" className="px-card-pad">
        <SectionLabel level={3}>By token type</SectionLabel>
        <CategoryShareRowC rows={computeCategoryCostRows(modelRows)}/>
      </Stack>
      <Stack gap="label">
        <SectionLabel level={3} className="px-card-pad">By model</SectionLabel>
        <Table caption={`Cost by model, last ${days} days — the costliest ${top.length} of ${modelRows.length}`}
          columns={MODEL_COLUMNS} isHeadSticky
          foot={(view) => (
            <TableRow view={view}>
              <TableCell view={view} kind="row-header">Total</TableCell>
              <TableCell view={view} textRole="meta" label="Cost" isNumeric className="font-semibold">{formatCost(totalCost)}</TableCell>
              <NotSummedCellC view={view}/>
            </TableRow>
          )}>
          {(view) => <>
            {top.map((r) => <ModelCostRow key={r.fullModel} r={r} view={view} formatCost={formatCost} formatAvg={formatAvg}/>)}
            {other && (
              <TableRow view={view}>
                <TableCell view={view}>{`Other · ${other.count} more model${other.count === 1 ? '' : 's'}`}</TableCell>
                <TableCell view={view} textRole="meta" label="Cost" isNumeric>{formatCost(other.cost_usd)}</TableCell>
                <NotSummedCellC view={view}/>
              </TableRow>
            )}
          </>}
        </Table>
      </Stack>
    </Stack>
  );
}

// Sessions + Avg / session as one right-aligned cell — a session using several models counts under each, so a folded row sums neither
function NotSummedCellC({ view }) {
  return (
    <window.UI.TableCell view={view} kind="span" start={2} textRole="meta" isNumeric className="text-faint"
      title="Not summed: a session using several models counts under each.">
      Not summed
    </window.UI.TableCell>
  );
}

const MODEL_COLUMNS = Object.freeze([
  { key: 'model', label: 'Model' },
  { key: 'cost', label: 'Cost', isNumeric: true },
  { key: 'sessions', label: 'Sessions', isNumeric: true },
  { key: 'avg', label: 'Avg / session', isNumeric: true },
]);

function getAvgPerSessionC(r) {
  return r.session_count > 0 ? r.cost_usd / r.session_count : null;
}

/**
 * One ledger row — token columns behind the row's own expand.
 * The default table stays at the four columns a spend decision needs.
 * formatCost / formatAvg are required: the card picks one precision per money column (window.UI.getMoneyColumnFormat).
 */
function ModelCostRow({ r, view, formatCost, formatAvg }) {
  const { DisclosureChevron, TableRow, TableCell } = window.UI;
  const [expanded, setExpanded] = useStateC(false);
  const avgPerSession = getAvgPerSessionC(r);

  return (
    <>
      <TableRow view={view}>
        <TableCell view={view}>
          <button
            type="button"
            className="group inline-target gap-label-inline text-left"
            aria-expanded={expanded}
            title={r.fullModel}
            onClick={() => setExpanded((v) => !v)}>
            <DisclosureChevron isOpen={expanded}/>
            <span>{r.model}</span>
          </button>
        </TableCell>
        <TableCell view={view} textRole="meta" label="Cost" isNumeric>{formatCost(r.cost_usd)}</TableCell>
        <TableCell view={view} textRole="meta" label="Sessions" isNumeric>
          {r.session_count === null ? <window.UI.AbsentValue kind="none"/> : formatIntC(r.session_count)}
        </TableCell>
        <TableCell view={view} textRole="meta" label="Avg / session" isNumeric>
          {avgPerSession === null ? <window.UI.AbsentValue kind="none"/> : formatAvg(avgPerSession)}
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow view={view}>
          <TableCell view={view} kind="span" className="fs-meta text-dim tabular-nums">
            <span aria-hidden="true">└ </span>{getModelTokenDetail(r)}
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

// Model name leads the line → still attributable once its header row scrolls out of view.
function getModelTokenDetail(r) {
  return `${r.model} — in ${formatTokenCompactC(r.input_tokens)} · out ${formatTokenCompactC(r.output_tokens)}`
    + ` · cache read ${formatTokenCompactC(r.cache_read_tokens)} · cache write ${formatTokenCompactC(r.cache_creation_tokens)}`;
}

// Per-model category USD contribution (sub-bar · computeCategoryCostRows input) — distributed weighted by price (tokens × rate/1M).
// A token COUNT ratio ignores the price gap between categories (output vs cache_read ~50x) → understates output → corrected by price weighting.
// Model with unknown price (no catalogue key) → rate=1 = COUNT ratio fallback + rateFallback marking (blocks a silent degrade, F28).
function buildModelCostRows(rows) {
  return mergeUnattributedRowsC(rows.map((r) => {
    const inputN  = Number(r.input_tokens) || 0;
    const outputN = Number(r.output_tokens) || 0;
    const cacheR  = Number(r.cache_read_tokens) || 0;
    const cacheC  = Number(r.cache_creation_tokens) || 0;
    const cost    = Number(r.cost_usd) || 0;
    const unattributed = isUnattributedModel(r.model);
    // getTokenRate = exact + family-prefix — date-suffixed ids also resolve to the family price.
    const rates = window.getTokenRate(r.model);
    const rateFallback = !rates;
    const rateOf = (key) => (rates ? (Number(rates[key]) || 0) : 1);
    const weights = {
      input:          inputN  * rateOf('input'),
      output:         outputN * rateOf('output'),
      cache_read:     cacheR  * rateOf('cache_read'),
      cache_creation: cacheC  * rateOf('cache_creation'),
    };
    const weightSum = weights.input + weights.output + weights.cache_read + weights.cache_creation;
    const split = (w) => (weightSum > 0 ? (cost * w) / weightSum : 0);
    return {
      // Unattributed legacy rows do not match the abbreviation regex → replaced with an explicit label.
      model: getModelLabelC(r.model),
      fullModel: r.model,
      unattributed,
      rateFallback,
      cost_usd: cost,
      session_count: Number(r.session_count) || 0,
      input_tokens: inputN,
      output_tokens: outputN,
      cache_read_tokens: cacheR,
      cache_creation_tokens: cacheC,
      cost_input: split(weights.input),
      cost_output: split(weights.output),
      cost_cache_read: split(weights.cache_read),
      cost_cache_creation: split(weights.cache_creation),
    };
  }));
}

const SUMMED_MODEL_KEYS = Object.freeze([
  'cost_usd', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens',
  'cost_input', 'cost_output', 'cost_cache_read', 'cost_cache_creation',
]);

/**
 * Every unattributed bucket reads "Unattributed" → one ledger row.
 * A session can sit in several buckets → a summed count would overcount, so the merged row carries none.
 */
function mergeUnattributedRowsC(modelRows) {
  const unattributed = modelRows.filter((r) => r.unattributed);
  if (unattributed.length < 2) return modelRows;
  const merged = {
    ...unattributed[0],
    fullModel: unattributed.map((r) => r.fullModel).join(' + '),
    rateFallback: unattributed.some((r) => r.rateFallback),
    session_count: null,
  };
  for (const key of SUMMED_MODEL_KEYS) merged[key] = unattributed.reduce((sum, r) => sum + r[key], 0);
  return [...modelRows.filter((r) => !r.unattributed), merged];
}

// Decision C2 (chart → table switch KEEP) removed ModelCostChart / ModelCostTooltipC — per-model cost is
// handled by the ModelCostBody table (share bars are scannable). Recharts is still used by other charts.

function CacheHitBody({ state, days, failures, onRetry }) {
  const { getRegionView, LoadingPlaceholder, RegionFailure, Stack } = window.UI;

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="cache hit rate" minHeight={220}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="cache hit rate" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.cache}
      onRetry={onRetry} failures={failures} minHeight={220}/>;
  }

  const rows = state.data?.rows ?? [];
  if (rows.length === 0) {
    return <EmptyStateC message="No cache-hit events" hint={`None were recorded in the last ${days} days.`}/>;
  }

  // Header summary = pooled hit rate — Σcache_read / Σ(input+cache_read).
  // A mean of daily rates weights low-traffic days the same as high-traffic days and distorts →
  // corrected with a sample-weighted pool (A5). Same basis as the server's per-day denominator (input+cache_read).
  const totalCacheRead = rows.reduce((s, r) => s + (Number(r.total_cache_read) || 0), 0);
  const totalInputAll  = rows.reduce((s, r) => s + (Number(r.total_input) || 0), 0);
  const pooledDenominator = totalInputAll + totalCacheRead;
  const pooledRate = pooledDenominator > 0 ? totalCacheRead / pooledDenominator : null;

  const chartRows = rows.map((r) => ({
    date: typeof r.event_date === 'string' ? r.event_date.slice(5) : '',
    fullDate: r.event_date,
    rate_pct: r.cache_hit_rate === null || r.cache_hit_rate === undefined
      ? null
      : Number(r.cache_hit_rate) * 100,
    total_cache_read: Number(r.total_cache_read) || 0,
    total_input: Number(r.total_input) || 0,
  }));

  // Y-domain auto-zoom to the measured range — a fixed [0,100] flattens variation in the 99% range.
  const yDomain = computeCacheYDomain(chartRows);
  // line gaps (connectNulls off) stay silent on their own → the strip names them
  const gapLabel = getNoDataLabelC(chartRows.map((r) => r.rate_pct));
  const flatRate = getFlatCacheRate(chartRows);
  const ratePoints = chartRows.map((r) => ({ label: r.fullDate, value: r.rate_pct }));

  return (
    <Stack gap="block">
      <div className="flex items-baseline gap-label">
        <div className="fs-stat font-semibold tabular-nums">
          {pooledRate === null ? <window.UI.AbsentValue kind="none"/> : window.UI.formatPct(pooledRate * 100)}
        </div>
        <div className="fs-meta text-dim">pooled hit rate</div>
        {gapLabel && <div className="fs-meta text-faint">{gapLabel}</div>}
      </div>
      {flatRate === null ? (
        <div style={{ width: '100%', height: 220 }}
          {...window.UI.getChartImageProps(getGapNameC('Daily cache hit rate', ratePoints), ratePoints, (v) => window.UI.formatPct(v))}>
          <CacheHitChart rows={chartRows} yDomain={yDomain}/>
        </div>
      ) : (
        <div className="fs-meta text-dim">{`Flat at ${window.UI.formatPct(flatRate)} every day with data — no line to draw.`}</div>
      )}
    </Stack>
  );
}

// Hit-rate line Y domain — measured min/max padded (±1%p), then clamped to [0,100].
// 0 valid values / a single value → fixed [0,100] fallback (auto-zoom is meaningless).
function computeCacheYDomain(chartRows) {
  const vals = chartRows
    .map((r) => r.rate_pct)
    .filter((v) => v !== null && v !== undefined && Number.isFinite(v));
  if (vals.length === 0) return [0, 100];
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  if (max - min < 0.01) return [0, 100];
  const pad = Math.max(1, (max - min) * 0.15);
  return [Math.max(0, min - pad), Math.min(100, max + pad)];
}

// Every day with data reads as one figure at the shown precision → a sentence, not a 220px flat line; null otherwise.
function getFlatCacheRate(chartRows) {
  const vals = chartRows.map((r) => r.rate_pct).filter(Number.isFinite);
  if (vals.length === 0) return null;
  const labels = new Set(vals.map((v) => window.UI.formatPct(v)));
  return labels.size === 1 ? vals[0] : null;
}

// Widest tick label ("100.0%") sets the axis width → the top label is never clipped.
function getCacheAxisWidth(yDomain, decimals) {
  const widest = Math.max(...yDomain.map((v) => `${v.toFixed(decimals)}%`.length));
  return widest * window.UI.CHART_TICK_CHAR_PX + 12;
}

// Multiples of one 1/2/5 step inside the domain → a top clamped at 100 is always a tick; a ≥5-point domain steps in whole percents.
function getCacheTicks([lo, hi]) {
  const step = getRoundStepC((hi - lo) / 5);
  const first = Math.ceil(lo / step - 1e-9);
  const last = Math.floor(hi / step + 1e-9);
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toFixed(6)));
}

// Smallest 1/2/5 × 10^k step at or above the raw step
function getRoundStepC(raw) {
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= raw - 1e-9);
}

function CacheHitChart({ rows, yDomain = [0, 100] }) {
  const { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid } = window.Recharts;

  // Narrow measured domain (<5%p) → one-decimal ticks, wide → integer ticks — one precision per axis (design.md §12.2 Axis precision).
  const narrow = yDomain[1] - yDomain[0] < 5;

  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={rows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="rgb(var(--line))" strokeDasharray="3 3" vertical={false}/>
        <XAxis
          dataKey="date"
          {...getDayAxisPropsC(rows)}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
        />
        <YAxis
          domain={yDomain}
          ticks={getCacheTicks(yDomain)}
          tickFormatter={(v) => window.UI.formatPct(v, narrow ? 1 : 0)}
          tick={axisTickStyle}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
          width={getCacheAxisWidth(yDomain, narrow ? 1 : 0)}
        />
        <Tooltip content={<CacheHitTooltipC/>} isAnimationActive={false}/>
        <Line
          type="linear"
          dataKey="rate_pct"
          stroke="rgb(var(--data))"
          strokeWidth={2}
          dot={false}
          activeDot={{ r: 4 }}
          connectNulls={false}
          isAnimationActive={false}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}

function CacheHitTooltipC({ active, payload }) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const row = payload[0].payload;
  const ratePct = row.rate_pct;
  return (
    <div className={tooltip.className} style={tooltip.style}>
      <div className="mb-label text-ink font-semibold">{row.fullDate}</div>
      <div className="text-dim">
        Hit rate {ratePct === null || ratePct === undefined ? 'no data' : window.UI.formatPct(ratePct)}
      </div>
      <div className="text-dim">
        cache_read {formatTokenCompactC(row.total_cache_read)} · input {formatTokenCompactC(row.total_input)}
      </div>
    </div>
  );
}

// 5c. Most expensive sessions — the L row budget + an Other foot, histogram behind it in the drawer.
// Top N by cost + one Other bucket. The population travels with every count — never a bare "5".
function rollupSessionRows(sessions, topN) {
  const sorted = sessions
    .slice()
    .sort((a, b) => (Number(b.total_cost_usd) || 0) - (Number(a.total_cost_usd) || 0));
  const rest = sorted.slice(topN);
  const other = rest.length === 0
    ? null
    : { count: rest.length, cost_usd: rest.reduce((s, r) => s + (Number(r.total_cost_usd) || 0), 0) };
  return { top: sorted.slice(0, topN), other, total: sorted.length };
}

/**
 * Fewest top sessions holding half of spend, capped at the rows the table shows.
 * A zero-spend population yields null — a share of nothing is not a headline.
 */
function getSpendConcentration(sessions, topN) {
  const costs = sessions.map((s) => Number(s.total_cost_usd) || 0).sort((a, b) => b - a);
  const total = costs.reduce((s, c) => s + c, 0);
  if (total <= 0) return null;
  const count = Math.min(topN, costs.length);
  const held = costs.slice(0, count).reduce((s, c) => s + c, 0);
  return { count, share: held / total };
}

// the head ⓘ's method line in every state; the concentration sentence joins it once rows are drawn
const SESSION_RANK_NOTE_C = 'Sessions ranked by spend in this window.';

function getSpendConcentrationText(concentration, sessionCount) {
  if (!concentration) return null;
  const who = concentration.count === 1 ? 'The costliest session' : `The costliest ${concentration.count} sessions`;
  return `${who} of ${formatIntC(sessionCount)} ${concentration.count === 1 ? 'holds' : 'hold'} ${window.UI.formatPct(concentration.share * 100)} of the spend in this window.`;
}

function SessionDistributionCard({ state, days, failures, onRetry }) {
  const { Card } = window.UI;
  const [histogramOpen, setHistogramOpen] = useStateC(false);
  const truncated = state.status === 'ready' && state.data?.truncated === true;
  const totalCount = state.status === 'ready' ? Number(state.data?.total_session_count) || 0 : 0;
  const sessions = state.status === 'ready' ? (state.data?.rows ?? []) : [];
  const budget = getListBudgetC(CARD_SIZE.SESSION);
  const rollup = useMemoC(() => rollupSessionRows(sessions, budget), [sessions, budget]);
  const bins = useMemoC(() => computeSessionBins(sessions), [sessions]);
  const concentrationText = state.status === 'ready'
    ? getSpendConcentrationText(getSpendConcentration(sessions, budget), sessions.length)
    : null;
  const info = [SESSION_RANK_NOTE_C, concentrationText].filter(Boolean).join(' ');

  return (
    <Card
      size={CARD_SIZE.SESSION}
      title="Most expensive sessions"
      isFlush={window.UI.hasRegionRows(state, rollup.top)}
      sub={sessions.length > 0 ? `Top ${Math.min(budget, sessions.length)} of ${formatIntC(sessions.length)}` : undefined}
      info={info}
      infoLabel="How spend concentrates"
      right={truncated
        ? <span className="fs-meta text-dim" title={`Showing ${sessions.length} of ${totalCount} sessions`}>{`${sessions.length} of ${totalCount} loaded`}</span>
        : null}
      foot={rollup.other && (
        <>
          <span className="truncate">
            {`Other · ${formatIntC(rollup.other.count)} of ${formatIntC(rollup.total)} sessions · ${formatUsdC(rollup.other.cost_usd)}`}
          </span>
          <button type="button" className="btn ghost sm ml-auto shrink-0" onClick={() => setHistogramOpen(true)}
            aria-label={`Cost distribution of all ${formatIntC(rollup.total)} sessions`}>
            Distribution ›
          </button>
        </>
      )}>
      <SessionDistributionBody state={state} rows={rollup.top} days={days} onRetry={onRetry} failures={failures}/>
      {histogramOpen && (
        <SessionHistogramDrawerC bins={bins} total={rollup.total} onClose={() => setHistogramOpen(false)}/>
      )}
    </Card>
  );
}

const SESSION_COLUMNS = [
  { key: 'session', label: 'Session' },
  { key: 'model', label: 'Model' },
  { key: 'cost', label: 'Cost', isNumeric: true },
  { key: 'tokens', label: 'Tokens', isNumeric: true },
  { key: 'seen', label: 'Last seen', isNumeric: true },
];

// rows = the card's budgeted top sessions; the rest is the card foot's Other line.
function SessionDistributionBody({ state, rows = [], days, failures, onRetry }) {
  const { getRegionView, LoadingPlaceholder, RegionFailure, Table, getRowFocusProps } = window.UI;
  const [openSession, setOpenSession] = useStateC(null);
  const [activeRow, setActiveRow] = useStateC(0);

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="session costs" minHeight={220}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="session costs" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.sessions}
      onRetry={onRetry} failures={failures} minHeight={220}/>;
  }
  if (rows.length === 0) {
    return <EmptyStateC message="No session events" hint={`None were recorded in the last ${days} days.`}/>;
  }

  const formatCost = window.UI.getMoneyColumnFormat(rows.map((s) => s.total_cost_usd));
  const openRow = (index) => setOpenSession(rows[index]);
  const getFocusProps = (index) => getRowFocusProps({
    index, activeIndex: activeRow, count: rows.length, onActivate: openRow, onActiveChange: setActiveRow,
  });

  return (
    <>
      <Table caption={`Most expensive sessions, last ${days} days — open a row for its details`} columns={SESSION_COLUMNS}>
        {(view) => rows.map((s, i) => (
          <SessionRowC key={s.session_id} session={s} view={view} formatCost={formatCost} focusProps={getFocusProps(i)} onOpen={() => openRow(i)}/>
        ))}
      </Table>
      {openSession && (
        <SessionDetailDrawerC session={openSession} onClose={() => setOpenSession(null)}/>
      )}
    </>
  );
}

// One label per model across the ledger, the session table and the drawer.
function getModelLabelC(model) {
  if (!model || isUnattributedModel(model)) return UNATTRIBUTED_MODEL_LABEL;
  return window.UI.getDisplayName('model', model) ?? UNATTRIBUTED_MODEL_LABEL;
}

const SESSION_SHORT_ID_LENGTH = 8;

// A UUID prefix is unique enough to scan and still greps; the drawer keeps the whole id.
function getSessionShortId(id) {
  return String(id).slice(0, SESSION_SHORT_ID_LENGTH);
}

// A last-seen instant after now is a clock or bucketing defect upstream → read it as now, never "in 6h".
function getClampedInstantC(iso, nowMs) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return ms > nowMs ? new Date(nowMs).toISOString() : iso;
}

// Drawer facts, a field with no value dropped rather than shown as a placeholder.
function getSessionFactsC(session, nowMs) {
  const { formatKstFull, hasFieldValue } = window.UI;
  const lastSeen = getClampedInstantC(session.last_event_at, nowMs);
  const facts = [
    ['Session', session.session_id, true],
    ['Model', getModelLabelC(session.top_model)],
    ['Cost', formatUsdC(session.total_cost_usd)],
    ['Tokens', formatTokenCompactC(session.total_tokens)],
    ['Events', formatIntC(session.event_count)],
    ['Last seen', lastSeen ? formatKstFull(lastSeen) : null],
  ];
  return facts.filter(([, value]) => hasFieldValue(value));
}

function SessionRowC({ session, view, formatCost, focusProps, onOpen }) {
  const { formatRelativeTime, formatKstFull, MachineString, TableRow, TableCell } = window.UI;
  const modelLabel = getModelLabelC(session.top_model);
  const shortId = getSessionShortId(session.session_id);
  const lastSeen = getClampedInstantC(session.last_event_at, Date.now());

  return (
    <TableRow
      view={view}
      {...focusProps}
      className="cursor-pointer"
      aria-label={`Session ${shortId}, ${modelLabel}, ${formatCost(session.total_cost_usd)} — open details`}
      onClick={onOpen}>
      <TableCell view={view} title={session.session_id}><MachineString>{shortId}</MachineString></TableCell>
      <TableCell view={view} textRole="meta" label="Model">{modelLabel}</TableCell>
      <TableCell view={view} textRole="meta" label="Cost" isNumeric className="text-ink font-semibold">{formatCost(session.total_cost_usd)}</TableCell>
      <TableCell view={view} textRole="meta" label="Tokens" isNumeric>{formatTokenCompactC(session.total_tokens)}</TableCell>
      <TableCell view={view} textRole="meta" label="Last seen" isNumeric title={lastSeen ? formatKstFull(lastSeen) : undefined}>
        {lastSeen ? formatRelativeTime(lastSeen) : <window.UI.AbsentValue kind="none"/>}
      </TableCell>
    </TableRow>
  );
}

function SessionDetailDrawerC({ session, onClose }) {
  const { Cluster, DetailSurface, Link, MachineString } = window.UI;
  const facts = getSessionFactsC(session, Date.now());

  return (
    <DetailSurface open onClose={onClose} variant="drawer" title="Session cost">
      <dl className="grid grid-cols-[auto_1fr] gap-x-block gap-y-list fs-meta">
        {facts.map(([term, value, isMachine]) => (
          <React.Fragment key={term}>
            <dt className="text-dim">{term}</dt>
            <dd className="text-ink break-all tabular-nums">{isMachine ? <MachineString>{value}</MachineString> : value}</dd>
          </React.Fragment>
        ))}
      </dl>
      <Cluster gap="control" className="mt-block">
        <SessionIdCopyC id={session.session_id}/>
        {/* Task results has no session filter → label the unscoped list, never imply this session's rows */}
        <Link href="#outcomes">All task results</Link>
      </Cluster>
    </DetailSurface>
  );
}

function SessionIdCopyC({ id }) {
  const [copyState, setCopyState] = useStateC('idle');

  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return null;
  }

  const copyId = () => {
    navigator.clipboard.writeText(id).then(() => setCopyState('copied'), () => setCopyState('failed'));
  };
  const label = copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy session id';

  return (
    <button type="button" className="btn sm" onClick={copyId}>
      <span aria-live="polite">{label}</span>
    </button>
  );
}

function SessionHistogramDrawerC({ bins, total, onClose }) {
  const { DetailSurface } = window.UI;

  return (
    <DetailSurface open onClose={onClose} variant="drawer"
      title={`Cost distribution — ${formatIntC(total)} sessions`}>
      <div style={{ width: '100%', height: 260 }} role="img" tabIndex={0}
        aria-label={`Sessions by cost: ${bins.map((b) => `${b.label} ${formatIntC(b.count)}`).join(', ')}`}>
        <SessionDistributionChart bins={bins}/>
      </div>
      <SessionHistogramLegendC/>
    </DetailSurface>
  );
}

function SessionHistogramLegendC() {
  const outlierFloor = SESSION_COST_BINS.find((b) => b.isOutlier)?.min;
  const items = [
    { key: 'typical', color: 'rgb(var(--data))', label: 'Sessions per cost band' },
    { key: 'outlier', color: 'rgb(var(--warn) / 0.85)', tone: 'warn', label: `Outlier bands — $${outlierFloor} or more per session` },
  ];

  return (
    <ul className="flex flex-wrap gap-x-block gap-y-list mt-label fs-meta text-dim" aria-label="Histogram legend">
      {items.map((item) => (
        <li key={item.key} className="flex items-center gap-label-inline">
          <span className="inline-block w-3 h-3 rounded-sm" style={{ background: item.color }} aria-hidden="true"/>
          {item.tone && <span className={`text-${item.tone}`} aria-hidden="true">{window.UI.TONE_GLYPH[item.tone]}</span>}
          {item.label}
        </li>
      ))}
    </ul>
  );
}

function SessionDistributionChart({ bins }) {
  const { ResponsiveContainer, BarChart, Bar, Cell, XAxis, YAxis, Tooltip, CartesianGrid } = window.Recharts;

  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={bins} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="rgb(var(--line))" strokeDasharray="3 3" vertical={false}/>
        <XAxis
          dataKey="label"
          tick={axisTickStyle}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
          interval={0}
          angle={-30}
          textAnchor="end"
          height={50}
        />
        <YAxis
          allowDecimals={false}
          tick={axisTickStyle}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
          width={36}
        />
        <Tooltip content={<SessionBinTooltipC/>} cursor={{ fill: 'rgb(var(--ink) / 0.06)' }} isAnimationActive={false}/>
        <Bar dataKey="count" isAnimationActive={false}>
          {bins.map((b, i) => (
            <Cell key={i} fill={b.isOutlier ? 'rgb(var(--warn) / 0.85)' : 'rgb(var(--data))'}/>
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

function SessionBinTooltipC({ active, payload }) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const bin = payload[0].payload;
  return (
    <div className={tooltip.className} style={tooltip.style}>
      <div className="mb-label text-ink font-semibold">{bin.label}</div>
      <div className="text-dim">{formatIntC(bin.count)} sessions</div>
    </div>
  );
}

function ParseErrorBody({ state, days, failures, onRetry }) {
  const { getRegionView, Badge, LoadingPlaceholder, RegionFailure, Stack, StatRow } = window.UI;

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="unreadable log entries" minHeight={220}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="unreadable log entries" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.log}
      onRetry={onRetry} failures={failures} minHeight={220}/>;
  }

  const rows = state.data?.rows ?? [];
  if (rows.length === 0) {
    return <EmptyStateC message="No data" hint={`Nothing was recorded in the last ${days} days.`}/>;
  }

  const totalErrors = rows.reduce((s, r) => s + (Number(r.error_count) || 0), 0);
  const totalEvents = rows.reduce((s, r) => s + (Number(r.total_count) || 0), 0);

  // Last occurrence date — rows are sorted event_date ASC (server) · manual reverse scan instead of findLast.
  let lastErrorDate = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    if ((Number(rows[i].error_count) || 0) > 0) {
      lastErrorDate = rows[i].event_date;
      break;
    }
  }

  const chartRows = getParseErrorChartRows(rows);

  const { crit: critDays, total: dayCount } = getParseErrorDayCounts(state);

  return (
    <Stack gap="block">
      {/* total + last seen = stat row · none → empty state instead of a chart (no action trigger) */}
      <StatRow stats={[
        { label: 'Unreadable entries', value: formatIntC(totalErrors) },
        { label: 'Last seen', value: lastErrorDate && <span title={lastErrorDate}>{getDaysAgoText(lastErrorDate)}</span> },
      ]}/>
      {totalErrors > 0 ? (
        <>
          {critDays > 0 && (
            <div>
              {/* The Spend card's alarm rows own this alarm; inside the disclosure the count is a neutral fact. */}
              <Badge role="metadata">{critDays} of <window.UI.NoWrap>{dayCount} days</window.UI.NoWrap> over threshold</Badge>
            </div>
          )}
          <Stack gap="label">
            <div style={{ width: '100%', height: window.UI.CARD_SLOTS.M.plotPx }}
              {...window.UI.getChartImageProps('Daily unreadable log entries',
                rows.map((r) => ({ label: r.event_date, value: Number(r.error_count) || 0 })), formatIntC)}>
              <ParseErrorChart rows={chartRows}/>
            </div>
            <ParseErrorLegendC hasCritDay={critDays > 0}/>
          </Stack>
        </>
      ) : (
        <EmptyStateC message="No unreadable entries"
          hint={`${rows.length} days analyzed in the last ${days} days · ${formatIntC(totalEvents)} events total`}/>
      )}
    </Stack>
  );
}

// Day-granular event date → whole days only; an hour count would claim precision the row lacks.
function getDaysAgoText(eventDate) {
  const days = Math.floor((Date.now() - new Date(eventDate).getTime()) / 86400000);
  if (!Number.isFinite(days)) return eventDate;
  return days <= 0 ? 'today' : `${days}d ago`;
}

// Threshold as an entry count per day → bars and threshold share one count axis.
function getParseErrorChartRows(rows) {
  return rows.map((r) => {
    const totalCount = Number(r.total_count) || 0;
    return {
      date: typeof r.event_date === 'string' ? r.event_date.slice(5) : '',
      fullDate: r.event_date,
      error_count: Number(r.error_count) || 0,
      total_count: totalCount,
      threshold_count: totalCount * PARSE_ERROR_CRIT_THRESHOLD,
      error_ratio_pct: (Number(r.error_ratio) || 0) * 100,
      isCrit: isParseErrorCritDay(r),
    };
  });
}

const PARSE_ERROR_THRESHOLD_LABEL = `Threshold (${PARSE_ERROR_CRIT_THRESHOLD * 100}% of entries)`;

// Legend ↔ chart share these → the swatches cannot drift from the bars and line
const PARSE_ERROR_COLOR = {
  bar: 'rgb(var(--data))',
  critBar: 'rgb(var(--crit) / 0.85)', // over the stated threshold → the one mark that takes a tone
  threshold: 'rgb(var(--faint))', // a reference line, never a series colour
};

function ParseErrorLegendC({ hasCritDay }) {
  const swatchClass = 'inline-block w-2.5 h-2.5 rounded-sm';
  return (
    <ul className="flex flex-wrap gap-x-block gap-y-list mt-label fs-meta text-dim" aria-label="Log integrity legend">
      <li className="flex items-center gap-label-inline"><span aria-hidden="true" className={swatchClass} style={{ background: PARSE_ERROR_COLOR.bar }}/>Unreadable entries</li>
      {hasCritDay && (
        <li className="flex items-center gap-label-inline"><span aria-hidden="true" className={swatchClass} style={{ background: PARSE_ERROR_COLOR.critBar }}/><span className="text-crit" aria-hidden="true">{window.UI.TONE_GLYPH.crit}</span>Day over threshold</li>
      )}
      <li className="flex items-center gap-label-inline">
        <span aria-hidden="true" style={{ display: 'inline-block', width: 14, borderTop: `1px dashed ${PARSE_ERROR_COLOR.threshold}` }}/>
        {PARSE_ERROR_THRESHOLD_LABEL}
      </li>
    </ul>
  );
}

function ParseErrorChart({ rows }) {
  const { ResponsiveContainer, ComposedChart, Line, Bar, Cell, XAxis, YAxis, Tooltip, CartesianGrid } = window.Recharts;

  return (
    <ResponsiveContainer width="100%" height="100%">
      <ComposedChart data={rows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="rgb(var(--line))" strokeDasharray="3 3" vertical={false}/>
        <XAxis
          dataKey="date"
          {...getDayAxisPropsC(rows)}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
        />
        <YAxis
          yAxisId="count"
          allowDecimals={false}
          tick={axisTickStyle}
          axisLine={{ stroke: 'rgb(var(--line))' }}
          tickLine={false}
          width={36}
        />
        <Tooltip content={<ParseErrorTooltipC/>} cursor={{ fill: 'rgb(var(--ink) / 0.06)' }} isAnimationActive={false}/>
        <Bar yAxisId="count" dataKey="error_count" isAnimationActive={false}>
          {rows.map((r, i) => (
            <Cell key={i} fill={r.isCrit ? PARSE_ERROR_COLOR.critBar : PARSE_ERROR_COLOR.bar}/>
          ))}
        </Bar>
        <Line
          yAxisId="count"
          type="linear"
          dataKey="threshold_count"
          name={PARSE_ERROR_THRESHOLD_LABEL}
          stroke={PARSE_ERROR_COLOR.threshold}
          strokeWidth={1}
          strokeDasharray="4 3"
          dot={false}
          isAnimationActive={false}
        />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

function ParseErrorTooltipC({ active, payload }) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const row = payload[0].payload;
  return (
    <div className={tooltip.className} style={tooltip.style}>
      <div className="mb-label text-ink font-semibold">{row.fullDate}</div>
      <div className="text-dim">
        Errors {formatIntC(row.error_count)} / total {formatIntC(row.total_count)}
      </div>
      <div className="text-dim">
        Rate {window.UI.formatPct(row.error_ratio_pct)} · threshold {formatIntC(Math.ceil(row.threshold_count))}{row.isCrit ? ' · over threshold' : ''}
      </div>
    </div>
  );
}

// 7-day rolling window mean + std → ±N σ band. Rows short of the window / empty slice → rollingMean=null (chart skip).
// points are sorted ASC (cost-timeseries API).
function computeAnomalyRows(points, window, sigma) {
  return points.map((p, i) => {
    const base = {
      ...buildTrendRow(p),
      rollingMean: null,
      upperBand: null,
      lowerBand: null,
      isAnomaly: false,
    };
    if (i < window - 1) return base;
    // Preceding window rows (current included) → population std (N divisor).
    const slice = [];
    for (let j = i - window + 1; j <= i; j++) {
      if (isNoDataPointC(points[j])) continue;
      const v = pointCostC(points[j]);
      if (Number.isFinite(v)) slice.push(v);
    }
    const n = slice.length;
    if (n === 0) return base;
    const mean = slice.reduce((s, v) => s + v, 0) / n;
    const variance = slice.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
    const std = Math.sqrt(variance);
    const upperBand = mean + sigma * std;
    // Cost cannot be negative → clamp lower. std≈0 → all normal (isAnomaly=false).
    const lowerBand = Math.max(0, mean - sigma * std);
    const isAnomaly = std > 0 && (base.actual > upperBand || base.actual < lowerBand);
    return { ...base, rollingMean: mean, upperBand, lowerBand, isAnomaly };
  });
}

function buildTrendRow(p) {
  return {
    date: typeof p.date === 'string' ? p.date.slice(5) : '',
    fullDate: p.date,
    actual: isNoDataPointC(p) ? null : pointCostC(p),
    session_count: Number(p.session_count) || 0,
  };
}

// The server zero-fills a day with no record → no cost and no session reads as "no data", never a $0 day.
function isNoDataPointC(p) {
  return pointCostC(p) === 0 && !(Number(p?.session_count) > 0);
}

function getNoDataLabelC(values) {
  const gapCount = values.filter((v) => !Number.isFinite(v)).length;
  if (gapCount === 0) return null;
  return `${gapCount} of ${values.length} ${values.length === 1 ? 'day' : 'days'} no data`;
}

// Chart name carrying its gap count → a screen reader hears the gaps the line leaves out.
function getGapNameC(name, points) {
  const gapLabel = getNoDataLabelC(points.map((point) => point.value));
  return gapLabel ? `${name} (${gapLabel})` : name;
}

function getDayAxisPropsC(rows) {
  return window.UI.getChartXAxisProps(rows.map((row) => row.date));
}

// cost-timeseries point → daily cost (USD). cost_usd first · keeps the split-sum fallback.
function pointCostC(p) {
  if (!p) return 0;
  const direct = Number(p.cost_usd ?? p.total_cost_usd);
  if (Number.isFinite(direct)) return direct;
  const split = Number(p.cost_input || 0) + Number(p.cost_output || 0);
  return Number.isFinite(split) ? split : 0;
}

// Axis style hoist — avoids JSX inline-object allocation.
// CSS style, not the font-size attribute — an SVG presentation attribute cannot resolve the --fs-meta token
const axisTickStyle = { style: { fontSize: 'var(--fs-meta)', fontVariantNumeric: 'tabular-nums' }, fill: 'rgb(var(--faint))' };
const anomalyAxisLineStyle = { stroke: 'rgb(var(--line))' };

// Turn statistics body — /api/cost/turn-stats: stop_reason distribution + turns aggregate.
// no_assistant_in_turn = tool-only turn (no LLM reply) · end_turn = real LLM turn.
// The distribution uses inline horizontal bars (table-based, sandbox-safe) — no Recharts.

// stop_reason → label + one-line description; an undefined reason falls back to its raw id
const STOP_REASON_META = {
  no_assistant_in_turn: { label: 'Tool calls only',   desc: 'no model reply in the turn' },
  end_turn:             { label: 'Model replied',     desc: 'ended with an assistant reply' },
  tool_use:             { label: 'Stopped on a tool', desc: 'ended on a tool call' },
  unknown:              { label: 'Not recorded',      desc: 'no stop reason logged' },
};

function turnStopReasonMeta(reason) {
  const meta = STOP_REASON_META[reason || 'unknown'] || { label: reason, desc: '' };
  return { ...meta, raw: reason || '' };
}

function TurnStatsBody({ state, days, failures, onRetry }) {
  const { getRegionView, LoadingPlaceholder, RegionFailure, Stack } = window.UI;

  if (getRegionView(state) === 'loading') {
    return <LoadingPlaceholder label="turn statistics" minHeight={220}/>;
  }
  if (getRegionView(state) === 'error') {
    return <RegionFailure source="turn statistics" error={state.error} isBusy={state.busy} focusTargetId={COST_REGION_IDS.turns}
      onRetry={onRetry} failures={failures} minHeight={220}/>;
  }

  const stopReasons = state.data?.stop_reasons ?? [];
  const sessionPopulation = Number(state.data?.stop_reason_session_count) || 0;
  const turns = state.data?.turns ?? null;
  if (stopReasons.length === 0) {
    return <EmptyStateC message="No turn events" hint={`None were recorded in the last ${days} days.`}/>;
  }

  const totalEvents = stopReasons.reduce((s, r) => s + (Number(r.event_count) || 0), 0);

  // Stacked, never split: the card is the 2fr side of a pair from lg → a table column beside the
  // aggregates would sit below the table's own minimum width.
  return (
    <Stack gap="block" className="pt-card-pad">
      {turns && <TurnAggregateRow turns={turns} sessionPopulation={sessionPopulation}/>}
      <TurnStopReasonTable
        rows={stopReasons}
        totalEvents={totalEvents}
        sessionPopulation={sessionPopulation}/>
    </Stack>
  );
}

/**
 * Per-session average as the row's first stat; its hint reconciles the counted sessions with the population.
 * turn_session_count = sessions with a logged turn count, a subset of every session with a turn event.
 */
function getSessionTurnStat(turns, sessionPopulation) {
  const label = 'Turns per session';
  const counted = Number(turns.turn_session_count) || 0;
  if (counted === 0) return { label, value: null, context: 'No session logged a turn count.' };
  const value = window.UI.formatDecimal(Number(turns.avg_turns_per_session) || 0);
  const context = counted >= sessionPopulation
    ? `${formatIntC(counted)} sessions`
    : `${formatIntC(counted)} of ${formatIntC(sessionPopulation)} sessions`;
  return { label, value, context };
}

// Primary metric = turns per session (SUM per session → AVG, server aggregate) — for sizing the maxTurns budget (F29).
// The per-event average is demoted to a skew-sensitive secondary metric.
function TurnAggregateRow({ turns, sessionPopulation }) {
  const stats = [
    getSessionTurnStat(turns, sessionPopulation),
    { label: 'Avg turns per event', value: window.UI.formatDecimal(Number(turns.avg_turns) || 0) },
    { label: 'Most turns in one event', value: formatIntC(Number(turns.max_turns) || 0) },
    { label: 'Total turns', value: formatIntC(Number(turns.total_turns) || 0) },
  ];

  // the body is flush for the stop-reason table → the aggregates take the card padding themselves
  return <window.UI.StatRow stats={stats} className="px-card-pad"/>;
}

// stop_reason distribution — 4-column table (category · event count + inline bar · session count · share). ≤5 columns.
function getStopReasonSessionShare(sessionCount, population) {
  return population > 0 ? sessionCount / population : null;
}

function TurnStopReasonTable({ rows, totalEvents, sessionPopulation }) {
  const { Table, TableRow, TableCell } = window.UI;

  return (
    <Table caption="Counted once per stop reason" isCaptionShown columns={STOP_REASON_COLUMNS}>
      {(view) => rows.map((r) => {
        const meta = turnStopReasonMeta(r.stop_reason);
        const events = Number(r.event_count) || 0;
        const sessions = Number(r.session_count) || 0;
        const pct = totalEvents > 0 ? (events / totalEvents) : 0;
        const sessionShare = getStopReasonSessionShare(sessions, sessionPopulation);
        return (
          <TableRow key={r.stop_reason} view={view}>
            {/* one line → desc truncates (full text in title), so a narrow view never jumps the row height;
                w-full + max-w-0 → the column takes the leftover width instead of the desc's nowrap width */}
            <TableCell view={view} className="w-full max-w-0">
              <div className="flex items-center gap-label min-w-0" title={[meta.label, meta.desc, meta.raw].filter(Boolean).join(' — ')}>
                <span className="shrink-0">{meta.label}</span>
                <span className="fs-meta text-dim truncate">{meta.desc}</span>
              </div>
            </TableCell>
            <TableCell view={view} textRole="meta" label="Events" isNumeric>{formatIntC(events)}</TableCell>
            <TableCell view={view} textRole="meta" label="Sessions" isNumeric>
              {formatIntC(sessions)}
              {sessionShare !== null && (
                <span className="text-dim"> · {window.UI.formatPct(sessionShare * 100, 0)}</span>
              )}
            </TableCell>
            <TableCell view={view} textRole="meta" label="Event share" isNumeric>{window.UI.formatPct(pct * 100, 1)}</TableCell>
          </TableRow>
        );
      })}
    </Table>
  );
}

const STOP_REASON_COLUMNS = Object.freeze([
  { key: 'reason', label: 'Stop reason' },
  { key: 'events', label: 'Events', isNumeric: true },
  { key: 'sessions', label: 'Sessions', isNumeric: true },
  { key: 'share', label: 'Event share', isNumeric: true },
]);

// Shared chrome
function EmptyStateC({ message, hint }) {
  const { EmptyState } = window.UI;
  return <EmptyState message={message} hint={hint} />;
}

// Pure helpers
// tooltip = HTML DOM div → fs-meta supporting-content tier · padding = card-pad, as on the base.css overlay surfaces (.popover-panel / .menu)
const tooltip = {
  className: 'p-card-pad border border-line fs-meta tabular-nums',
  rowClassName: 'flex items-center gap-label-inline text-dim',
  // overlay-surface paint only, inline — overlay-surface is no Tailwind colour key
  style: {
    background: 'rgb(var(--overlay-surface))',
    borderRadius: 'var(--radius-tile)',
    boxShadow: 'var(--shadow-overlay)',
  },
};

async function fetchJsonC(url, signal) {
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw await window.UI.getFetchError(res);
  return res.json();
}

// one wave-scoped request per region → a superseded wave never lands, held data stays until settle
function runFetchC(url, request, setter, onReceived) {
  const { putRegionRequest, putRegionData, putRegionFailure } = window.UI;
  setter((state) => putRegionRequest(state, url, request));
  return fetchJsonC(url, request.signal)
    .then((data) => {
      setter((state) => putRegionData(state, request, data));
      onReceived?.();
    })
    .catch((err) => setter((state) => putRegionFailure(state, request, err)));
}

function computeSessionBins(sessions) {
  // Per-bin count array → classify each session by total_cost_usd.
  const counts = SESSION_COST_BINS.map(() => 0);
  for (const s of sessions) {
    const cost = Number(s?.total_cost_usd) || 0;
    for (let i = 0; i < SESSION_COST_BINS.length; i++) {
      const bin = SESSION_COST_BINS[i];
      if (cost >= bin.min && cost < bin.max) {
        counts[i]++;
        break;
      }
    }
  }
  return SESSION_COST_BINS.map((bin, i) => ({
    label: bin.label,
    min: bin.min,
    max: bin.max,
    isOutlier: bin.isOutlier,
    count: counts[i],
  }));
}

// First→last change rate of the series (%) — delta vs the previous window, as in computePriorDelta.
// null when length < 2 or baseline = 0.
function computeSparkDeltaC(series) {
  if (!Array.isArray(series) || series.length < 2) return null;
  const first = Number(series[0]) || 0;
  const last  = Number(series[series.length - 1]) || 0;
  if (first === 0) {
    // 0→positive +100% · 0→0 0% · 0→negative -100% (guards against negative cost).
    if (last > 0) return 100;
    if (last < 0) return -100;
    return 0;
  }
  return ((last - first) / Math.abs(first)) * 100;
}

window.ScreenCost = ScreenCost;
