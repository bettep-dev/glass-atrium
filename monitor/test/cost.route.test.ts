// Integration tests for /api/cost (cost/token detail screen).
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/cost.route.test.ts
// DB: real Postgres (read-only) — existing cost_events fixture drives assertions.

import test, { after, before, type TestContext } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

// first local import → the zone is set before timezone.ts resolves it
import { PINNED_BUCKET_TIMEZONE } from "./lib/pin-bucket-timezone.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerCostRoutes } from "../src/server/routes/cost.js";
import { registerDashboardRoutes } from "../src/server/routes/dashboard.js";
import { computeBucketTzToday, DAY_BUCKET_TIMEZONE } from "../src/server/timezone.js";

let app: FastifyInstance;

before(async () => {
  app = Fastify({ logger: false });
  await registerCostRoutes(app);
  await registerDashboardRoutes(app);
  await app.ready();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  await disconnectPrisma();
});

// Oracle window = the routes' 30-day window: the day-bucket timezone's today and the 29 days before it.
function getThirtyDayWindow(): { firstDay: string; lastDay: string } {
  const lastDay = computeBucketTzToday(new Date());
  return { firstDay: addDays(lastDay, -29), lastDay };
}

function addDays(isoDay: string, offset: number): string {
  const day = new Date(`${isoDay}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}

test("GET /api/cost/by-model: happy path — 200 + complete shape", async () => {
  const res = await app.inject({ method: "GET", url: "/api/cost/by-model?days=30" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    days: number;
    fetched_at: string;
    rows: Array<{
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
      cost_usd: number;
      session_count: number;
    }>;
  };

  assert.strictEqual(body.days, 30);
  assert.ok(/\d{4}-\d{2}-\d{2}T/.test(body.fetched_at), "fetched_at is ISO");
  assert.ok(Array.isArray(body.rows));
  // Every row carries the full numeric shape (no nullish leakage).
  for (const row of body.rows) {
    assert.ok(typeof row.model === "string" && row.model.length > 0, "model is non-empty");
    assert.ok(typeof row.cost_usd === "number");
    assert.ok(row.session_count >= 0);
  }
});

test("GET /api/cost/by-model: no_assistant_in_turn zero-rows excluded from attribution", async () => {
  // cost-tracker.sh writes by-design zero-rows (model=NULL, stop_reason='no_assistant_in_turn') on tool-only / multi-fire turns.
  // The attribution metric MUST exclude these → 'unknown' bucket = genuine attribution gaps only, not no-LLM-call turns.
  // Cross-check the API result against direct DB ground truth.
  const prisma = getPrisma();

  // Ground truth: no_assistant_in_turn zero-row count in the window.
  // Oracle MUST mirror the API boundary → same day-set on both sides.
  const { firstDay, lastDay } = getThirtyDayWindow();
  const designZeroRows = await prisma.$queryRaw<Array<{ cnt: bigint; sessions: bigint }>>`
    SELECT COUNT(*)::bigint AS cnt, COUNT(DISTINCT session_id)::bigint AS sessions
    FROM core.cost_events
    WHERE event_date BETWEEN ${firstDay}::date AND ${lastDay}::date
      AND stop_reason = 'no_assistant_in_turn'
  `;
  const zeroRowSessions = Number(designZeroRows[0]?.sessions ?? 0n);

  // The unknown bucket as the API now reports it (residual NULL-model tail only).
  const apiUnknown = await prisma.$queryRaw<Array<{ sessions: bigint }>>`
    SELECT COUNT(DISTINCT session_id)::bigint AS sessions
    FROM core.cost_events
    WHERE event_date BETWEEN ${firstDay}::date AND ${lastDay}::date
      AND stop_reason IS DISTINCT FROM 'no_assistant_in_turn'
      AND model IS NULL
  `;
  const apiUnknownSessions = Number(apiUnknown[0]?.sessions ?? 0n);

  const res = await app.inject({ method: "GET", url: "/api/cost/by-model?days=30" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    rows: Array<{ model: string; session_count: number }>;
  };

  const unknownRow = body.rows.find((r) => r.model === "unknown");

  // The API 'unknown' bucket reflects the residual tail, NOT the by-design zero-rows.
  // With zero-rows in the fixture, this proves the filter is active: unknown sessions << zero-row sessions.
  if (zeroRowSessions > 0) {
    const reportedUnknownSessions = unknownRow?.session_count ?? 0;
    assert.strictEqual(
      reportedUnknownSessions,
      apiUnknownSessions,
      "unknown bucket session_count matches filtered DB ground truth",
    );
    assert.ok(
      reportedUnknownSessions < zeroRowSessions,
      `filter active: unknown sessions (${reportedUnknownSessions}) < no_assistant zero-row sessions (${zeroRowSessions})`,
    );
  }

  // Attribution rate over the filtered denominator should be high — real LLM events (opus/haiku) carry model+tokens.
  // Guards against a regression that re-folds the zero-rows back into the denominator.
  const attribution = await prisma.$queryRaw<Array<{ pct: number | null }>>`
    SELECT ROUND(
             100.0 * COUNT(*) FILTER (WHERE model IS NOT NULL)
             / NULLIF(COUNT(*), 0), 1
           )::float8 AS pct
    FROM core.cost_events
    WHERE event_date BETWEEN ${firstDay}::date AND ${lastDay}::date
      AND stop_reason IS DISTINCT FROM 'no_assistant_in_turn'
  `;
  // Guard the oracle: cost_events is EMPTY in CI by design (no seed) → COUNT(*)=0 →
  // NULLIF(0,0)=NULL → pct NULL. Only assert the high-attribution invariant when the
  // oracle returned a real (non-null) pct — matching this file's own `if (count > 0)` convention.
  const attributionPct = attribution[0]?.pct;
  if (attributionPct !== null && attributionPct !== undefined) {
    assert.ok(
      attributionPct >= 80,
      `filtered attribution rate is high (${attributionPct}% >= 80%) — zero-rows excluded`,
    );
  }
});

test("GET /api/cost/by-model: invalid days — 400 invalid_days", async () => {
  const res = await app.inject({ method: "GET", url: "/api/cost/by-model?days=99" });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; allowed: number[] };
  assert.strictEqual(body.error, "invalid_days");
  assert.deepStrictEqual(body.allowed, [7, 30, 90]);
});

test("GET /api/cost/by-model: '<synthetic>' zero-token sentinel rows excluded (F24)", async () => {
  const res = await app.inject({ method: "GET", url: "/api/cost/by-model?days=90" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    rows: Array<{
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
    }>;
  };
  // A '<synthetic>' bucket may appear ONLY if it carries real tokens — the
  // zero-token sentinel population must never form a model bucket on its own.
  const synthetic = body.rows.find((r) => r.model === "<synthetic>");
  if (synthetic !== undefined) {
    const tokens =
      synthetic.input_tokens +
      synthetic.output_tokens +
      synthetic.cache_read_tokens +
      synthetic.cache_creation_tokens;
    assert.ok(tokens > 0, "'<synthetic>' bucket exists only with real tokens");
  }
});

test("GET /api/cost/session-distribution: no_llm_session_count split + rows carry real tokens (F24)", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/api/cost/session-distribution?days=30",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    rows: Array<{ total_tokens: number }>;
    total_session_count: number;
    no_llm_session_count: number;
  };
  assert.ok(
    Number.isInteger(body.no_llm_session_count) && body.no_llm_session_count >= 0,
    "no_llm_session_count is a non-negative integer",
  );
  // Histogram rows are real-LLM sessions only — the $0 bin must not be the sentinel population.
  for (const row of body.rows) {
    assert.ok(row.total_tokens > 0, "every distribution row carries > 0 tokens");
  }

  // Oracle: zero-token-session count over the same 30d window.
  const prisma = getPrisma();
  const { firstDay, lastDay } = getThirtyDayWindow();
  const oracle = await prisma.$queryRaw<Array<{ with_tokens: bigint; zero: bigint }>>`
    SELECT
      COUNT(*) FILTER (WHERE session_tokens > 0)::bigint AS with_tokens,
      COUNT(*) FILTER (WHERE session_tokens = 0)::bigint AS zero
    FROM (
      SELECT SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens)
               AS session_tokens
      FROM core.cost_events
      WHERE event_date BETWEEN ${firstDay}::date AND ${lastDay}::date
      GROUP BY session_id
    ) s
  `;
  assert.strictEqual(
    body.total_session_count,
    Number(oracle[0]?.with_tokens ?? 0n),
    "total_session_count = real-token sessions",
  );
  assert.strictEqual(
    body.no_llm_session_count,
    Number(oracle[0]?.zero ?? 0n),
    "no_llm_session_count = zero-token sessions",
  );
});

test("GET /api/cost/turn-stats: avg_turns_per_session true per-session aggregate (F29)", async () => {
  const res = await app.inject({ method: "GET", url: "/api/cost/turn-stats?days=30" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    turns: {
      avg_turns: number;
      avg_turns_per_session: number;
      turn_session_count: number;
      turn_event_count: number;
    };
  };
  assert.ok(
    Number.isInteger(body.turns.turn_session_count) && body.turns.turn_session_count >= 0,
    "turn_session_count is a non-negative integer",
  );
  assert.ok(body.turns.avg_turns_per_session >= 0, "avg_turns_per_session non-negative");
  if (body.turns.turn_session_count > 0) {
    // sessions <= events ⇒ AVG(per-session SUM) >= per-event mean — the per-event
    // mean understating session budgets is exactly what F29 fixes.
    assert.ok(
      body.turns.avg_turns_per_session >= body.turns.avg_turns,
      `avg_turns_per_session (${body.turns.avg_turns_per_session}) >= avg_turns (${body.turns.avg_turns})`,
    );
    assert.ok(
      body.turns.turn_session_count <= body.turns.turn_event_count,
      "session count <= event count",
    );
  }
});

test("GET /api/cost/kpi: KPI band shape + invariants (R09)", async () => {
  const res = await app.inject({ method: "GET", url: "/api/cost/kpi" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    today_cost_usd: number;
    window_7d_cost_usd: number;
    burn_rate_3h_usd_per_hour: number;
    cost_per_done_usd: number | null;
    done_count_7d: number;
    day_bucket_timezone: string;
    fetched_at: string;
  };
  assert.ok(body.today_cost_usd >= 0, "today_cost_usd non-negative");
  // 7d window includes today — the weekly sum can never undercut today's.
  assert.ok(
    body.window_7d_cost_usd >= body.today_cost_usd,
    "window_7d_cost_usd >= today_cost_usd",
  );
  assert.ok(body.burn_rate_3h_usd_per_hour >= 0, "burn rate non-negative");
  assert.ok(Number.isInteger(body.done_count_7d) && body.done_count_7d >= 0, "done_count_7d");
  // No fabricated zero: null exactly when no done outcome exists in the window.
  if (body.done_count_7d === 0) {
    assert.strictEqual(body.cost_per_done_usd, null, "cost_per_done null when no done outcome");
  } else {
    assert.ok(body.cost_per_done_usd !== null, "cost_per_done present");
    const expected = body.window_7d_cost_usd / body.done_count_7d;
    assert.ok(
      Math.abs(body.cost_per_done_usd - expected) < 1e-9,
      "cost_per_done = window_7d / done_count_7d",
    );
  }
  // response echo = the setting resolved by timezone.ts (this suite pins PINNED_BUCKET_TIMEZONE).
  assert.strictEqual(body.day_bucket_timezone, DAY_BUCKET_TIMEZONE);
  assert.ok(/\d{4}-\d{2}-\d{2}T/.test(body.fetched_at), "fetched_at is ISO");
});

// Seeds one session run on two models plus a model-less event, so both P8 relationships hold on real rows.
const P8_SESSION_A = `p8-top-model-a-${process.pid}`;
const P8_SESSION_B = `p8-top-model-b-${process.pid}`;

async function seedP8Events(): Promise<void> {
  const prisma = getPrisma();
  const today = computeBucketTzToday(new Date());
  const events: Array<[string, string | null, number, string]> = [
    [P8_SESSION_A, "model-cheap", 1, "end_turn"],
    [P8_SESSION_A, "model-dear", 3, "tool_use"],
    [P8_SESSION_A, null, 0.5, "end_turn"],
    [P8_SESSION_B, "model-cheap", 2, "end_turn"],
  ];
  for (const [i, [session, model, cost, reason]] of events.entries()) {
    await prisma.$executeRaw`
      INSERT INTO core.cost_events
        (event_date, event_time, session_id, kind, dedup_key, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, num_turns,
         stop_reason, model, parse_error)
      VALUES (${today}::date, '12:00:00', ${session}, 'turn', ${`${session}-${i}`}, 10, 10, 0, 0,
              ${cost}, 0, 1, ${reason}, ${model}, false)
    `;
  }
}

async function clearP8Events(): Promise<void> {
  await getPrisma().$executeRaw`
    DELETE FROM core.cost_events WHERE session_id IN (${P8_SESSION_A}, ${P8_SESSION_B})
  `;
}

test("GET /api/cost/session-distribution: each row's top_model is the model carrying most of that session's cost", async (t) => {
  await seedP8Events();
  t.after(clearP8Events);
  const res = await app.inject({ method: "GET", url: "/api/cost/session-distribution?days=30" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { rows: Array<{ session_id: string; top_model: string | null }> };

  const prisma = getPrisma();
  const { firstDay, lastDay } = getThirtyDayWindow();
  const oracle = await prisma.$queryRaw<Array<{ session_id: string; model: string | null; cost: number }>>`
    SELECT session_id, model, COALESCE(SUM(cost_usd), 0)::float8 AS cost
    FROM core.cost_events
    WHERE event_date BETWEEN ${firstDay}::date AND ${lastDay}::date
    GROUP BY session_id, model
  `;
  const seeded = body.rows.find((r) => r.session_id === P8_SESSION_A);
  assert.strictEqual(seeded?.top_model, "model-dear", "the dearer model labels the seeded session");
  for (const row of body.rows) {
    assert.ok("top_model" in row, "every row carries top_model");
    const models = oracle.filter((o) => o.session_id === row.session_id && o.model !== null);
    if (models.length === 0) {
      assert.strictEqual(row.top_model, null, "a session with no recorded model has no top_model");
      continue;
    }
    const topCost = Math.max(...models.map((m) => m.cost));
    const labelled = models.find((m) => m.model === row.top_model);
    assert.ok(labelled !== undefined, `top_model ${String(row.top_model)} ran in session ${row.session_id}`);
    assert.strictEqual(labelled.cost, topCost, "no other model in the session cost more");
  }
});

// The cost hook stamps event_date + event_time as the host's day-bucket wall-clock, with no zone.
const LAST_EVENT_SESSION = `last-event-instant-${process.pid}`;

function getBucketWallClock(instant: Date): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: DAY_BUCKET_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

async function seedLastEvent(instant: Date): Promise<void> {
  const { date, time } = getBucketWallClock(instant);
  await getPrisma().$executeRaw`
    INSERT INTO core.cost_events
      (event_date, event_time, session_id, kind, dedup_key, input_tokens, output_tokens,
       cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, num_turns,
       stop_reason, model, parse_error)
    VALUES (${date}::date, ${time}::time, ${LAST_EVENT_SESSION}, 'turn', ${`${LAST_EVENT_SESSION}-0`},
            10, 10, 0, 0, 9999, 0, 1, 'end_turn', 'model-cheap', false)
  `;
}

for (const processTimezone of ["UTC", "America/Los_Angeles"]) {
  test(`GET /api/cost/session-distribution: last_event_at is the instant the day-bucket wall-clock names, whatever the process TZ (${processTimezone})`, async (t) => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = processTimezone;
    t.after(async () => {
      // env assignment stringifies → an unset TZ must be deleted, not assigned undefined
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
      await getPrisma().$executeRaw`DELETE FROM core.cost_events WHERE session_id = ${LAST_EVENT_SESSION}`;
    });
    const instant = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    await seedLastEvent(instant);

    const res = await app.inject({ method: "GET", url: "/api/cost/session-distribution?days=30" });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as { rows: Array<{ session_id: string; last_event_at: string }> };
    const seeded = body.rows.find((r) => r.session_id === LAST_EVENT_SESSION);
    assert.strictEqual(seeded?.last_event_at, instant.toISOString());
  });
}

test("GET /api/cost/turn-stats: stop_reason_session_count is the distinct session population behind the stop reasons", async (t) => {
  await seedP8Events();
  t.after(clearP8Events);
  const res = await app.inject({ method: "GET", url: "/api/cost/turn-stats?days=30" });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as {
    stop_reasons: Array<{ session_count: number }>;
    stop_reason_session_count: number;
  };
  assert.ok(Number.isInteger(body.stop_reason_session_count), "population is an integer");
  const perReason = body.stop_reasons.map((r) => r.session_count);
  const columnSum = perReason.reduce((a, b) => a + b, 0);
  assert.ok(body.stop_reason_session_count < columnSum, "a multi-reason session makes the column overcount");
  // A session can hit several reasons: population sits between the largest bucket and the column sum.
  assert.ok(body.stop_reason_session_count >= Math.max(0, ...perReason), "population >= largest bucket");
  assert.ok(body.stop_reason_session_count <= columnSum, "population <= column sum");
});

// One priced event on each side of both 30-day window edges; a model per day names the day in by-model.
const EDGE_SESSION = `window-edge-${process.pid}`;
const EDGE_MODEL_PREFIX = `edge-model-${process.pid}:`;
// a stop reason only the seeded session carries → its turn-stats bucket holds the seeded events alone
const EDGE_STOP_REASON = `edge-stop-${process.pid}`;
const EDGE_OFFSETS = [-30, -29, 0, 1];
// 00:30 in Seoul, still the previous day in UTC → the bucket-tz today and the UTC CURRENT_DATE differ
const EDGE_NOW = Date.parse("2026-07-17T15:30:00Z");
const EDGE_TODAY = computeBucketTzToday(new Date(EDGE_NOW));
const SERIES_URL = "/api/dashboard/cost-timeseries?days=30";

async function seedEdgeEvents(): Promise<void> {
  for (const offset of EDGE_OFFSETS) {
    await getPrisma().$executeRaw`
      INSERT INTO core.cost_events
        (event_date, event_time, session_id, kind, dedup_key, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, num_turns,
         stop_reason, model, parse_error)
      VALUES (${addDays(EDGE_TODAY, offset)}::date, '00:10:00', ${EDGE_SESSION}, 'turn',
              ${`${EDGE_SESSION}:${offset}`}, 10, 10, 0, 0, 1.25, 0, 1, ${EDGE_STOP_REASON},
              ${`${EDGE_MODEL_PREFIX}${offset}`}, false)
    `;
  }
}

async function clearEdgeEvents(): Promise<void> {
  await getPrisma().$executeRaw`DELETE FROM core.cost_events WHERE session_id = ${EDGE_SESSION}`;
}

async function getAtEdgeNow(t: TestContext, urls: string[]): Promise<unknown[]> {
  assert.strictEqual(DAY_BUCKET_TIMEZONE, PINNED_BUCKET_TIMEZONE, "edge rows run under the pinned bucket zone");
  assert.notStrictEqual(EDGE_TODAY, new Date(EDGE_NOW).toISOString().slice(0, 10), "bucket-tz today differs from the UTC day");
  t.mock.timers.enable({ apis: ["Date"], now: EDGE_NOW });
  try {
    const responses = await Promise.all(urls.map((url) => app.inject({ method: "GET", url })));
    for (const res of responses) {
      assert.strictEqual(res.statusCode, 200, res.body);
    }
    return responses.map((res) => res.json());
  } finally {
    t.mock.timers.reset();
  }
}

interface SeriesBody {
  points: Array<{ date: string }>;
}

test("GET /api/cost/by-model counts exactly the days the cost-timeseries spans, both edge days included", async (t) => {
  await seedEdgeEvents();
  t.after(clearEdgeEvents);
  const [byModel, series] = (await getAtEdgeNow(t, ["/api/cost/by-model?days=30", SERIES_URL])) as [
    { rows: Array<{ model: string }> },
    SeriesBody,
  ];

  const seriesDays = new Set(series.points.map((point) => point.date));
  const expected = EDGE_OFFSETS.filter((offset) => seriesDays.has(addDays(EDGE_TODAY, offset))).map(
    (offset) => `${EDGE_MODEL_PREFIX}${offset}`,
  );
  const counted = byModel.rows.map((row) => row.model).filter((model) => model.startsWith(EDGE_MODEL_PREFIX));
  assert.deepStrictEqual(counted.sort(), expected.sort(), "by-model counts the series' days, no more, no fewer");
  assert.deepStrictEqual(
    expected,
    [`${EDGE_MODEL_PREFIX}-29`, `${EDGE_MODEL_PREFIX}0`],
    "the series spans the bucket-tz today and the 29 days before it",
  );
});

for (const row of [
  { name: "cache-hit", url: "/api/cost/cache-hit?days=30" },
  { name: "parse-errors", url: "/api/cost/parse-errors?days=30" },
]) {
  test(`GET /api/cost/${row.name}: its day series is the cost-timeseries day series`, async (t) => {
    const [daily, series] = (await getAtEdgeNow(t, [row.url, SERIES_URL])) as [
      { rows: Array<{ event_date: string }> },
      SeriesBody,
    ];
    assert.deepStrictEqual(
      daily.rows.map((day) => day.event_date),
      series.points.map((point) => point.date),
    );
  });
}

// each body is that route's JSON payload → the cast names only the fields its row reads
for (const row of [
  {
    name: "session-distribution",
    url: "/api/cost/session-distribution?days=30",
    getSeededCount: (body: unknown): number | undefined =>
      (body as { rows: Array<{ session_id: string; event_count: number }> }).rows.find(
        (session) => session.session_id === EDGE_SESSION,
      )?.event_count,
  },
  {
    name: "turn-stats",
    url: "/api/cost/turn-stats?days=30",
    getSeededCount: (body: unknown): number | undefined =>
      (body as { stop_reasons: Array<{ stop_reason: string; event_count: number }> }).stop_reasons.find(
        (bucket) => bucket.stop_reason === EDGE_STOP_REASON,
      )?.event_count,
  },
]) {
  test(`GET /api/cost/${row.name} counts a session's events on both edge days and none outside them`, async (t) => {
    await seedEdgeEvents();
    t.after(clearEdgeEvents);
    const [body] = await getAtEdgeNow(t, [row.url]);
    assert.strictEqual(row.getSeededCount(body), 2);
  });
}
