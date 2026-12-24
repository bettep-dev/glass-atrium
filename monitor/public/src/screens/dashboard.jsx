// Screen 01 — Dashboard: triage. The Needs you alarm list + one status card of four stats + the week panels;
// answers only "does anything need me, is the harness healthy" and links every other question to its owning screen.
// Harness facts come from the shell fold (prop) as the single source — the screen does not re-read the harness stores.
import {
  AbsentValue, AlarmRow, AlertCard, Badge, Card, DayTokens, FreshnessStamp, HeadStatus, INITIAL_REGION_STATE, Icon,
  LAST_KNOWN_TEXT, LOW_N_MIN, Link, LoadingPlaceholder, MachineString, NoWrap, OUTCOME_BREAKAGE_CRIT_SHARE,
  OUTCOME_OPEN_CAVEAT_WARN_SHARE, PageErrorBanner, PageHeader, RESULT_META, RefreshButton, RetryButton, SplitRow, Stack,
  StatNotes, StatRow, ToneGlyph, TypeScaleStyle, formatDayRange, formatDecimal, formatInt, formatKstDay, formatPct,
  formatSpendMultiple, formatSpendSoFar, formatUsdCompact, getErrorCopy, getFetchError, getHeldCause,
  getMoneyColumnFormat, getNoticePointer, getRegionSummary, getRegionView, getSharedFailure, getWriterCount,
  getWriterTotal, putRegionData, putRegionFailure, putRegionRequest, resolveOutcomeRate, resolveResultMeta,
} from "../ui.js";

const { useState: useStateD, useEffect: useEffectD, useRef: useRefD, useCallback: useCallbackD } = React;

// Update control constants — poll interval · stale cutoff · endpoints.
// UPDATE_STALE_MS mirrors the server routes/dashboard.ts DEFAULT_STALE_MS (30 min) — the client stale verdict
//   must be at or above the server sweep cutoff so a retry (apply POST) triggers the server stale-sweep and reclaims the reserved row
//   (below the cutoff the server still sees it as in-progress and a re-apply is blocked by single_active).
const UPDATE_POLL_MS = 5000;
const UPDATE_STALE_MS = 30 * 60 * 1000;
const UPDATE_ENDPOINT = '/api/dashboard/update';
const UPDATE_JOB_ENDPOINT = '/api/dashboard/update-job';
const UPDATE_STATUS_ENDPOINT = '/api/dashboard/update-status';
// Mirrors the placeholder the route inserts when it reserves a row (routes/dashboard.ts PENDING_TARGET_VERSION) — the real release version
//   is written later by the decoupled job. Rendering it as a version label would read as if a version called 'pending' existed.
const UPDATE_PENDING_VERSION = 'pending';

// one endpoint per region → a Retry reloads its own region; the wave reads each once, and UpdateBadge also polls updateJob
const DASH_REGION_URLS = {
  cost: '/api/cost/kpi',
  agents: '/api/agents/summary?days=7&order=runs&limit=1',
  outcomes: '/api/outcomes/cross-analysis?days=7&prior_window=1',
  update: UPDATE_STATUS_ENDPOINT,
  updateJob: UPDATE_JOB_ENDPOINT,
  spendDays: '/api/dashboard/cost-timeseries?days=7',
  heatmap: '/api/outcomes/heatmap?days=7',
};
const DASH_WAVE_REGIONS = Object.keys(DASH_REGION_URLS);
// shell-polled, not a DASH_REGION_URLS entry — its re-read is the shell's harness poll
const HARNESS_REGION = 'harness';

// Today's spend alarm cut — 1.25x the 7-day daily average (avg/day).
// The dashboard reads the same /api/cost/kpi as the Cost & usage screen — the two screens must not give different answers in the same minute.
const SPEND_PACE_CUT = 1.25;
const SPEND_BASELINE_DAYS = 7;

// Severity priority — lane sort key. Higher is more severe.
const SEVERITY_RANK = { crit: 3, warn: 2, info: 1, neutral: 0 };

function ScreenDashboard({ onNav, harness, onRetryHarness }) {

  const [costState,      setCostState]      = useStateD(INITIAL_REGION_STATE);
  const [agentsState,    setAgentsState]    = useStateD(INITIAL_REGION_STATE);
  const [outcomesState,  setOutcomesState]  = useStateD(INITIAL_REGION_STATE);
  const [updateState,    setUpdateState]    = useStateD(INITIAL_REGION_STATE);
  const [updateJobState, setUpdateJobState] = useStateD(INITIAL_REGION_STATE);
  const [spendDaysState, setSpendDaysState] = useStateD(INITIAL_REGION_STATE);
  const [heatmapState,   setHeatmapState]   = useStateD(INITIAL_REGION_STATE);

  const [refreshTick, setRefreshTick] = useStateD(0);
  // last wave that settled with ≥1 successful read → kept across waves, never advanced by an all-failed wave
  const [settledAt, setSettledAt] = useStateD(null);

  // latest request per region — a newer request aborts its twin, unmount aborts all
  const requestsRef = useRefD({});

  const loadRegion = useCallbackD((region) => {
    const setters = {
      cost: setCostState, agents: setAgentsState, outcomes: setOutcomesState, update: setUpdateState, updateJob: setUpdateJobState,
      spendDays: setSpendDaysState, heatmap: setHeatmapState,
    };
    const requests = requestsRef.current;
    requests[region]?.abort();
    const request = new AbortController();
    requests[region] = request;
    return runFetch(DASH_REGION_URLS[region], setters[region], request);
  }, []);

  // the shell fold carries no busy flag → the page counts its own harness re-reads in flight
  const [isHarnessBusy, setHarnessBusy] = useStateD(false);
  const harnessReadsRef = useRefD(0);
  const rereadHarness = useCallbackD(() => {
    if (!onRetryHarness) return;
    const settle = () => {
      harnessReadsRef.current -= 1;
      if (harnessReadsRef.current === 0) setHarnessBusy(false);
    };
    harnessReadsRef.current += 1;
    setHarnessBusy(true);
    Promise.resolve(onRetryHarness()).then(settle, settle);
  }, [onRetryHarness]);

  // the page reads the shell's harness too → Refresh and the banner Retry re-read it with the wave
  const triggerRefresh = useCallbackD(() => {
    setRefreshTick((t) => t + 1);
    rereadHarness();
  }, [rereadHarness]);
  const retryStat = useCallbackD((region) => getStatRetry(loadRegion, rereadHarness)(region), [loadRegion, rereadHarness]);
  const refetchUpdateJob = useCallbackD(() => loadRegion('updateJob'), [loadRegion]);

  // Harness readings are supplied by the shell fold — not re-requested here (that is what makes them disagree with the nav number).
  useEffectD(() => {
    let isCurrentWave = true;
    Promise.all(DASH_WAVE_REGIONS.map(loadRegion)).then((results) => {
      if (isCurrentWave && results.includes(true)) setSettledAt(new Date().toISOString());
    });
    return () => { isCurrentWave = false; };
  }, [refreshTick, loadRegion]);

  useEffectD(() => () => Object.values(requestsRef.current).forEach((request) => request.abort()), []);

  const job = readUpdateJob(updateJobState);
  // Lane row presence uses only externally observable views — the badge's internal phase does not shake the row even after a click.
  const installKind = deriveUpdateView({
    availabilityStatus: updateState.status,
    availabilityData: updateState.data,
    job,
    phase: 'idle',
    actionError: null,
    now: Date.now(),
    staleMs: UPDATE_STALE_MS,
  }).kind;

  const waveStates = [costState, agentsState, outcomesState, updateState, spendDaysState, heatmapState];
  const isWaveBusy = getRegionSummary(waveStates).isBusy;
  const alarmSources = { harness, outcomesState, agentsState, costState, updateState, installKind };
  const alarms = buildAlarms(alarmSources);
  const stats = buildStats({ harness, costState, agentsState, outcomesState, isHarnessBusy });
  const weekPanels = [{ source: 'daily spend', error: spendDaysState.error }, { source: 'runs by hour', error: heatmapState.error }];
  const sharedFailure = getPageSharedFailure(stats, weekPanels);
  const sharedSources = sharedFailure?.sources ?? NO_SHARED_SOURCES;
  const version = describeVersion(harness);

  return (
    <div className="flex flex-col">
      {/* Type scale tokens (ui.jsx SoT) — idempotent mount. Supplies .fs-* utilities + --fs-* CSS vars. */}
      <TypeScaleStyle/>
      <style>{`
        /* Update progress spinner — reduced-motion stops the rotation (a static icon + Badge/label carry the state). */
        @keyframes ga-spin { to { transform: rotate(360deg); } }
        .ga-spin { animation: ga-spin 0.9s linear infinite; transform-origin: center; }
        @media (prefers-reduced-motion: reduce) { .ga-spin { animation: none; } }
        .dash-strip-track { height: 4rem; position: relative; }
        /* one 1px --line baseline across the strip → each day's segment reaches half the column gap either side */
        .dash-strip-base { position: absolute; bottom: 0; left: calc(var(--gap-label-inline) / -2); right: calc(var(--gap-label-inline) / -2); height: 1px; background: rgb(var(--line)); }
        li:first-child > .dash-strip-track > .dash-strip-base { left: 0; }
        li:last-child > .dash-strip-track > .dash-strip-base { right: 0; }
        .dash-strip-bar { background: currentColor; border-radius: 2px; }
        /* today is still accruing → an outlined bar, never a filled one that reads as a closed day */
        .dash-strip-partial { background: transparent; border: 1px dashed currentColor; }
        /* last track = the breakage rows' arrow box → every count in the card ends on one edge */
        .dash-result-row { display: grid; grid-template-columns: 9rem 1fr 4.5rem auto; align-items: center; }
        .dash-result-fill { height: 0.5rem; background: currentColor; border-radius: 2px; }
        /* tracks capped at the cell cap → capped cells keep even 2px gaps instead of floating in wider tracks */
        /* one fixed label track, sized to the widest label "Wed ×2" → a folded weekday never shifts the grid */
        .dash-hour-grid { display: grid; grid-template-columns: 3rem repeat(24, minmax(0, 1.25rem)); justify-content: start; align-items: center; }
        /* neutral ink ramp → the lowest run hour clears 3:1 on the card; a zero hour is an outline, never a fill */
        .dash-hour-cell, .dash-hour-swatch { border-radius: 2px; }
        .dash-hour-cell { aspect-ratio: 1; }
        .dash-hour-swatch { width: 12px; height: 12px; }
        :is(.dash-hour-cell, .dash-hour-swatch)[data-heat="0"] { box-shadow: inset 0 0 0 1px rgb(var(--line)); }
        :is(.dash-hour-cell, .dash-hour-swatch)[data-heat="1"] { background: var(--heat-1); }
        :is(.dash-hour-cell, .dash-hour-swatch)[data-heat="2"] { background: var(--heat-2); }
        :is(.dash-hour-cell, .dash-hour-swatch)[data-heat="3"] { background: var(--heat-3); }
        :is(.dash-hour-cell, .dash-hour-swatch)[data-heat="4"] { background: var(--heat-4); }
        .dash-hour-tick { white-space: nowrap; }
      `}</style>

      <div className="flex-shrink-0">
        <PageHeader
          title="Dashboard"
          freshness={
            <>
              {version && <MachineString className="fs-meta text-dim">{version}</MachineString>}
              <FreshnessStamp {...getFreshnessInputD(settledAt, waveStates, harness)}/>
            </>
          }
          refresh={<RefreshButton isBusy={isWaveBusy} hasRead={settledAt !== null}
            onRefresh={triggerRefresh} label="Refresh dashboard"/>}
        />
      </div>

      {/* an idle lane is sr-only → out of flow, so it takes no section gap */}
      <div className="flex flex-col gap-section">
        {sharedFailure && (
          <PageErrorBanner sources={sharedFailure.sources} error={sharedFailure.error} onRetry={triggerRefresh}
            isBusy={isWaveBusy} focusTargetId={DASH_STATUS_ID}/>
        )}
        <AlarmLane
          alarms={alarms}
          onNav={onNav}
          updateState={updateState}
          updateJobState={updateJobState}
          onRefetchJob={refetchUpdateJob}
        />
        <StatusCard stats={stats} onRetry={retryStat} sharedSources={sharedSources}/>
        <WeekRow spendState={spendDaysState} outcomesState={outcomesState} heatmapState={heatmapState}
          onRetrySpend={() => loadRegion('spendDays')} onRetryHeatmap={() => loadRegion('heatmap')}
          sharedSources={sharedSources}/>
      </div>
    </div>
  );
}

