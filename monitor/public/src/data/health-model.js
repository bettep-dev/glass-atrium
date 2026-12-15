// Pure health card/KPI model (no React/JSX dependency) — shared by the architecture.jsx display layer and monitor/test.
// Card tone and KPI bucket are decided from a single source → guarantees the invariant 'healthy N/M' denominator == rendered card count (F02).
// window.UI is referenced at call time — node tests load it after injecting a window.UI stub before import.
// app.jsx and architecture.jsx import the names at the foot; window.HealthModel carries the same list for the node tests
// and the browser suites that read the model off the page.

// Component card definitions — PG / browser / daemon×2 / hook. KPI denominator = number of ready cards in this list.
// Deliberately not frozen — a fixture must be able to shrink this exported-by-reference array with splice and restore it
// to turn 'the denominator follows the definition list' red (T14 · architecture.live-badge fixture).
const HEALTH_CARD_DEFS = [
  { id: 'pg',            name: 'PostgreSQL',      icon: 'db',       kind: 'pg' },
  { id: 'browser',       name: 'Export via Chromium', icon: 'download', kind: 'browser' },
  { id: 'daemon-cycle',  name: 'autoagent',       icon: 'spark',    kind: 'daemon', daemonName: 'autoagent' },
  { id: 'glass-atrium-wiki-curator',  name: 'glass-atrium-wiki-curator',    icon: 'brain',    kind: 'daemon', daemonName: 'wiki' },
  { id: 'hook-chain',    name: 'Hooks',           icon: 'pulse',    kind: 'hook' },
];

// Daemon verdict = consumes the server's effective_status — the client does not recompute lateness.
// A row that got no verdict (non-object · missing field) → 'missing': an unknown state is not dressed up as healthy.
function resolveDaemonStatus(d) {
  if (!d || typeof d !== 'object') return 'missing';
  const status = d.effective_status;
  return typeof status === 'string' && status !== '' ? status : 'missing';
}

function isDaemonStale(d) {
  return resolveDaemonStatus(d) === 'stale';
}

// Daemon row → display tone/label — passes the server verdict through and only delegates the mapping,
// ui.jsx DAEMON_STATUS_TONE is the single SoT. No local literals: crit/'Overdue' and info/'No data' alike
// are decided only in the shared table (cross-screen consistency, F04).
function resolveDaemonDisplayMeta(d) {
  const status = resolveDaemonStatus(d);
  return { tone: window.UI.daemonStatusTone(status), label: window.UI.daemonStatusLabel(status) };
}

// Per-kind facts — only aggregation inputs such as tone/isStale. Display strings are the screen builder's job.
const CARD_FACTS_RESOLVERS = {
  pg(_def, { pgState }) {
    if (pgState.status !== 'ready') return { status: pgState.status, error: pgState.error };
    const pgOk = pgState.data?.status === 'ok' && pgState.data?.db === 'open';
    return { status: 'ready', tone: pgOk ? 'ok' : 'crit', pgOk };
  },

  // Chromium export probe — /api/health `browser` field. Included in the KPI numerator/denominator (F02).
  browser(_def, { pgState }) {
    if (pgState.status !== 'ready') return { status: pgState.status, error: pgState.error };
    const launch = pgState.data?.browser || 'unprobed';
    const tone = launch === 'ok' ? 'ok' : (launch === 'failed' ? 'crit' : 'info');
    return { status: 'ready', tone, launch };
  },

  daemon(def, { daemonState }) {
    if (daemonState.status !== 'ready') return { status: daemonState.status, error: daemonState.error };
    const daemon = (daemonState.data?.daemons || []).find((row) => row.daemon_name === def.daemonName) || null;
    if (!daemon) return { status: 'ready', tone: 'info', isStale: false, daemon: null };
    const stale = isDaemonStale(daemon);
    return { status: 'ready', tone: resolveDaemonDisplayMeta(daemon).tone, isStale: stale, daemon };
  },

  // Tone source = core.hook_failures 24h recency (F08) — the config inventory is demoted to a sub-metric.
  // A failure row = a write that could not be recorded and was dropped — retry_attempted=true is not recovery; a write retried after a transient DB error still failed.
  // crit = failure without retry (not a transient DB error → a defect retrying will not fix) · warn = transient DB errors only · aggregate not received → config-based fallback.
  hook(_def, { hookState, hookFailState }) {
    if (hookState.status !== 'ready') return { status: hookState.status, error: hookState.error };
    const events = hookState.data?.events || [];
    const configured = events.length > 0;
    const fail = hookFailState && hookFailState.status === 'ready' ? hookFailState.data : null;
    const count24h = fail && typeof fail.count_24h === 'number' ? fail.count_24h : null;
    const unretried24h = fail && typeof fail.unretried_count_24h === 'number' ? fail.unretried_count_24h : null;
    let tone;
    if (unretried24h > 0) tone = 'crit';
    else if (count24h > 0) tone = 'warn';
    else tone = configured ? 'ok' : 'info';
    return { status: 'ready', tone, configured, events, count24h, unretried24h };
  },
};

