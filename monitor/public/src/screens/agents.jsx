// Agent performance screen (live data via /api/agents/*) — RED method 6 cards.
// A single global period toggle → every fetch's days stays in sync (one AbortController per wave) · only G4 failure-reasons runs a separate wave when selectedAgent changes.
// Hooks aliased with Ag suffix — avoids window-scope collisions.
const {
  useState: useStateAg,
  useEffect: useEffectAg,
  useRef: useRefAg,
  useCallback: useCallbackAg,
  useMemo: useMemoAg,
} = React;

// Server allowlist mirror (routes/agents.ts).
const AGENT_PERIODS = [
  { value: 7,  label: '7d'  },
  { value: 30, label: '30d' },
  { value: 90, label: '90d' },
];

// Mirror of the 9 canonical task_type enum values in core-outcome-record.md — the server SoT is
// src/server/task-types.ts TASK_TYPES (Babel-standalone in-browser JSX cannot import it ·
// value sync is tracked by this cross-layer reference comment). If the 4 non-code values (review/diagnosis/doc/cleanup)
// are missing, those outcomes silently vanish from the matrix.
const TASK_TYPE_COLUMNS = [
  { key: 'bug-fix',   label: 'bug-fix'   },
  { key: 'feature',   label: 'feature'   },
  { key: 'refactor',  label: 'refactor'  },
  { key: 'research',  label: 'research'  },
  { key: 'plan',      label: 'plan'      },
  { key: 'review',    label: 'review'    },
  { key: 'diagnosis', label: 'diagnosis' },
  { key: 'doc',       label: 'doc'       },
  { key: 'cleanup',   label: 'cleanup'   },
];

// revision_count distribution — server enum order (stacked bar left→right).
// a quantity, not a severity → solid --data segments split by --elev separators, counts in visible text (spec 44084 §7, §1 --data floor)
const REVISION_BUCKETS = [
  { key: '0',  label: '0'  },
  { key: '1',  label: '1'  },
  { key: '2',  label: '2'  },
  { key: '3',  label: '3'  },
  { key: '4+', label: '4+' },
];

const MATRIX_AGENT_CAP = 25;

// PG fallback categories — the 3 from learning-aggregator.py (agent_id_missing / deprecated_agent / legacy_unknown).
// Visually separated from normal agents + identifiability kept through labels/tooltips.
const UNKNOWN_AGENT_ID = 'unknown';
const UNKNOWN_AGENT_LABEL = 'Unidentified (old)';
const UNKNOWN_AGENT_TITLE =
  "Work that couldn't be matched to a current agent — agent_id_missing / deprecated_agent / legacy_unknown (PG fallback)";

// Underused agent threshold anchor — SubagentStart < 3 times over 30 days.
// Informational badge — not a delete trigger (the delete decision is a separate step).
// invocations are relative to the selected ?days window → the threshold is scaled to the window too (helper below).
const LOW_INVOCATION_PER_30D = 3;

// Scales the 30d anchor threshold to the selected window — minimum 1 (a 0 threshold makes the badge meaningless).
function lowInvocationThresholdForWindow(days) {
  return Math.max(1, Math.round(LOW_INVOCATION_PER_30D * (Number(days) || 30) / 30));
}

const CIRCUIT_BREAKER_UNREADABLE_COPY = 'circuit-breaker state unreadable — check permissions on the hook data dir';
// One slot for the top-N failing card and the lifecycle card it pairs with → the two fill one row height at xl.
const PAIRED_CARD_SIZE = 'S';

// Ranking minimum sample floor (A5) — pairs with a summed denominator (success+fail) < 3 have an unreliable ratio → excluded from ranking.
const TOPN_MIN_SAMPLE = 3;

// Sparkline size for Recharts in a non-Responsive setting (success-rate matrix cell density).
const SPARK_WIDTH  = 60;
const SPARK_HEIGHT = 20;

// Whole concern items, two lines max → the full text rides the tooltip.
const CONCERN_CLAMP_STYLE = { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' };
// Delete reads destructive without the filled weight of a primary action.
const DELETE_OUTLINE_STYLE = { color: 'rgb(var(--crit))', borderColor: 'rgb(var(--crit))' };

// Drawer Recent activity section — number of recent per-agent outcomes shown (settled against the drawer height).
const RECENT_ACTIVITY_LIMIT = 8;
// per-row height reserved while a drawer section loads — matches a settled row, so the section does not jump
const DRAWER_SKELETON_ROW_PX = 36;

// learning-aggregator synthetic fallback for outcomes with no paired SubagentStop — not a real agent.
// A 100% success rate is an artefact of the synthetic bucket (meaningless) → separate labels/tooltips prevent misreading (CF6).
const SYNTHETIC_SENTINEL_AGENT_ID = 'subagent_stop_missing';
const SYNTHETIC_SENTINEL_LABEL = 'Placeholder bucket (unpaired SubagentStop)';

const SYNTHETIC_SENTINEL_TITLE =
  'subagent_stop_missing — synthetic fallback bucket for outcomes with no paired SubagentStop (not a real agent · success rate is meaningless)';

// a focused Retry that succeeds unmounts its error card → focus lands on the enclosing region instead of BODY
const IDS = {
  REGION_CARD: {
    summary: 'agents-summary',
    status: 'agents-status',
    successRates: 'agents-success-rates',
    failingPairs: 'agents-failing-pairs',
    reviewFlags: 'agents-review-flags',
    lifecycle: 'agents-lifecycle',
  },
  DRAWER_SECTION: {
    overview: 'agent-drawer-overview',
    reliability: 'agent-drawer-reliability',
    performance: 'agent-drawer-performance',
    quality: 'agent-drawer-quality',
    recent: 'agent-drawer-recent',
  },
};

// Banner source names = feeder keys · one feeder backs several regions.
const REGION_FEEDERS = {
  summary: 'agent summary', success: 'success rates', review: 'review flags',
  failure: 'failure patterns', lifecycle: 'lifecycle stats', overage: 'budget overages',
};

// Render order of the regions each read feeds → the first slot carries a failed read's card, the rest point at it.
const FAILURE_SLOTS = [
  [REGION_FEEDERS.summary, 'unsafe to route'],
  [REGION_FEEDERS.failure, 'failed'],
  [REGION_FEEDERS.overage, 'over tool-use cap'],
  [REGION_FEEDERS.summary, 'needs context'],
  [REGION_FEEDERS.success, 'failure rates'],
  [REGION_FEEDERS.lifecycle, 'lifecycle stats'],
  [REGION_FEEDERS.summary, 'agent performance'],
  [REGION_FEEDERS.success, 'success rates'],
  [REGION_FEEDERS.review, 'review_flag data'],
];

const NOTE = {
  NO_RECORD: 'Launches minus runs, from the agent summary — spawned but never reported a result. '
    + 'Unfinished (No completion record card) counts SubagentStart events minus completed outcomes from lifecycle events, so the two can differ.',
  UNFINISHED: 'SubagentStart events minus completed outcomes, from lifecycle events. '
    + 'No record (agent ledger) counts launches minus runs from the agent summary, so the two can differ.',
};

// 'unknown' / 'subagent_stop_missing' — the non-actionable agent ID group (visually separated in radar / rows).
const NON_ACTIONABLE_AGENT_IDS = new Set([UNKNOWN_AGENT_ID, SYNTHETIC_SENTINEL_AGENT_ID]);

// T14 double-filter guard (mirrors outcomes.jsx isNonActionableAgentO) — /api/agents/* is
// now registry-gated by the server, so this client visual set matches only truly non-actionable
// sentinels (empty-registry fail-open). Pure: agent id + set → whether non-actionable.
// Centralises the inline `.has` so both screens apply the set uniformly (removes uneven cross-screen application).
function isNonActionableAgentAg(agentId, visualSet = NON_ACTIONABLE_AGENT_IDS) {
  return visualSet.has(agentId);
}

function getActionableAgentsAg(agents) {
  return (Array.isArray(agents) ? agents : []).filter((a) => !isNonActionableAgentAg(a.agent_id));
}

// card body scroll + roving-row focus ring — kept out of inline style to cut JSX noise
const AGENTS_INLINE_CSS = ''
  + '.ag-card-body-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; } '
  // row fills its scroller edge to edge → the global outset ring is clipped; inset keeps the focus-ring token visible
  + 'tr[data-roving-row]:focus-visible { outline-offset: calc(var(--focus-ring-width) * -1); }';

function ScreenAgents() {
  const {
    PageHeader, TypeScaleStyle, FreshnessStamp, RefreshButton, PageErrorBanner,
    getRegionSummary,
  } = window.UI;

  const [days, setDays] = useStateAg(() => window.UI.getViewState(VIEW_STATE_AG).days);
  const [refreshTick, setRefreshTick] = useStateAg(0);

  // Per-panel fetch state — independent so one failure doesn't blank the page.
  // failureState → client-side merge into the Summary fail_count column (absorbs failure-patterns).
  // revisionState + reviewState → inputs to the drawer Quality section and the Instrumentation timeline.
  const [summaryState,   setSummaryState]   = useStateAg(window.UI.INITIAL_REGION_STATE);
  const [summaryAsOfAt,  setSummaryAsOfAt]  = useStateAg(null);
  const [latencyState,   setLatencyState]   = useStateAg(window.UI.INITIAL_REGION_STATE);
  const [successState,   setSuccessState]   = useStateAg(window.UI.INITIAL_REGION_STATE);
  const [revisionState,  setRevisionState]  = useStateAg(window.UI.INITIAL_REGION_STATE);
  const [reviewState,    setReviewState]    = useStateAg(window.UI.INITIAL_REGION_STATE);
  // reviewByAgentState → Health Index review_flag component (per-agent ratio · CF1 P0).
  // reviewState (date-only) stays separate, for the timeline chart only.
  const [reviewByAgentState, setReviewByAgentState] = useStateAg(window.UI.INITIAL_REGION_STATE);
  const [failureState,   setFailureState]   = useStateAg(window.UI.INITIAL_REGION_STATE);
  // lifecycleState → start/stop/completed gap (orphan spawn) + duration distribution panel.
  const [lifecycleState,  setLifecycleState]  = useStateAg(window.UI.INITIAL_REGION_STATE);
  // overageState → budget_overages (P95 bar crossing marker). On 404/503 (table not deployed) → error → marker not rendered.
  const [overageState,    setOverageState]    = useStateAg(window.UI.INITIAL_REGION_STATE);
  // summary only — its totals span the whole window whatever the row limit
  const [activationState, setActivationState] = useStateAg(window.UI.INITIAL_REGION_STATE);

  // selectedAgent = keyboard/row highlight (drill entry point) · independent of the drawer being open — highlight via click/focus,
  // drawer via click/Enter only (separate open trigger).
  const [selectedAgent, setSelectedAgent] = useStateAg(null);
  // drawerAgent = the drawer's target agent_id, set only by an explicit row click. null = drawer closed (no auto-open on load).
  const [drawerAgent, setDrawerAgent] = useStateAg(null);
  // P2-B — fail/blocked fetched separately. blocked is the dominant failure type (fail 0 + many blocked is common).
  // Drawer Failures section data → fires when drawerAgent changes (in sync with the drawer opening).
  const [detailState, setDetailState] = useStateAg(window.UI.INITIAL_REGION_STATE);
  const [blockedState, setBlockedState] = useStateAg(window.UI.INITIAL_REGION_STATE);
  // Recent activity section — fetches per-agent outcomes newest first when the drawer opens (the only new request).
  const [recentState, setRecentState] = useStateAg(window.UI.INITIAL_REGION_STATE);

  const abortRef = useRefAg(null);
  const detailAbortRef = useRefAg(null);
  const recentAbortRef = useRefAg(null);

  const triggerRefresh = useCallbackAg(() => setRefreshTick((t) => t + 1), []);

  useEffectAg(() => {
    const ctrl = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ctrl;

    // G3 latency server allowlist {1-30} — capped.
    const latencyDays = Math.min(days, 30);

    runFetchAg(`/api/agents/summary?days=${days}&order=runs&limit=50`, ctrl, setSummaryState);
    runFetchAg(`/api/agents/latency?days=${latencyDays}`, ctrl, setLatencyState);
    runFetchAg(`/api/agents/success-rate?days=${days}`, ctrl, setSuccessState);
    runFetchAg(`/api/agents/revision-distribution?days=${days}`, ctrl, setRevisionState);
    runFetchAg(`/api/agents/review-flag-timeseries?days=${days}`, ctrl, setReviewState);
    // CF1 P0 — supplies the Health Index review_flag component as a real per-agent ratio.
    // 404 (pre-deploy) → error state → buildQualityHealthRanking degrades gracefully to revision alone.
    runFetchAg(`/api/agents/review-flag-by-agent?days=${days}`, ctrl, setReviewByAgentState);
    runFetchAg(`/api/agents/failure-patterns?days=${days}`, ctrl, setFailureState);
    runFetchAg(`/api/agents/lifecycle-stats?days=${days}`, ctrl, setLifecycleState);
    // budget_overages P95 bar crossing marker — days ∈ {7,30,90}, same as the server allowlist.
    runFetchAg(`/api/agents/budget-overages?days=${days}`, ctrl, setOverageState);
    runFetchAg(`/api/telemetry/activations?days=${days}&limit=1`, ctrl, setActivationState);

    return () => ctrl.abort();
  }, [days, refreshTick]);

  // G4 wave — fires on drawerAgent (drawer open) or a period change. Independent of the main wave.
  // fail/blocked fetched together — aborted together via a single AbortController. Drawer Failures section data.
  useEffectAg(() => {
    if (!drawerAgent) {
      setDetailState(window.UI.INITIAL_REGION_STATE);
      setBlockedState(window.UI.INITIAL_REGION_STATE);
      return undefined;
    }
    const ctrl = new AbortController();
    detailAbortRef.current?.abort();
    detailAbortRef.current = ctrl;

    const agentParam = encodeURIComponent(drawerAgent);
    // result unspecified → server default fail (keeps the existing behaviour).
    runFetchAg(
      `/api/agents/failure-reasons?agent=${agentParam}&days=${days}&result=fail`,
      ctrl,
      setDetailState,
    );
    runFetchAg(
      `/api/agents/failure-reasons?agent=${agentParam}&days=${days}&result=blocked`,
      ctrl,
      setBlockedState,
    );

    return () => ctrl.abort();
  }, [drawerAgent, days, refreshTick]);

  // Recent-activity wave — 8 per-agent outcomes newest first when the drawer opens (the only new endpoint).
  // agent filter axis = agent NAME (outcomes/search contract). drawerAgent==agent_id==agent_name (current cycle convention).
  useEffectAg(() => {
    if (!drawerAgent) {
      setRecentState(window.UI.INITIAL_REGION_STATE);
      return undefined;
    }
    const ctrl = new AbortController();
    recentAbortRef.current?.abort();
    recentAbortRef.current = ctrl;

    const agentParam = encodeURIComponent(drawerAgent);
    runFetchAg(
      `/api/outcomes/search?agent=${agentParam}&sort=record_ts:desc&limit=${RECENT_ACTIVITY_LIMIT}`,
      ctrl,
      setRecentState,
    );

    return () => ctrl.abort();
  }, [drawerAgent, refreshTick]);

  useEffectAg(() => setSummaryAsOfAt((prevAt) => getLastReadAtAg(prevAt, summaryState)), [summaryState]);

  // any request in flight → period toggle disabled (abort storm) + stamp/Refresh busy
  const regionEntries = [
    [REGION_FEEDERS.summary, summaryState], ['latency', latencyState], [REGION_FEEDERS.success, successState],
    ['revision counts', revisionState], [REGION_FEEDERS.review, reviewState], ['review flags by agent', reviewByAgentState],
    [REGION_FEEDERS.failure, failureState], [REGION_FEEDERS.lifecycle, lifecycleState], [REGION_FEEDERS.overage, overageState],
  ];
  const regionStates = regionEntries.map(([, state]) => state);
  const { isBusy: isAnyRegionBusy } = getRegionSummary(regionStates);
  // busy only while a failed region is being re-read — another region's first load is not this Retry
  const isRetrying = regionStates.some((state) => state.error != null && state.busy);
  const sourceFailures = getAgentSourceFailures(regionEntries);

  // Trend cell data — groups the daily success-rate totals by agent_id → last 7 days series.
  // useMemo avoids recomputing per row.
  const trendByAgent = useMemoAg(
    () => buildAgentTrendMap(readyData(successState)?.rows ?? []),
    [successState],
  );
  const trendDates = useMemoAg(
    () => getTrendDates(readyData(successState)?.rows ?? []),
    [successState],
  );

  // Absorbs the failure-patterns API — client-side merge into the Summary fail_count column.
  // agent_id == agent_name (current cycle convention) → direct key join.
  const failureByAgent = useMemoAg(
    () => buildFailureMap(readyData(failureState)?.rows ?? []),
    [failureState],
  );

  // budget_overages P95 bar crossing marker — agent_type == agent_id (current cycle convention), direct key join.
  const overageByAgent = useMemoAg(
    () => buildOverageMap(readyData(overageState)?.rows ?? []),
    [overageState],
  );

  // Sort state promoted to screen level — the table and the drawer Prev/Next nav share the same sort order (AC3).
  // Riskiest agents first — the ledger opens on breakages, not the alphabet.
  const [sortBy, setSortBy] = useStateAg(() => window.UI.getViewState(VIEW_STATE_AG).sort);
  useEffectAg(() => { window.UI.setViewState(VIEW_STATE_AG, { days, sort: sortBy }); }, [days, sortBy]);
  useEffectAg(() => window.UI.watchViewState(VIEW_STATE_AG, (view) => {
    setDays(view.days);
    setSortBy(view.sort);
  }), []);

  // The currently sorted agent rows the drawer nav walks — mirrors the pattern where DetailModal derives idx over rows.
  const sortedAgents = useMemoAg(
    () => sortAgentSummary(readyData(summaryState)?.agents ?? [], sortBy, readyData(failureState) ? failureByAgent : null),
    [summaryState, sortBy, failureState, failureByAgent],
  );

  // Row click → highlight + drawer together (open trigger). Stays independent of the keyboard highlight.
  const handleSelectRow = useCallbackAg((agentId) => {
    setSelectedAgent(agentId);
    setDrawerAgent(agentId);
  }, []);

  const closeDrawer = useCallbackAg(() => setDrawerAgent(null), []);

  // Delete succeeded inside the drawer → close the drawer and refetch the summary (reflects the deleted row's removal).
  const handleDeleted = useCallbackAg(() => {
    setDrawerAgent(null);
    setSelectedAgent(null);
    setRefreshTick((t) => t + 1);
  }, []);

  // Prev/Next + ArrowUp/Down — moves by the current drawerAgent index over sortedAgents.
  // The index is computed outside the updater (StrictMode double-invoke safe · avoids setter side effects).
  const navDrawer = useCallbackAg((dir) => {
    const idx = sortedAgents.findIndex((a) => a.agent_id === drawerAgent);
    if (idx < 0) return;
    const nextIdx = dir === 'prev' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= sortedAgents.length) return;
    const nextId = sortedAgents[nextIdx].agent_id;
    setSelectedAgent(nextId);
    setDrawerAgent(nextId);
  }, [sortedAgents, drawerAgent]);

  const statusTiles = buildAgentStatusTiles({ summaryState, failureState, overageState, failureByAgent, overageByAgent });

  return (
    <div className="flex flex-col">
      {/* Mounts the shared type scale (--fs tokens + fs classes) — single-screen SPA model: makes tokens and classes available while agents is active (consumes the ui.jsx definitions · blocks the classes regressing to no-ops when undefined · idempotent). */}
      <TypeScaleStyle/>
      <style>{AGENTS_INLINE_CSS}</style>
      <div className="flex-shrink-0">
        <PageHeader
          title="Agents"
          freshness={<FreshnessStamp at={summaryAsOfAt} regions={regionStates}/>}
          range={
            <div className="seg" aria-label="Time range">
              {AGENT_PERIODS.map((p) => (
                <button
                  key={p.value}
                  className={days === p.value ? 'active' : ''}
                  disabled={isAnyRegionBusy && days !== p.value}
                  onClick={() => setDays(p.value)}
                  aria-pressed={days === p.value}
                  aria-label={`Last ${p.label}`}>
                  {p.label}
                </button>
              ))}
            </div>
          }
          refresh={
            <RefreshButton
              isBusy={isAnyRegionBusy}
              hasRead={summaryAsOfAt != null}
              onRefresh={triggerRefresh}
              label="Refresh agent data"/>
          }
        />
      </div>

      <div className="flex flex-col gap-section">
      {sourceFailures.banner && (
        <PageErrorBanner sources={sourceFailures.banner.sources} error={sourceFailures.banner.error} onRetry={triggerRefresh}
          isBusy={isRetrying} focusTargetId={IDS.REGION_CARD.summary}/>
      )}

      {/* held values stay on screen, dimmed, until the refresh settles */}
      <div
        aria-busy={isAnyRegionBusy ? 'true' : undefined}
        className={`flex flex-col gap-section ${isAnyRegionBusy && summaryAsOfAt != null ? 'opacity-70 motion-safe:transition-opacity motion-safe:duration-[120ms]' : ''}`.trim()}>
      <AgentAlarmLane state={summaryState}/>

      <AgentStatusBand failures={sourceFailures} tiles={statusTiles} onRetry={triggerRefresh}/>

      {/* Both "which agent is broken" lists side by side at xl, stacked below it. */}
      <window.UI.SplitRow ratio="1:1" layout="equal">
        <TopNFailingAgentsCard failures={sourceFailures} state={successState} days={days} onRetry={triggerRefresh} failureByAgent={failureByAgent}/>
        <LifecycleStatsCard failures={sourceFailures} state={lifecycleState} days={days} onSelect={setSelectedAgent} onRetry={triggerRefresh}/>
      </window.UI.SplitRow>

      {/* decision entry point — row click → right slide-in drawer */}
        <AgentSummaryCard
          failures={sourceFailures}
          state={summaryState}
          revisionState={revisionState}
          reviewByAgentState={reviewByAgentState}
          days={days}
          sortBy={sortBy}
          onSortChange={setSortBy}
          selectedAgent={selectedAgent}
          onSelect={handleSelectRow}
          onRetry={triggerRefresh}
          trendByAgent={trendByAgent}
          failureByAgent={failureByAgent}
          overageByAgent={overageByAgent}
          failureStatus={failureState.status}
          trendStatus={successState.status}
        />

      <TaskTypeFold failures={sourceFailures} state={successState} days={days} onRetry={triggerRefresh}/>

      <InstrumentationFold failures={sourceFailures} reviewState={reviewState} activationState={activationState} onRetry={triggerRefresh}/>
      </div>
      </div>

      {/* Mounted only on row click (no auto-open on load). DetailSurface variant=drawer — inherits focus-trap/scroll-lock/3 ways to close. */}
      {drawerAgent && (
        <AgentDetailDrawer
          drawerAgent={drawerAgent}
          sortedAgents={sortedAgents}
          summaryState={summaryState}
          revisionState={revisionState}
          reviewByAgentState={reviewByAgentState}
          latencyState={latencyState}
          failureState={failureState}
          lifecycleState={lifecycleState}
          detailState={detailState}
          blockedState={blockedState}
          recentState={recentState}
          trendByAgent={trendByAgent}
          trendDates={trendDates}
          failureByAgent={failureByAgent}
          overageState={overageState}
          overageByAgent={overageByAgent}
          days={days}
          onClose={closeDrawer}
          onNav={navDrawer}
          onRetry={triggerRefresh}
          onDeleted={handleDeleted}
        />
      )}
    </div>
  );
}

