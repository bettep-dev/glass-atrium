// Unit tests for public/src/data/health-model.js (F02) — the health KPI
// denominator must equal the rendered (ready) card count, with the invariant
// okCount + degradedCount + infoCount === totalCount across state permutations.
// Runner: npx tsx --test test/health-model.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";

import {
  DAEMON_CRON_SCHEDULE,
  STALE_MULTIPLIER,
  expectedIntervalMinutes,
} from "../src/server/schedule-next-fire.js";

// health-model.js reads window.UI at call time — stub must exist BEFORE import.
// Mirrors ui.jsx DAEMON_STATUS_TONE (the SoT). missing→info per F#38 fix.
const DAEMON_TONE: Record<string, string> = {
  ok: "ok",
  partial: "warn",
  error: "crit",
  missing: "info",
  stale: "crit",
  quota_exceeded: "warn",
};

interface StubWindow {
  UI: {
    daemonStatusTone: (status: string) => string;
    daemonStatusLabel: (status: string) => string;
  };
  HealthModel?: HealthModelApi;
}

interface FetchState {
  status: "loading" | "ready" | "error";
  data: unknown;
  error: string | null;
}

interface HealthStates {
  daemonState: FetchState;
  pgState: FetchState;
  hookState: FetchState;
  hookFailState: FetchState;
}

// Card facts aggregation — yields the same count the KPI did, directly from the cards.
// Bucket names are the KPI's as is: the measured facts are the same, so renaming them too would read as
// what disappeared rather than what moved.
interface CardTally {
  ok: number;
  degraded: number;
  info: number;
  stale: number;
  ready: number;
}

interface HealthCardDef {
  id: string;
  kind: string;
  daemonName?: string;
}

interface HealthModelApi {
  // Mirrors the module, which exports this array unfrozen. Nothing in this file mutates it
  // any more — the fixtures that spliced and restored it went with the removed T14 cases —
  // so the mutability is unexercised here, and this type says nothing about whether the
  // module means to keep it writable.
  HEALTH_CARD_DEFS: HealthCardDef[];
  resolveCardFacts: (
    def: unknown,
    states: HealthStates,
  ) => { status: string; tone?: string; isStale?: boolean };
  resolveDaemonDisplayMeta: (d: unknown) => { tone: string; label: string };
}

const stubWindow: StubWindow = {
  UI: {
    daemonStatusTone: (status) => DAEMON_TONE[status] ?? "info",
    daemonStatusLabel: (status) => status ?? "—",
  },
};
// Double-cast is required, not laziness: with the DOM lib loaded `globalThis.window` is
// `Window & typeof globalThis`, which does not overlap this stub — and installing a
// non-Window stub is exactly the point, since the module under test is a browser
// module loaded in node.
(globalThis as unknown as { window?: StubWindow }).window = stubWindow;

await import("../public/src/data/health-model.js");
const registeredHealthModel = stubWindow.HealthModel;
assert.ok(registeredHealthModel, "health-model.js must register window.HealthModel");
// Re-bind to a non-optional handle: `assert.ok` narrows the value here, but that narrowing
// does not survive into the helper closures below, which are where the model is used.
const HealthModel: HealthModelApi = registeredHealthModel;

function ready(data: unknown): FetchState {
  return { status: "ready", data, error: null };
}
const LOADING: FetchState = { status: "loading", data: null, error: null };

// effective_status is the server verdict and the only field the model may read;
// staleness_minutes rides along so a re-derivation would be visible here.
function daemonRow(name: string, overrides: Record<string, unknown> = {}) {
  return {
    daemon_name: name,
    last_status: "ok",
    effective_status: "ok",
    staleness_minutes: 60,
    ...overrides,
  };
}

// The full roster the cards expect, named once — a per-case re-listing is what drifts out of step.
const DAEMON_NAMES = ["autoagent", "wiki"];
// History-only names: the server keeps their past rows readable, the board carries no card for them.
const RETIRED_DAEMON_NAMES = ["daily-restart-autoagent", "daily-restart-wiki"];

function allHealthyStates(overrides: Partial<HealthStates> = {}): HealthStates {
  return {
    daemonState: ready({ daemons: DAEMON_NAMES.map((name) => daemonRow(name)) }),
    pgState: ready({ status: "ok", db: "open", browser: "ok" }),
    hookState: ready({ events: [{ groups: [{ hooks: ["h1"] }] }] }),
    hookFailState: ready({ count_24h: 0, unretried_count_24h: 0 }),
    ...overrides,
  };
}

/**
 * The healthy roster with one daemon carrying overrides — the shape every single-daemon case needs.
 * A case that deliberately OMITS a row builds its list explicitly: there the omission is the subject.
 */
function statesWithDaemon(name: string, overrides: Record<string, unknown>): HealthStates {
  return allHealthyStates({
    daemonState: ready({
      daemons: DAEMON_NAMES.map((n) => daemonRow(n, n === name ? overrides : {})),
    }),
  });
}