function resolveCardFacts(def, states) {
  const resolver = CARD_FACTS_RESOLVERS[def.kind];
  if (!resolver) return { status: 'error', error: `unknown kind: ${def.kind}` };
  return resolver(def, states);
}

// daemon_run_payload jsonb key → display label (P18) — dynamic/write-only keys, so humanize with no hardcoded map.
// snake/kebab/camel → split on spaces, then capitalise only the first letter (keeps the key's original form, no over-transformation).
function humanizePayloadKey(key) {
  const raw = String(key == null ? '' : key).trim();
  if (raw === '') return '—';
  const spaced = raw
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// jsonb value → display string + complex flag. null/undefined→'—' · primitive→string · object/array→compact JSON.
// Not serialisable (circular reference etc.) → safe fallback (keeps the raw render from breaking).
function formatPayloadValue(value) {
  if (value === null || value === undefined) return { text: '—', complex: false };
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return { text: String(value), complex: false };
  }
  try {
    return { text: JSON.stringify(value), complex: true };
  } catch (_e) {
    return { text: '[unreadable data]', complex: true };
  }
}

// payload object → keyed/labeled render rows [{ key, label, text, complex }] (P18).
// non-object/array/null → [] (delegated to the empty state). The card render layer consumes only this pure transform.
function toPayloadRows(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  return Object.keys(payload).map((key) => {
    const formatted = formatPayloadValue(payload[key]);
    return { key, label: humanizePayloadKey(key), text: formatted.text, complex: formatted.complex };
  });
}

// Harness stores polled by the shell → a single harness state. The System map nav number and
// the Dashboard lanes/tiles all read only this one result → two surfaces cannot disagree about the same fact.
// The part denominator is only the parts 'the shell actually observed' — unobserved parts are not counted as ok.

// Extract values only when the store is ready — not-received is not dressed up as 0/empty (unknown → null).
function readReady(state, pick) {
  return state && state.status === 'ready' ? pick(state.data) : null;
}

// tone → part observation. ok = healthy · warn = running but needs attention (System map 'needs attention') · crit = broken · anything else (info · not ready) = not observed (null).
// An unknown part drops out of the denominator — counted neither as healthy nor as broken.
const PART_OK_BY_TONE = { ok: true, warn: true, crit: false };

// Shell store → resolveCardFacts input name. Unpolled stores are also filled with the loading contract
// so the resolver reads the same shape without optional checks.
const STORE_UNPOLLED = { status: 'loading', data: null };

function toCardStates(states) {
  return {
    pgState: states.healthState || STORE_UNPOLLED,
    daemonState: states.liveState || STORE_UNPOLLED,
    hookState: states.hookState || STORE_UNPOLLED,
    hookFailState: states.hookFailState || STORE_UNPOLLED,
  };
}

// The part verdict comes from the same single resolveCardFacts tone as the System map — a second classifier
// would let the lane say 'down' while the map says 'no data' for the same payload (SRP).
function foldHarness(states = {}) {
  const cardStates = toCardStates(states);
  const parts = HEALTH_CARD_DEFS.map((def) => {
    const facts = resolveCardFacts(def, cardStates);
    const ok = facts.status === 'ready' ? PART_OK_BY_TONE[facts.tone] : undefined;
    return { id: def.id, name: def.name, ok: ok === undefined ? null : ok, isCaution: ok === true && facts.tone === 'warn' };
  });
  const checked = parts.filter((p) => p.ok !== null);
  const down = checked.filter((p) => p.ok === false);

  return {
    status: resolveFoldStatus(checked.length, cardStates),
    partsOk: checked.length - down.length,
    partsChecked: checked.length,
    partsTotal: parts.length,
    downNames: down.map((p) => p.name),
    uncheckedNames: parts.filter((p) => p.ok === null).map((p) => p.name),
    cautionNames: parts.filter((p) => p.isCaution).map((p) => p.name),
    failCount1h: readReady(states.kpiState, (d) => Number(d?.last_1h_fail_count) || 0),
    version: readReady(states.healthState, (d) => d?.version || null),
  };
}

// Nothing checked + a store still pending → first-poll wait, not a lost reading (the tile skeleton).
function resolveFoldStatus(checkedCount, cardStates) {
  if (checkedCount > 0) return 'ready';
  return Object.values(cardStates).some((state) => state.status === 'loading') ? 'loading' : 'unavailable';
}

window.HealthModel = {
  HEALTH_CARD_DEFS,
  isDaemonStale,
  resolveDaemonDisplayMeta,
  resolveCardFacts,
  humanizePayloadKey,
  formatPayloadValue,
  toPayloadRows,
  foldHarness,
};

export {
  HEALTH_CARD_DEFS,
  isDaemonStale,
  resolveDaemonDisplayMeta,
  resolveCardFacts,
  humanizePayloadKey,
  formatPayloadValue,
  toPayloadRows,
  foldHarness,
};