// Ledger head: crit rows and agents past the fleet cut as counts, names on the rows; a clear fleet stays silent
function HealthMarkAg({ agents, failureByAgent, revisionState, reviewByAgentState }) {
  const { Icon, Cluster, TONE_ICON } = window.UI;
  const marks = getAgentMarksAg(agents, failureByAgent, revisionState, reviewByAgentState);
  const critCount = marks.filter((entry) => entry.mark === 'crit').length;
  const watchCount = marks.filter((entry) => entry.mark === 'warn').length;
  if (critCount === 0 && watchCount === 0) return null;

  return (
    <Cluster>
      {critCount > 0 && (
        <span className="fs-meta text-dim whitespace-nowrap" data-health-mark="crit">
          <Icon name={TONE_ICON.crit} size={12} className="text-crit"/>{` ${critCount} ${critCount === 1 ? 'needs' : 'need'} attention`}
        </span>
      )}
      {watchCount > 0 && (
        <span className="fs-meta text-dim whitespace-nowrap" data-health-mark="warn">
          <Icon name={TONE_ICON.warn} size={12} className="text-warn"/>{` ${watchCount} to watch`}
        </span>
      )}
    </Cluster>
  );
}

// one mark per ledger row through getAgentMarkAg; an unread rework or flag source judges no health
function getAgentMarksAg(agents, failureByAgent, revisionState, reviewByAgentState) {
  const isHealthRead = revisionState?.status === 'ready' && reviewByAgentState?.status === 'ready';
  const ranking = isHealthRead
    ? buildQualityHealthRanking(readyData(revisionState)?.rows ?? [], readyData(reviewByAgentState)?.rows ?? [], Number.MAX_SAFE_INTEGER)
    : [];
  const healthByAgent = new Map(ranking.map((entry) => [entry.agent, entry]));
  const p95Scale = getP95ScaleAg(agents);
  const watchCut = getWatchCutAg(ranking);
  return agents.map((agent) => ({
    agent: agent.agent_id,
    mark: getAgentMarkAg({ agent, failure: failureByAgent?.get(agent.agent_id) ?? null, p95Scale, health: healthByAgent.get(agent.agent_id) ?? null, watchCut }),
  }));
}

// crit beats warn → a row showing Error, Too slow or a crit share is never also under Watch
function getAgentMarkAg({ agent, failure, p95Scale, health, watchCut }) {
  const isRowCrit = agent.status === 'error' || isTooSlowAg(agent, p95Scale)
    || getSummaryRateAg(agent).tone === 'crit' || getBreakageToneAg(failure) === 'crit';
  if (isRowCrit) return 'crit';
  if (!health) return null;
  const { tone } = qualityHealthVerdict(health.healthIndex, watchCut);
  return tone === 'ok' ? null : tone;
}

function formatAgentCountAg(count) {
  return `${count} ${count === 1 ? 'agent' : 'agents'}`;
}

// Status fold — open by default; the head carries both shares, the body the chart alone.
function InstrumentationFold({ failures, reviewState, activationState, onRetry }) {
  return (
    <window.UI.Disclosure kind="status" title="Instrumentation" sub={getInstrumentationSub(reviewState, activationState)}>
      {/* id'd wrapper → the region failure's focus target */}
      <div id={IDS.REGION_CARD.reviewFlags} className="min-w-0">
        <QualityHealthTimeline failures={failures} state={reviewState} onRetry={onRetry}/>
      </div>
    </window.UI.Disclosure>
  );
}

// unread review flags add nothing · unread activations → stated, never a 0 % that reads as clean
function getInstrumentationSub(reviewState, activationState) {
  const { flagged, total } = reviewState.status === 'ready' ? getReviewFlagTotalsAg(readyData(reviewState)?.rows ?? []) : { total: 0 };
  return joinSubAg([total > 0 ? `${formatPctAg((flagged / total) * 100)} flagged` : null, getActivationClauseAg(activationState)]);
}

// zero activations → no rate: a % over an empty denominator also reads as clean
function getActivationClauseAg(activationState) {
  const summary = activationState?.status === 'ready' ? activationState.data?.summary : null;
  if (!summary) return 'activations not loaded';
  const total = Number(summary.total_activations) || 0;
  return total === 0 ? 'no activations' : `${formatPctAg((Number(summary.overall_false_positive_rate) || 0) * 100)} false-positive activations`;
}

function getOrphanTotalAg(rows) {
  return rows.reduce((s, r) => s + Math.max(0, (Number(r.start_count) || 0) - (Number(r.completed_count) || 0)), 0);
}

function getReviewFlagTotalsAg(rows) {
  return {
    flagged: rows.reduce((s, r) => s + (Number(r.review_flagged_count) || 0), 0),
    total: rows.reduce((s, r) => s + (Number(r.total_count) || 0), 0),
  };
}

// AgentSummary — row click → drawer · Runs and No record ride their own columns.
// Trend cell = 50×20 MiniBars (runs per day 7d) · failure column = absorbs the failure-patterns API (failureByAgent client-side merge).

// Untoned detail fold → collapsed on load whatever its pairs: Most-failing pairs is the one first-paint place for a failing pair.
// Flush body → the matrix edge cells and the inset blocks share one card-pad column.
function TaskTypeFold({ failures, state, days, onRetry }) {
  return (
    <window.UI.Disclosure kind="detail" isFlush title="By task type" sub={`Success rate · last ${days} days`}>
      <SuccessRateMatrixRegion failures={failures} state={state} days={days} onRetry={onRetry}/>
    </window.UI.Disclosure>
  );
}

// off-target = a pair at the matrix crit glyph · agents in matrix order, pairs in column order, clear agents left out
function getOffTargetRowsAg(matrix) {
  return matrix.agents
    .map((agent) => ({
      agent,
      pairs: TASK_TYPE_COLUMNS
        .map((column) => ({ taskType: column.label, cell: matrix.cells[`${agent}|${column.key}`] }))
        .filter(({ cell }) => getCellFailShareTone(cell) === 'crit'),
    }))
    .filter((row) => row.pairs.length > 0);
}

// Alarm lane — one row per suspended or streaking agent, nothing when the fleet
// is clear. An unreadable state dir renders unavailable; it is never a zero.
// A failed read renders nothing: the Unsafe to route stat reads the same source and speaks for it.
function AgentAlarmLane({ state }) {
  const { Badge, Card, Cluster, Stack } = window.UI;
  const view = window.UI.getRegionView(state);

  if (view === 'loading') {
    return (
      <div aria-busy="true">
        <Card><span className="text-faint fs-meta">Checking circuit-breaker state…</span></Card>
      </div>
    );
  }
  if (view === 'error') return null;

  const breaker = readyData(state)?.meta?.circuit_breaker ?? null;
  if (!breaker) return null;

  if (breaker.source === 'unavailable') {
    return (
      <Card>
        <Cluster>
          <Badge role="status" tone="warn">unavailable</Badge>
          <span className="text-faint fs-meta">{CIRCUIT_BREAKER_UNREADABLE_COPY}</span>
        </Cluster>
      </Card>
    );
  }
  if (breaker.alarms.length === 0) return null;

  return (
    <div role="region" aria-label="Agent alarms">
      <Card>
        <Stack gap="list">
          {breaker.alarms.map((alarm) => (
            <AgentAlarmRow key={alarm.agent} alarm={alarm}/>
          ))}
        </Stack>
      </Card>
    </div>
  );
}

function AgentAlarmRow({ alarm }) {
  const { Badge, AgentName } = window.UI;
  const nextStep = getAlarmNextStepAg(alarm);

  return (
    <window.UI.Cluster>
      <Badge role="status" tone={getBreakerTone(alarm)}>{getBreakerLabel(alarm)}</Badge>
      <AgentName name={alarm.agent}/>
      <span className="text-faint fs-meta">
        {formatConsecutiveFails(alarm.consecutive_fails)}
        {alarm.suspended_at && <> · since <SuspendedStampAg iso={alarm.suspended_at}/></>}
      </span>
      {nextStep && <span className="text-faint fs-meta">{nextStep}</span>}
    </window.UI.Cluster>
  );
}

// the next-fail claim needs the fail count it was read with → an unread count makes no claim;
// the payload carries no suspension threshold, so a streak never names how many fails remain
function getAlarmNextStepAg(alarm) {
  if (alarm.suspended) return 'stop routing · clear the marker, then edit the body';
  return Number.isFinite(alarm.consecutive_fails) ? 'more fails suspend it' : null;
}

/**
 * One failed read speaks once: the banner, or its first slot in FAILURE_SLOTS; every other slot it feeds points there.
 * @param regionEntries - `[source, regionState]` pairs of every page read
 */
function getAgentSourceFailures(regionEntries) {
  const errorBySource = new Map(regionEntries.map(([source, state]) => [source, state.error]));
  const slotRows = FAILURE_SLOTS.map(([source, region]) => ({ source, region, error: errorBySource.get(source) }));
  // drawer-only reads (latency, revision counts…) have no page slot, so they speak only through the banner
  const readRows = regionEntries.map(([source, state]) => ({ source, error: state.error }));
  return window.UI.getSourceFailures([...slotRows, ...readRows]);
}

// Status band — the four fleet questions the first screenful answers, one stat row.
// Each stat carries its own payload state so one unloaded source never reads as a zero.
function AgentStatusBand({ failures, tiles, onRetry }) {
  const cardId = IDS.REGION_CARD.status;
  const notes = tiles.filter((tile) => tile.info).map((tile) => ({ key: tile.key, label: tile.label, info: tile.info }));
  return (
    <div id={cardId} className="min-w-0">
      <window.UI.Card title="Status" info={<window.UI.StatNotes stats={notes}/>} infoLabel="How the status counts work">
        <window.UI.StatRow stats={tiles.map((tile) => buildStatusStatAg({ ...tile, failures, cardId, onRetry }))}/>
      </window.UI.Card>
    </div>
  );
}

// One tile per fleet question, each with its own feeder → one unread source blanks only its stat.
function buildAgentStatusTiles({ summaryState, failureState, overageState, failureByAgent, overageByAgent }) {
  const summary = readyData(summaryState);
  const breaker = summary?.meta?.circuit_breaker ?? null;
  const unsafeCount = breaker && breaker.source === 'loaded' ? breaker.suspended_count + breaker.streak_count : null;
  const failedAgents = failureState.status === 'ready'
    ? Array.from(failureByAgent.entries()).filter(([, row]) => Number(row.fail_count) > 0).map(([agent]) => agent)
    : null;
  const blocked = failureState.status === 'ready' ? getBlockedTotalsAg(failureByAgent) : null;
  // budget_overages keys agent_type by per-run agent id → this counts runs, not registry agents.
  const overCapCount = overageState.status === 'ready'
    ? Array.from(overageByAgent.values()).filter((row) => row.overage_count > 0).length
    : null;
  const needsContextCount = summaryState.status === 'ready' ? sumAgentFieldAg(summary, 'needs_context_count') : null;
  const totalRuns = summaryState.status === 'ready' ? sumAgentFieldAg(summary, 'runs') : 0;
  const summaryView = window.UI.getRegionView(summaryState);

  return [
    {
      key: 'unsafe',
      feeder: REGION_FEEDERS.summary,
      label: 'Unsafe to route',
      sub: breaker && breaker.source === 'loaded' ? `now · of ${breaker.registry_agents} registered agents` : 'circuit-breaker state · now',
      unavailableSub: CIRCUIT_BREAKER_UNREADABLE_COPY,
      status: summaryView !== 'ready' ? summaryView : unsafeCount === null ? 'unavailable' : 'ready',
      busy: summaryState.busy,
      value: unsafeCount,
      tone: unsafeCount ? (breaker.suspended_count ? 'crit' : 'warn') : 'ok',
      error: summaryState.error,
    },
    {
      key: 'failed',
      feeder: REGION_FEEDERS.failure,
      label: 'Failed',
      // runs, not agents → the tile sums to the ledger's Failed or blocked column over the same window
      sub: blocked?.agents
        ? `${formatIntAg(blocked.runs)} blocked runs in ${formatAgentCountAg(blocked.agents)}`
        : 'agents with a failed run',
      info: 'Agents with at least one failed run. Blocked runs are a compliant halt, not a defect. The ledger counts them under Failed or blocked.',
      status: window.UI.getRegionView(failureState),
      busy: failureState.busy,
      value: failedAgents ? failedAgents.length : null,
      tone: failedAgents?.length ? 'crit' : 'ok',
      error: failureState.error,
    },
    {
      key: 'overCap',
      feeder: REGION_FEEDERS.overage,
      label: 'Over tool-use cap',
      sub: getRunRateTextAg(overCapCount, totalRuns),
      info: 'Runs over their tool-use budget, as a share of all runs.',
      status: window.UI.getRegionView(overageState),
      busy: overageState.busy,
      value: overCapCount,
      tone: getRunRateToneAg(overCapCount, totalRuns),
      error: overageState.error,
    },
    {
      key: 'needsContext',
      feeder: REGION_FEEDERS.summary,
      label: 'Needs info',
      sub: getRunRateTextAg(needsContextCount, totalRuns),
      info: 'needs_context outcomes as a share of all runs. A high rate points at the delegation prompt.',
      status: summaryView,
      busy: summaryState.busy,
      value: needsContextCount,
      tone: getRunRateToneAg(needsContextCount, totalRuns),
      error: summaryState.error,
    },
  ];
}

function getBlockedTotalsAg(failureByAgent) {
  const counts = Array.from(failureByAgent.values()).map((row) => Number(row.blocked_count) || 0);
  return { runs: counts.reduce((sum, count) => sum + count, 0), agents: counts.filter((count) => count > 0).length };
}

function sumAgentFieldAg(summary, field) {
  return (summary?.agents ?? []).reduce((sum, agent) => sum + (Number(agent[field]) || 0), 0);
}

// Share of runs at or past the step → warn · a nonzero count under it stays untoned.
const KPI_RATE_WARN_SHARE = 0.05;

function getRunRateToneAg(count, runs) {
  if (!count) return 'ok';
  return window.UI.outcomeShareTone(count, runs, KPI_RATE_WARN_SHARE, 'warn');
}

function getRunRateTextAg(count, runs) {
  if (count == null || !(runs > 0)) return '';
  return `${formatPctAg((count / runs) * 100)} of ${formatIntAg(runs)} runs`;
}

function joinSubAg(parts) {
  return parts.filter(Boolean).join(' · ');
}

// tile model → one StatRow stat; the counting rules ride the card head's one ⓘ
function buildStatusStatAg({ key, label, sub, info, unavailableSub, status, failures, cardId, onRetry, ...state }) {
  const isCovered = status === 'error' && isStatCoveredAg(failures, state.feeder, label.toLowerCase());
  const cause = isCovered ? window.UI.getReadFailureCause(state.error) : null;
  return {
    key,
    label,
    value: <StatusStatValueAg label={label} status={status} isCovered={isCovered} failures={failures} cardId={cardId} onRetry={onRetry} {...state}/>,
    context: cause ?? (status === 'unavailable' ? (unavailableSub ?? sub) : sub),
  };
}

// RegionFailure's covered test → false when this stat is the slot that speaks
function isStatCoveredAg(failures, source, region) {
  if (failures?.banner?.sources?.includes(source)) return true;
  const speaker = failures?.speakers.get(source);
  return speaker != null && speaker !== region;
}

// Calm is silence → only a crit or warn count carries a glyph, its word for screen readers.
// A covered failed read → the faint Not loaded word; the banner's Retry still lands on this card
function StatusStatValueAg({ label, status, isCovered, feeder, value, tone, error, busy, failures, cardId, onRetry }) {
  const { Badge, Icon, TONE_ICON } = window.UI;
  if (status === 'loading') return <span className="text-faint" aria-busy="true">…</span>;
  if (status === 'error' && isCovered) {
    return <span data-covered-card-id={failures?.banner?.sources?.includes(feeder) ? cardId : undefined}>{getUnreadValueAg({ error }, feeder)}</span>;
  }
  if (status === 'error') {
    return <window.UI.RegionFailure source={feeder} region={label.toLowerCase()} error={error} isBusy={busy} failures={failures} focusTargetId={cardId} onRetry={onRetry}/>;
  }
  if (status === 'unavailable') return <Badge role="status" tone="warn">unavailable</Badge>;
  const count = typeof value === 'number' ? formatIntAg(value) : value;
  if (tone !== 'crit' && tone !== 'warn') return count;
  return <>
    <span className={`text-${tone} mr-label-inline`} aria-hidden="true"><Icon name={TONE_ICON[tone]} size={13}/></span>
    <span className="sr-only">{tone === 'crit' ? 'Needs attention: ' : 'Watch: '}</span>
    {count}
  </>;
}

function getNotLoadedTitleAg(what, status) {
  return status === 'error' ? `${what} failed to load` : `${what} still loading`;
}

// sort key → its one direction, the aria-sort value its column head carries
const SUMMARY_SORT_DIR = {
  name: 'ascending',
  runs: 'descending',
  success: 'descending',
  failures: 'descending',
  p95: 'descending',
};

// View state in the address (design.md §12.13): #agents?days=7&sort=runs
const VIEW_STATE_AG = {
  screen: 'agents',
  keys: {
    days: { kind: 'choice', values: AGENT_PERIODS.map((p) => p.value), fallback: 30 },
    sort: { kind: 'choice', values: Object.keys(SUMMARY_SORT_DIR), fallback: 'failures' },
  },
};

const MINIBAR_WIDTH = 50;
const MINIBAR_HEIGHT = 20;

function AgentSummaryCard({ failures, state, revisionState, reviewByAgentState, days, sortBy, onSortChange, selectedAgent, onSelect, onRetry, trendByAgent, failureByAgent, overageByAgent, failureStatus, trendStatus }) {
  const { Card } = window.UI;
  const data = readyData(state);
  const totalAgents = data?.meta?.total_agents ?? 0;
  const subText = data
    ? formatAgentCountAg(totalAgents)
    : (window.UI.getRegionView(state) === 'loading' ? 'Loading…' : "Couldn't load");

  // the sort lives on the column heads → the head's right cluster keeps only the fallback-order note, while there are rows to order
  const hasRows = (data?.agents ?? []).length > 0;

  return (
    <div id={IDS.REGION_CARD.summary} className="min-w-0">
      <Card
        className="[&>.card-body]:max-h-none [&>.card-body]:overflow-y-visible"
        isFlush={window.UI.hasRegionRows(state, data?.agents ?? [])}
        title="Performance by agent"
        sub={subText}
        info={NOTE.NO_RECORD}
        infoLabel="How No record is counted"
        right={hasRows && (
          <window.UI.Cluster gap="control-group">
            <HealthMarkAg
              agents={getActionableAgentsAg(data?.agents)}
              failureByAgent={failureStatus === 'ready' ? failureByAgent : null}
              revisionState={revisionState}
              reviewByAgentState={reviewByAgentState}/>
            <SummarySortNoteAg note={getSummarySortNoteAg(sortBy, failureStatus)}/>
          </window.UI.Cluster>
        )}>
      <AgentSummaryBody
        failures={failures}
        state={state}
        days={days}
        sortBy={sortBy}
        onSortChange={onSortChange}
        selectedAgent={selectedAgent}
        onSelect={onSelect}
        onRetry={onRetry}
        trendByAgent={trendByAgent}
        failureByAgent={failureByAgent}
        overageByAgent={overageByAgent}
        failureStatus={failureStatus}
        trendStatus={trendStatus}
      />
      </Card>
    </div>
  );
}