// the harness reading is the shell's → its Retry re-polls the shell, every other region reloads itself
function getStatRetry(loadRegion, rereadHarness) {
  return (region) => (region === HARNESS_REGION ? rereadHarness() : loadRegion(region));
}

const NO_SHARED_SOURCES = Object.freeze([]);

// ≥2 sources failing on one cause (stats + week panels, unloaded or held) → one page banner carries the only Retry
// panels on another cause keep their own Retry → the stats' banner still stands without them
function getPageSharedFailure(stats, panels = []) {
  const statEntries = stats.map((stat) => ({ source: stat.source, error: stat.error }));
  return getSharedFailure([...statEntries, ...panels]) ?? getSharedFailure(statEntries);
}

// "Needs you" — one list card of alarm rows, worst first; no alarm → no card, no text, no space
// the polite region stays mounted so a later row is announced, and it announces each row → no row carries a role
function AlarmLane({ alarms, onNav, updateState, updateJobState, onRefetchJob }) {
  const isIdle = alarms.length === 0;
  return (
    <section className={isIdle ? 'sr-only' : undefined} aria-label="Needs you">
      <div aria-live="polite" className="flex flex-col gap-list">
        {alarms.length > 0 && (
          <div className="card dash-alarm-list">
            {alarms.map((alarm) => (alarm.id === 'install'
              ? <InstallAlarmRow key={alarm.id} alarm={alarm} updateState={updateState} updateJobState={updateJobState} onRefetchJob={onRefetchJob}/>
              : <AlarmLaneRow key={alarm.id} alarm={alarm} onNav={onNav}/>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

// the row holds why the last attempt did not start → it stands until the next attempt and leaves with the row
// the tone stays the alarm's: a refused start leaves the install as it was, so the worst-first order holds
function InstallAlarmRow({ alarm, updateState, updateJobState, onRefetchJob }) {
  const [actionError, setActionError] = useStateD(null);
  const shownAlarm = actionError === null ? alarm : { ...alarm, title: 'The update could not be started', detail: actionError };
  return (
    <AlarmLaneRow alarm={shownAlarm}>
      <UpdateBadge availabilityState={updateState} jobState={updateJobState} onRefetchJob={onRefetchJob}
        actionError={actionError} onActionError={setActionError}/>
    </AlarmLaneRow>
  );
}

// one alarm row — the amount-first title, an optional detail, then a Link to the owning page or the row's own control (children)
function AlarmLaneRow({ alarm, onNav, children }) {
  const actions = children || alarm.target ? (
    <>
      {children}
      {alarm.target && <Link href={`#${alarm.target}`} onClick={getDrillClick(alarm.target, onNav)}>{alarm.targetLabel}</Link>}
    </>
  ) : null;
  return <AlarmRow tone={alarm.tone} title={alarm.title} detail={alarm.detail} isHeld={alarm.isHeld} actions={actions}/>;
}

// each alarm the lane can raise, in tie order → its row id and builder
const ALARM_SOURCES = [
  { alarmId: 'harness', build: buildHarnessAlarm },
  { alarmId: 'outcomes', build: buildOutcomeAlarm },
  { alarmId: 'fleet', build: buildFleetAlarm },
  { alarmId: 'spend', build: buildSpendAlarm },
  { alarmId: 'install', build: buildInstallAlarm },
];

// the card outlives every recovery → a banner or stat Retry that leaves on success hands focus here
const DASH_STATUS_ID = 'dash-status';

const RESULTS_STAT_POINTER = 'the Failed or blocked stat above';

// One card, four stats (label, value, one context line); every counting rule and window behind one ⓘ
function StatusCard({ stats, onRetry, sharedSources = NO_SHARED_SOURCES }) {
  const noted = stats.filter((stat) => stat.notes?.length > 0);
  const items = stats.map((stat) => buildStatItem(stat, { onRetry, isRetryShared: sharedSources.includes(stat.source) }));
  return (
    <div id={DASH_STATUS_ID} aria-busy={stats.some((stat) => stat.isBusy) ? 'true' : undefined}>
      <Card title="Status" info={noted.length > 0 && <StatNotes stats={noted.map(buildStatNote)}/>} infoLabel="How these figures are read">
        <StatRow stats={items}/>
      </Card>
    </div>
  );
}

// stat model → one StatRow stat; the value is the Link to the owning screen once there is something to link
function buildStatItem(stat, { onRetry, isRetryShared }) {
  if (stat.status === 'loading') return { key: stat.id, label: getStatLabel(stat), isLoading: true, source: stat.source };
  return {
    key: stat.id, label: getStatLabel(stat), value: <StatValue stat={stat}/>, unit: stat.absent ? undefined : stat.unit,
    context: getStatContext(stat, { onRetry, isRetryShared }),
    href: `#${stat.target}`,
  };
}

// windows in labels read "7d"; prose spells "7 days"
function getStatLabel(stat) {
  return stat.window ? `${stat.label}, ${stat.window}` : stat.label;
}

// the one visible line: the builder's context or a banner pointer; the stat's own Retry rides it
function getStatContext(stat, { onRetry, isRetryShared }) {
  const isCovered = isRetryShared && stat.error != null;
  // a banner-carried outage is stated once, above → the value reads Not loaded, the line is the pointer alone
  const text = isCovered && stat.status === 'error' ? getNoticePointer() : stat.context;
  const hasRetry = Boolean(stat.canRetry) && !isRetryShared;
  if (!text && !hasRetry) return null;
  const line = <DayTokens>{text}</DayTokens>;
  return (
    <>
      {text && <span title={stat.cause ?? text}>{stat.isContextTripped ? <HeadStatus tone={stat.tone}>{line}</HeadStatus> : line}</span>}
      {hasRetry && (
        // a one-line box → the 24 hit area overhangs the context line, the card never grows
        <span className="one-line-box ml-control">
          <RetryButton onRetry={() => onRetry(stat.region)} isBusy={stat.isBusy} isInline focusTargetId={DASH_STATUS_ID}/>
        </span>
      )}
    </>
  );
}

// tones a stat may show → the glyph sits on the figure that tripped (the value, or the context line); the alarm list owns the sentence
const FIRING_TONES = new Set(['warn', 'crit']);

function StatValue({ stat }) {
  if (stat.absent) return <AbsentValue kind={stat.absent}/>;
  const figure = <span className={`whitespace-nowrap${stat.isBusy ? ' opacity-70' : ''}`}>{stat.value}</span>;
  if (!FIRING_TONES.has(stat.tone) || stat.isContextTripped) return figure;
  return <><ToneGlyph tone={stat.tone}/>{figure}</>;
}

// the card's one ⓘ — each stat's notes led by its label
function buildStatNote(stat) {
  return { key: stat.id, label: getStatLabel(stat), info: <DayTokens>{stat.notes.join(' ')}</DayTokens> };
}

// the week behind the status card → each panel states its own span (the strip 7 days, the results 7 days + today)
// results | runs by hour pair from xl (both this week's runs; the hour grid at its content width keeps its cells square) → Spend's strip spans the row below
function WeekRow({ spendState, outcomesState, heatmapState, onRetrySpend, onRetryHeatmap, sharedSources = NO_SHARED_SOURCES }) {
  return (
    <>
      <SplitRow ratio={hasHourGridSlot(heatmapState) ? 'rest:content' : '1:1'}>
        <WeekPanel id="dash-week-results" title="Task results" state={outcomesState} source="task results"
          note={`${OUTCOME.COUNTING_NOTE} ${RESULTS_PANEL_NOTE}`} isRetryShared={sharedSources.includes('task results')}
          render={(data) => <ResultPanel panel={buildResultPanel(data)}/>}/>
        <WeekPanel id="dash-week-hours" title="Runs by hour" state={heatmapState} source="runs by hour"
          note={(data) => <HourGridNote grid={data ? buildHourGrid(data) : null}/>} onRetry={onRetryHeatmap} isRetryShared={sharedSources.includes('runs by hour')}
          render={(data) => <HourGrid grid={buildHourGrid(data)}/>}/>
      </SplitRow>
      <WeekPanel id="dash-week-spend" title="Spend per day" state={spendState} source="daily spend" onRetry={onRetrySpend}
        isRetryShared={sharedSources.includes('daily spend')}
        render={(data) => <SpendStrip strip={buildSpendStrip(data.points)}/>}/>
    </>
  );
}

// the content-width column is the grid's → a settled read with no grid (failed, or no runs) splits the row evenly
// a read still loading keeps the grid's column, so the usual arrival of a grid shifts nothing
function hasHourGridSlot(state) {
  const view = getPanelView(state);
  if (view === 'loading') return true;
  return view !== 'error' && buildHourGrid(state.data).total > 0;
}

// a panel without onRetry shares its source with a stat → the stat speaks for the failure, the panel only points to it
// note: a sentence, or (data | null) → the drawer body, so a fact read from the payload joins the method it qualifies
function WeekPanel({ id, title, state, source, onRetry, render, note = null, isRetryShared = false }) {
  const view = getPanelView(state);
  const hasData = view === 'ready' || view === 'held';
  const info = note && (typeof note === 'function' ? note(hasData ? state.data : null) : <p className="fs-body">{note}</p>);
  // a held reading says Last known in plain words beside the title, never a badge
  return (
    <section id={id} aria-label={title} aria-busy={state.busy ? 'true' : undefined}>
      <Card title={title} sub={view === 'held' ? LAST_KNOWN_TEXT : null} info={info}>
        <Stack gap="list">
          {view === 'loading' && <LoadingPlaceholder label={title.toLowerCase()}/>}
          <PanelFailure id={id} view={view} state={state} source={source} onRetry={onRetry} isRetryShared={isRetryShared}/>
          {hasData && render(state.data)}
        </Stack>
      </Card>
    </section>
  );
}

// held data whose latest read failed → 'held', the same last-known rule markHeldStat applies to the stats
function getPanelView(state) {
  const view = getRegionView(state);
  return view === 'ready' && state.error != null ? 'held' : view;
}

// a failure the page banner carries points up to it → one cause, one Retry
// held → the head already says Last known and names the panel, so the body is one bare line
function PanelFailure({ id, view, state, source, onRetry, isRetryShared }) {
  if (view !== 'error' && view !== 'held') return null;
  if (!onRetry || isRetryShared) {
    const lead = view === 'held' ? "Couldn't refresh" : 'Not loaded';
    return <p className="fs-meta text-dim">{getNoticePointer(lead, isRetryShared ? undefined : RESULTS_STAT_POINTER)}</p>;
  }
  const retry = <RetryButton onRetry={onRetry} isBusy={state.busy} isInline focusTargetId={id}/>;
  if (view === 'held') return <AlertCard tone="neutral" surface="bare" title="Couldn't refresh." actions={retry}/>;
  const copy = getErrorCopy(state.error, source);
  return <AlertCard tone="crit" surface="bare" title={copy.sentence} body={copy.next} details={copy.detail} actions={retry}/>;
}

// a week panel's one sub-line: its span, then its count when it has one; the window itself sits in the stat labels
// no span (a payload without window dates) → the count alone
function SpanLine({ span, children }) {
  if (span == null) return <p className="fs-meta text-dim">{children}</p>;
  return <p className="fs-meta text-dim"><DayTokens>{span}</DayTokens>{children != null && <> · {children}</>}</p>;
}

// the server zero-fills each day → no points at all means no window to state
function SpendStrip({ strip }) {
  if (strip.bars.length === 0) return <p className="fs-meta text-dim">No spend recorded</p>;
  const max = Math.max(...strip.bars.map((bar) => bar.cost)) || 1;
  const formatCost = getMoneyColumnFormat(strip.bars.map((bar) => bar.cost));
  return (
    <>
      <SpanLine span={strip.span}/>
      <ol className="grid grid-cols-7 gap-label-inline" aria-label={`Spend per day, ${strip.span}`}>
        {strip.bars.map((bar) => (
          <li key={bar.date} className="flex flex-col items-center gap-stack min-w-0">
            <span className="fs-meta tabular-nums whitespace-nowrap">{formatCost(bar.cost)}</span>
            <div className="dash-strip-track w-full flex items-end text-data" aria-hidden="true">
              {bar.cost > 0 && <div className={`w-full ${bar.isPartial ? 'dash-strip-partial' : 'dash-strip-bar'}`}
                style={{ height: `${Math.max(2, (bar.cost / max) * 100)}%` }}/>}
              <span className="dash-strip-base" data-chart-baseline=""/>
            </div>
            <span className="fs-meta text-dim whitespace-nowrap">{bar.isPartial ? 'Today, so far' : formatDay(bar.date)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

// a result's bar is a quantity → the data colour; the label word (ui.jsx RESULT_META) names the result
// the breakage group under the result rows → a block gap marks the boundary
function ResultPanel({ panel }) {
  const subLine = <SpanLine span={panel.span}>{formatInt(panel.writerTotal)} task results</SpanLine>;
  if (panel.writerTotal <= 0) return subLine;
  return (
    <>
      {subLine}
      <Stack gap="block">
        <ul className="flex flex-col gap-list">
          {panel.rows.map((row) => (
            <li key={row.result} className="dash-result-row gap-label-inline fs-body">
              <span>{resolveResultMeta(row.result).label}</span>
              <div aria-hidden="true">
                <div className="dash-result-fill text-data" style={{ width: `${(row.count / panel.writerTotal) * 100}%` }}/>
              </div>
              <span className="tabular-nums text-right">{formatInt(row.count)}</span>
              <span aria-hidden="true" className="link-arrow invisible">→</span>
            </li>
          ))}
        </ul>
        <BreakageAgents agents={panel.agents}/>
      </Stack>
    </>
  );
}

// the whole row is one Link → name left, count and the Link's arrow right
function BreakageAgents({ agents }) {
  if (agents.length === 0) return <p className="fs-meta text-dim">No agent had a failed or blocked run.</p>;
  return (
    <Stack gap="list">
      <h3 className="fs-meta text-dim">Most failed or blocked</h3>
      <ul className="flex flex-col gap-list">
        {agents.map((row) => (
          <li key={row.agent} className="flex fs-body">
            {/* a real href, not onNav → the query reaches the Task results filter through hashchange */}
            <Link href={getAgentOutcomesHref(row.agent)} className="inline-target flex-1 min-w-0 gap-label-inline"
              aria-label={`${row.agent}: ${formatInt(row.count)} failed or blocked — open its task results`}>
              <span className="flex-1 min-w-0 truncate">{row.agent}</span>
              <span className="tabular-nums">{formatInt(row.count)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Stack>
  );
}

function getAgentOutcomesHref(agent) {
  return `#outcomes?agent=${encodeURIComponent(agent)}&days=7`;
}

const HOUR = {
  OF_DAY: Array.from({ length: 24 }, (_, hour) => hour),
  TICKS: new Set([0, 6, 12, 18]),
  STEPS: [1, 2, 3, 4],
  // the heatmap counts differently from the results panel beside it → it states its own basis
  GRID_BASIS: 'Counts every recorded run, including ones the harness rebuilt. Runs in a quarantined window are left out.',
};

function HourGrid({ grid }) {
  const subLine = <SpanLine span={grid.span}>{formatInt(grid.total)} runs</SpanLine>;
  if (grid.total <= 0) return subLine;
  return (
    <>
      {subLine}
      <div role="img" aria-label={describeHourGrid(grid)} className="dash-hour-grid gap-chart-cell fs-meta text-dim">
        {grid.rows.map((row) => (
          <React.Fragment key={row.day}>
            <span className="whitespace-nowrap leading-none" title={row.fold ?? undefined}>{row.fold ? `${row.day} ×2` : row.day}</span>
            {row.counts.map((count, hour) => (
              <span key={hour} className="dash-hour-cell" data-heat={getHeatStep(count, grid.max)}
                title={`${getRowLabel(row)} ${formatHour(hour)} — ${formatInt(count)} runs`}/>
            ))}
          </React.Fragment>
        ))}
        <span/>
        {HOUR.OF_DAY.map((hour) => <span key={hour} className="dash-hour-tick leading-none">{HOUR.TICKS.has(hour) ? formatHourTick(hour) : ''}</span>)}
      </div>
      {/* the img label already states range and peak → the key is for the eye only */}
      <div className="dash-hour-key flex items-center gap-label mt-label fs-meta text-dim" aria-hidden="true">
        <span>0</span>
        <span className="dash-hour-swatch" data-heat={0}/>
        <span>1</span>
        <span className="flex gap-chart-cell">
          {HOUR.STEPS.map((step) => <span key={step} className="dash-hour-swatch" data-heat={step}/>)}
        </span>
        <span>{formatInt(grid.max)} runs per hour{grid.folds.length > 0 && ' · ×2 = two dates summed'}</span>
      </div>
    </>
  );
}

// the ⓘ drawer — the basis and the window's date count; the weekday fold once the payload names a doubled weekday
function HourGridNote({ grid }) {
  return (
    <>
      <p className="fs-body">{HOUR.GRID_BASIS}{grid?.dateCount ? ` Covers ${grid.dateCount} calendar dates.` : ''}</p>
      {grid?.folds.length > 0 && (
        <p className="fs-body">
          {grid.folds.map((row) => (
            <React.Fragment key={row.day}><NoWrap>{`${row.day} ×2`}</NoWrap>{` sums ${row.fold}. `}</React.Fragment>
          ))}Runs are counted by weekday.
        </p>
      )}
    </>
  );
}

// linear in the count, as the ramp always was → 0 = no run, 1–4 = the --heat-N step
function getHeatStep(count, max) {
  if (count <= 0) return 0;
  return Math.max(1, Math.ceil((HOUR.STEPS.length * count) / max));
}

function getRowLabel(row) {
  return row.fold ? `${row.day} (${row.fold})` : row.day;
}

function formatHour(hour) {
  return `${formatHourTick(hour)}:00`;
}

// a 20px column fits two digits, not HH:00 → the tooltip keeps the full hour
function formatHourTick(hour) {
  return String(hour).padStart(2, '0');
}

function describeHourGrid(grid) {
  const { peak } = grid;
  return `Runs by hour${grid.span ? `, ${grid.span}` : ''}: busiest ${getRowLabel(peak)} ${formatHour(peak.hour)} with ${formatInt(peak.count)} runs`;
}

// a plain click routes in-app; a modified or middle click is left to the browser → a new tab
function getDrillClick(target, onNav) {
  return (event) => {
    const isModified = event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (isModified) return;
    event.preventDefault();
    onNav(target);
  };
}

// 0. Update control — renders the self-update notice as a compact 3-state toolbar badge.
//   Single atomic apply: yellow "Update available <target>" (click) → updating (spinner) → green "✓ <version>" (persistent
//   resting). Driven by polling availability (/api/dashboard/update-status) + update-job (/api/dashboard/update-job) ·
//   the {mode:'apply'} POST contract and job poll are unchanged. The 4 states share a shape (Badge) — only tone/leading icon/text/interaction
//   change per state (not a colour-only signal: the leading Icon dual-encodes shape+color). An in-progress job past the heartbeat is stalled →
//   degrades to failed (crit, click = retry) (no permanent spinner). A non-actionable verdict (unknown/source-dev) + no job → null (no signal).
function UpdateBadge({ availabilityState, jobState, onRefetchJob, actionError, onActionError }) {
  const [phase, setPhase] = useStateD('idle');  // idle | working (apply POST in flight, optimistic updating)

  const job = readUpdateJob(jobState);

  const view = deriveUpdateView({
    availabilityStatus: availabilityState.status,
    availabilityData: availabilityState.data,
    job,
    phase,
    actionError,
    now: Date.now(),
    staleMs: UPDATE_STALE_MS,
  });

  // Poll only in the updating view — clear the interval on completed/failed/current (blocks an endless spinner + pointless polling).
  //   The poll updates the parent jobState → re-render → now advances → stale (→ failed) verdict.
  const isPolling = view.kind === 'updating';
  useEffectD(() => {
    if (!isPolling) return undefined;
    const timer = setInterval(() => onRefetchJob(), UPDATE_POLL_MS);
    return () => clearInterval(timer);
  }, [isPolling, onRefetchJob]);

  // Single atomic apply — applies immediately. The success response is a single status:'enqueued' result, unified into the job poll
  //   (the route reserves without a pre-check, so an install that is already current also gets a job). single_active (409) hands
  //   over to showing the live job; any other error becomes a crit failed badge (click = re-apply) and its reason goes to the row.
  const startApply = useCallbackD(async () => {
    onActionError(null);
    setPhase('working');

    const res = await postUpdate({ mode: 'apply' });
    setPhase('idle'); // end optimistic working — the following branches hand over to failed/current/job-poll.

    if (!res.ok) {
      // 409 single_active — an update is already reserved → hand over to showing the live job instead of an error.
      if (res.status === 409 && res.data && res.data.error === 'single_active') {
        onRefetchJob();
        return;
      }
      onActionError(mutationErrorMessage(res.status, res.data));
      return;
    }
    // status:'enqueued' — decoupled job started. The poll takes over the progress state.
    onRefetchJob();
  }, [onRefetchJob, onActionError]);

  if (view.kind === 'hidden') return null;

  const availabilityData = availabilityState.data;
  const isAlert = view.kind === 'failed';

  let cluster;
  switch (view.kind) {
    // available — yellow (warn) clickable badge. Shows only the target version (e.g. "Update available 1.0.1", not "1.0.0 → 1.0.1"). Click = startApply.
    case 'available': {
      const latest = (availabilityData && availabilityData.latest_version) || 'latest';
      cluster = (
        <Badge role="status" tone="warn" icon interactive title={`Update to ${latest}`} onClick={startApply}>
          Update available {latest}
        </Badge>
      );
      break;
    }
    // updating — the spinner (shape + motion = tone carrier) sits as the leading glyph inside the pill. As in the other states, the symbol is inside the badge. Not clickable (span → inherently inactive).
    case 'updating': {
      // apply POST in flight → the newest job row is still an earlier update's
      const target = phase === 'working' ? null : getJobVersion(job);
      cluster = (
        <Badge role="status" tone="neutral" glyph={false}>
          <Icon name="refresh" size={11} className="text-info ga-spin"/> {target ? `Updating ${target}` : 'Updating'}
        </Badge>
      );
      break;
    }
    // current — green (ok) persistent resting badge. Same idiom as the adjacent "All clear" (check icon + --dim version label).
    //   completed job → target_version, otherwise (availability current) → local_version. The ✓ is drawn by icon=true (no literal).
    case 'current': {
      const version = (job && job.status === 'completed' && getJobVersion(job))
        || (availabilityData && availabilityData.local_version)
        || '';
      cluster = <Badge role="status" tone="ok" icon>{version}</Badge>;
      break;
    }
    // failed — crit clickable badge (retry). Folds actionError / job failed / stalled in-progress into one. Not a dead end.
    case 'failed':
      cluster = (
        <Badge role="status" tone="crit" icon interactive title="Retry update" onClick={startApply}>
          Update failed
        </Badge>
      );
      break;
    default:
      return null;
  }

  // The icon is aria-hidden (Badge default) → an aria-live wrapper announces the label text (updating→current transition notice; Badge itself has no DOM role).
  //   failed = role=alert (assertive), otherwise = role=status (polite). The wrapper's inline-flex aligns the updating spinner+badge cluster.
  return (
    <span
      role={isAlert ? 'alert' : 'status'}
      aria-live={isAlert ? 'assertive' : 'polite'}
      className="inline-flex items-center">
      {cluster}
    </span>
  );
}

// UpdateBadge state machine (pure) — 5 kinds: hidden | available | updating | current | failed.
//   Priority: actionError → failed · working phase → updating (optimistic) · the newest job (getJobKind) until the
//   availability read outdates it (isJobOutdated) · availability (update-available→available / current→current[resting]) ·
//   else hidden. The job has no age gate: a version ends it, so a lagging update-available never reopens a finished update.
function deriveUpdateView(args) {
  const { availabilityStatus, availabilityData, job, phase, actionError, now, staleMs } = args;

  if (actionError) return { kind: 'failed' };
  if (phase === 'working') return { kind: 'updating' };

  const availability = availabilityStatus === 'ready' ? availabilityData : null;
  const jobKind = getJobKind(job, now, staleMs);
  if (jobKind && !isJobOutdated(jobKind, job, availability)) return { kind: jobKind };

  if (availability?.status === 'update-available') return { kind: 'available' };
  if (availability?.status === 'current') return { kind: 'current' };
  return { kind: 'hidden' };
}

// the view a job row asks for on its own; a stalled in-progress degrades to failed
function getJobKind(job, now, staleMs) {
  if (job?.status === 'completed') return 'current';
  if (job?.status === 'failed') return 'failed';
  if (job?.status !== 'in-progress') return null;
  const heartbeat = Date.parse(job.heartbeat_at);
  const age = Number.isNaN(heartbeat) ? Infinity : now - heartbeat;
  return age > staleMs ? 'failed' : 'updating';
}

/**
 * Whether the version check ends the view the newest job asks for.
 * - finished → ends once a newer release is out
 * - failed or stalled → ends once the install has reached its target
 * - failed or stalled before it learned a target → hidden while the install is current, back with the next release
 *
 * ponytail: the page cannot tell the release such a job was for from a later one → needs the apply route to store
 * the release known at the start instead of the placeholder
 */
function isJobOutdated(jobKind, job, availability) {
  if (!availability || jobKind === 'updating') return false;
  const target = getJobVersion(job);
  if (jobKind === 'current') return compareReleases(availability.latest_version, target) > 0;
  if (target === null) return availability.status === 'current';
  return compareReleases(target, availability.local_version) <= 0;
}

const RELEASE_VERSION = /^v?(\d+\.\d+\.\d+)$/;

/**
 * Release order as a sign: < 0 when `a` is older. NaN when either is no plain release version ('unknown', a
 * pre-release) → every comparison on it is false, so an unreadable version never outdates a job.
 */
function compareReleases(a, b) {
  const [left, right] = [a, b].map((version) => RELEASE_VERSION.exec(version)?.[1]);
  return left && right ? left.localeCompare(right, 'en', { numeric: true }) : NaN;
}

// The displayable release version of a job row — the placeholder and empty values are null. Callers fall back to a version-less label on null.
function getJobVersion(job) {
  const version = job && job.target_version;
  if (!version || version === UPDATE_PENDING_VERSION) return null;
  return version;
}

// POST /api/dashboard/update — JSON body (mode: 'apply'). Normalised to { ok, status, data } (network
//   failures are absorbed into the typed shape too).
async function postUpdate(body) {
  try {
    const res = await fetch(UPDATE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { error: 'network', reason: err && err.message ? err.message : String(err) } };
  }
}

// Server error taxonomy → user wording (mirrors types/dashboard.ts UpdateMutationErrorBody).
function mutationErrorMessage(status, data) {
  const code = data && data.error;
  const reason = data && data.reason;
  if (code === 'single_active')    return 'Another update is already in progress.';
  if (code === 'claude_unresolved') return "The updater couldn't find the tool it needs on this host.";
  if (code === 'enqueue_failed')   return reason ? `Couldn't start the update job: ${reason}` : "Couldn't start the update job.";
  if (code === 'network')          return reason ? `Network error: ${reason}` : 'Network error.';
  if (reason)                      return String(reason);
  return `Request failed (HTTP ${status}).`;
}

// ── Pure builders (the lane union and the stat row) ──

// the lane union — one row per firing Status-card source + the install state; a firing stat shows only its glyph,
// so its sentence lives here. Learning · Wiki · Models alarms ride their own nav counts
/** @param sources - the region states by key (harness, outcomesState, agentsState, costState, updateState), plus `installKind` */
function buildAlarms(sources) {
  const rows = ALARM_SOURCES.flatMap(({ alarmId, build }) => {
    const row = build(sources);
    return row ? [{ id: alarmId, ...row }] : [];
  });
  return rows.sort((a, b) => (SEVERITY_RANK[b.tone] || 0) - (SEVERITY_RANK[a.tone] || 0));
}

// down parts → crit; otherwise parts needing attention → warn, in the System map's word for a warning part;
// the count and the parts read as one line, a long list wrapping between names
function buildHarnessAlarm({ harness }) {
  if (!harness || harness.status !== 'ready') return null;
  const isDown = harness.downNames.length > 0;
  const names = isDown ? harness.downNames : harness.cautionNames;
  if (names.length === 0) return null;
  return {
    tone: isDown ? 'crit' : 'warn',
    title: `${names.length} system ${describePartState(names.length, isDown)}: ${joinPartNames(names)}`,
    isHeld: hasHeldPartRead(harness),
    target: 'architecture',
    targetLabel: 'System map',
  };
}

function describePartState(count, isDown) {
  if (isDown) return count === 1 ? 'part is down' : 'parts are down';
  return count === 1 ? 'part needs attention' : 'parts need attention';
}

// the Task results stat's rule, worded: the tripped line's share and its count — the thresholds stay behind the stat's ⓘ
function buildOutcomeAlarm({ outcomesState }) {
  if (outcomesState?.data == null) return null;
  const rate = resolveOutcomeRate(outcomesState.data);
  if (!FIRING_TONES.has(rate.tone)) return null;
  const isCrit = rate.tone === 'crit';
  const count = isCrit ? rate.breakage : rate.openCaveats;
  const share = getSharePct(count, rate.writerTotal);
  return {
    tone: rate.tone,
    title: `${share} of task results ${isCrit ? 'failed or blocked' : 'have open caveats'} in the last 7 days`,
    detail: `${formatInt(count)} of ${formatInt(rate.writerTotal)} task results`,
    isHeld: outcomesState.error != null, target: 'outcomes', targetLabel: 'Task results',
  };
}

// the Fleet stat's breaker reading, worded: suspension first, a streak beside it as the detail
function buildFleetAlarm({ agentsState }) {
  const breaker = agentsState?.data == null ? null : getBreakerCounts(agentsState.data);
  if (!breaker || (breaker.suspended === 0 && breaker.streak === 0)) return null;
  const isCrit = breaker.suspended > 0;
  return {
    tone: isCrit ? 'crit' : 'warn',
    title: isCrit ? describeAgentCount(breaker.suspended, 'suspended') : describeAgentCount(breaker.streak, 'on a failing streak'),
    detail: isCrit && breaker.streak > 0 ? describeStreak(breaker.streak) : null,
    isHeld: agentsState.error != null, target: 'agents', targetLabel: 'Agents',
  };
}

function describeAgentCount(count, state) {
  return `${formatInt(count)} ${count === 1 ? 'agent is' : 'agents are'} ${state}`;
}

function describeStreak(streak) {
  return `${streak === 0 ? 'None' : formatInt(streak)} on a failing streak`;
}

function buildSpendAlarm({ costState }) {
  const spend = resolveSpendPace(costState);
  if (spend.status !== 'hot') return null;
  return { tone: 'warn', ...describeSpendAlarm(spend), isHeld: costState?.error != null, target: 'cost', targetLabel: 'Cost & usage' };
}

function buildInstallAlarm({ installKind }) {
  if (installKind !== 'available' && installKind !== 'failed') return null;
  const isFailed = installKind === 'failed';
  return {
    tone: isFailed ? 'crit' : 'warn',
    title: isFailed ? 'The last update did not finish' : 'An update is ready to apply',
    detail: null,
    target: null,
    targetLabel: null,
  };
}

// the failure count feeds failCount1h only, never downNames → its failed read leaves the down-part reading fresh
const FAILURE_COUNT_SOURCE = 'the failure count'; // app.jsx → HARNESS_SOURCES.kpiState.label

function hasHeldPartRead(harness) {
  return (harness.unreadSources ?? []).some((source) => source !== FAILURE_COUNT_SOURCE);
}

// Whether today's running total (so-far) or the daily pace crosses the cut of the 7-day daily average — same payload and same cut as the Cost screen.
// Basis 0 → 'no-basis' (no fake +100%) · not received → 'unavailable'.
function resolveSpendPace(costState) {
  if (!costState || costState.status !== 'ready') return { status: 'unavailable', today: null, basis: null, pace: null };
  const k = costState.data || {};
  const today = Number(k.today_cost_usd) || 0;
  // pace = daily extrapolation of the 3h burn — looking only at so-far, early-hour overheating would show only once the day ends.
  const pace = (Number(k.burn_rate_3h_usd_per_hour) || 0) * 24;
  const basis = (Number(k.window_7d_cost_usd) || 0) / SPEND_BASELINE_DAYS;
  if (basis <= 0) return { status: 'no-basis', today, basis, pace };
  const cut = basis * SPEND_PACE_CUT;
  return { status: today >= cut || pace >= cut ? 'hot' : 'normal', today, basis, pace };
}

// the four stats — a pure transform apart from the render, so tests pin each payload state as it is
function buildStats({ harness, costState, agentsState, outcomesState, isHarnessBusy = false }) {
  const busyByRegion = {
    outcomes: outcomesState?.busy, agents: agentsState?.busy, cost: costState?.busy, [HARNESS_REGION]: isHarnessBusy,
  };
  const stats = [
    buildHarnessStat(harness),
    markHeldStat(buildOutcomeStat(outcomesState), outcomesState),
    markHeldStat(buildFleetStat(agentsState), agentsState),
    markHeldStat(buildSpendStat(costState, harness), costState),
  ];
  // a first load is 'loading', not a refresh → only held data dims while its region re-reads
  return stats.map((stat) => ({
    ...stat,
    isBusy: stat.status !== 'loading' && Boolean(busyByRegion[stat.region]),
  }));
}

// a read that could not run leaves its alarm unchecked → the unknown glyph on its line, the lane's one statement of it
const UNREAD_LINE = Object.freeze({ tone: 'unknown', isContextTripped: true });

// held data whose latest read failed → Last known on the context line + own Retry; its error joins the shared-outage check
// the failed refresh → the line's title and the card's ⓘ · shared freshness rule → a held warn/crit keeps its alarm, a held all-clear reads unknown
function markHeldStat(stat, state) {
  if (stat.status === 'loading' || stat.status === 'error' || state?.error == null) return stat;
  const isAlarm = FIRING_TONES.has(stat.tone);
  const cause = getHeldCause(stat.source);
  return {
    ...stat, ...(isAlarm ? { isContextTripped: false } : UNREAD_LINE), isHeld: true, error: state.error, canRetry: true,
    context: LAST_KNOWN_TEXT, cause, notes: [`${cause}.`, ...stat.notes],
  };
}

// stat 1 — harness parts. the denominator is the parts the shell polled, or every part once a cold failure lost some:
// an unread part never counts as healthy
function buildHarnessStat(harness) {
  const base = {
    id: 'harness', label: 'System parts', region: HARNESS_REGION, target: 'architecture', source: 'system parts', notes: [],
  };
  if (harness && harness.status === 'loading') {
    return { ...base, status: 'loading', tone: 'neutral', value: null, context: null };
  }
  if (harness && harness.status !== 'ready' && harness.error != null) {
    return buildFailedStat(base, harness.error);
  }
  if (!harness || harness.status !== 'ready') {
    // not a region fetch error → never joins the page banner, so the stat keeps its own Retry
    return { ...base, ...UNREAD_LINE, status: 'unavailable', value: null, absent: 'not-loaded', context: 'System parts unavailable.', canRetry: true };
  }
  return { ...base, ...describeHarnessReading(harness), status: 'ready', error: harness.error ?? null };
}

// down parts are the alarm row's to name → the context line carries coverage, or the source a failed read left unread
function describeHarnessReading(harness) {
  const downCount = harness.downNames.length;
  const isPartlyUnread = (harness.unreadSources ?? []).length > 0;
  const lostCount = isPartlyUnread ? harness.partsTotal - harness.partsChecked : 0;
  const partCount = lostCount > 0 ? harness.partsTotal : harness.partsChecked;
  const coverage = describeHarnessCoverage(harness, isPartlyUnread);
  const reading = {
    ...getHarnessVerdict(harness, isPartlyUnread, coverage),
    value: downCount > 0 ? `${downCount} of ${partCount} down` : `${harness.partsOk} of ${partCount} up`,
    canRetry: isPartlyUnread,
  };
  if (!isPartlyUnread) return reading;
  const unread = describeUnread(harness, lostCount);
  return { ...reading, ...unread, notes: [`${coverage}.`, `${unread.cause}.`] };
}

// a known fault keeps crit, a known caution warn; otherwise an unread source withholds the healthy verdict
// a down part trips the value → the line goes empty; a caution trips the line, which names it — coverage behind ⓘ
function getHarnessVerdict(harness, isPartlyUnread, coverage) {
  if (harness.downNames.length > 0) return { tone: 'crit', context: null, notes: [`${coverage}.`] };
  const cautionCount = harness.cautionNames.length;
  if (cautionCount > 0) {
    const context = `${joinPartNames(harness.cautionNames)} ${cautionCount === 1 ? 'needs' : 'need'} attention`;
    return { tone: 'warn', isContextTripped: true, context, notes: [`${coverage}.`] };
  }
  return { ...(isPartlyUnread ? UNREAD_LINE : { tone: 'ok' }), context: coverage, notes: [] };
}

// the held line's shape → the state alone on the line, every unread source in the title and the ⓘ note
function describeUnread(harness, lostCount) {
  const sources = harness.unreadSources.join(' · ');
  if (lostCount === 0) return { context: LAST_KNOWN_TEXT, cause: getHeldCause(sources) };
  const context = `${formatInt(lostCount)} not read`;
  return { context, cause: `${context} — couldn't read ${sources}` };
}

// an unpolled part never reads as one more down part
// a failed read leaves parts unjudged too, indistinguishable in the fold → then no part is credited to the System map
function describeHarnessCoverage(harness, isPartlyUnread) {
  if (harness.uncheckedNames.length === 0) return `All ${formatInt(harness.partsChecked)} checked`;
  const counted = `${formatInt(harness.partsChecked)} of ${formatInt(harness.partsTotal)}`;
  if (isPartlyUnread) return `${counted} read this time`;
  return `${counted} checked here; ${joinPartNames(harness.uncheckedNames)} on the System map`;
}

// U+2011 non-breaking hyphen → a name like glass-atrium-wiki-curator never wraps mid-name in a narrow line
function joinPartNames(names) {
  return names.map((name) => name.replace(/-/g, '\u2011')).join(' · ');
}

// before the first read → loading; a failure with no data → failed; anything else → null, the builder reads the data
// a cold error stays 'error' through its Retry (getRegionView) → the focused Retry never becomes a loader
function buildPendingStat(base, state) {
  const view = state ? getRegionView(state) : 'loading';
  if (view === 'loading') return { ...base, status: 'loading', tone: 'neutral', value: null, context: null };
  if (view === 'error') return buildFailedStat(base, state.error);
  return null;
}

// the shared error copy on the stat's own line; what to do next and the raw answer ride the card's ⓘ
function buildFailedStat(base, error) {
  const copy = getErrorCopy(error, base.source);
  return {
    ...base, ...UNREAD_LINE, status: 'error', value: null, absent: 'not-loaded', context: copy.sentence,
    notes: [copy.next, copy.detail].filter(Boolean), error, canRetry: true,
  };
}

// stat 2 — task results over 7 days. verdict and alert lines come from the shared ui.jsx rule (Task results' own denominator)
function buildOutcomeStat(outcomesState) {
  const base = {
    id: 'outcomes', label: 'Failed or blocked', window: '7d', target: 'outcomes', region: 'outcomes', source: 'task results', notes: [],
  };
  const pending = buildPendingStat(base, outcomesState);
  if (pending) return pending;
  const rate = resolveOutcomeRate(outcomesState.data);
  const trend = describeOutcomeTrend(rate, outcomesState.data?.prior_window);
  return {
    ...base, status: OUTCOME.STAT_STATUS[rate.status], tone: rate.tone,
    value: describeOutcomeValue(rate), unit: rate.status === 'low-n' ? `of ${formatInt(rate.writerTotal)}` : undefined,
    absent: isOutcomeJudgeable(rate) ? undefined : 'none', context: describeOutcomeContext(rate),
    isContextTripped: rate.tone === 'warn',
    notes: [...describeOutcomeLines(rate), ...(trend ? [`${trend}.`] : []), OUTCOME.COUNTING_NOTE],
  };
}

const OUTCOME = {
  // verdict → stat status. low-n is not ready — too small a sample never reads as healthy
  STAT_STATUS: {
    unavailable: 'unavailable', empty: 'empty', 'low-n': 'unavailable', ok: 'ready', warn: 'ready', crit: 'ready',
  },
  JUDGED: new Set(['ok', 'warn', 'crit']),
  COUNTING_NOTE: 'Counts only task results agents reported themselves.',
};
// the panel beside the stat counts every result → its ⓘ says how the stat's caveat figure differs
const RESULTS_PANEL_NOTE = 'The Failed or blocked stat counts the same task results. Its caveat figure counts open caveats only.';

// empty or no writer-reported outcome → known to hold nothing (absent 'none'), the share has no denominator
function isOutcomeJudgeable(rate) {
  return rate.status === 'low-n' || OUTCOME.JUDGED.has(rate.status);
}

// low-n → the count the label names, its sample as the unit; too few for a share
function describeOutcomeValue(rate) {
  if (rate.status === 'low-n') return formatInt(rate.breakage);
  if (!isOutcomeJudgeable(rate)) return null;
  return getSharePct(rate.breakage, rate.writerTotal);
}

function describeOutcomeContext(rate) {
  if (rate.status === 'unavailable') return 'No task results to judge.';
  if (rate.status === 'empty') return 'No task results recorded';
  if (rate.status === 'low-n') return 'too few to judge';
  // the failed share tripped → the value carries the glyph, the alarm row the count; open caveats tripped → the line names them
  if (rate.tone === 'crit') return null;
  if (rate.tone === 'warn') return `${formatInt(rate.openCaveats)} of ${formatInt(rate.writerTotal)} with open caveats`;
  return `${formatInt(rate.breakage)} of ${formatInt(rate.writerTotal)} task results`;
}

// the alert lines and the caveat share → behind ⓘ, beside the counting rule
function describeOutcomeLines(rate) {
  if (rate.status === 'low-n') return [`Needs ${LOW_N_MIN} task results to judge.`];
  if (!OUTCOME.JUDGED.has(rate.status)) return [];
  const caveats = `Open caveats ${getSharePct(rate.openCaveats, rate.writerTotal)} (${formatInt(rate.openCaveats)})`;
  return [
    `Alarm at ${formatAlertLine(OUTCOME_BREAKAGE_CRIT_SHARE)}.`,
    `${caveats}, alarm at ${formatAlertLine(OUTCOME_OPEN_CAVEAT_WARN_SHARE)}.`,
  ];
}

// shares, never counts → a busier week at the same failure rate reads level
function describeOutcomeTrend(rate, prior) {
  if (!prior || !OUTCOME.JUDGED.has(rate.status)) return null;
  const priorRange = formatDayRange(prior);
  const priorRate = resolveOutcomeRate(prior);
  if (!OUTCOME.JUDGED.has(priorRate.status)) return `No comparison — too few task results in ${priorRange}`;
  const points = (rate.breakage / rate.writerTotal - priorRate.breakage / priorRate.writerTotal) * 100;
  const change = Math.abs(points) < 0.05 ? 'Level' : `${points > 0 ? 'Up' : 'Down'} ${formatDecimal(Math.abs(points))} pts`;
  return `${change} since ${formatDay(prior.period_end)} vs ${getSharePct(priorRate.breakage, priorRate.writerTotal)} in ${priorRange}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// server-anchored YYYY-MM-DD → MM-DD; never re-derived from the browser clock
const formatDay = formatKstDay;

function formatAlertLine(share) {
  return formatPct(share * 100);
}

// headline share without its counts → the value stays on one line; the counts ride the context line
// callers pass a writer total past the low-n gate → the denominator is never 0
function getSharePct(numerator, denominator) {
  return formatPct((numerator / denominator) * 100);
}

// stat 3 — fleet. headline = suspended agents from the circuit-breaker summary; an unloaded breaker is unavailable, never 0
function buildFleetStat(agentsState) {
  const base = { id: 'fleet', label: 'Agents', window: '7d', target: 'agents', region: 'agents', source: 'agents', notes: [] };
  const pending = buildPendingStat(base, agentsState);
  if (pending) return pending;
  const breaker = getBreakerCounts(agentsState.data);
  if (!breaker) {
    return { ...base, ...UNREAD_LINE, status: 'unavailable', value: null, absent: 'not-loaded', context: 'Suspension state unavailable.' };
  }
  const { suspended, streak } = breaker;
  const tone = suspended > 0 ? 'crit' : streak > 0 ? 'warn' : 'ok';
  const meta = agentsState.data.meta;
  const notes = [describeFleetReach(Number(meta.total_agents), Number(meta.circuit_breaker.registry_agents)), describeBusiestAgent(agentsState.data.agents?.[0])];
  return {
    // a suspension trips the value → the line stays empty; a streak alone trips the line, which names it
    ...base, status: 'ready', tone, value: formatInt(suspended), unit: 'suspended', context: tone === 'crit' ? null : describeStreak(streak),
    isContextTripped: tone === 'warn',
    notes: notes.filter(Boolean),
  };
}

// an unloaded breaker → null, never a zero suspended
function getBreakerCounts(data) {
  const breaker = data?.meta?.circuit_breaker;
  const suspended = Number(breaker?.suspended_count);
  const streak = Number(breaker?.streak_count);
  if (breaker?.source !== 'loaded' || !Number.isFinite(suspended) || !Number.isFinite(streak)) return null;
  return { suspended, streak };
}

function describeFleetReach(agentCount, registryCount) {
  if (!Number.isFinite(agentCount)) return null;
  const of = Number.isFinite(registryCount) && registryCount > 0 ? ` of ${formatInt(registryCount)}` : '';
  return `${formatInt(agentCount)}${of} agents ran in the last 7 days.`;
}

// the region reads order=runs&limit=1 → its one row is the busiest agent of the window
function describeBusiestAgent(row) {
  const runs = Number(row?.runs);
  if (!row || !Number.isFinite(runs)) return null;
  return `Most runs: ${row.agent_name ?? row.agent_id}, ${formatInt(runs)}.`;
}

// stat 4 — spend today. tone comes from the pace verdict alone (an amount is no severity); the multiple is the alarm row's
function buildSpendStat(costState, harness) {
  const base = { id: 'spend', label: 'Spend today', target: 'cost', region: 'cost', source: "today's spend", notes: [] };
  const pending = buildPendingStat(base, costState);
  if (pending) return pending;

  const pace = resolveSpendPace(costState);
  const tone = { hot: 'warn', normal: 'ok' }[pace.status] ?? 'neutral';
  const notes = pace.status === 'no-basis'
    ? ['No spend in the last 7 days to judge the pace against.']
    : [`Alarm at ${SPEND_PACE_CUT}× the 7-day average (${formatUsdCompact(pace.basis)}/day).`, 'Judged on spend so far and the 3-hour pace.'];
  // a hot day trips the value → the alarm row holds the one baseline
  const context = tone === 'warn' ? null : describeSpendTrend(harness);
  return { ...base, status: 'ready', tone, value: formatUsdCompact(pace.today), context, notes };
}

// day-over-day from one payload (the shell's /api/dashboard/kpi) → today and its comparand never mix sources
// the shell settles every harness source in one read → a null kpi beside a failed read is the kpi read's own failure
function describeSpendTrend(harness) {
  const kpi = harness?.kpi;
  if (kpi == null) {
    return harness?.error != null ? "Change on yesterday unavailable — couldn't read yesterday's spend" : 'Change on yesterday not read yet';
  }
  const prior = Number(kpi.yesterday_same_time_cost_usd);
  if (kpi.today_cost_usd == null || kpi.yesterday_same_time_cost_usd == null) return 'Change on yesterday unavailable — the reading carries no spend';
  if (!(prior > 0)) return 'No spend yesterday by this time to compare against';
  const ratio = Number(kpi.today_cost_usd) / prior;
  const change = (ratio - 1) * 100;
  const comparand = `${formatUsdCompact(prior)} yesterday by this time`;
  if (change === 0) return `Level with ${comparand}`;
  // a rise of 100% or more is a multiple → no three-digit percentage
  if (ratio >= 2) return `${ratio.toFixed(1)}\u00d7 yesterday by this time (${formatUsdCompact(prior)})`;
  return `${change > 0 ? 'Up' : 'Down'} ${formatPct(Math.abs(change))} on ${comparand}`;
}

// amount first — the verdict trips on the larger of so-far and pace → the title names that leg,
// the detail its multiple of the 7-day average
function describeSpendAlarm(spend) {
  const soFar = formatSpendSoFar(spend.today);
  const isPaceLed = spend.pace >= spend.today;
  const judged = isPaceLed ? spend.pace : spend.today;
  return {
    title: isPaceLed ? `${soFar}, running at ${formatUsdCompact(spend.pace)}/day over the last 3 hours` : soFar,
    detail: formatSpendMultiple(judged / spend.basis, spend.basis),
  };
}

// Neutral text on the header's right — installed version. The lanes carry action signals, so this has no tone.
// a pending read names no version → the freshness stamp beside it already says loading
function describeVersion(harness) {
  if (harness?.status === 'loading') return null;
  return harness && harness.version ? `v${harness.version}` : 'version unknown';
}

// wave regions + the shell harness — update-job polls on its own, so it stays out and never moves the stamp
// the stamp also answers for the harness stat → a pending harness read keeps it busy, a failed one keeps it off Fresh
function getFreshnessInputD(settledAt, waveStates, harness) {
  return { at: settledAt, regions: [...waveStates, toHarnessRegion(harness)] };
}

// the shell fold carries no busy flag → its read in flight is status 'loading'
function toHarnessRegion(harness) {
  if (!harness) return null;
  return { status: harness.status, busy: harness.status === 'loading', error: harness.error ?? null };
}

// same payload and same writer rule as the Task results stat → the panel's failed + blocked is the stat's breakage
// known results always get a row, zero included → an absent Failed reads as none, not as missing
function buildResultPanel(data) {
  const byResult = new Map((data?.by_result ?? []).map((row) => [row.result, row]));
  const order = Object.keys(RESULT_META);
  const results = [...order, ...[...byResult.keys()].filter((result) => !order.includes(result))];
  const rows = results.map((result) => ({ result, count: getWriterCount(byResult.get(result)) }));
  const start = data?.prior_window?.period_end;
  return {
    rows, writerTotal: getWriterTotal(data), agents: getBreakageAgents(data?.by_agent_result),
    span: start ? `${formatDay(start)} – today` : null,
  };
}

const BREAKAGE = { RESULTS: ['fail', 'blocked'], AGENT_LIMIT: 3 };

// per (agent, result) row under the stat's writer rule → each agent's failed + blocked, worst first
function getBreakageAgents(rows) {
  const counts = new Map();
  for (const row of rows ?? []) {
    if (!BREAKAGE.RESULTS.includes(row.result)) continue;
    counts.set(row.agent, (counts.get(row.agent) ?? 0) + getWriterCount(row));
  }
  return [...counts].filter(([, count]) => count > 0)
    .sort(([agentA, countA], [agentB, countB]) => countB - countA || agentA.localeCompare(agentB))
    .slice(0, BREAKAGE.AGENT_LIMIT)
    .map(([agent, count]) => ({ agent, count }));
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * The server's Sun-first 7×24 grid, rotated so the bucket timezone's today is the last row.
 * meta.bucket_dates names the window's dates in that timezone — never the browser clock.
 * The server buckets by weekday only → every weekday holding two of those dates sums both; its row carries `fold`.
 */
function buildHourGrid(data) {
  const grid = Array.isArray(data?.data) ? data.data : [];
  const dates = data?.meta?.bucket_dates ?? null;
  const todayIndex = dates ? getWeekday(dates.last) : WEEKDAYS.length - 1;
  const folds = dates ? getFoldsByWeekday(dates) : new Map();
  const rows = WEEKDAYS.map((_, offset) => (todayIndex + 1 + offset) % WEEKDAYS.length).map((dow) => ({
    day: WEEKDAYS[dow], counts: HOUR.OF_DAY.map((hour) => Number(grid[dow]?.[hour]) || 0), fold: folds.get(dow) ?? null,
  }));
  const cells = rows.flatMap((row) => row.counts.map((count, hour) => ({ day: row.day, fold: row.fold, hour, count })));
  const peak = cells.reduce((best, cell) => (cell.count > best.count ? cell : best), cells[0]);
  return {
    rows, peak, max: peak.count, total: cells.reduce((sum, cell) => sum + cell.count, 0),
    folds: rows.filter((row) => row.fold), dateCount: dates?.count ?? null,
    span: dates ? `${formatDay(dates.first)} – today` : null,
  };
}

function getWeekday(date) {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

// weekday → 'MM-DD + MM-DD' for each weekday the window covers twice; the last date reads 'today'
function getFoldsByWeekday({ first, last, count }) {
  const labelsByWeekday = new Map();
  for (let offset = 0; offset < count; offset += 1) {
    const date = new Date(Date.parse(`${first}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
    const dow = getWeekday(date);
    labelsByWeekday.set(dow, [...(labelsByWeekday.get(dow) ?? []), date === last ? 'today' : formatDay(date)]);
  }
  return new Map([...labelsByWeekday].filter(([, labels]) => labels.length > 1).map(([dow, labels]) => [dow, labels.join(' + ')]));
}

// the route ends the series on its bucket-timezone today → the last point is still accruing
function buildSpendStrip(points) {
  const series = points ?? [];
  const bars = series.map((point, i) => ({ date: point.date, cost: Number(point.cost_usd) || 0, isPartial: i === series.length - 1 }));
  if (bars.length === 0) return { bars, span: null };
  const last = bars[bars.length - 1];
  return { bars, span: `${formatDay(bars[0].date)} – ${last.isPartial ? 'today' : formatDay(last.date)}` };
}

// update-job poll → the actual row (none = no job).
function readUpdateJob(jobState) {
  return (jobState.status === 'ready' && jobState.data && jobState.data.status !== 'none') ? jobState.data : null;
}

// ── Pure helpers ──
async function fetchJson(url, signal) {
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw await getFetchError(res);
  return res.json();
}

// one region read → resolves true only when its answer arrived (an abort or failure is false)
function runFetch(url, setter, request) {
  setter((state) => putRegionRequest(state, url, request));
  return fetchJson(url, request.signal)
    .then((data) => {
      setter((state) => putRegionData(state, request, data));
      return true;
    })
    .catch((err) => {
      setter((state) => putRegionFailure(state, request, err));
      return false;
    });
}

export { ScreenDashboard };