// The tone vocabulary the three buckets know — exactly the list for which the KPI fold's else branch wrote the explicit
// attribution 'info = info + neutral'. Values outside quietly drop to info, so the vocabulary is measured directly.
const BUCKET_TONES = new Set(["ok", "warn", "crit", "info", "neutral"]);

// Card facts aggregation — before the KPI fold, the model's aggregate fold yielded the same count. That fold was a thin layer
// over the card facts, so the facts stayed on the cards as is, and the clauses below measure them directly.
//
// The partition invariant the old gauge also emitted (ok + degraded + info === denominator) isn't rewritten here:
// this function counts the denominator and buckets in the same loop, so that equation becomes a tautology no code change
// can break — an assertion that can't turn red only reassures in green. What that equation actually
// guarded (every ready card is attributed to exactly one bucket) is measured instead by the tone vocabulary assertion.
function tallyCardFacts(states: HealthStates): CardTally {
  const tally: CardTally = { ok: 0, degraded: 0, info: 0, stale: 0, ready: 0 };
  for (const def of HealthModel.HEALTH_CARD_DEFS) {
    const facts = HealthModel.resolveCardFacts(def, states);
    if (facts.status !== "ready") continue;

    assert.ok(
      BUCKET_TONES.has(String(facts.tone)),
      `a ready card carried tone "${facts.tone}", which no bucket claims — an unknown tone lands in info by default and reads as a healthy-enough card`,
    );

    tally.ready += 1;
    if (facts.tone === "ok") tally.ok += 1;
    else if (facts.tone === "warn" || facts.tone === "crit") tally.degraded += 1;
    else tally.info += 1;
    if (facts.isStale) tally.stale += 1;
  }

  return tally;
}

test("all sources healthy: every card resolves, browser probe included", () => {
  const tally = tallyCardFacts(allHealthyStates());
  assert.strictEqual(tally.ready, HealthModel.HEALTH_CARD_DEFS.length);
  assert.strictEqual(tally.ok, HealthModel.HEALTH_CARD_DEFS.length);
  assert.strictEqual(tally.degraded, 0);
  assert.strictEqual(tally.info, 0);
});

test("browser probe failed: the card still resolves AND lands in the degraded bucket", () => {
  const tally = tallyCardFacts(
    allHealthyStates({ pgState: ready({ status: "ok", db: "open", browser: "failed" }) }),
  );
  assert.strictEqual(tally.ready, HealthModel.HEALTH_CARD_DEFS.length);
  assert.strictEqual(tally.degraded, 1);
});

test("browser unprobed: info bucket, never ok or degraded", () => {
  const tally = tallyCardFacts(allHealthyStates({ pgState: ready({ status: "ok", db: "open" }) }));
  assert.strictEqual(tally.info, 1);
  assert.strictEqual(tally.ok, HealthModel.HEALTH_CARD_DEFS.length - 1);
});

test("pg not ready: pg + browser cards stop resolving", () => {
  const tally = tallyCardFacts(allHealthyStates({ pgState: LOADING }));
  assert.strictEqual(tally.ready, HealthModel.HEALTH_CARD_DEFS.length - 2);
});

test("hook config not ready: the hook card stops resolving", () => {
  const tally = tallyCardFacts(allHealthyStates({ hookState: LOADING }));
  assert.strictEqual(tally.ready, HealthModel.HEALTH_CARD_DEFS.length - 1);
});

test("bucket attribution: missing daemon row → info; quota_exceeded → degraded (warn re-tone)", () => {
  // quota_exceeded is reclassified to the warn tone → degraded bucket. Only missing rows stay info.
  const tally = tallyCardFacts(
    allHealthyStates({
      daemonState: ready({
        daemons: [
          daemonRow("autoagent", {
            last_status: "quota_exceeded",
            effective_status: "quota_exceeded",
          }),
          // wiki row absent → card tone 'info' ('No data')
        ],
      }),
    }),
  );
  assert.strictEqual(tally.ready, HealthModel.HEALTH_CARD_DEFS.length);
  assert.strictEqual(tally.info, 1);
  assert.strictEqual(tally.degraded, 1);
});

test("stale daemon (server verdict): degraded bucket + counted as stale", () => {
  // The server called it overdue — that verdict outranks last_status='ok'.
  const tally = tallyCardFacts(
    statesWithDaemon("autoagent", { effective_status: "stale", staleness_minutes: 3000 }),
  );
  assert.strictEqual(tally.degraded, 1);
  assert.strictEqual(tally.stale, 1);
});

test("a retired daily-restart row changes no card, whatever its status", () => {
  const base = tallyCardFacts(allHealthyStates());
  for (const status of ["ok", "error", "stale", "missing"]) {
    const withHistory = tallyCardFacts(
      allHealthyStates({
        daemonState: ready({
          daemons: [
            ...DAEMON_NAMES.map((name) => daemonRow(name)),
            ...RETIRED_DAEMON_NAMES.map((name) => daemonRow(name, { last_status: status, effective_status: status })),
          ],
        }),
      }),
    );
    assert.deepStrictEqual(withHistory, base, `history rows at '${status}' must not move a bucket`);
  }
});