// unread breakages → run order, announced rather than labelled 'Most breakages'
function getSummarySortNoteAg(sortBy, failureStatus) {
  return sortBy === 'failures' && failureStatus !== 'ready' ? 'Breakages not loaded — rows in run order' : '';
}

// The fallback-order note in the card head — a live region, kept mounted so a change is announced.
function SummarySortNoteAg({ note }) {
  return <span role="status" className="fs-meta text-dim whitespace-nowrap">{note}</span>;
}

// unread breakages → rows in run order, so the Runs head carries the sort the rows really have
function getSummarySortKeyAg(sortBy, failureStatus) {
  return sortBy === 'failures' && failureStatus !== 'ready' ? 'runs' : sortBy;
}

// A sortable head's label is its sort button: the sorted column draws its arrow, the others the two-way icon.
function SummarySortButtonAg({ label, isActive, direction, onClick }) {
  const { Icon } = window.UI;
  const icon = !isActive ? 'arrow-up-down' : direction === 'ascending' ? 'arrow-up' : 'arrow-down';
  return (
    <button type="button" className="btn ghost sm tbl-sort" onClick={onClick}>
      {label}
      <Icon name={icon} size={12} className={isActive ? '' : 'text-faint'}/>
    </button>
  );
}

function AgentSummaryBody({ failures, state, days, sortBy, onSortChange, selectedAgent, onSelect, onRetry, trendByAgent, failureByAgent, overageByAgent, failureStatus, trendStatus }) {
  const view = window.UI.getRegionView(state);
  if (view === 'loading') {
    return <window.UI.LoadingPlaceholder label="agent performance" minHeight={240}/>;
  }
  if (view === 'error') {
    return <window.UI.RegionFailure source={REGION_FEEDERS.summary} region="agent performance" error={state.error} isBusy={state.busy} failures={failures} focusTargetId={IDS.REGION_CARD.summary} onRetry={onRetry}/>;
  }
  const agents = readyData(state)?.agents ?? [];
  if (agents.length === 0) {
    return <window.UI.EmptyState message="No agent activity" hint={`None were recorded in the last ${days} days.`}/>;
  }

  // pseudo-agents (subagent_stop_missing / unknown) are not sorted → split off into a collapsed footer at the bottom.
  const actionable = getActionableAgentsAg(agents);
  const pseudoAgents = agents.filter((a) => isNonActionableAgentAg(a.agent_id));
  // unread breakages → run order; the card head announces it (getSummarySortNoteAg)
  const sorted = sortAgentSummary(actionable, sortBy, failureStatus === 'ready' ? failureByAgent : null);

  return (
      <AgentSummaryTable
        agents={sorted}
        pseudoAgents={pseudoAgents}
        days={days}
        sortBy={sortBy}
        onSortChange={onSortChange}
        selectedAgent={selectedAgent}
        onSelect={onSelect}
        trendByAgent={trendByAgent}
        failureByAgent={failureByAgent}
        overageByAgent={overageByAgent}
        failureStatus={failureStatus}
        trendStatus={trendStatus}
      />
  );
}

const SUMMARY_COLUMNS = [
  { key: 'agent', sortKey: 'name', label: 'Agent' },
  { key: 'runs', sortKey: 'runs', isNumeric: true, label: <span title="Times the agent finished and reported a result (outcome records)">Runs</span> },
  { key: 'noRecord', isNumeric: true, label: <span title={NOTE.NO_RECORD}>No record</span> },
  { key: 'success', sortKey: 'success', isNumeric: true, label: 'Success rate' },
  { key: 'failed', sortKey: 'failures', isNumeric: true, label: <span title="Failed or blocked = fail + blocked (blocked = a compliant halt, not a defect)">Failed or blocked</span> },
  { key: 'p95', sortKey: 'p95', isNumeric: true, label: <span title="p95 of paired Start→Stop durations — the response-time card folded into this column">P95</span> },
  { key: 'trend', label: 'Runs, 7d' },
];

function getSummaryColumnsAg(sortKey, onSortChange) {
  return SUMMARY_COLUMNS.map((column) => (column.sortKey ? {
    ...column,
    sort: column.sortKey === sortKey ? SUMMARY_SORT_DIR[sortKey] : 'none',
    label: <SummarySortButtonAg
      label={column.label}
      isActive={column.sortKey === sortKey}
      direction={SUMMARY_SORT_DIR[column.sortKey]}
      onClick={() => onSortChange(column.sortKey)}/>,
  } : column));
}

function AgentSummaryTable({ agents, pseudoAgents, days, sortBy = 'failures', onSortChange = () => {}, selectedAgent, onSelect, trendByAgent, failureByAgent, overageByAgent, failureStatus, trendStatus }) {
  const { Table, TableRow, TableCell } = window.UI;
  const [showPseudo, setShowPseudo] = useStateAg(false);
  const [activeIndex, setActiveIndex] = useStateAg(0);
  const [activePseudoIndex, setActivePseudoIndex] = useStateAg(0);
  const pseudoRows = Array.isArray(pseudoAgents) ? pseudoAgents : [];
  const p95Scale = getP95ScaleAg(agents);

  // one roving set per tbody — arrow keys walk the rows of the set they start in
  const renderRow = (view, a, index, rowSet) => (
    <AgentSummaryRow
      key={a.agent_id}
      view={view}
      focusProps={window.UI.getRowFocusProps({
        index,
        activeIndex: rowSet === agents ? activeIndex : activePseudoIndex,
        count: rowSet.length,
        onActivate: () => onSelect(a.agent_id),
        onActiveChange: rowSet === agents ? setActiveIndex : setActivePseudoIndex,
      })}
      agent={a}
      days={days}
      isSelected={selectedAgent === a.agent_id}
      onSelect={onSelect}
      trend={trendByAgent ? trendByAgent.get(a.agent_id) : null}
      failure={failureByAgent ? failureByAgent.get(a.agent_id) : null}
      overage={overageByAgent ? overageByAgent.get(a.agent_id) : null}
      p95Scale={p95Scale}
      failureStatus={failureStatus}
      trendStatus={trendStatus}
    />
  );

  const pseudoBody = {
    key: 'pseudo',
    rows: (view) => (
      <>
        <TableRow view={view}>
          <TableCell view={view} kind="span">
            <window.UI.DisclosureButton
              isOpen={showPseudo}
              onToggle={() => setShowPseudo((v) => !v)}
              className="w-full text-left fs-meta"
              label={`${pseudoRows.length} non-actionable ${pseudoRows.length === 1 ? 'bucket' : 'buckets'} (unpaired / unidentified — not real agents)`}
            />
          </TableCell>
        </TableRow>
        {showPseudo && pseudoRows.map((a, i) => renderRow(view, a, i, pseudoRows))}
      </>
    ),
  };
  const agentBody = { key: 'agents', rows: (view) => agents.map((a, i) => renderRow(view, a, i, agents)) };
  const bodies = [agentBody, ...(pseudoRows.length > 0 ? [pseudoBody] : [])];

  const columns = getSummaryColumnsAg(getSummarySortKeyAg(sortBy, failureStatus), onSortChange);
  return <Table caption="Performance by agent" isHeadSticky columns={columns} bodies={bodies}/>;
}

function AgentSummaryRow({ view, agent, days, isSelected, onSelect, focusProps, trend, failure, overage, p95Scale = { cutSec: P95_AGENT.FLOOR, maxSec: null }, failureStatus = 'ready', trendStatus = 'ready' }) {
  const { MiniBars, Bar, LOW_N_MIN, Icon, TONE_ICON, AgentName, TableRow, TableCell } = window.UI;
  // The non-actionable group splits in two — the synthetic sentinel is not 'legacy/deprecated' (CF6).
  const isSyntheticAgent = agent.agent_id === SYNTHETIC_SENTINEL_AGENT_ID;
  const isUnknownAgent = isNonActionableAgentAg(agent.agent_id);
  const nonActionableLabel = isSyntheticAgent ? SYNTHETIC_SENTINEL_LABEL : UNKNOWN_AGENT_LABEL;
  const nonActionableTitle = isSyntheticAgent ? SYNTHETIC_SENTINEL_TITLE : UNKNOWN_AGENT_TITLE;
  const {
    needsContextCount, denominator: successDenominator, numerator: successNumerator, isLowSample, tone: failShareTone,
  } = getSummaryRateAg(agent);
  const successTitle = successDenominator > 0
    ? `passed ${successNumerator} ÷ denominator ${successDenominator} (done+dwc+blocked+fail) · needs_context ${needsContextCount} excluded${isLowSample ? ` · small sample (n=${successDenominator} < ${LOW_N_MIN})` : ''}`
    : 'no outcomes besides needs_context — success rate undefined';
  // invocations = window-relative spawn frequency (invocations_30d is a deprecated alias — kept for 1 release).
  const invocations = agent.invocations !== undefined ? agent.invocations : agent.invocations_30d;
  const p95Sec = agent.p95_ms == null ? null : Number(agent.p95_ms) / 1000;
  const isTooSlow = isTooSlowAg(agent, p95Scale);
  // Budget crossing folds into the P95 fill-bar label — a separate pill beside a ✓ glyph read as a contradiction.
  const overageCount = overage ? Number(overage.overage_count) || 0 : 0;
  const overageNote = overageCount > 0
    ? `${overageCount} tool_use-budget crossing${overageCount === 1 ? '' : 's'} in the last ${days}d · peak ${formatPctAg(Number(overage.max_crossed_pct) || 0)} of budget`
    : null;
  // Trend data — null means not rendered (no injected estimates).
  const hasTrend = Array.isArray(trend) && trend.length > 0;
  const runs = Number(agent.runs) || 0;
  const noRecord = { count: invocations == null ? null : Math.max(0, Number(invocations) - runs) };
  noRecord.title = noRecord.count == null
    ? 'no completion record — launches not measured'
    : `no completion record — ${formatIntAg(invocations)} launches − ${formatIntAg(runs)} runs`;
  const breakage = {
    count: failure ? Number(failure.total_breakages) || 0 : 0,
    rate: failure ? failure.breakage_rate : 0,
  };
  const blockedCount = failure ? Number(failure.blocked_count) || 0 : 0;
  const failTone = getBreakageToneAg(failure);
  const isFailureRead = failureStatus === 'ready';
  const isTrendRead = trendStatus === 'ready';
  const failTitle = !isFailureRead ? getNotLoadedTitleAg('breakage data', failureStatus) : failure
    ? `breakages ${failure.total_breakages} = fail ${failure.fail_count} + blocked ${failure.blocked_count} · rate ${formatPctAg(breakage.rate * 100)}`
    : 'no breakages (fail+blocked)';

  const handleClick = () => onSelect(agent.agent_id);

  return (
    <TableRow
      view={view}
      {...focusProps}
      onClick={handleClick}
      aria-current={isSelected ? 'true' : undefined}
      className={isSelected ? 'bg-sunken' : ''}
      title={isUnknownAgent ? nonActionableTitle : `Show details for ${agent.agent_name}`}>
      <TableCell view={view}>
        {/* an agent name is an ID → one line; a narrow page scrolls the table sideways instead of breaking it at its hyphens */}
        <div className="flex items-center gap-label-inline whitespace-nowrap">
          {isUnknownAgent
            ? <span className="font-medium text-dim">{nonActionableLabel}</span>
            : <AgentName name={agent.agent_name} className="font-medium"/>}
          <ActivityMark status={agent.status} lastRunAt={agent.last_run_at}/>
          {getActivityWordAg(agent.status) && agent.compatibility && <span className="fs-meta text-faint" aria-hidden="true">·</span>}
          <CompatibilityMark compatibility={agent.compatibility}/>
        </div>
      </TableCell>
      <TableCell view={view} isNumeric>{formatIntAg(runs)}</TableCell>
      <TableCell view={view} isNumeric title={`${noRecord.title} · ${formatInvocationsTitle(invocations, days)}`}>
        {noRecord.count == null ? <window.UI.AbsentValue kind="none"/> : formatIntAg(noRecord.count)}
      </TableCell>
      <TableCell view={view} isNumeric title={successTitle}>
        <span className="inline-flex items-center justify-end gap-label-inline">
          <FailShareGlyph tone={failShareTone}/>
          <span className={successDenominator > 0 ? '' : 'text-faint'}>{formatRateAg(successNumerator, successDenominator)}</span>
          {isLowSample && <span className="fs-meta text-faint">low sample</span>}
        </span>
      </TableCell>
      <TableCell view={view} isNumeric title={failTitle}>
        {!isFailureRead ? (
          <window.UI.AbsentValue kind="not-loaded" title={failTitle}/>
        ) : breakage.count > 0 ? (
          <span className="inline-flex items-baseline justify-end gap-label-inline">
            <FailShareGlyph tone={failTone} label={getFailShareLabel('failed')}/>
            <span>{formatIntAg(breakage.count)}</span>
            {blockedCount > 0 && <span className="fs-meta text-faint">{formatIntAg(blockedCount)} blocked</span>}
          </span>
        ) : (
          <window.UI.AbsentValue kind="none"/>
        )}
      </TableCell>
      <TableCell view={view}
        isNumeric
        className="tbl-bar-cell"
        title={[isTooSlow && `Over ${P95_AGENT.MEDIAN_MULTIPLE}× the fleet median (cut ${formatDurationSecAg(p95Scale.cutSec)})`, overageNote].filter(Boolean).join(' · ') || undefined}>
        <span className="inline-flex items-center justify-end gap-label-inline">
          {isTooSlow && (
            <>
              <span className="text-crit" aria-hidden="true"><Icon name={TONE_ICON.crit} size={13}/></span>
              <span className="sr-only">Too slow</span>
            </>
          )}
          {p95Sec != null ? <span>{formatDurationSecAg(p95Sec)}</span> : <window.UI.AbsentValue kind="none"/>}
        </span>
        {p95Sec != null && (
          <Bar
            value={p95Sec / (p95Scale.maxSec || p95Sec)}
            tone="neutral"
            ariaLabel={[`p95 ${formatDurationSecAg(p95Sec)}`, overageNote].filter(Boolean).join(' · ')}
          />
        )}
      </TableCell>
      <TableCell view={view}>
        {!isTrendRead ? (
          <window.UI.AbsentValue kind="not-loaded" title={getNotLoadedTitleAg('7-day trend', trendStatus)}/>
        ) : hasTrend ? (
          <MiniBars data={trend} w={MINIBAR_WIDTH} h={MINIBAR_HEIGHT} color="rgb(var(--data))" label={`${agent.agent_name} runs per day, last 7 days`}/>
        ) : (
          <window.UI.AbsentValue kind="none" title="no 7-day daily success-rate breakdown"/>
        )}
      </TableCell>
    </TableRow>
  );
}

// Visualises the registry compatibility field — row chip (truncated + tooltip) · detail panel (full text).
// Agents that declare nothing render nothing (avoids UI noise).

// short tag in the row → the full requirement rides its title, screen-reader text and the drawer
function CompatibilityMark({ compatibility }) {
  if (!compatibility) return null;
  const text = String(compatibility);
  return (
    <span className="fs-meta text-faint" title={`Requires: ${text}`}>
      Requires setup<span className="sr-only">: {text}</span>
    </span>
  );
}

// Activity only — health lives in the success column, so the mark takes no ok/warn tone.
// active is the calm state → no mark; any other state names itself in a word
const ACTIVITY_WORD = { idle: 'Idle', inactive: 'Inactive', error: 'Error' };

function getActivityWordAg(status) {
  if (status === 'active') return null;
  return Object.hasOwn(ACTIVITY_WORD, status) ? ACTIVITY_WORD[status] : 'Unknown';
}

// an error adds the table's 13px crit glyph before the same faint word
function ActivityMark({ status, lastRunAt }) {
  const { Icon, TONE_ICON } = window.UI;
  const word = getActivityWordAg(status);
  if (!word) return null;
  const title = lastRunAt ? `Last run ${formatRelativeTimeAg(lastRunAt)}` : undefined;
  return (
    <span className="inline-flex items-center gap-label-inline" title={title}>
      {status === 'error' && <span className="text-crit" aria-hidden="true"><Icon name={TONE_ICON.crit} size={13}/></span>}
      <span className="fs-meta text-faint">{word}</span>
    </span>
  );
}

// LatencyBars (col-span-full) — absolute positioning of 3 layers P50 (opaque)/P95 (0.65)/P99 (0.35) on a single bar.
// max = dynamically normalised to the largest p99 shown (distribution widths vary compared with a fixed static value → reads better).

const LATENCY_LAYERS = [
  { key: 'p99', label: 'P99', field: 'p99_ms', opacity: 0.35 },
  { key: 'p95', label: 'P95', field: 'p95_ms', opacity: 0.65 },
  { key: 'p50', label: 'P50', field: 'p50_ms', opacity: 1    },
];

function LatencyBars({ agents }) {
  // Dynamic max — a p99 outlier can be 50x apart, so adaptive normalisation instead of a static 50000ms.
  const maxMs = agents.reduce((m, a) => Math.max(m, Number(a.p99_ms) || 0), 0) || 1;

  return (
    <div className="latency-bars space-y-list">
      {agents.map((a) => {
        const p50 = Number(a.p50_ms) || 0;
        const p95 = Number(a.p95_ms) || 0;
        const p99 = Number(a.p99_ms) || 0;
        return (
          <div key={a.agent_id} className="fs-body">
            <div className="flex items-center gap-label mb-stack">
              <window.UI.AgentName name={a.agent_name} className="flex-1 truncate"/>
              <span className="text-faint fs-meta tnum">P95 {formatDurationMsAg(p95)}</span>
            </div>
            <div
              className="h-2.5 bg-sunken rounded-full relative overflow-hidden"
              aria-label={`p50 ${formatDurationMsAg(p50)}, p95 ${formatDurationMsAg(p95)}, p99 ${formatDurationMsAg(p99)}`}>
              {LATENCY_LAYERS.map((layer) => (
                <div
                  key={layer.key}
                  className="absolute h-full bg-data rounded-full"
                  style={{ width: `${((Number(a[layer.field]) || 0) / maxMs) * 100}%`, opacity: layer.opacity }}
                />
              ))}
            </div>
          </div>
        );
      })}
      <div className="flex gap-control-group mt-block fs-meta text-faint">
        {LATENCY_LAYERS.slice().reverse().map((layer) => (
          <span key={layer.key} className="flex items-center gap-label-inline">
            <span className="w-2 h-2 bg-data rounded-full" style={{ opacity: layer.opacity }}/>
            {layer.label}
          </span>
        ))}
      </div>
    </div>
  );
}

// AgentDetailDrawer (right slide-in) — mirrors DetailModal (outcomes.jsx). Delegates to DetailSurface variant=drawer:
// inherits focus-trap · scroll-lock · 3 ways to close (X·Esc·backdrop) · nav (ArrowUp/Down + Prev/Next).
// 5 sections (Overview hero / Reliability / Performance / Quality / Recent) — each section degrades independently.
// The Overview hero owns the single verdict + single success rate (duplicate success rate retired) · top-hairline rhythm between sections.
// The footer Delete appears only for origin:user → an irreversible-delete gate through a typed-name confirm substate inside the same surface.