test("hook failures: unretried 24h failure → crit; retried-only → warn (F08)", () => {
  const crit = tallyCardFacts(
    allHealthyStates({ hookFailState: ready({ count_24h: 2, unretried_count_24h: 1 }) }),
  );
  assert.strictEqual(crit.degraded, 1);

  const warn = tallyCardFacts(
    allHealthyStates({ hookFailState: ready({ count_24h: 2, unretried_count_24h: 0 }) }),
  );
  assert.strictEqual(warn.degraded, 1);
  assert.strictEqual(warn.ok, HealthModel.HEALTH_CARD_DEFS.length - 1);
});

test("stale verdict: display meta comes from the tone table, tone stays crit (Rule 4)", () => {
  const meta = HealthModel.resolveDaemonDisplayMeta(
    daemonRow("autoagent", { effective_status: "stale", staleness_minutes: 3000 }),
  );
  assert.strictEqual(meta.tone, "crit");
  assert.strictEqual(
    meta.label,
    "stale",
    "the stub returns the status it was handed — a local 'STALE' literal would not reach it",
  );
});

// --- AC-T3: the daemon verdict is the server's, not a client re-computation ---

test("AC-T3 verdict: effective_status decides, whatever staleness_minutes says", () => {
  // Past the deleted 2160-min (36h) table, but the server calls it fresh.
  const fresh = HealthModel.resolveDaemonDisplayMeta(
    daemonRow("autoagent", { staleness_minutes: 3000, effective_status: "ok" }),
  );
  assert.strictEqual(fresh.tone, "ok", "a client override would re-tone this to crit");
  // Inside that window, but the server escalated it (never-fired past a cadence window).
  const stale = HealthModel.resolveDaemonDisplayMeta(
    daemonRow("autoagent", { staleness_minutes: 60, effective_status: "stale" }),
  );
  assert.strictEqual(stale.tone, "crit", "the server verdict must survive a low staleness");
});

test("AC-T3 count: a row the server calls fresh is never counted stale, however old it looks", () => {
  // The case above measures the tone path; the KPI stale count is the verdict's other consumer.
  // The count reads through isDaemonStale, not the tone table — a threshold table confined there moves it alone.
  // 100_000 minutes is far past any window a client could justify, and the server still calls it ok.
  const tally = tallyCardFacts(statesWithDaemon("autoagent", { staleness_minutes: 100_000 }));
  assert.strictEqual(
    tally.stale,
    0,
    "a client-side staleness threshold would count this row stale — only the server verdict may",
  );
  assert.strictEqual(
    tally.ok,
    HealthModel.HEALTH_CARD_DEFS.length,
    "and the card stays in the healthy bucket — a re-derived verdict would re-tone it to crit",
  );
});

// The 'not here yet' the KPI emitted as '—' is now emitted by the row — a daemon row without a verdict carries '—'
// with no tone. That fact must be measured by a screen gauge, so it moved to AC-B2-6f (merged-surface e2e),
// and only the earlier stage — the card never stands up as ready — remains here.
test("daemonState not ready: the daemon cards do not resolve, so nothing counts them", () => {
  const tally = tallyCardFacts(allHealthyStates({ daemonState: LOADING }));
  assert.strictEqual(
    tally.ready,
    3,
    "only the pg, browser and hook cards can stand without a daemon response",
  );
  assert.strictEqual(tally.ok, 3, "a card that never resolved must not be counted as healthy");
});

// --- AC-T4 (health half): the board follows the one server threshold and holds none of its own.
// The map half of the same move, and the screen-to-screen comparison, live in
// test/architecture.daemon-binding.test.ts.

const WIDER_MULTIPLIER = 2;
// A run overdue at the shipped multiplier and inside a wider one — the band where a second
// threshold gives itself away.
const BAND_MIN = Math.round(
  expectedIntervalMinutes(DAEMON_CRON_SCHEDULE.autoagent) *
    ((STALE_MULTIPLIER + WIDER_MULTIPLIER) / 2),
);

test("AC-T4 the server threshold moves, the row does not, and the card moves with the verdict", () => {
  const overdue = daemonRow("autoagent", {
    effective_status: "stale",
    staleness_minutes: BAND_MIN,
  });
  // Only the server threshold widened: same daemon, same last run, same staleness figure.
  const inside = { ...overdue, effective_status: "ok" };

  assert.strictEqual(HealthModel.resolveDaemonDisplayMeta(overdue).tone, "crit");
  assert.strictEqual(
    HealthModel.resolveDaemonDisplayMeta(inside).tone,
    "ok",
    "a threshold of its own would hold this at crit — the staleness figure never changed",
  );
});

// T14 was the fact that the denominator follows the definition list. That denominator was the table's row count, then with the table removed
// (ADR-20) it became the part-entry count of the node detail panel, and that fact is measured directly on screen by AC-B2-4b
// (merged-surface e2e — 'entries follow the roster and an empty roster leaves no entries').
// The splice machinery that was here built that gauge a second time, so it was folded too.