function AgentDetailDrawer({
  drawerAgent, sortedAgents, summaryState, revisionState, reviewByAgentState,
  latencyState, failureState, lifecycleState,
  detailState, blockedState, recentState, trendByAgent, trendDates, failureByAgent,
  overageState, overageByAgent, days, onClose, onNav, onRetry, onDeleted,
}) {
  const { DetailSurface } = window.UI;

  // Derive the selected agent from the summary row — the primary source of every section. If not found, the header shows the id alone.
  const agent = (readyData(summaryState)?.agents ?? []).find((a) => a.agent_id === drawerAgent) || null;
  const agentName = agent?.agent_name || drawerAgent;

  // Delete substate — confirming = typed-name panel shown · commits only when confirmText matches · shows committing/error.
  // Only origin:user can enter (footer button gate). On a match + success, onDeleted makes the parent close the drawer and refetch.
  const [confirming, setConfirming] = useStateAg(false);
  const [confirmText, setConfirmText] = useStateAg('');
  const [committing, setCommitting] = useStateAg(false);
  const [deleteError, setDeleteError] = useStateAg(null);

  // nav adapter — mirrors DetailModal's rows-index pattern (derives the position over the currently sorted rows).
  const idx = sortedAgents.findIndex((a) => a.agent_id === drawerAgent);
  const hasPrev = idx > 0;
  const hasNext = idx >= 0 && idx < sortedAgents.length - 1;

  const isDeletable = agent?.origin === 'user';

  // name-row health verdict — shares the same entry/verdict SoT as the Overview hero (both badge sites consistent).
  // R1 low-N suppression: outcome sample < LOW_N_MIN → "No signal" neutral verdict.
  const healthRanking = useMemoAg(
    () => buildQualityHealthRanking(
      readyData(revisionState)?.rows ?? [],
      readyData(reviewByAgentState)?.rows ?? [],
      Number.MAX_SAFE_INTEGER,
    ),
    [revisionState, reviewByAgentState],
  );
  const headerHealthEntry = healthRanking.find((a) => a.agent === drawerAgent) || null;
  const headerHasSignal = !!headerHealthEntry && headerHealthEntry.totalRevisions >= window.UI.LOW_N_MIN;

  // DetailSurface names the dialog by this whole node → sr-only commas keep name, activity and health apart
  const title = (
    <span className="flex items-center gap-control flex-wrap">
      <AgentDrawerNameAg name={agentName}/>
      <span className="sr-only">, </span>
      <ActivityMark status={agent?.status} lastRunAt={agent?.last_run_at}/>
      <span className="sr-only">, </span>
      <QualityHealthVerdictPill entry={headerHealthEntry} hasSignal={headerHasSignal} watchCut={getWatchCutAg(healthRanking)}
        failure={failureState.status === 'ready' ? failureByAgent.get(drawerAgent) : null}/>
    </span>
  );
  const sub = `agent.${drawerAgent}`;

  const startConfirm = () => {
    setDeleteError(null);
    setConfirmText('');
    setConfirming(true);
  };
  const cancelConfirm = () => {
    setConfirming(false);
    setConfirmText('');
    setDeleteError(null);
  };

  const runDelete = async () => {
    if (committing || confirmText !== agentName) return;
    setCommitting(true);
    setDeleteError(null);
    try {
      const data = await sendAgentAg('DELETE', `/api/agents/${encodeURIComponent(agentName)}`, {
        mode: 'commit',
        name: agentName,
        confirm: confirmText,
      });
      if (data && data.result === 'deleted') {
        onDeleted(agentName);
        return;
      }
      // refused / rolled_back / recovery_needed — a non-deleted result shows the reason and keeps the drawer open.
      setDeleteError(formatDeleteFailureAg(data));
    } catch (err) {
      setDeleteError(messageOfAg(err));
    } finally {
      setCommitting(false);
    }
  };

  // Footer — switches the action set before/after entering the confirm substate (the surface promotes nav to a separate slot).
  const footer = confirming ? (
    <>
      <div className="fs-meta text-dim mr-auto">Type the name to delete</div>
      <button className="btn ghost sm" onClick={cancelConfirm} disabled={committing} aria-label="Cancel delete">Cancel</button>
      <button
        className="btn danger sm"
        onClick={runDelete}
        disabled={committing || confirmText !== agentName}
        aria-label="Confirm and delete the agent (moves files to Trash, prunes the system wiring)">
        {committing ? 'Deleting…' : 'Confirm & delete'}
      </button>
    </>
  ) : (
    <>
      {isDeletable && (
        <button className="btn sm" style={DELETE_OUTLINE_STYLE} onClick={startConfirm} aria-label={`Delete ${agentName}`}>Delete</button>
      )}
      <div className="fs-meta text-dim tnum mr-auto">
        {idx >= 0 ? `${idx + 1} of ${sortedAgents.length} agents` : 'not in the current list'}
      </div>
      <button className="btn sm primary" onClick={onClose} aria-label="Close">Close</button>
    </>
  );

  return (
    <DetailSurface
      open
      onClose={onClose}
      variant="drawer"
      title={title}
      sub={sub}
      nav={confirming ? undefined : { onPrev: () => onNav('prev'), onNext: () => onNav('next'), hasPrev, hasNext }}
      footer={footer}>
      {confirming ? (
        <AgentDeleteConfirmPanel
          agentName={agentName}
          value={confirmText}
          committing={committing}
          error={deleteError}
          onChange={setConfirmText}
        />
      ) : (
        <window.UI.Stack gap="block">
          <AgentDrawerSection id={IDS.DRAWER_SECTION.overview} title="Overview">
            <AgentCircuitBreakerLine agent={agent} summaryState={summaryState}/>
            <AgentOverviewSection
              agent={agent}
              drawerAgent={drawerAgent}
              summaryState={summaryState}
              onRetry={onRetry}
            />
          </AgentDrawerSection>
          <AgentDrawerSection id={IDS.DRAWER_SECTION.reliability} title="Reliability">
            <AgentReliabilitySection
              agent={agent}
              drawerAgent={drawerAgent}
              failureByAgent={failureByAgent}
              failureState={failureState}
              detailState={detailState}
              blockedState={blockedState}
              lifecycleState={lifecycleState}
              days={days}
              onRetry={onRetry}
            />
          </AgentDrawerSection>
          <AgentDrawerSection id={IDS.DRAWER_SECTION.performance} title="Performance">
            <AgentPerformanceSection
              agent={agent}
              drawerAgent={drawerAgent}
              summaryState={summaryState}
              latencyState={latencyState}
              trendByAgent={trendByAgent}
              trendDates={trendDates}
              overageState={overageState}
              overageByAgent={overageByAgent}
              onRetry={onRetry}
            />
          </AgentDrawerSection>
          <AgentDrawerSection id={IDS.DRAWER_SECTION.quality} title="Quality">
            <AgentQualitySignalsSection
              drawerAgent={drawerAgent}
              revisionState={revisionState}
              reviewByAgentState={reviewByAgentState}
              onRetry={onRetry}
            />
            {/* The composite ranking lives on Learning, which owns the improvement answer. */}
            <a className="btn ghost sm self-start" href="#improvement">Open in Learning</a>
          </AgentDrawerSection>
          <AgentDrawerSection id={IDS.DRAWER_SECTION.recent} title="Recent">
            <AgentRecentActivitySection recentState={recentState} days={days} onRetry={onRetry}/>
          </AgentDrawerSection>
        </window.UI.Stack>
      )}
    </DetailSurface>
  );
}

// the dialog takes its name from the title → hyphens read out one by one, so the spoken form splits them into words
function AgentDrawerNameAg({ name }) {
  const words = window.UI.getAgentDisplayName(name).split('-').filter(Boolean).join(' ');
  return (
    <span>
      <span aria-hidden="true"><window.UI.AgentName name={name}/></span>
      <span className="sr-only">{words}</span>
    </span>
  );
}

// Typed-name delete confirmation panel — a substate of the drawer body.
// The footer commit button is enabled only on an exact full-name match (the footer owns the irreversible-action gate · input + disclosure here).
function AgentDeleteConfirmPanel({ agentName, value, committing, error, onChange }) {
  const { AlertCard, MachineString } = window.UI;
  const matches = value === agentName;
  return (
    <div className="space-y-block">
      <AlertCard
        tone="warn"
        surface="inset"
        title="This removes a real agent."
        body={<>Moves <MachineString className="text-ink">{agentName}</MachineString>'s file to the Trash and unwires it from the system.</>}/>

      <div>
        <div className="fs-meta font-medium text-ink">Type the agent name to confirm</div>
        <div className="fs-meta text-faint mt-stack mb-label">
          Type <MachineString className="text-ink">{agentName}</MachineString> exactly
        </div>
        <input
          type="text"
          className={`field field--mono${value.length > 0 && !matches ? ' is-error' : ''}`}
          value={value}
          placeholder={agentName}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={committing}
          onChange={(e) => onChange(e.target.value)}
          aria-label="Type the agent name to confirm deletion"
        />
        {value.length > 0 && !matches && (
          <div className="fs-meta text-crit mt-stack">That doesn't match the agent name yet</div>
        )}
      </div>

      {error && <AlertCard tone="crit" surface="inset" title="Delete failed." body={error}/>}
    </div>
  );
}

// Circuit-breaker line — absent state (an agent outside the loaded snapshot) is
// rendered as unavailable, never as "not suspended". A summary still loading or
// failed is neither: the overview section below carries its skeleton / retry banner.
function AgentCircuitBreakerLine({ agent, summaryState }) {
  const { Badge } = window.UI;
  const breaker = agent ? agent.circuit_breaker : null;

  const view = window.UI.getRegionView(summaryState);
  if (view === 'loading') {
    return <div className="text-faint fs-meta" aria-busy="true">Checking circuit-breaker state…</div>;
  }
  if (view === 'error') {
    return <div className="text-faint fs-meta">Circuit-breaker state not loaded — the summary request failed.</div>;
  }
  if (!breaker) {
    return (
      <div className="flex items-center gap-label">
        <Badge role="status" tone="warn">unavailable</Badge>
        <span className="text-faint fs-meta">circuit-breaker state not loaded for this agent</span>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-label">
      <Badge role="status" tone={getBreakerTone(breaker)}>{getBreakerLabel(breaker)}</Badge>
      <span className="text-faint fs-meta">
        {formatConsecutiveFails(breaker.consecutive_fails)}
        {breaker.suspended_at && <> · suspended <SuspendedStampAg iso={breaker.suspended_at}/></>}
      </span>
    </div>
  );
}

// the breaker marker's raw server stamp → the shared Day + time form, the full stamp on hover
function SuspendedStampAg({ iso }) {
  const { formatKstDateTime, formatKstFull } = window.UI;
  return <span title={formatKstFull(iso)}>{formatKstDateTime(iso)}</span>;
}

// a reading without its fail count claims no state → neutral, never ok / safe to route
function getBreakerTone(breaker) {
  if (breaker.suspended) return 'crit';
  if (!Number.isFinite(breaker.consecutive_fails)) return 'neutral';
  return breaker.consecutive_fails > 0 ? 'warn' : 'ok';
}

function getBreakerLabel(breaker) {
  if (breaker.suspended) return 'suspended';
  if (!Number.isFinite(breaker.consecutive_fails)) return 'count not loaded';
  return breaker.consecutive_fails > 0 ? 'fail streak' : 'safe to route';
}

// an alarm read without its count → Not loaded, never a printed `undefined`
function formatConsecutiveFails(count) {
  if (!Number.isFinite(count)) return <window.UI.AbsentValue kind="not-loaded" title="The breaker reading carries no fail count"/>;
  return `${count} consecutive ${count === 1 ? 'fail' : 'fails'}`;
}

function AgentDrawerSection({ id, title, children }) {
  const { SectionLabel, Stack } = window.UI;
  return (
    <section id={id}>
      <SectionLabel level={2}>{title}</SectionLabel>
      <Stack gap="block">{children}</Stack>
    </section>
  );
}

// Shared degrade primitive for drawer sections — skeleton / inline-error-retry / dashed-empty.
// Called per section based on status, applied independently so one failed section does not blank another.

function DrawerSectionSkeleton({ rows = 2, label }) {
  const { LoadingPlaceholder } = window.UI;
  return <LoadingPlaceholder label={label} minHeight={rows * DRAWER_SKELETON_ROW_PX}/>;
}

function DrawerSectionEmpty({ message }) {
  return (
    <p className="fs-meta text-faint">
      <window.UI.DayTokens>{message}</window.UI.DayTokens>
    </p>
  );
}

// Self-explaining health verdict (R4) — complete without a tooltip: glyph+word + dominant driver phrase + raw index.
// hasSignal=false (R1 low-N suppression or no entry) → "No signal" neutral verdict (no figure/driver).
// Shared by both badge sites (Overview hero · drawer header name-row) → single SoT for the verdict wording.
//   shape/tone are owned by the shared Badge (role=status) — this wrapper only produces the verdict label+driver+index.
function QualityHealthVerdictPill({ entry, hasSignal, failure, watchCut }) {
  const { Badge } = window.UI;
  const verdict = getDrawerHealthVerdictAg(entry, hasSignal, failure, watchCut);
  return (
    <Badge role="status" tone={verdict.tone}>
      {verdict.label}
      {verdict.driver && <span className="opacity-80"> · {verdict.driver}</span>}
      {verdict.indexPct != null && <span className="opacity-70"> · health {verdict.indexPct}</span>}
    </Badge>
  );
}

// Page rule: a failed run lists the agent under Failed (crit) whatever its rework index · blocked = compliant halt → no effect.
function getDrawerHealthVerdictAg(entry, hasSignal, failure, watchCut = WATCH_AGENT.FLOOR) {
  const failCount = Number(failure?.fail_count) || 0;
  const failDriver = failCount > 0 ? `${formatIntAg(failCount)} failed` : '';
  if (!hasSignal) {
    return failCount > 0
      ? { tone: 'crit', label: 'Needs attention', driver: failDriver, indexPct: null }
      : { tone: 'neutral', label: 'No signal', driver: '', indexPct: null };
  }

  const health = qualityHealthVerdict(entry.healthIndex, watchCut);
  const indexPct = formatDecimalAg(entry.healthIndex * 100, 0);
  const driver = [failDriver, qualityHealthDriverPhrase(entry.dominantDriver)].filter(Boolean).join(' · ');
  if (failCount > 0) return { tone: 'crit', label: 'Needs attention', driver, indexPct };
  return { tone: health.tone, label: health.label, driver, indexPct };
}

// one label/value line — shared meta listing of Identity and Lifecycle
// label = proportional · value = sans tnum → digit alignment
function DrawerInfoRow({ label, value, title }) {
  return (
    <div className="flex items-start justify-between gap-label fs-body" title={title}>
      <span className="fs-meta text-faint shrink-0">{label}</span>
      <span className="text-dim text-right min-w-0 break-words tnum">{value}</span>
    </div>
  );
}

// 1. Overview (hero) — identity + a single success-rate hero number (design #46399 §4.3).
// The success rate appears only once in the whole panel (Performance's duplicate box retired) · the cost/model disclaimer moves to the section's end.
function AgentOverviewSection({ agent, drawerAgent, summaryState, onRetry }) {
  const { formatPctWithDenominator, Badge } = window.UI;

  const view = window.UI.getRegionView(summaryState);
  if (view === 'loading') {
    return <DrawerSectionSkeleton rows={3} label="overview"/>;
  }
  if (view === 'error') {
    return <window.UI.RegionUnavailable source="overview" error={summaryState.error} isBusy={summaryState.busy} focusTargetId={IDS.DRAWER_SECTION.overview} onRetry={onRetry}/>;
  }
  if (!agent) {
    return <DrawerSectionEmpty message={`No summary row for ${drawerAgent} in this window.`}/>;
  }

  const lastRun = agent.last_run_at ? formatRelativeTimeAg(agent.last_run_at) : <window.UI.AbsentValue kind="none"/>;
  const phaseLabel = agent.dual_phase ? 'dual-phase' : 'single-phase';

  // Single success-rate hero — same denominator formula as Performance (needs_context excluded).
  const { denominator: successDenominator, numerator: successNumerator, tone: failShareTone } = getSummaryRateAg(agent);
  const successTone = successDenominator > 0 ? '' : 'text-faint';

  return (
    <div className="space-y-block">
      {/* Identity (name · badge · verdict) is owned solely by the always-visible header → the body starts with the single success-rate hero (DetailMetric) */}
      <DetailMetric
        label="Success rate"
        tone={successTone}
        value={<>
          <FailShareGlyph tone={failShareTone}/>
          {formatPctWithDenominator(successNumerator, successDenominator)}
        </>}
      />

      {/* role-description paragraph = body anchor (proportional, not mono). When absent, it shrinks to the status line's
          em-dash — no empty box taking up area (#4 recession = AREA). */}
      {agent.description && (
        <div className="fs-body text-dim leading-relaxed truncate" title={agent.description}>{agent.description}</div>
      )}

      {/* One last-run meta line (the activity word belongs to the drawer head). No description → a quiet em-dash at the end of the same line signals it. */}
      <div className="fs-meta text-dim">
        Last run <span title={agent.last_run_at || undefined}>{lastRun}</span>
        {!agent.description && (
          <span className="text-faint" title="No role description in the agent .md frontmatter."> · — no role description</span>
        )}
      </div>

      <window.UI.DetailField label="Requires" value={agent.compatibility}/>

      {/* One config line — dual-phase + origin pill · an absent origin uses the dashed muted variant → quieter than present data */}
      <div className="flex items-center gap-list flex-wrap">
        <Badge role="metadata">{phaseLabel}</Badge>
        {agent.origin ? (
          <Badge role="metadata">origin: {agent.origin}</Badge>
        ) : (
          <Badge role="metadata" absent title="Agent origin (agent-registry.json) — not recorded">origin: unknown</Badge>
        )}
      </div>
    </div>
  );
}

// 4. Quality signals (was "Health summary", demoted #2→#4 — the hero owns the verdict, so no duplicate pill here).
// rework distribution + review_flag ratio + formula caption (muted, at the end). Reuses the same buildQualityHealthRanking entry.
function AgentQualitySignalsSection({ drawerAgent, revisionState, reviewByAgentState, onRetry }) {
  const ranking = useMemoAg(
    () => buildQualityHealthRanking(
      readyData(revisionState)?.rows ?? [],
      readyData(reviewByAgentState)?.rows ?? [],
      Number.MAX_SAFE_INTEGER,
    ),
    [revisionState, reviewByAgentState],
  );

  const views = [revisionState, reviewByAgentState].map((state) => window.UI.getRegionView(state));
  const bothLoading = views.every((view) => view === 'loading');
  const bothError = views.every((view) => view === 'error');
  if (bothLoading) {
    return <DrawerSectionSkeleton rows={2} label="quality signals"/>;
  }
  if (bothError) {
    return (
      <window.UI.RegionUnavailable
        source="quality signals"
        error={revisionState.error || reviewByAgentState.error}
        isBusy={Boolean(revisionState.busy || reviewByAgentState.busy)}
        focusTargetId={IDS.DRAWER_SECTION.quality}
        onRetry={onRetry}
      />
    );
  }

  const entry = ranking.find((a) => a.agent === drawerAgent) || null;
  if (!entry) {
    return <DrawerSectionEmpty message="No revision/review_flag signal for this agent."/>;
  }

  const { Bar } = window.UI;
  const flagRatio = entry.reviewFlagRatio;
  const flagPct = formatPctAg(flagRatio * 100);
  // high-when-bad metric — a low ratio is neutral (no green needed), higher goes warn→crit.
  const flagBarTone = flagRatio >= 0.5 ? 'crit' : flagRatio >= 0.25 ? 'warn' : 'neutral';

  return (
    <div className="space-y-block">
      <div className="space-y-list">
        <DrawerInfoRow
          label="reworks"
          value={`${formatIntAg(entry.buckets.weightedRevisions)} in ${formatIntAg(entry.totalRevisions)} runs (avg ${formatDecimalAg(entry.avgRevision)})`}
          title="sum of revision_count across runs (a 4+ bucket counts as 4) — higher means more user-requested rework"
        />
        <DrawerInfoRow
          label="review_flag rate"
          value={flagPct}
          title="share of outcomes auto-flagged for review"
        />
        {/* review_flag-rate proportional bar — adds a % shape while keeping the text above (Track B driver). */}
        <Bar
          value={flagRatio}
          tone={flagBarTone}
          ariaLabel={`review_flag rate ${flagPct}`}
        />
      </div>
      <RevisionInlineMiniBar buckets={entry.buckets} total={entry.totalRevisions}/>
    </div>
  );
}

// 2. Performance — RED-method single-agent view. The hero owns the success rate → the duplicate box here is retired.
// runs/launches/needs-info/P95 2-col + latency p50/p95/p99 (the one allowed 3-up exception) + 7-day trend.
function AgentPerformanceSection({ agent, drawerAgent, summaryState, latencyState, trendByAgent, trendDates, overageState, overageByAgent, onRetry }) {
  const { TrendChart } = window.UI;
  const view = window.UI.getRegionView(summaryState);
  if (view === 'loading') {
    return <DrawerSectionSkeleton rows={3} label="performance"/>;
  }
  if (view === 'error') {
    return <window.UI.RegionUnavailable source="performance" error={summaryState.error} isBusy={summaryState.busy} focusTargetId={IDS.DRAWER_SECTION.performance} onRetry={onRetry}/>;
  }
  if (!agent) {
    return <DrawerSectionEmpty message="No performance data for this agent in the window."/>;
  }

  const needsContextCount = Number(agent.needs_context_count) || 0;
  const invocations = agent.invocations !== undefined ? agent.invocations : agent.invocations_30d;

  // latency row (p50/p95/p99) — when unpaired, error/empty shown independently.
  const latency = (readyData(latencyState)?.agents ?? []).find((a) => a.agent_id === drawerAgent) || null;
  const p95Sec = latency?.p95_ms != null ? Number(latency.p95_ms) / 1000 : null;
  // no P95 in a read latency payload → None; an unread payload → its loading look or Not loaded
  const p95Display = readyData(latencyState)
    ? (p95Sec == null ? <window.UI.AbsentValue kind="none"/> : formatDurationSecAg(p95Sec))
    : getUnreadValueAg(latencyState, 'response-time');
  const trend = trendByAgent ? trendByAgent.get(drawerAgent) : null;
  const hasTrend = Array.isArray(trend) && trend.length > 0;
  const crossing = getCrossingMetricsAg(overageState, overageByAgent, drawerAgent);

  return (
    <div className="space-y-block">
      {/* Single 2-col rhythm — success-rate box removed (owned by the hero). */}
      <div className="grid grid-cols-2 gap-block">
        <DetailMetric label="Total runs" value={formatIntAg(agent.runs)}/>
        <DetailMetric label="Launches" value={invocations == null ? <window.UI.AbsentValue kind="not-loaded" title="Launch count is not in the loaded agent summary"/> : formatIntAg(invocations)}/>
        <DetailMetric label="Needs info" value={formatIntAg(needsContextCount)}/>
        <DetailMetric label="P95" value={p95Display}/>
        <DetailMetric label="Budget crossings" value={crossing.count}/>
        <DetailMetric label="Peak crossing" value={crossing.peak}/>
      </div>

      <AgentLatencyRow latency={latency} state={latencyState} onRetry={onRetry}/>

      {/* 7-day success-based trend — not rendered without data (no injected estimates). */}
      <div>
        <div className="fs-meta text-faint mb-label">Runs per day · last <window.UI.NoWrap>7 days</window.UI.NoWrap></div>
        {hasTrend ? (
          <TrendChart
            label={`${agent.agent_name || drawerAgent} runs per day`}
            points={trend.map((value, i) => ({ label: trendDates?.[i] ?? '', value }))}
            kind="bars"
            formatValue={(v) => `${formatIntAg(v)} runs`}
          />
        ) : (
          <DrawerSectionEmpty message="No 7-day daily breakdown."/>
        )}
      </div>
    </div>
  );
}

// unread overage source → its loading look or Not loaded, never a 0 that reads as no crossing
function getCrossingMetricsAg(overageState, overageByAgent, agentId) {
  if (overageState?.status !== 'ready') {
    const unread = getUnreadValueAg(overageState, 'budget-crossing');
    return { count: unread, peak: unread };
  }
  const overage = overageByAgent?.get(agentId);
  const count = overage ? overage.overage_count : 0;
  return { count: formatIntAg(count), peak: count > 0 ? `${formatPctAg(overage.max_crossed_pct)} of budget` : <window.UI.AbsentValue kind="none"/> };
}

// a drawer value whose read has not landed: in flight → the loading look; failed → Not loaded, its cause on hover
function getUnreadValueAg(state, source) {
  const { getRegionView, getErrorCopy, LoadingPlaceholder, AbsentValue } = window.UI;
  if (getRegionView(state) === 'loading') return <LoadingPlaceholder label={source} className="justify-start"/>;
  const { sentence, detail } = getErrorCopy(state?.error, `the ${source} read`);
  return <AbsentValue kind="not-loaded" title={`${sentence} ${detail}`}/>;
}

// One latency p50/p95/p99 line — inline empty when unpaired (independent degrade inside Performance).
function AgentLatencyRow({ latency, state, onRetry }) {
  const view = window.UI.getRegionView(state);
  if (view === 'loading') {
    return <DrawerSectionSkeleton rows={1} label="latency"/>;
  }
  if (view === 'error') {
    return <window.UI.RegionUnavailable source="latency" error={state.error} isBusy={state.busy} focusTargetId={IDS.DRAWER_SECTION.performance} onRetry={onRetry}/>;
  }
  if (!latency || (latency.p50_ms == null && latency.p95_ms == null && latency.p99_ms == null)) {
    return <DrawerSectionEmpty message="No paired response-time data (no Start↔Stop events)."/>;
  }
  const fmt = (ms) => ms == null ? <window.UI.AbsentValue kind="none"/> : formatDurationMsAg(ms);
  return (
    <div className="space-y-block">
      <div className="grid grid-cols-3 gap-block">
        <DetailMetric label="P50" value={fmt(latency.p50_ms)}/>
        <DetailMetric label="P95" value={fmt(latency.p95_ms)}/>
        <DetailMetric label="P99" value={fmt(latency.p99_ms)}/>
      </div>
      {/* typical/slow/worst spread as a shape — bar widths (reusing LatencyBars) instead of comparing 3 numbers. */}
      <LatencyBars agents={[latency]}/>
    </div>
  );
}

// 3. Reliability — Failures + Lifecycle as one section of two sub-blocks
// (a) Breakages = Failed/Blocked/Rate metrics + last breakage + top concerns + keyword classes (muted at the end)
// (b) Lifecycle = unfinished pill + Started/Finished 2-col + duration triplet on one line
function AgentReliabilitySection({ agent, drawerAgent, failureByAgent, failureState, detailState, blockedState, lifecycleState, days, onRetry }) {
  // one separator at the AgentDrawerSection edge — the two sub-blocks split by gap-block spacing only (one divider vocabulary)
  return (
    <div className="space-y-block">
      <AgentReliabilityBreakages
        drawerAgent={drawerAgent}
        failureByAgent={failureByAgent}
        failureState={failureState}
        detailState={detailState}
        blockedState={blockedState}
        days={days}
        onRetry={onRetry}
      />
      <AgentReliabilityLifecycle
        agent={agent}
        drawerAgent={drawerAgent}
        lifecycleState={lifecycleState}
        onRetry={onRetry}
      />
    </div>
  );
}

// (a) Breakages — failure-patterns (filtered) summary + reuses the existing MergedBreakageSection (fail/blocked keyword categories).
function AgentReliabilityBreakages({ drawerAgent, failureByAgent, failureState, detailState, blockedState, days, onRetry }) {
  const view = window.UI.getRegionView(failureState);
  if (view === 'loading') {
    return <DrawerSectionSkeleton rows={2} label="failures"/>;
  }
  if (view === 'error') {
    return <window.UI.RegionUnavailable source="failure patterns" error={failureState.error} isBusy={failureState.busy} focusTargetId={IDS.DRAWER_SECTION.reliability} onRetry={onRetry}/>;
  }

  const failure = failureByAgent ? failureByAgent.get(drawerAgent) : null;
  // top_concerns of the failure-patterns row — the failureByAgent map lacks it → looked up directly from the source rows.
  const raw = (readyData(failureState)?.rows ?? []).find((r) => r.agent === drawerAgent) || null;
  const topConcerns = Array.isArray(raw?.top_concerns) ? raw.top_concerns : [];
  return (
    <div className="space-y-block">
      <div>
        <div className="fs-meta text-faint mb-label">Breakages</div>
        {failure && failure.total_breakages > 0 ? (
          <div className="space-y-block">
            <div>
              {failure.reconstructed > 0 && (
                <div className="fs-meta text-faint">
                  All records, {formatIntAg(failure.reconstructed)} reconstructed included
                </div>
              )}
              <div className="grid grid-cols-3 gap-block">
                <DetailMetric label="Failed" value={formatIntAg(failure.fail_count)}/>
                <DetailMetric label="Blocked" value={formatIntAg(failure.blocked_count)}/>
                <DetailMetric label="Rate" value={formatPctAg(failure.breakage_rate * 100)}/>
              </div>
            </div>
            <DrawerInfoRow
              label="last breakage"
              value={failure.last_breakage_at ? formatRelativeTimeAg(failure.last_breakage_at) : <window.UI.AbsentValue kind="none"/>}
              title={failure.last_breakage_at || undefined}
            />
            {topConcerns.length > 0 && (
              <div>
                <div className="fs-meta text-faint mb-label">Top concerns</div>
                <ul className="flex flex-col gap-stack">
                  {topConcerns.map((c, i) => (
                    <li key={i} className="fs-body text-dim leading-snug" style={CONCERN_CLAMP_STYLE} title={c}>{getConcernTextAg(c)}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <DrawerSectionEmpty message={`No fail or blocked outcomes in the last ${days} days.`}/>
        )}
      </div>

      {/* fail/blocked keyword cause categories — reuses the existing component. */}
      <MergedBreakageSection
        detailState={detailState}
        blockedState={blockedState}
        days={days}
        onRetry={onRetry}
      />
    </div>
  );
}

// concerns arrive cut mid-sentence → drop the closers, separators and emptied pairs a cut leaves in front; a real opener stays
function getConcernTextAg(raw) {
  return String(raw).replace(/\s+/g, ' ').trim().replace(/^(?:[\])}>,.;:!?]|\[\]|\(\)|\{\})+\s*/u, '');
}

// (b) Lifecycle — lifecycle-stats (agent_type filter) start/completed gap + duration distribution (collapsed into 1 mono line).
function AgentReliabilityLifecycle({ agent, drawerAgent, lifecycleState, onRetry }) {
  const view = window.UI.getRegionView(lifecycleState);
  if (view === 'loading') {
    return <DrawerSectionSkeleton rows={2} label="lifecycle"/>;
  }
  if (view === 'error') {
    return <window.UI.RegionUnavailable source="lifecycle stats" error={lifecycleState.error} isBusy={lifecycleState.busy} focusTargetId={IDS.DRAWER_SECTION.reliability} onRetry={onRetry}/>;
  }

  // agent_type == agent_id == drawerAgent (current cycle convention).
  const row = (readyData(lifecycleState)?.rows ?? []).find((r) => r.agent_type === drawerAgent) || null;
  const lastRun = agent?.last_run_at ? formatRelativeTimeAg(agent.last_run_at) : <window.UI.AbsentValue kind="none"/>;

  if (!row) {
    return (
      <div>
        <div className="fs-meta text-faint mb-label">Lifecycle</div>
        <div className="space-y-block">
          <DrawerInfoRow label="last active" value={lastRun} title={agent?.last_run_at || undefined}/>
          <DrawerSectionEmpty message="No SubagentStart/Stop lifecycle events for this agent."/>
        </div>
      </div>
    );
  }

  const { BulletBar, Badge } = window.UI;
  const startCount = Number(row.start_count) || 0;
  const completedCount = Number(row.completed_count) || 0;
  const orphans = Math.max(0, startCount - completedCount);
  const orphanRatio = startCount > 0 ? orphans / startCount : 0;
  const orphanTone = orphanRatio >= ORPHAN_RATIO_CRIT_THRESHOLD ? 'crit'
    : orphanRatio >= ORPHAN_RATIO_WARN_THRESHOLD ? 'warn' : 'ok';
  // finished/started ratio — reuses orphanTone (leak severity) as the fill tone, adding shape to the BulletBar.
  const finishedRatio = startCount > 0 ? completedCount / startCount : 0;

  const fmtDur = (sec) => sec == null ? <window.UI.AbsentValue kind="none"/> : formatDurationSecAg(sec);

  return (
    <div>
      <div className="fs-meta text-faint mb-label">Lifecycle</div>
      <div className="space-y-block">
        <div className="flex items-center gap-list flex-wrap">
          <Badge role="status" tone={orphanTone}>
            {formatIntAg(orphans)} unfinished · {formatPctAg(orphanRatio * 100)}
          </Badge>
        </div>
        {/* finished-vs-started bar — completion shape beside the ratio (higher = less leakage) */}
        {startCount > 0 && (
          <BulletBar
            value={finishedRatio}
            tone={orphanTone}
            ariaLabel={`finished ${completedCount} of started ${startCount} (${formatPctAg(finishedRatio * 100)})`}
          />
        )}
        <div className="grid grid-cols-2 gap-block">
          <DetailMetric label="Started" value={formatIntAg(startCount)}/>
          <DetailMetric label="Finished" value={formatIntAg(completedCount)}/>
        </div>
        {/* duration triplet on one line — tnum digit alignment */}
        <div className="fs-meta text-dim tnum" title="avg takes in the slowest runs beyond p95, so a long tail can lift it above p95">
          avg {fmtDur(row.avg_duration_sec)} · p95 {fmtDur(row.p95_duration_sec)} · max {fmtDur(row.max_duration_sec)}
        </div>
      </div>
    </div>
  );
}

// 5. Recent activity — the latest per-agent outcomes fetched when the drawer opens (result dual-encoded).
function AgentRecentActivitySection({ recentState, days, onRetry }) {
  const view = window.UI.getRegionView(recentState);
  if (view === 'loading') {
    return <DrawerSectionSkeleton rows={3} label="recent activity"/>;
  }
  if (view === 'error') {
    return <window.UI.RegionUnavailable source="recent activity" error={recentState.error} isBusy={recentState.busy} focusTargetId={IDS.DRAWER_SECTION.recent} onRetry={onRetry}/>;
  }
  const rows = readyData(recentState)?.rows ?? [];
  if (rows.length === 0) {
    return <DrawerSectionEmpty message="No outcomes recorded for this agent."/>;
  }
  return (
    <div className="divide-y divide-line">
      {rows.map((r) => (
        <RecentActivityRow key={r.id} row={r}/>
      ))}
    </div>
  );
}

// result → tone+glyph dual encoding (same meaning as the resultToneO mapping · TONE_GLYPH glyphs).
function resultToneAg(result) {
  if (result === 'done') return 'ok';
  if (result === 'done_with_concerns') return 'warn';
  if (result === 'blocked') return 'info';
  if (result === 'needs_context') return 'info';
  if (result === 'fail') return 'crit';
  return 'neutral';
}

function RecentActivityRow({ row }) {
  const { Badge, Icon, TONE_ICON, MachineString } = window.UI;
  const revision = Number(row.revision_count) || 0;
  return (
    <div className="flex items-center justify-between gap-label min-h-[var(--row-h)] fs-body">
      <div className="flex items-center gap-label min-w-0">
        <Badge role="status" tone={resultToneAg(row.result)}>{row.result}</Badge>
        <MachineString className="fs-meta text-dim truncate">{row.task_type}</MachineString>
      </div>
      <div className="flex items-center gap-label shrink-0 fs-meta text-faint tnum">
        {row.confidence && <span title="confidence">{row.confidence}</span>}
        {revision > 0 && (
          <span title="revision_count" className="inline-flex items-center gap-label-inline">
            <span className="text-warn inline-flex" aria-hidden="true"><Icon name={TONE_ICON.warn} size={11}/></span>
            rev {revision}
          </span>
        )}
        <span title={row.record_ts}>{formatRelativeTimeAg(row.record_ts)}</span>
      </div>
    </div>
  );
}

// Combined fail/blocked sub-section — client merge of the 2 fail/blocked fetches by category.
// Ratio denominator = fail+blocked summed (per-fetch pct is meaningless after summing → recomputed from counts).
function MergedBreakageSection({ detailState, blockedState, days, onRetry }) {
  const { Icon } = window.UI;
  const merged = useMemoAg(
    () => mergeBreakageReasons(readyData(detailState), readyData(blockedState)),
    [detailState, blockedState],
  );

  const isLoading = [detailState, blockedState].some((s) => window.UI.getRegionView(s) === 'loading');
  const firstError = [detailState, blockedState].find((s) => window.UI.getRegionView(s) === 'error');

  return (
    <div>
      <div
        className="fs-meta text-faint mb-label flex items-center gap-label-inline"
        title="Combined result IN ('fail','blocked') — same scope as the summary Failed or blocked column (needs_context excluded)">
        <Icon name="x" size={12}/>
        Why tasks failed · fail+blocked ({days}d)
      </div>
      {isLoading ? (
        <DrawerSectionSkeleton rows={3} label="failure causes"/>
      ) : firstError ? (
        <window.UI.RegionUnavailable source="failure causes" error={firstError.error} isBusy={firstError.busy} focusTargetId={IDS.DRAWER_SECTION.reliability} onRetry={onRetry}/>
      ) : (
        <MergedBreakageBody merged={merged} days={days}/>
      )}
    </div>
  );
}

function MergedBreakageBody({ merged, days }) {
  const { EmptyState, MachineString } = window.UI;
  if (!merged || merged.total === 0) {
    return <EmptyState message="No failed or blocked tasks" hint={`None were recorded in the last ${days} days.`}/>;
  }

  return (
    <div className="space-y-list">
      {merged.reasons.map((r) => {
        const pct = merged.total > 0 ? (r.count / merged.total) * 100 : 0;
        return (
          <div key={r.category} className="fs-body">
            <div className="flex justify-between mb-stack">
              <MachineString>{r.category}</MachineString>
              <span
                className="text-dim tnum"
                title={`fail ${r.failCount} + blocked ${r.blockedCount}`}>
                {r.count} · {formatPctAg(pct, 0)}
              </span>
            </div>
            <div className="h-1.5 bg-sunken rounded-full overflow-hidden">
              <div className="h-full bg-data" style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}/>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// The 2 fail/blocked failure-reasons responses → merged by category.
// Each response's pct uses its own denominator, so it is discarded; counts are summed and re-derived on the combined denominator (caller).
function mergeBreakageReasons(failData, blockedData) {
  const byCategory = new Map();
  const addReasons = (data, side) => {
    const reasons = data?.reasons ?? [];
    for (const r of reasons) {
      if (!r || !r.category) continue;
      let entry = byCategory.get(r.category);
      if (!entry) {
        entry = { category: r.category, count: 0, failCount: 0, blockedCount: 0 };
        byCategory.set(r.category, entry);
      }
      const count = Number(r.count) || 0;
      entry.count += count;
      entry[side] += count;
    }
  };
  addReasons(failData, 'failCount');
  addReasons(blockedData, 'blockedCount');

  const reasons = Array.from(byCategory.values()).sort((a, b) => b.count - a.count);
  return { reasons, total: (Number(failData?.meta?.total_failures) || 0) + (Number(blockedData?.meta?.total_failures) || 0) };
}

// Drawer metric — label over a sans tnum value, flat on its section (no card inside the section card).
function DetailMetric({ label, value, tone = '' }) {
  return (
    <div className="flex flex-col">
      <div className="fs-meta text-faint min-h-[2.5em] leading-tight">{label}</div>
      <div className={`font-semibold mt-stack tnum fs-title ${tone}`}>{value}</div>
    </div>
  );
}

// Panel 1: Success-rate matrix — the "By task type" fold is its card, so the region draws none of its own

function SuccessRateMatrixRegion({ failures, state, days, onRetry }) {
  return (
    <div id={IDS.REGION_CARD.successRates} className="min-w-0">
      <SuccessRateMatrixBody failures={failures} state={state} days={days} onRetry={onRetry}/>
    </div>
  );
}

// non-table blocks of the flush fold → the card-pad inset the table's edge cells carry
function MatrixInsetAg({ children }) {
  return <div className="px-card-pad pb-card-pad"><window.UI.Stack gap="block">{children}</window.UI.Stack></div>;
}

// server SUCCESS_RATE_LIMIT saturated → rows cut, matrix incomplete · status = glyph + word, tone on the glyph only
function MatrixRowLimitNote() {
  const { Icon, TONE_ICON } = window.UI;

  return (
    <p className="inline-flex items-center gap-label-inline fs-meta text-dim" title="Server row limit hit — matrix incomplete. Shorten the time range for complete data.">
      <span aria-hidden="true" className="text-warn inline-flex"><Icon name={TONE_ICON.warn} size={12}/></span>
      Row limit hit — some rows missing
    </p>
  );
}

function SuccessRateMatrixBody({ failures, state, days, onRetry }) {
  // Hooks run before the early return.
  const matrix = useMemoAg(
    () => buildSuccessRateMatrix(readyData(state)?.rows ?? []),
    [state],
  );

  const view = window.UI.getRegionView(state);
  if (view === 'loading') {
    return <MatrixInsetAg><window.UI.LoadingPlaceholder label="success matrix" minHeight={280}/></MatrixInsetAg>;
  }
  if (view === 'error') {
    return <MatrixInsetAg><window.UI.RegionFailure source={REGION_FEEDERS.success} region="success rates" error={state.error} isBusy={state.busy} failures={failures} focusTargetId={IDS.REGION_CARD.successRates} onRetry={onRetry}/></MatrixInsetAg>;
  }

  const notice = readyData(state)?.truncated === true && <MatrixRowLimitNote/>;
  if (matrix.agents.length === 0) {
    return <MatrixInsetAg>{notice}<window.UI.EmptyState message="No success-rate events" hint={`None were recorded in the last ${days} days.`}/></MatrixInsetAg>;
  }
  return <SuccessRateMatrixPanel matrix={matrix} notice={notice}/>;
}

const MATRIX_FULL_ID = 'agents-success-matrix-full';

// off-target list first, every pair behind a collapsed disclosure → the table mounts only once opened, so its sparklines cost nothing until asked for
function SuccessRateMatrixPanel({ matrix, notice }) {
  const [isOpen, setOpen] = useStateAg(false);
  const agentCount = matrix.agents.length;

  return (
    <>
      <MatrixInsetAg>
        {notice}
        <SuccessRateOffTargetList rows={getOffTargetRowsAg(matrix)}/>
        <window.UI.Cluster gap="control-group" className="items-center">
          <window.UI.DisclosureButton
            isOpen={isOpen}
            onToggle={() => setOpen((v) => !v)}
            controls={MATRIX_FULL_ID}
            className="fs-meta"
            label={`Full matrix — ${agentCount} ${agentCount === 1 ? 'agent' : 'agents'} × ${TASK_TYPE_COLUMNS.length} task types`}
          />
          <window.UI.CardInfo label="How the task-type matrix is counted"><SuccessRateLegend/></window.UI.CardInfo>
        </window.UI.Cluster>
      </MatrixInsetAg>
      <div id={MATRIX_FULL_ID} hidden={!isOpen}>
        {isOpen && <SuccessRateMatrixTable matrix={matrix}/>}
      </div>
    </>
  );
}

function SuccessRateOffTargetList({ rows }) {
  if (rows.length === 0) {
    return <p className="fs-meta text-faint">{`No agent × task type pair at ${getFailShareLabel()}.`}</p>;
  }

  return (
    <ul aria-label="Off-target pairs per agent" className="divide-y divide-line">
      {rows.map((row) => <SuccessRateOffTargetRow key={row.agent} agent={row.agent} pairs={row.pairs}/>)}
    </ul>
  );
}

function SuccessRateOffTargetRow({ agent, pairs }) {
  const isUnknownAgent = agent === UNKNOWN_AGENT_ID;

  return (
    <li className="flex flex-wrap items-center gap-control min-h-[var(--row-h)]">
      <span className="text-ink min-w-0 truncate" title={isUnknownAgent ? UNKNOWN_AGENT_TITLE : agent}>
        {isUnknownAgent
          ? <span className="text-dim">{UNKNOWN_AGENT_LABEL}</span>
          : <window.UI.AgentName name={agent}/>}
      </span>
      <ul aria-label={`${agent} off-target task types`} className="flex flex-wrap gap-control">
        {pairs.map(({ taskType, cell }) => <SuccessRateOffTargetPair key={taskType} taskType={taskType} cell={cell}/>)}
      </ul>
    </li>
  );
}

function SuccessRateOffTargetPair({ taskType, cell }) {
  return (
    <li className="inline-flex items-center gap-label-inline fs-meta tnum whitespace-nowrap"
      title={`${taskType} — ${cell.failureCount} of ${cell.rateDenominator} failed or blocked`}>
      <FailShareGlyph tone="crit"/>
      <span>{taskType}</span>
      <span className="font-semibold">{formatPctAg(cell.pooledRate * 100)}</span>
      <span className="text-dim">n={cell.rateDenominator}</span>
    </li>
  );
}

const MATRIX_COLUMNS = [
  { key: 'agent', label: 'Agent' },
  ...TASK_TYPE_COLUMNS.map((c) => ({ key: c.key, label: c.label, isNumeric: true })),
];
// agent-name width the threshold reserves — a budget, not a cell width: the row-header cell has none and wraps anywhere
const MATRIX_AGENT_NAME_PX = 132;
const MATRIX_CELL_PAD_PX = 12; // --space-3 on each side of a cell
const MATRIX_EDGE_PAD_PX = 16; // --card-pad on the outer side of the first and last cell
// agent name + sparklines + every cell's padding, edge cells' card-pad surplus included → narrower than this, rows stack rather than clip a column
const MATRIX_STACK_BELOW_PX = MATRIX_AGENT_NAME_PX
  + TASK_TYPE_COLUMNS.length * SPARK_WIDTH
  + (TASK_TYPE_COLUMNS.length + 1) * 2 * MATRIX_CELL_PAD_PX
  + 2 * (MATRIX_EDGE_PAD_PX - MATRIX_CELL_PAD_PX);

function SuccessRateMatrixTable({ matrix }) {
  return (
    <window.UI.Table
      caption="Success rate per agent and task type"
      columns={MATRIX_COLUMNS}
      isHeadSticky
      stackBelowPx={MATRIX_STACK_BELOW_PX}
      bodies={[{ key: 'agents', rows: (view) => matrix.agents.map((agent) => <SuccessRateMatrixRow key={agent} view={view} agent={agent} cells={matrix.cells}/>) }]}/>
  );
}

function SuccessRateMatrixRow({ view, agent, cells }) {
  const { TableRow, TableCell } = window.UI;
  const isUnknownAgent = agent === UNKNOWN_AGENT_ID;

  return (
    <TableRow view={view} aria-label={isUnknownAgent ? UNKNOWN_AGENT_TITLE : undefined}>
      <TableCell view={view} kind="row-header" title={isUnknownAgent ? UNKNOWN_AGENT_TITLE : agent}>
        {isUnknownAgent
          ? <span className="text-dim">{UNKNOWN_AGENT_LABEL}</span>
          : <window.UI.AgentName name={agent}/>}
      </TableCell>
      {TASK_TYPE_COLUMNS.map((c) => (
        <SuccessRateCell key={c.key} view={view} agent={agent} taskType={c.label} cell={cells[`${agent}|${c.key}`]}/>
      ))}
    </TableRow>
  );
}

// ⓘ body of the task-type fold → glyph legend + counting method off the page
function SuccessRateLegend() {
  return (
    <window.UI.Stack gap="label" className="fs-meta text-dim">
      <window.UI.Cluster gap="control-group" className="items-center">
        <span className="text-faint">Legend</span>
        <LegendSwatch colorVar="--crit"  label={getFailShareLabel()}/>
        <LegendSwatch colorVar="--data"  label={`below that, or n < ${window.UI.LOW_N_MIN}`}/>
      </window.UI.Cluster>
      <p>n = passed + failed; reconstructed records and other results are left out, so it can sit below the ledger's count</p>
    </window.UI.Stack>
  );
}

function LegendSwatch({ colorVar, label }) {
  return (
    <span className="inline-flex items-center gap-label-inline">
      <span aria-hidden="true" className="w-2.5 h-2.5 rounded-sm" style={{ background: `rgb(var(${colorVar}) / 0.45)`, border: `1px solid rgb(var(${colorVar}))` }}/>
      {label}
    </span>
  );
}

// rateDenominator = success + failure with reconstructed rows removed — never totalCount · low sample → no tone.
function getCellFailShareTone(cell) {
  if (!cell || cell.pooledRate === null || cell.rateDenominator < window.UI.LOW_N_MIN) return null;
  return getFailShareTone(cell.failureCount, cell.rateDenominator);
}

function SuccessRateCell({ view, agent, taskType, cell }) {
  const cellProps = { view, textRole: 'meta', label: taskType, isNumeric: true };

  if (!cell || cell.totalCount === 0) {
    return <window.UI.TableCell {...cellProps} title={`${agent} · ${taskType} — no data`}><window.UI.AbsentValue kind="none"/></window.UI.TableCell>;
  }
  // denominator 0 (only non-success/fail results) → rate undefined — None, never a fabricated 0%
  if (cell.pooledRate === null) {
    return (
      <window.UI.TableCell {...cellProps} title={`${agent} · ${taskType} — nothing conclusive to rate (no success/fail · ${cell.totalCount} total)`}>
        <window.UI.AbsentValue kind="none"/> <span className="text-dim">· {cell.totalCount}</span>
      </window.UI.TableCell>
    );
  }

  const isLowSample = cell.rateDenominator < window.UI.LOW_N_MIN;
  const failShareTone = getCellFailShareTone(cell);
  const isCrit = failShareTone === 'crit';
  const isStacked = view?.isStacked ?? false;
  const ariaLabel =
    `${agent} ${taskType} — pooled success rate ${formatPctAg(cell.pooledRate * 100, 0)} (${cell.successCount}/${cell.rateDenominator}), ` +
    `${cell.totalCount} total` +
    (isLowSample ? ' (small sample)' : '') +
    (isCrit ? ` (${getFailShareLabel()} — check this pair)` : '');

  return (
    <window.UI.TableCell {...cellProps}
      title={`${agent} · ${taskType}\npooled ${formatPctAg(cell.pooledRate * 100)} (${cell.successCount}/${cell.rateDenominator})${isLowSample ? ` · small sample (n=${cell.rateDenominator} < ${window.UI.LOW_N_MIN})` : ''} · ${cell.totalCount} total${cell.reconstructed > 0 ? ` · ${cell.reconstructed} reconstructed excluded` : ''}`}
      aria-label={ariaLabel}>
      {/* wide: sparkline over rate over sample, each unbroken → a column is as wide as its longest line · stacked: one inline fact, no sparkline */}
      <div className={isStacked ? 'inline-flex items-center gap-label-inline' : 'flex flex-col items-end gap-stack'}>
        {!isStacked && <SuccessRateSparkline points={cell.points} colorVar={isCrit ? '--crit' : '--data'} name={`${agent} ${taskType}`}/>}
        <div className="flex items-center gap-label-inline whitespace-nowrap">
          <FailShareGlyph tone={failShareTone}/>
          <span className="font-semibold">{formatPctAg(cell.pooledRate * 100, 0)}</span>
        </div>
        <div className="text-dim whitespace-nowrap">
          {isLowSample ? <window.UI.LowSampleMark n={cell.rateDenominator}/> : `n=${cell.rateDenominator}`}
        </div>
      </div>
    </window.UI.TableCell>
  );
}

function SuccessRateSparkline({ points, colorVar, name }) {
  const { LineChart, Line, YAxis } = window.Recharts;

  // Non-Responsive Recharts needs an explicit width/height — ResponsiveContainer is impractical at matrix density.
  return (
    <span role="img" aria-label={`${name} daily success rate`} title={`${name} daily success rate`} className="inline-flex">
    <LineChart
      width={SPARK_WIDTH}
      height={SPARK_HEIGHT}
      data={points}
      margin={{ top: 2, right: 2, bottom: 2, left: 2 }}>
      <YAxis hide domain={[0, 1]}/>
      <Line
        type="monotone"
        dataKey="rate"
        stroke={`rgb(var(${colorVar}))`}
        strokeWidth={1.5}
        dot={false}
        connectNulls={false}
        isAnimationActive={false}
      />
    </LineChart>
    </span>
  );
}

// Panel 1b: Top-N failing (agent, task_type) pairs.
// Matrix companion — shows only pairs whose pooled success rate < threshold → action items stay visible even when most cells are green (research R2).

function TopNFailingAgentsCard({ failures, state, days, onRetry, failureByAgent }) {
  const [isShowingAll, setShowingAll] = useStateAg(false);

  // Same row input as the matrix — avoids a duplicate fetch · every failing pair kept, the slot decides how many show.
  const { failingPairs, failingTotal, measuredPairs } = useMemoAg(
    () => buildTopNFailing(readyData(state)?.rows ?? [], Number.POSITIVE_INFINITY),
    [state],
  );
  const { rows, hiddenCount } = window.UI.getSlotRows(failingPairs, PAIRED_CARD_SIZE);

  // Denominator = the agent × task-type pairs actually measured in the window.
  return (
    <div id={IDS.REGION_CARD.failingPairs} className="min-w-0">
      <window.UI.Card
        size={PAIRED_CARD_SIZE}
        title="Most-failing pairs"
        sub={getFailingPairsSub(state.status, failingTotal, measuredPairs, days)}
        isFlush={window.UI.hasRegionRows(state, failingPairs)}
        foot={state.status === 'ready' && (hiddenCount > 0 || isShowingAll) && (
          <PairedCardFootAg total={failingPairs.length} isShowingAll={isShowingAll} onToggle={() => setShowingAll((v) => !v)}/>
        )}>
        <TopNFailingAgentsBody failures={failures} state={state} days={days} onRetry={onRetry} pairs={isShowingAll ? failingPairs : rows} failureByAgent={failureByAgent}/>
      </window.UI.Card>
    </div>
  );
}

// Loaded-only `n of N` head — a never-loaded zero is forbidden by the state contract; no failing pair → no sub, the body says so
function getFailingPairsSub(status, failingTotal, measuredCount, days) {
  if (status === 'loading') return `last ${days} days`;
  if (status !== 'ready') return 'Unavailable — not loaded';
  if (failingTotal === 0) return null;
  return `${formatIntAg(failingTotal)} of ${formatIntAg(measuredCount)} pairs at or below ${getOffTargetRateLabelAg()}`;
}

/**
 * Pinned foot of a paired S card: "Show all N" while rows sit past the slot.
 * @param total - every row the card holds; the toggle opens them in the card itself
 */
function PairedCardFootAg({ total, isShowingAll, onToggle }) {
  return (
    <button type="button" className="btn ghost sm ml-auto shrink-0" aria-expanded={isShowingAll} onClick={onToggle}>
      {isShowingAll ? `Show top ${window.UI.CARD_SLOTS[PAIRED_CARD_SIZE].rowCount}` : `Show all ${total}`}
    </button>
  );
}

function TopNFailingAgentsBody({ failures, state, days, onRetry, pairs, failureByAgent }) {
  const view = window.UI.getRegionView(state);
  if (view === 'loading') {
    return <window.UI.LoadingPlaceholder label="most-failing pairs" minHeight={200}/>;
  }
  if (view === 'error') {
    return <window.UI.RegionFailure source={REGION_FEEDERS.success} region="failure rates" error={state.error} isBusy={state.busy} failures={failures} focusTargetId={IDS.REGION_CARD.failingPairs} onRetry={onRetry}/>;
  }
  if (pairs.length === 0) {
    return <window.UI.EmptyState message={`No pair at or below ${getOffTargetRateLabelAg()}`} hint="Every pair is above that rate."/>;
  }

  return <TopNFailingAgentsTable pairs={pairs} failureByAgent={failureByAgent} days={days}/>;
}

// Server last_breakage_at (MAX(record_ts), blocked included) first · when absent, falls back to a client-derived event_date.
// The server value is an absolute timestamp → visible text is relative time (tz-independent) · the tooltip absolute value reads in the display zone; a client-derived value stays a YYYY-MM-DD string.
function getPairOutcomesHref(pair, days) {
  return `#outcomes?agent=${encodeURIComponent(pair.agent)}&task_type=${encodeURIComponent(pair.task_type)}&days=${days}`;
}

function resolveLastBreakage(pair, failureByAgent) {
  const serverTs = failureByAgent?.get(pair.agent)?.last_breakage_at;
  if (serverTs) {
    return { text: formatRelativeTimeAg(serverTs), title: `Last failure (fail+blocked) ${window.UI.formatKstFull(serverTs)}`, fromServer: true };
  }
  if (pair.lastFailureDate) {
    return { text: window.UI.formatKstDay(pair.lastFailureDate), title: `Last fail event_date (client-derived · blocked not included) ${pair.lastFailureDate}`, fromServer: false };
  }
  return { text: window.UI.EMPTY_VALUE_TEXT, title: 'no failure data', fromServer: false };
}

// thead column driver — only alignment / width / label differ; the sticky style is shared.
const TOPN_FAILING_COLUMNS = [
  { key: 'agent',   label: 'Agent',   align: 'left',  width: 'auto', title: undefined },
  { key: 'task',    label: 'Task',    align: 'left',  width: 'auto', title: undefined },
  { key: 'success', label: 'Success', align: 'right', width: '7rem', title: undefined },
  // failure-patterns last_breakage_at (server MAX(record_ts) · blocked included) adopted first.
  { key: 'last',    label: 'Last failure', align: 'right', width: '6rem', title: 'Most recent failure per agent — failure-patterns last_breakage_at (fail+blocked) preferred · falls back to success-rate event_date (fail only)' },
];

function TopNFailingAgentsTable({ pairs, failureByAgent, days }) {
  const { Table, TableRow, TableCell } = window.UI;
  const lowN = window.UI.LOW_N_MIN;
  const solidPairs = pairs.filter((p) => p.rateDenominator >= lowN);
  const lowPairs = pairs.filter((p) => p.rateDenominator < lowN);

  const renderPairRow = (p, view) => {
    const breakage = resolveLastBreakage(p, failureByAgent);
    const isLowSample = p.rateDenominator < lowN;
    return (
      <TableRow view={view} key={`${p.agent}|${p.task_type}`}>
        <TableCell view={view} className="text-ink truncate" style={{ maxWidth: 160 }} title={`Open ${p.agent} · ${p.task_type} in Task results`}>
          <a className="inline-target max-w-full underline decoration-dotted" href={getPairOutcomesHref(p, days)}>
            <window.UI.AgentName name={p.agent} className="truncate"/>
          </a>
        </TableCell>
        <TableCell view={view} textRole="meta" className="text-dim">
          {p.task_type}
        </TableCell>
        <TableCell view={view}
          isNumeric
          title={`pooled passed ${p.successCount} / (passed+failed) ${p.rateDenominator} · ${p.totalCount} total${isLowSample ? ` · small sample (n=${p.rateDenominator} < ${lowN})` : ''}`}>
          {window.UI.formatPctWithDenominator(p.successCount, p.rateDenominator)}
          {isLowSample && <window.UI.LowSampleMark n={p.rateDenominator}/>}
        </TableCell>
        <TableCell view={view}
          isNumeric
          textRole="meta"
          className={breakage.fromServer ? 'text-dim' : 'text-faint'}
          title={breakage.title}>
          {breakage.text}
        </TableCell>
      </TableRow>
    );
  };

  const renderPairRows = (view) => <>
    {solidPairs.map((p) => renderPairRow(p, view))}
    {lowPairs.length > 0 && (
      <TableRow view={view}>
        <TableCell view={view} kind="span" className="fs-meta text-dim">
          Low sample — n under {lowN}, read as a hint
        </TableCell>
      </TableRow>
    )}
    {lowPairs.map((p) => renderPairRow(p, view))}
  </>;

  return <Table caption="Most-failing pairs" isHeadSticky columns={getPairedColumnsAg(TOPN_FAILING_COLUMNS)}
    widths={TOPN_FAILING_COLUMNS.map((c) => c.width)} bodies={[{ key: 'pairs', rows: renderPairRows }]}/>;
}

// Paired column specs → Table columns: a right-aligned column is numeric, its title rides the label.
function getPairedColumnsAg(specs) {
  return specs.map((c) => ({ key: c.key, isNumeric: c.align === 'right', label: <span title={c.title}>{c.label}</span> }));
}

// AgentQualityHealth (col-span-full) — unifies the self-improvement signals.
// Left 60% review_flag 7-day timeline (ComposedChart bars + ratio line) + right 40% Quality Health Index TOP 5 compact list.
// Client-side join of the parallel revisionState + reviewState fetch results on the agent key.

// Quality Health Index weights — health = 1 - (0.6 × normalized_revision + 0.4 × review_flag_ratio).
// Higher score is healthier · TOP 5 = lowest scores first (biggest improvement ROI first).
// TODO(maintainer/TICKET-quality-weights): tune the weights — recompute after 7 days of data accumulate
const QH_REVISION_WEIGHT = 0.6;
const QH_REVIEW_FLAG_WEIGHT = 0.4;
// Absolute-basis normalisation — avgRevision 0.5 (= rework on one of two tasks) is pinned as a 100% penalty.
// peer-independent: removing one agent cannot move another agent's score (fleet min/max anchors retired).
const QH_REVISION_TARGET = 0.5;
// Absolute cut points for the health verdict bands — re-anchored on the post-R2 distribution (measured over 30 days): the bottom "Needs attention" band is an actionable few.
const QH_HEALTH_CRIT_MAX = 0.5;
const QH_HEALTH_WARN_MAX = 0.7;
// review_flag timeline left/right axis labels — avoids creating new objects on every re-render (Recharts pattern).
// The left-axis bars stack flag "reasons" (empty_metric + polar_mismatch), not the total flag count →
// 'Flagged per day' overstates it (the total flagged is carried by the right rate line and tooltip). Label corrected to the reason basis.
const QH_TIMELINE = Object.freeze({
  AXIS_LABEL: {
    COUNT: {
      value: 'Flag reasons / day',
      angle: -90,
      position: 'insideLeft',
      fill: 'rgb(var(--dim))',
      style: { textAnchor: 'middle', fontSize: 'var(--fs-meta)' },
    },
    RATIO: {
      value: 'Rate (%)',
      angle: 90,
      position: 'insideRight',
      fill: 'rgb(var(--dim))',
      style: { textAnchor: 'middle', fontSize: 'var(--fs-meta)' },
    },
  },
  // an SVG presentation attribute cannot resolve a var() → the meta token rides the CSS style
  TICK_STYLE: { fill: 'rgb(var(--faint))', style: { fontSize: 'var(--fs-meta)', fontVariantNumeric: 'tabular-nums' } },
});

function QualityHealthTimeline({ failures, state, onRetry }) {
  const view = window.UI.getRegionView(state);
  if (view === 'loading') {
    return <window.UI.LoadingPlaceholder label="review_flag timeline" minHeight={260}/>;
  }
  if (view === 'error') {
    return <window.UI.RegionFailure source={REGION_FEEDERS.review} region="review_flag data" error={state.error} isBusy={state.busy} failures={failures} focusTargetId={IDS.REGION_CARD.reviewFlags} onRetry={onRetry}/>;
  }
  const rows = readyData(state)?.rows ?? [];
  if (rows.length === 0) {
    return <window.UI.EmptyState message="No review flags" hint="No agent is flagged for review."/>;
  }

  const chartRows = rows.map((r) => ({
    date: typeof r.event_date === 'string' ? r.event_date.slice(5) : '',
    fullDate: r.event_date,
    total_count:           Number(r.total_count) || 0,
    review_flagged_count:  Number(r.review_flagged_count) || 0,
    empty_metric_count:    Number(r.empty_metric_count) || 0,
    polar_mismatch_count:  Number(r.polar_mismatch_count) || 0,
    review_flag_ratio_pct: (Number(r.review_flag_ratio) || 0) * 100,
    // Ratio fields already present in the response but not shown (absolute and share provided together with the count).
    empty_metric_ratio_pct: (Number(r.empty_metric_ratio) || 0) * 100,
  }));

  return (
    <>
      <div className="fs-meta text-dim tnum mb-label">{formatIntAg(getReviewFlagTotalsAg(rows).flagged)} flagged</div>
      <QualityHealthTimelineChart rows={chartRows}/>
    </>
  );
}

// definite height → the open Instrumentation fold is content-sized, so a flex-fill chart collapses to 0
const REVIEW_FLAG_CHART_STYLE = { width: '100%', height: 220 };

// The flagged-rate line names the image — the stacked bars are its breakdown.
function QualityHealthTimelineChart({ rows }) {
  const { ResponsiveContainer, ComposedChart, Bar, Line, XAxis, YAxis, Tooltip, CartesianGrid } = window.Recharts;
  const ratePoints = rows.map((r) => ({ label: r.fullDate, value: r.review_flag_ratio_pct }));

  return (
    <div style={REVIEW_FLAG_CHART_STYLE} {...window.UI.getChartImageProps('Daily flagged rate', ratePoints, formatPctAg)}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={rows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="rgb(var(--line))" strokeDasharray="3 3" vertical={false}/>
          <XAxis
            dataKey="date"
            {...window.UI.getChartXAxisProps(rows.map((row) => row.date))}
            axisLine={{ stroke: 'rgb(var(--line))' }}
            tickLine={false}
          />
          <YAxis
            yAxisId="count"
            allowDecimals={false}
            label={QH_TIMELINE.AXIS_LABEL.COUNT}
            tick={QH_TIMELINE.TICK_STYLE}
            axisLine={{ stroke: 'rgb(var(--line))' }}
            tickLine={false}
            width={48}
          />
          <YAxis
            yAxisId="ratio"
            orientation="right"
            domain={[0, 100]}
            tickFormatter={(v) => formatPctAg(v)}
            label={QH_TIMELINE.AXIS_LABEL.RATIO}
            tick={QH_TIMELINE.TICK_STYLE}
            axisLine={{ stroke: 'rgb(var(--line))' }}
            tickLine={false}
            width={56}
          />
          <Tooltip content={<QualityHealthTimelineTooltip/>} cursor={{ fill: 'rgb(var(--ink) / 0.06)' }} isAnimationActive={false}/>
          {/* one quantity per day (flag reasons) → one data colour; the tooltip names each reason's count */}
          <Bar yAxisId="count" dataKey="empty_metric_count"   stackId="rf" fill="rgb(var(--data))" isAnimationActive={false}/>
          <Bar yAxisId="count" dataKey="polar_mismatch_count" stackId="rf" fill="rgb(var(--data))" isAnimationActive={false}/>
          {/* card-ground under-stroke → the ink rate line clears 3:1 where it crosses a --data bar (design.md §4.3) */}
          <Line yAxisId="ratio" type="linear" dataKey="review_flag_ratio_pct" stroke="rgb(var(--elev))" strokeWidth={3.5} dot={false} activeDot={false} legendType="none" isAnimationActive={false}/>
          <Line yAxisId="ratio" type="linear" dataKey="review_flag_ratio_pct" stroke="rgb(var(--ink))" strokeWidth={1.5} dot={false} isAnimationActive={false}/>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}


function QualityHealthTimelineTooltip({ active, payload }) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const row = payload[0].payload;
  return (
    <div className={tooltip.className} style={tooltip.style}>
      <div className="mb-label text-ink font-semibold">{row.fullDate}</div>
      <div className="text-dim">
        flagged {formatIntAg(row.review_flagged_count)} / {formatIntAg(row.total_count)}
      </div>
      {/* reasons count over every run of the day, flagged or not → not a split of the flagged figure */}
      {/* no self-check = metric_pass empty, mismatch needs one set → disjoint, so the two add up */}
      <div className="mt-stack text-dim">
        {formatIntAg(row.empty_metric_count + row.polar_mismatch_count)} of {formatIntAg(row.total_count)} have a recorded reason
      </div>
      <div className={tooltip.rowClassName}>
        <span style={{ width: 8, height: 8, borderRadius: 2, background: 'rgb(var(--data))' }}/>
        No self-check {formatIntAg(row.empty_metric_count)} of {formatIntAg(row.total_count)} runs
        <span style={{ color: 'rgb(var(--faint))' }}>· {formatPctAg(row.empty_metric_ratio_pct)}</span>
      </div>
      <div className={tooltip.rowClassName}>
        <span style={{ width: 8, height: 8, borderRadius: 2, background: 'rgb(var(--data))' }}/>
        Confidence mismatch {formatIntAg(row.polar_mismatch_count)} of {formatIntAg(row.total_count)} runs
      </div>
      <div className={`${tooltip.rowClassName} mt-stack`}>
        <span style={{ width: 10, borderTop: '1.5px solid rgb(var(--ink))' }}/>
        Flagged rate {formatPctAg(row.review_flag_ratio_pct)}
      </div>
    </div>
  );
}

// revision_count distribution inline mini-bar — one --data hue; position + separators split the buckets, the line below names each count.
function RevisionInlineMiniBar({ buckets, total }) {
  if (total === 0) {
    return <div className="fs-meta text-faint">no revision data</div>;
  }
  const drawn = REVISION_BUCKETS.filter((b) => (buckets[`bucket_${b.key}`] || 0) > 0);
  return (
    <div className="space-y-label">
      <div className="flex h-1.5 rounded-full overflow-hidden bg-sunken" aria-hidden="true">
        {drawn.map((b, i) => {
          const count = buckets[`bucket_${b.key}`];
          const widthPct = (count / total) * 100;
          return (
            <div
              key={b.key}
              style={{
                width: `${widthPct}%`,
                background: 'rgb(var(--data))',
                ...(i > 0 && { borderLeft: '1px solid rgb(var(--elev))' }),
              }}
              title={`revision=${b.label}: ${count} (${formatPctAg(widthPct)})`}
            />
          );
        })}
      </div>
      <p className="fs-meta text-dim tnum">{getRevisionMixText(drawn, buckets)}</p>
    </div>
  );
}

// every drawn bucket in words → the mix reads on screen and to a screen reader, never from the bar alone
function getRevisionMixText(drawn, buckets) {
  return drawn
    .map((b) => `${b.label} revision${b.label === '1' ? '' : 's'} ${formatIntAg(buckets[`bucket_${b.key}`])}`)
    .join(' · ');
}

// LifecycleStats (col-span-2) — orphan spawn gap + duration distribution (/api/agents/lifecycle-stats).
// start − completed = unfinished spawn (orphan) leak signal · row click → refreshes DetailPanel (agent_type == agent_id convention).

// orphan gap threshold — unfinished (never reached completed) ratio relative to start. Splits crit/warn tones.
const ORPHAN_RATIO_CRIT_THRESHOLD = 0.35;
const ORPHAN_RATIO_WARN_THRESHOLD = 0.2;

function LifecycleStatsCard({ failures, state, days, onSelect, onRetry }) {
  const [isShowingAll, setShowingAll] = useStateAg(false);

  const readyRows = readyData(state)?.rows ?? [];
  const totalOrphans = state.status === 'ready'
    ? getOrphanTotalAg(readyRows)
    : 0;
  const lifecycleRows = useMemoAg(() => getLifecycleRowsAg(readyRows), [state]);
  const { rows, hiddenCount } = window.UI.getSlotRows(lifecycleRows, PAIRED_CARD_SIZE);

  return (
    <div id={IDS.REGION_CARD.lifecycle} className="min-w-0">
      <window.UI.Card
        size={PAIRED_CARD_SIZE}
        title="No completion record"
        sub={totalOrphans > 0 && <window.UI.HeadStatus tone="warn">{formatIntAg(totalOrphans)} unfinished</window.UI.HeadStatus>}
        isFlush={window.UI.hasRegionRows(state, lifecycleRows)}
        info={NOTE.UNFINISHED}
        infoLabel="How Unfinished is counted"
        foot={state.status === 'ready' && (hiddenCount > 0 || isShowingAll) && (
          <PairedCardFootAg total={lifecycleRows.length} isShowingAll={isShowingAll} onToggle={() => setShowingAll((v) => !v)}/>
        )}>
        <LifecycleStatsBody failures={failures} state={state} days={days} rows={isShowingAll ? lifecycleRows : rows} onSelect={onSelect} onRetry={onRetry}/>
      </window.UI.Card>
    </div>
  );
}

// Agents that launched at least once, most launches first.
function getLifecycleRowsAg(rows) {
  return rows
    .filter((r) => r && r.agent_type && (Number(r.start_count) || 0) > 0)
    .sort((a, b) => (Number(b.start_count) || 0) - (Number(a.start_count) || 0));
}

function LifecycleStatsBody({ failures, state, days, rows, onSelect, onRetry }) {
  const view = window.UI.getRegionView(state);
  if (view === 'loading') {
    return <window.UI.LoadingPlaceholder label="lifecycle stats" minHeight={260}/>;
  }
  if (view === 'error') {
    return <window.UI.RegionFailure source={REGION_FEEDERS.lifecycle} region="lifecycle stats" error={state.error} isBusy={state.busy} failures={failures} focusTargetId={IDS.REGION_CARD.lifecycle} onRetry={onRetry}/>;
  }
  if (rows.length === 0) {
    return <window.UI.EmptyState message="No lifecycle events" hint={`None were recorded in the last ${days} days.`}/>;
  }
  return <LifecycleStatsTable rows={rows} onSelect={onSelect}/>;
}

// Column driver — start/completed/orphan/p95 (keeps the 5-column cap: Agent + 4 metrics).
const LIFECYCLE_COLUMNS = [
  { key: 'agent',     label: 'Agent',     align: 'left',  title: undefined },
  { key: 'start',     label: 'Started',     align: 'right', title: undefined },
  { key: 'completed', label: 'Finished', align: 'right', title: 'completed outcome count (finished normally)' },
  { key: 'orphan',    label: 'Unfinished',    align: 'right', title: NOTE.UNFINISHED },
  { key: 'p95',       label: 'P95',       align: 'right', title: undefined },
];

function LifecycleStatsTable({ rows, onSelect }) {
  const { Table } = window.UI;
  const [activeIndex, setActiveIndex] = useStateAg(0);
  // a row with no completion has nothing for the drawer to show → out of the roving order
  const openable = rows.filter((r) => (Number(r.completed_count) || 0) > 0);

  const renderRows = (view) => rows.map((r) => {
    const index = openable.indexOf(r);
    return (
      <LifecycleStatsRow
        key={r.agent_type}
        view={view}
        row={r}
        onSelect={index < 0 ? null : onSelect}
        focusProps={index < 0 ? null : window.UI.getRowFocusProps({
          index, activeIndex, count: openable.length, onActivate: () => onSelect(r.agent_type), onActiveChange: setActiveIndex,
        })}
      />
    );
  });

  return <Table caption="No completion record" isHeadSticky columns={getPairedColumnsAg(LIFECYCLE_COLUMNS)} bodies={[{ key: 'rows', rows: renderRows }]}/>;
}

function LifecycleStatsRow({ view, row, onSelect, focusProps }) {
  const startCount = Number(row.start_count) || 0;
  const completedCount = Number(row.completed_count) || 0;
  const orphanCount = Math.max(0, startCount - completedCount);
  const orphanRatio = startCount > 0 ? orphanCount / startCount : 0;
  const orphanTone = orphanRatioTone(orphanRatio);
  const p95Sec = row.p95_duration_sec == null ? null : Number(row.p95_duration_sec);
  const { StatusDot, TableRow, TableCell } = window.UI;

  const handleClick = onSelect ? () => onSelect(row.agent_type) : undefined;

  return (
    <TableRow
      view={view}
      {...focusProps}
      onClick={handleClick}
      className={onSelect ? 'cursor-pointer hover:bg-sunken motion-safe:transition-colors motion-safe:duration-[120ms]' : undefined}
      title={`${row.agent_type} — start ${startCount} · stop ${formatIntAg(row.stop_count)} · completed ${completedCount} · orphan ${orphanCount} (${formatPctAg(orphanRatio * 100)})`}>
      <TableCell view={view} className="text-ink truncate" style={{ maxWidth: 160 }}>
        <span className="flex items-center gap-label-inline">
          <window.UI.AgentName name={row.agent_type} className="truncate"/>
        </span>
      </TableCell>
      <TableCell view={view} isNumeric textRole="meta" className="text-dim">{formatIntAg(startCount)}</TableCell>
      <TableCell view={view} isNumeric textRole="meta" className="text-dim">{formatIntAg(completedCount)}</TableCell>
      <TableCell view={view} isNumeric className={`font-semibold ${orphanTone ? 'text-ink' : 'text-dim'}`}>
        {orphanTone && <StatusDot status={orphanTone}/>}
        {orphanCount > 0 ? `${formatIntAg(orphanCount)} · ${formatPctAg(orphanRatio * 100, 0)}` : '0'}
      </TableCell>
      <TableCell view={view} isNumeric textRole="meta" className="text-dim">
        {p95Sec == null ? <window.UI.AbsentValue kind="none"/> : formatDurationSecAg(p95Sec)}
      </TableCell>
    </TableRow>
  );
}

// Shared chrome

// Pure helpers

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

async function fetchJsonAg(url, signal) {
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw await window.UI.getFetchError(res);
  return res.json();
}

// DELETE helper — the server also returns refused(409)/rolled_back(500)/recovery_needed(500) as a structured body (result
// field) → when result is present treat it as a result state; only an error field (invalid_body / mutation_in_progress etc.) throws.
async function sendAgentAg(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });

  let data = null;
  try {
    data = await res.json();
  } catch (_e) {
    // Body parse failure — falls back to the HTTP status below.
  }

  if (data && typeof data.result === 'string') return data;
  if (data && typeof data.error === 'string') {
    const detail = data.reason || data.field || '';
    throw new Error(`${data.error}${detail ? ' — ' + detail : ''}`);
  }
  throw new Error(`HTTP ${res.status} ${res.statusText}`);
}

function messageOfAg(err) {
  return err && err.message ? err.message : String(err);
}

// Non-deleted commit result (refused / rolled_back / recovery_needed) → a one-line reason shown to the user.
function formatDeleteFailureAg(data) {
  if (!data) return 'The delete did not complete.';
  const reasons = Array.isArray(data.reasons) ? data.reasons.join('; ') : '';
  if (data.result === 'refused') return reasons || 'The safety policy refused the delete — nothing was changed.';
  if (data.result === 'rolled_back') return data.detail || 'A cleanup step failed; the change rolled back cleanly.';
  if (data.result === 'recovery_needed') return data.remediation || data.detail || 'Rollback failed — manual reconcile required.';
  return data.detail || `Unexpected result: ${data.result}`;
}

// the controller doubles as the request identity the region atoms settle on — one per region per wave
function runFetchAg(url, request, setter) {
  const { putRegionData, putRegionFailure } = window.UI;
  setter((state) => putRegionRequestAg(state, url, request));
  return fetchJsonAg(url, request.signal)
    .then((data) => setter((state) => putRegionData(state, request, data)))
    .catch((err) => setter((state) => putRegionFailure(state, request, err)));
}

// a new key (period or agent change) drops the held payload; a refresh of the same key keeps it on screen
function putRegionRequestAg(state, key, request) {
  const { INITIAL_REGION_STATE, putRegionRequest } = window.UI;
  return putRegionRequest(state.key === key ? state : INITIAL_REGION_STATE, key, request);
}

// state.status === 'ready' guard — compacts the pattern of accessing ready data in the body.
function readyData(state) {
  return state.status === 'ready' ? state.data : null;
}

// a failed or in-flight read keeps the last successful read time on the stamp
function getLastReadAtAg(prevAt, state) {
  return readyData(state)?.fetched_at ?? prevAt;
}

// Builds the agent × task_type matrix — flat rows → { agents, cells } projection.
// CellAgg = { points: [{date, rate|null}], pooledRate, rateDenominator, totalCount, successCount, failureCount }.
// pooledRate = period-summed success/(success+fail) — a mean of daily rates is forbidden because of sample-weight distortion (A5).
function buildSuccessRateMatrix(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { agents: [], cells: {} };
  }

  const cellMap = new Map();
  const agentTotals = new Map();

  for (const r of rows) {
    if (!r || !r.agent || !r.task_type) continue;
    const key = `${r.agent}|${r.task_type}`;
    let agg = cellMap.get(key);
    if (!agg) {
      agg = { points: [], totalCount: 0, rawSuccessCount: 0, failureCount: 0, reconstructed: 0 };
      cellMap.set(key, agg);
    }

    const total   = Number(r.total_count) || 0;
    const success = Number(r.success_count) || 0;
    const failure = Number(r.failure_count) || 0;
    // Synthetic recovery rows (reconstructed) are attributed to done/done_with_concerns (success bucket) → clamped to success.
    const reconstructed = Math.min(Number(r.reconstructed_count) || 0, success);
    const rate    = nullableNumber(r.success_rate);

    agg.totalCount      += total;
    agg.rawSuccessCount += success;
    agg.failureCount    += failure;
    agg.reconstructed   += reconstructed;
    agg.points.push({ date: r.event_date, rate });

    agentTotals.set(r.agent, (agentTotals.get(r.agent) || 0) + total);
  }

  for (const agg of cellMap.values()) {
    agg.points.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    // Unified on the writer-emitted basis — synthetic recovery rows are excluded from success/denominator (headline and ratio on the same basis as the screen's other cards).
    // totalCount stays raw as the disclosed total → writer-emitted + reconstructed sum to total.
    agg.successCount = Math.max(0, agg.rawSuccessCount - agg.reconstructed);
    agg.rateDenominator = agg.successCount + agg.failureCount;
    // null = denominator 0 (only results other than success/fail exist) — blocks a fabricated 0% (A7).
    agg.pooledRate = agg.rateDenominator > 0 ? agg.successCount / agg.rateDenominator : null;
  }

  // 'unknown' is forced below the normal agents (visual separation). The rest sort by total DESC + alpha.
  const agents = Array.from(agentTotals.entries())
    .sort((a, b) => {
      const aUnknown = a[0] === UNKNOWN_AGENT_ID;
      const bUnknown = b[0] === UNKNOWN_AGENT_ID;
      if (aUnknown !== bUnknown) return aUnknown ? 1 : -1;
      return (b[1] - a[1]) || a[0].localeCompare(b[0]);
    })
    .slice(0, MATRIX_AGENT_CAP)
    .map(([agent]) => agent);

  return { agents, cells: Object.fromEntries(cellMap) };
}

// flat rows → per-pair stats · only pairs at or past the crit fail-share step (the step the matrix crit glyph reads) · solid samples (n ≥ LOW_N_MIN) first, then pooledRate ASC · limit cap
// pooled rate + min-sample floor → a pair with denominator < TOPN_MIN_SAMPLE stays unranked
// server returns no last_failure_at → derived client-side from the event_date of failure_count > 0 rows
function buildTopNFailing(rows, limit) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { failingPairs: [], failingTotal: 0, measuredPairs: 0 };
  }

  const pairMap = new Map();

  for (const r of rows) {
    if (!r || !r.agent || !r.task_type) continue;
    // 'unknown' is not an actionable agent — visualised only in the matrix (no information loss).
    if (r.agent === UNKNOWN_AGENT_ID) continue;
    const key = `${r.agent}|${r.task_type}`;
    let agg = pairMap.get(key);
    if (!agg) {
      agg = {
        agent: r.agent,
        task_type: r.task_type,
        totalCount: 0,
        successCount: 0,
        failureCount: 0,
        reconstructed: 0,
        lastFailureDate: null,
      };
      pairMap.set(key, agg);
    }
    const total   = Number(r.total_count) || 0;
    const success = Number(r.success_count) || 0;
    const failure = Number(r.failure_count) || 0;
    // Synthetic recovery rows are attributed to the success bucket → clamped to success (same basis as the matrix).
    const reconstructed = Math.min(Number(r.reconstructed_count) || 0, success);
    agg.totalCount     += total;
    agg.successCount   += success;
    agg.failureCount   += failure;
    agg.reconstructed  += reconstructed;
    // YYYY-MM-DD lex compare — tracks the latest failure date.
    if (failure > 0 && typeof r.event_date === 'string') {
      if (!agg.lastFailureDate || r.event_date > agg.lastFailureDate) {
        agg.lastFailureDate = r.event_date;
      }
    }
  }

  const failingPairs = [];
  // Denominator = number of pairs that passed min-sample and were actually judged (not the number of per-day rows).
  let measuredPairs = 0;
  for (const agg of pairMap.values()) {
    // writer-emitted success/denominator — synthetic recovery rows excluded (single headline basis).
    const writerSuccess = Math.max(0, agg.successCount - agg.reconstructed);
    const rateDenominator = writerSuccess + agg.failureCount;
    if (rateDenominator < TOPN_MIN_SAMPLE) continue;

    measuredPairs += 1;

    const pooledRate = writerSuccess / rateDenominator;
    if (getFailShareTone(agg.failureCount, rateDenominator) === 'crit') {
      failingPairs.push({
        agent: agg.agent,
        task_type: agg.task_type,
        pooledRate,
        rateDenominator,
        totalCount: agg.totalCount,
        successCount: writerSuccess,
        failureCount: agg.failureCount,
        reconstructed: agg.reconstructed,
        lastFailureDate: agg.lastFailureDate,
      });
    }
  }

  // solid samples rank first → the limit never drops a real signal for a worse small sample
  const lowN = window.UI.LOW_N_MIN;
  failingPairs.sort((a, b) => (Number(a.rateDenominator < lowN) - Number(b.rateDenominator < lowN)) || (a.pooledRate - b.pooledRate));
  return { failingPairs: failingPairs.slice(0, limit), failingTotal: failingPairs.length, measuredPairs };
}

// Project /api/agents/revision-distribution rows → per-agent buckets map (Quality Health left input).
// Input row shape: { agent, revision_bucket, occurrence_count } — buckets key = '0'/'1'/'2'/'3'/'4+'.
function buildRevisionMap(rows) {
  const byAgent = new Map();
  if (!Array.isArray(rows)) return byAgent;
  for (const r of rows) {
    if (!r || !r.agent || !r.revision_bucket) continue;
    let entry = byAgent.get(r.agent);
    if (!entry) {
      entry = { agent: r.agent, total: 0, weightedRevisions: 0 };
      for (const b of REVISION_BUCKETS) entry[`bucket_${b.key}`] = 0;
      byAgent.set(r.agent, entry);
    }
    const count = Number(r.occurrence_count) || 0;
    const bucketKey = `bucket_${r.revision_bucket}`;
    if (Object.prototype.hasOwnProperty.call(entry, bucketKey)) {
      entry[bucketKey] += count;
    }
    entry.total += count;
    // weightedRevisions = numerator of the revision_count average (assumes 0→0, 1→1, ..., 4+→4).
    const numericLevel = r.revision_bucket === '4+' ? 4 : Number(r.revision_bucket) || 0;
    entry.weightedRevisions += numericLevel * count;
  }
  return byAgent;
}

// Project review_flag rows → per-agent aggregate (Health Index review_flag component).
// Input row shape: { agent?, total_count, review_flagged_count, reconstructed_count?, ... }.
// Primary input = /api/agents/review-flag-by-agent (has an agent column → per-agent ratio · CF1 P0).
// Without agent (legacy date-only) → keeps the single __overall__ ratio fallback.
//
// reconstructed_count = the share of review_flagged_count from synthetic recovery rows (harness-synthesized). The synthetic backstop
// records metric_pass=EMPTY → review_flag=true, so most flagged rows in the QA/intel/design families are recording
// artefacts. Hence the headline `flagged` + Health Index `ratio` are split by default to writer-emitted (flagged - reconstructed)
// — the KpiBucket pattern. rawFlagged/reconstructed are kept for the artefact sub-line.
// Field absent (old response) → reconstructed 0 (writer-emitted == raw, same as no split).
function buildReviewFlagMap(rows) {
  const byAgent = new Map();
  if (!Array.isArray(rows)) return byAgent;

  // Whether the agent column exists — if not, only the overall average is computed.
  const hasAgentColumn = rows.length > 0 && Object.prototype.hasOwnProperty.call(rows[0], 'agent');

  if (!hasAgentColumn) {
    // Keep the overall average under a sentinel key (fallback in buildQualityHealthRanking).
    let total = 0;
    let rawFlagged = 0;
    let reconstructed = 0;
    for (const r of rows) {
      total += Number(r.total_count) || 0;
      const rf = Number(r.review_flagged_count) || 0;
      rawFlagged += rf;
      reconstructed += Math.min(Number(r.reconstructed_count) || 0, rf);
    }
    const flagged = Math.max(0, rawFlagged - reconstructed);
    byAgent.set('__overall__', {
      total, flagged, rawFlagged, reconstructed,
      ratio: total > 0 ? flagged / total : 0,
    });
    return byAgent;
  }

  // With the agent column — aggregate per agent.
  for (const r of rows) {
    if (!r || !r.agent) continue;
    let entry = byAgent.get(r.agent);
    if (!entry) {
      entry = { total: 0, flagged: 0, rawFlagged: 0, reconstructed: 0, ratio: 0 };
      byAgent.set(r.agent, entry);
    }
    entry.total += Number(r.total_count) || 0;
    const rf = Number(r.review_flagged_count) || 0;
    entry.rawFlagged += rf;
    entry.reconstructed += Math.min(Number(r.reconstructed_count) || 0, rf);
  }
  for (const entry of byAgent.values()) {
    // headline/ratio = writer-emitted (synthetic recovery rows excluded); reconstructed kept for the sub-line.
    entry.flagged = Math.max(0, entry.rawFlagged - entry.reconstructed);
    entry.ratio = entry.total > 0 ? entry.flagged / entry.total : 0;
  }
  return byAgent;
}

// Quality Health Index computation — health = 1 - (W_rev × normalized_revision + W_flag × review_flag_ratio).
// Normalisation: absolute basis (avgRevision / QH_REVISION_TARGET, clamped 0..1) — peer-independent,
//   removing one agent cannot move another agent's score (fleet min/max anchors retired).
// Returns: agents[] sorted by healthIndex ASC (lower = higher improvement priority), top N. Each entry
//   carries dominantDriver({kind:'rework'|'flag', value}) — source of the verdict's inline driver phrase (R4).
function buildQualityHealthRanking(revisionRows, reviewRows, topN) {
  const revisionMap = buildRevisionMap(revisionRows);
  const reviewMap = buildReviewFlagMap(reviewRows);

  if (revisionMap.size === 0) return [];

  // Step 1 — compute avg_revision_count per agent.
  const agentMetrics = [];
  for (const [agent, rev] of revisionMap.entries()) {
    const avgRevision = rev.total > 0 ? rev.weightedRevisions / rev.total : 0;
    const reviewEntry = reviewMap.get(agent);
    // When an agent has no review_flag, fall back to the overall average (__overall__).
    const overallEntry = reviewMap.get('__overall__');
    const sourceEntry = reviewEntry || overallEntry || null;
    // ratio is already writer-emitted (flagged - reconstructed basis in buildReviewFlagMap).
    const reviewFlagRatio = sourceEntry ? sourceEntry.ratio : 0;
    agentMetrics.push({
      agent,
      avgRevision,
      reviewFlagRatio,
      // For the artefact sub-line — the share of the flagged headline from synthetic recovery rows (basis for the writer-emitted split).
      reviewFlaggedReconstructed: sourceEntry ? (sourceEntry.reconstructed || 0) : 0,
      totalRevisions: rev.total,
      buckets: rev,
    });
  }

  // Step 2 — compute health_index + derive dominantDriver + sort ASC (lower first).
  // Absolute normalisation → peer-independent. dominantDriver = the larger of the two penalty components (verdict inline phrase).
  for (const m of agentMetrics) {
    const normalizedRevision = Math.min(1, m.avgRevision / QH_REVISION_TARGET);
    const reworkPenalty = QH_REVISION_WEIGHT * normalizedRevision;
    const flagPenalty = QH_REVIEW_FLAG_WEIGHT * m.reviewFlagRatio;
    m.healthIndex = Math.max(0, Math.min(1, 1 - (reworkPenalty + flagPenalty)));
    m.dominantDriver = reworkPenalty >= flagPenalty
      ? { kind: 'rework', value: m.avgRevision }
      : { kind: 'flag', value: m.reviewFlagRatio };
  }
  // low-N floor (DF-29) — agents with an outcome sample (total occurrences) < LOW_N_MIN have an unreliable ratio → excluded from ranking
  // (blocks thin-data agents from occupying the top of the improvement priority). Same SoT as the header verdict gate ·
  // falls back to 3 under test isolation (window.UI undefined).
  const lowNMin = Number(window.UI && window.UI.LOW_N_MIN) || 3;
  const ranked = agentMetrics.filter((m) => m.totalRevisions >= lowNMin);
  ranked.sort((a, b) => a.healthIndex - b.healthIndex);

  return ranked.slice(0, topN);
}

// failure-patterns rows → agent → row map (Summary column client-side merge).
function buildFailureMap(rows) {
  const map = new Map();
  if (!Array.isArray(rows)) return map;
  for (const r of rows) {
    if (!r || !r.agent) continue;
    const totalBreakages = Number(r.total_breakages) || 0;
    // reconstructed_count = the share of total_breakages from synthetic recovery rows (harness-synthesized). writer-emitted
    // breakages = total_breakages - reconstructed. Breakages are fail/blocked, so overlap with the synthetic backstop
    // (recorded as done_with_concerns) is rare, but applying the discriminant uniformly across every aggregation
    // keeps the headline consistently writer-emitted. Field absent (old response) → 0.
    const reconstructed = Math.min(Number(r.reconstructed_count) || 0, totalBreakages);
    map.set(r.agent, {
      fail_count: Number(r.fail_count) || 0,
      blocked_count: Number(r.blocked_count) || 0,
      total_breakages: totalBreakages,
      reconstructed,
      // breakage_rate = (fail+blocked)/all — fail_rate is a deprecated alias (same value · kept for 1 release).
      breakage_rate: Number(r.breakage_rate ?? r.fail_rate) || 0,
      // Exact server timestamp (MAX(record_ts) · blocked included). More accurate than a client-derived event_date.
      last_breakage_at: r.last_breakage_at || null,
    });
  }
  return map;
}

// budget-overages API → agent_type-keyed Map (lookup for the P95 bar crossing marker). Undeployed table (empty rows) → empty Map.
function buildOverageMap(rows) {
  const map = new Map();
  if (!Array.isArray(rows)) return map;
  for (const r of rows) {
    if (!r || !r.agent_type) continue;
    map.set(r.agent_type, {
      overage_count: Number(r.overage_count) || 0,
      max_crossed_pct: Number(r.max_crossed_pct) || 0,
      latest_ts: r.latest_ts || null,
    });
  }
  return map;
}

// null/undefined → null · otherwise Number(value).
function nullableNumber(value) {
  if (value === null || value === undefined) return null;
  return Number(value);
}

// Delegates to the shared formatter (ui.jsx SoT) — local reimplementation dropped
const formatIntAg = window.UI.formatInt;
const formatPctAg = window.UI.formatPct;
const formatDecimalAg = window.UI.formatDecimal;
const formatRelativeTimeAg = window.UI.formatRelativeTime;

// Tone / formatting helpers

// One Agents rate scale — the shared breakage crit step over a surface's own failed count; steady state stays neutral.
// Low-N guard stays at each call site.
function getFailShareTone(failedCount, denominator) {
  const { outcomeShareTone, OUTCOME_BREAKAGE_CRIT_SHARE } = window.UI;
  return outcomeShareTone(failedCount, denominator, OUTCOME_BREAKAGE_CRIT_SHARE, 'crit');
}

// a rate alone — its passed ÷ denominator fraction stays in the cell's tooltip
function formatRateAg(numerator, denominator) {
  const den = Number(denominator);
  if (!Number.isFinite(den) || den <= 0) return window.UI.EMPTY_VALUE_TEXT;
  return formatPctAg(((Number(numerator) || 0) / den) * 100, 1);
}

// Summary-row counts — passed ÷ (done+dwc+blocked+fail), the server success_pct population.
function getSummaryRateAg(agent) {
  const successPct = Number(agent.success_pct) || 0;
  const needsContextCount = Number(agent.needs_context_count) || 0;
  const denominator = Math.max(0, (Number(agent.runs) || 0) - needsContextCount);
  const numerator = Math.round((successPct / 100) * denominator);
  const isLowSample = denominator > 0 && denominator < window.UI.LOW_N_MIN;
  const tone = denominator === 0 || isLowSample ? null : getFailShareTone(denominator - numerator, denominator);
  return { successPct, needsContextCount, denominator, numerator, isLowSample, tone };
}

// success side of the same crit step → the rate Most-failing pairs names, so its copy and the matrix glyph share one boundary
function getOffTargetRateLabelAg() {
  return formatPctAg((1 - window.UI.OUTCOME_BREAKAGE_CRIT_SHARE) * 100);
}

function getFailShareLabel(outcome = 'failed or blocked') {
  return `${outcome} ≥ ${formatPctAg(window.UI.OUTCOME_BREAKAGE_CRIT_SHARE * 100)}`;
}

// Tone rides a glyph beside the success numeral, never the numeral itself.
function FailShareGlyph({ tone, label = getFailShareLabel() }) {
  if (tone !== 'crit') return null;
  const { Icon, TONE_ICON } = window.UI;

  return (
    <span className="text-crit inline-flex items-center" title={label}>
      <span aria-hidden="true"><Icon name={TONE_ICON.crit} size={12}/></span>
      <span className="sr-only">high failure share</span>
    </span>
  );
}

// §12.4 owner cut: a p95 over twice the fleet median (nearest rank) is too slow, never under 20 minutes (FLOOR in seconds).
const P95_AGENT = { FLOOR: 1200, MEDIAN_MULTIPLE: 2, MIN_FLEET: 4 };

// Watch marks only agents past a fleet cut, as Too slow does → health penalty (1 − index) over twice the fleet median (nearest rank), never under the warn band's penalty
const WATCH_AGENT = { FLOOR: 1 - QH_HEALTH_WARN_MAX, MEDIAN_MULTIPLE: 2, MIN_FLEET: 4 };

// ascending values → MEDIAN_MULTIPLE × nearest-rank median, never under FLOOR; a fleet under MIN_FLEET → FLOOR
function getFleetCutAg(sorted, { FLOOR, MEDIAN_MULTIPLE, MIN_FLEET }) {
  if (sorted.length < MIN_FLEET) return FLOOR;
  return Math.max(MEDIAN_MULTIPLE * sorted[Math.ceil(sorted.length / 2) - 1], FLOOR);
}

function getWatchCutAg(ranking) {
  return getFleetCutAg(ranking.map((entry) => 1 - entry.healthIndex).sort((x, y) => x - y), WATCH_AGENT);
}

function getP95SecsAg(agents) {
  return (Array.isArray(agents) ? agents : [])
    .filter((a) => a && a.p95_ms != null && Number.isFinite(Number(a.p95_ms)))
    .map((a) => Number(a.p95_ms) / 1000)
    .sort((x, y) => x - y);
}

function isTooSlowAg(agent, p95Scale) {
  return agent.p95_ms != null && Number(agent.p95_ms) / 1000 > p95Scale.cutSec;
}

// cut + slowest → one scale every ledger row reads, so the mark and bar follow the selected range
function getP95ScaleAg(agents) {
  const secs = getP95SecsAg(agents);
  return { cutSec: getFleetCutAg(secs, P95_AGENT), maxSec: secs.length > 0 ? secs[secs.length - 1] : null };
}

// Failed-or-blocked share → tone KEY for its glyph and bar — the one Agents rate scale over the agent's outcomes (population = count ÷ rate).
function failureTone(count, rate) {
  const population = count > 0 && rate > 0 ? Math.round(count / rate) : 0;
  if (population < window.UI.LOW_N_MIN) return 'neutral';
  return getFailShareTone(count, population) === 'crit' ? 'crit' : 'neutral';
}

// Invocation column hover title — spells out the null vs 0 vs >0 branches (ambiguous by visuals alone).
function formatInvocationsTitle(count, days) {
  const threshold = lowInvocationThresholdForWindow(days);
  if (count == null) {
    return 'No agent_events SubagentStart collected (outcomes-only agent · never spawned)';
  }
  if (count === 0) {
    return `0 spawns in the last ${days} days — rarely used (informational only, not a removal trigger)`;
  }
  if (count < threshold) {
    return `${count} spawns in the last ${days} days · below threshold ${threshold} (scaled from ${LOW_INVOCATION_PER_30D}/30d) — rarely used (informational)`;
  }
  return `${count} SubagentStart events in the last ${days} days`;
}

// Quality Health Index → verdict {tone, label} SoT — shared by the ledger head and the drawer.
// tone = TONE_GLYPH key (crit/warn/ok) · Watch only when the penalty exceeds the fleet cut (getWatchCutAg).
function qualityHealthVerdict(index, watchCut) {
  if (index < QH_HEALTH_CRIT_MAX) return { tone: 'crit', label: 'Needs attention' };
  if (1 - index > watchCut) return { tone: 'warn', label: 'Watch' };
  return { tone: 'ok', label: 'Healthy' };
}

// dominantDriver → inline driver phrase (R4 self-explaining verdict · no tooltip needed).
// rework = avg revision figure · flag = review_flag % — shows only the one dominant penalty component.
function qualityHealthDriverPhrase(driver) {
  if (!driver) return '';
  if (driver.kind === 'flag') return `flag ${formatPctAg(driver.value * 100)}`;
  return `high rework ${formatDecimalAg(driver.value)}`;
}

// orphan spawn ratio (unfinished relative to start) → StatusDot tone KEY — higher is a worse leak, below threshold = null.
function orphanRatioTone(ratio) {
  if (ratio >= ORPHAN_RATIO_CRIT_THRESHOLD) return 'crit';
  if (ratio >= ORPHAN_RATIO_WARN_THRESHOLD) return 'warn';
  return null;
}

// duration_sec → humanised (≥60s "Mm Ss") — delegates to the shared formatDuration (ui.jsx SoT), lifecycle p95 display.
const formatDurationSecAg = (sec) => window.UI.formatDuration(sec);

// latency_ms → humanised (<1s "NNNms" · ≥60s "Mm Ss") — delegates to the shared formatDuration('ms'), p50/p95/p99 display.
const formatDurationMsAg = (ms) => window.UI.formatDuration(ms, 'ms');

// Last seven reported dates, oldest first — shared by the series map and the drawer's day labels.
function getTrendDates(rows) {
  const dates = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r && r.agent && r.event_date) dates.add(String(r.event_date));
  }
  return Array.from(dates).sort().slice(-7);
}

// MiniBars trend — daily run count (total_count) summed per agent × date → last-7-day series.
// agent at 0 on all 7 days → absent from trendMap → its row renders "None" (no estimated value injected)
function buildAgentTrendMap(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return new Map();

  // Step 1 — (agent, date) → cumulative count.
  const byAgent = new Map();
  for (const r of rows) {
    if (!r || !r.agent || !r.event_date) continue;
    const date = String(r.event_date);
    let dateMap = byAgent.get(r.agent);
    if (!dateMap) {
      dateMap = new Map();
      byAgent.set(r.agent, dateMap);
    }
    const total = Number(r.total_count) || 0;
    dateMap.set(date, (dateMap.get(date) || 0) + total);
  }
  const lastSeven = getTrendDates(rows);
  if (lastSeven.length === 0) return new Map();

  // Step 3 — agent → array of 7 slots (missing days = 0). All-zero series are excluded.
  const trendMap = new Map();
  for (const [agent, dateMap] of byAgent.entries()) {
    const series = lastSeven.map((d) => dateMap.get(d) || 0);
    if (series.some((v) => v > 0)) trendMap.set(agent, series);
  }
  return trendMap;
}

// SUMMARY_SORT_DIR key → comparator · null p95 sorts last (negative magic sentinel)
// failures comparator depends on an outside map → wrapped in a closure inside sortAgentSummary.
const AGENT_SUMMARY_COMPARATORS = {
  name:    (a, b) => String(a.agent_name || '').localeCompare(String(b.agent_name || '')),
  runs:    (a, b) => (Number(b.runs)        || 0) - (Number(a.runs)        || 0),
  success: (a, b) => (Number(b.success_pct) || 0) - (Number(a.success_pct) || 0),
  p95:     (a, b) => {
    const ap = a.p95_ms == null ? -1 : Number(a.p95_ms);
    const bp = b.p95_ms == null ? -1 : Number(b.p95_ms);
    return bp - ap;
  },
};

function sortAgentSummary(agents, sortBy, failureByAgent) {
  if (sortBy === 'failures' && failureByAgent) {
    // failed count → failed rate → breakages; blocked alone never outranks a failure
    return agents.slice().sort((a, b) => {
      const aKey = getFailureSortKeyAg(failureByAgent.get(a.agent_id));
      const bKey = getFailureSortKeyAg(failureByAgent.get(b.agent_id));
      return (bKey[0] - aKey[0]) || (bKey[1] - aKey[1]) || (bKey[2] - aKey[2]);
    });
  }
  const comparator = AGENT_SUMMARY_COMPARATORS[sortBy] ?? AGENT_SUMMARY_COMPARATORS.runs;
  return agents.slice().sort(comparator);
}

function getFailureSortKeyAg(failure) {
  if (!failure) return [0, 0, 0];
  return [Number(failure.fail_count) || 0, getFailedRateAg(failure), Number(failure.total_breakages) || 0];
}

// breakage_rate = breakages / outcomes → failed share of the same population.
// failed share → the breakages cell's tone; blocked is a compliant halt
function getBreakageToneAg(failure) {
  return failureTone(failure ? Number(failure.fail_count) || 0 : 0, getFailedRateAg(failure));
}

function getFailedRateAg(failure) {
  const breakages = failure ? Number(failure.total_breakages) || 0 : 0;
  const rate = failure ? Number(failure.breakage_rate) || 0 : 0;
  if (breakages <= 0 || rate <= 0) return 0;
  return (rate * (Number(failure.fail_count) || 0)) / breakages;
}

window.ScreenAgents = ScreenAgents;
