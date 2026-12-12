// Unit tests for src/server/schedule-next-fire.ts (nextOccurrenceUtc — the shared
// DST-correct daemon next-fire computation consumed by dashboard.ts +
// health-detail.ts).
// Runner: npx tsx --test test/schedule-next-fire.unit.test.ts
// No DB needed — pure function (Intl 2-pass offset-at-candidate) + fixed now injection makes it deterministic.
//
// Every golden ISO value was pre-verified against the real implementation (no ad-hoc hand computation). now is always
// injected explicitly → independent of the runner's ambient tz / clock (unaffected by the launchd TZ=UTC shadow).

import test from "node:test";
import assert from "node:assert/strict";

import {
  DAEMON_CRON_SCHEDULE,
  buildDaemonCronSchedule,
  nextOccurrenceUtc,
  type ConfigAlarmSink,
  type CronRule,
  type RawDaemonSchedule,
} from "../src/server/schedule-next-fire.js";

const daily = (hour: number, minute: number): CronRule => ({ type: "daily-at", hour, minute });
const weekly = (dayOfWeek: number, hour: number, minute: number): CronRule => ({
  type: "weekly-at",
  dayOfWeek,
  hour,
  minute,
});

// ── daily-at basic consistency (each zone, DST both active and inactive) ─────

test("daily-at UTC: candidate not yet passed → same day wall time (offset 0)", () => {
  // 10:00 UTC, now 08:00Z same day → 10:00Z that day.
  assert.strictEqual(
    nextOccurrenceUtc(daily(10, 0), "UTC", new Date("2025-06-15T08:00:00Z")),
    "2025-06-15T10:00:00.000Z",
  );
});

test("daily-at UTC: candidate passed → wall-clock day rolls over to the next day", () => {
  // 10:00 UTC, now 11:00Z (passed) → 10:00Z next day.
  assert.strictEqual(
    nextOccurrenceUtc(daily(10, 0), "UTC", new Date("2025-06-15T11:00:00Z")),
    "2025-06-16T10:00:00.000Z",
  );
});

test("daily-at America/New_York: EST (winter, five hours behind UTC) offset applied", () => {
  // 09:00 EST = 14:00Z. now 12:00Z (=07:00 EST same day) → not passed → 14:00Z.
  assert.strictEqual(
    nextOccurrenceUtc(daily(9, 0), "America/New_York", new Date("2025-01-15T12:00:00Z")),
    "2025-01-15T14:00:00.000Z",
  );
});

test("daily-at America/New_York: EDT (summer, four hours behind UTC) offset applied — differs from EST", () => {
  // 09:00 EDT = 13:00Z (14:00Z if it were EST). Proves the offset is recomputed per instant.
  assert.strictEqual(
    nextOccurrenceUtc(daily(9, 0), "America/New_York", new Date("2025-07-15T06:00:00Z")),
    "2025-07-15T13:00:00.000Z",
  );
});

// ── across-DST-transition-DAY rollover (locks that a fixed ms add is wrong) ───

test("daily-at NY: a rollover crossing the spring-forward boundary is a 23h gap (wall-clock day increment, not a fixed 86_400_000ms add)", () => {
  // now = 2025-03-08 12:30 EST (=17:30Z), the noon candidate (17:00Z) passed → rolls to the next day (03-09).
  // 03-09 is the spring-forward day: noon NY = EDT = 16:00Z.
  // A fixed +24h would have given 17:00Z (=13:00 EDT, wrong) → the real gap is 23h.
  const prevFire = new Date("2025-03-08T17:00:00Z").getTime(); // 03-08 noon EST
  const next = nextOccurrenceUtc(
    daily(12, 0),
    "America/New_York",
    new Date("2025-03-08T17:30:00Z"),
  );
  assert.strictEqual(next, "2025-03-09T16:00:00.000Z");
  // Explicit gap check: the key oracle catching a fixed ms add (24h) regression.
  assert.strictEqual(new Date(next).getTime() - prevFire, 23 * 3_600_000);
  assert.notStrictEqual(next, "2025-03-09T17:00:00.000Z"); // wrong fixed +24h
});

// ── deterministic spring-forward GAP oracle (nonexistent wall time → shifted instant) ──
// Key: pin the yielded instant itself, not a round-trip. 02:30 is a synthetic input absent from the real daemon
// schedules (the real schedules 04:30/04:50 are gap-safe), but it pins the fact that the 2-pass folds
// a nonexistent wall time into a deterministic instant.

test("spring-forward GAP NY: 02:30 (nonexistent) → deterministic 06:30Z (= 01:30 EST, folded backward)", () => {
  // 2025-03-09 02:00 EST → 03:00 EDT jump makes 02:30 absent. The yielded instant 06:30Z
  // has wall-clock 01:30 EST. Asserts the yielded instant directly, not a round-trip.
  assert.strictEqual(
    nextOccurrenceUtc(daily(2, 30), "America/New_York", new Date("2025-03-09T05:00:00Z")),
    "2025-03-09T06:30:00.000Z",
  );
});

test("spring-forward GAP Berlin: 02:30 (nonexistent) → deterministic 01:30Z (= 03:30 CEST, folded forward)", () => {
  // 2025-03-30 02:00 CET → 03:00 CEST jump makes 02:30 absent. The yielded instant 01:30Z
  // has wall-clock 03:30 CEST. Note the folding direction is opposite to NY (both deterministic).
  assert.strictEqual(
    nextOccurrenceUtc(daily(2, 30), "Europe/Berlin", new Date("2025-03-30T00:00:00Z")),
    "2025-03-30T01:30:00.000Z",
  );
});

// ── weekly-at DST: computed with the target weekday's offset (not now's) ──────

test("weekly-at NY: if the target Sunday is the spring-forward day, that day's EDT offset applies", () => {
  // rule = every Sunday (0) 12:00. now = 2025-03-05 (Wed, EST). The next Sunday 03-09 is
  // the spring-forward day → noon EDT = 16:00Z (EST 17:00Z had it been the previous Sunday 03-02).
  assert.strictEqual(
    nextOccurrenceUtc(weekly(0, 12, 0), "America/New_York", new Date("2025-03-05T12:00:00Z")),
    "2025-03-09T16:00:00.000Z",
  );
});

test("weekly-at: same weekday with the candidate wall time not yet passed fires that day", () => {
  // now = 2025-03-09 (Sun) 05:00Z (=00:00 EST same day). rule Sun (0) 12:00 → 16:00Z that day.
  assert.strictEqual(
    nextOccurrenceUtc(weekly(0, 12, 0), "America/New_York", new Date("2025-03-09T05:00:00Z")),
    "2025-03-09T16:00:00.000Z",
  );
});

// ── Seoul backward-compat GOLDEN-PIN (byte-identical to the legacy fixed-9h behaviour) ──
// Asia/Seoul = UTC+9, no DST. Must yield instants exactly identical to the old hard-coded KST (fixed +9h)
// behaviour → these two pins break immediately on regression.

test("Seoul GOLDEN-PIN daily-at 04:30 == previous day 19:30:00Z (legacy KST equivalent)", () => {
  // now = 2025-05-31 18:00Z (=06-01 03:00 KST). 04:30 KST candidate = 05-31 19:30Z, not passed.
  assert.strictEqual(
    nextOccurrenceUtc(daily(4, 30), "Asia/Seoul", new Date("2025-05-31T18:00:00Z")),
    "2025-05-31T19:30:00.000Z",
  );
});

test("Seoul GOLDEN-PIN daily-at 04:50 (wiki corrected value) == previous day 19:50:00Z", () => {
  // The value wiki corrected from 04:30→04:50 (the core of this fix). 04:50 KST = previous day 19:50Z
  // (= 04:50 − 9h). At the same now (2025-05-31 18:00Z = 06-01 03:00 KST) not passed →
  // 05-31 19:50Z. Shares the same now as the autoagent (19:30Z) pin.
  assert.strictEqual(
    nextOccurrenceUtc(daily(4, 50), "Asia/Seoul", new Date("2025-05-31T18:00:00Z")),
    "2025-05-31T19:50:00.000Z",
  );
});

// ── buildDaemonCronSchedule: env → 2-row CronRule map (injectable seam) ──────
// config.toml → ATRIUM_SCHEDULE_* (.env) → buildDaemonCronSchedule. INJECTED raw
// Verified only through source (independent of the ambient .env — unrelated to the module-load DAEMON_CRON_SCHEDULE).
// Mirrors timezone.ts's loud-fail/last-resort pattern: present-but-malformed → throw
// (including the env-var name), partial → throw, all absent → dev fallback + a single stderr warning.

const FULL_SOURCE: RawDaemonSchedule = {
  autoagent: "04:30",
  wiki: "04:50",
};

// Corrected wiki 04:50 + autoagent unchanged. daily-restart is history-only → no schedule row.
// The dev fallback ({04:30,04:50}) yields the same result too, so both paths share this map.
const EXPECTED_SCHEDULE: Record<string, CronRule> = {
  autoagent: { type: "daily-at", hour: 4, minute: 30 },
  wiki: { type: "daily-at", hour: 4, minute: 50 },
};

// Retired daily-restart key as an existing install's monitor/.env still renders it (valid or not).
const RETIRED_DAILY_RESTART_VALUES = ["05:30", "not-a-time", " "];

// Temporarily intercepts process.stderr.write to assert the dev-fallback warning in-process
// (independent of the runner's ambient .env, deterministic). Always restored in finally.
function captureStderr(fn: () => void): string {
  const original = process.stderr.write;
  let captured = "";
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return captured;
}

test("buildDaemonCronSchedule: full injection → 2-row map (autoagent 04:30, wiki 04:50)", () => {
  assert.deepStrictEqual(buildDaemonCronSchedule(FULL_SOURCE), EXPECTED_SCHEDULE);
});

test("the module-load schedule carries a row for the active daemons only — daily-restart has none", () => {
  assert.deepStrictEqual(Object.keys(DAEMON_CRON_SCHEDULE).sort(), ["autoagent", "wiki"]);
});

// Outcome of one build — the schedule, or the thrown message — with both warning channels captured.
function getBuildOutcome(source: Record<string, string>): { schedule?: Record<string, CronRule>; error?: string } {
  try {
    let schedule: Record<string, CronRule> | undefined;
    captureStderr(() => {
      schedule = buildDaemonCronSchedule(source, "development", captureAlarm().sink);
    });
    return { schedule };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

test("a retired daily-restart value never changes the build outcome, whatever the other keys", () => {
  const bases: Array<[string, Record<string, string>]> = [
    ["complete source", { ...FULL_SOURCE } as Record<string, string>],
    ["partial source", { autoagent: "04:30" }],
    ["absent source", {}],
  ];
  for (const [baseName, base] of bases) {
    for (const retired of RETIRED_DAILY_RESTART_VALUES) {
      assert.deepStrictEqual(
        getBuildOutcome({ ...base, "daily-restart": retired }),
        getBuildOutcome(base),
        `${baseName} + daily-restart '${retired}'`,
      );
    }
  }
});

test("buildDaemonCronSchedule: present-but-malformed value → throw (including the env-var name)", () => {
  assert.throws(
    () => buildDaemonCronSchedule({ autoagent: "0430", wiki: "04:50" }),
    /ATRIUM_SCHEDULE_AUTOAGENT/,
    "an autoagent value without a colon throws with that env-var name",
  );
  assert.throws(
    () => buildDaemonCronSchedule({ autoagent: "04:30", wiki: "25:00" }),
    /ATRIUM_SCHEDULE_WIKI/,
    "an out-of-range wiki value also throws with the env-var name (never mix a rendered value with a fallback)",
  );
});

test("buildDaemonCronSchedule: partial injection (only some present) → throw (including the absent env-var name)", () => {
  assert.throws(
    () => buildDaemonCronSchedule({ autoagent: "04:30" }),
    /ATRIUM_SCHEDULE_WIKI/,
    "partial loud-fail when wiki is absent (including the absent key name)",
  );
});

test("buildDaemonCronSchedule: all absent ({}) → dev fallback {04:30,04:50} + a single stderr warning", () => {
  let schedule: Record<string, CronRule> | undefined;
  const stderr = captureStderr(() => {
    schedule = buildDaemonCronSchedule({});
  });
  assert.deepStrictEqual(schedule, EXPECTED_SCHEDULE);
  assert.match(stderr, /WARNING/, "the totally-absent path is a loud warning, not silent");
  assert.match(stderr, /dev-fallback/, "the warning includes the dev-fallback identifier");
});

// ── production boot guard: NODE_ENV=production + all ATRIUM_SCHEDULE_* absent ──
// All absent in prod → misconfiguration where render-monitor-env.sh didn't run → escalate to a prominent/surfaced
// alarm instead of a lost stderr line (the config-truth fallback still renders, keeping the dashboard). dev unchanged.

// Injected alarm sink — captures the emitted message in-process (no default logger.error, deterministic).
function captureAlarm(): { sink: ConfigAlarmSink; calls: string[] } {
  const calls: string[] = [];
  return { sink: (message) => calls.push(message), calls };
}

test("buildDaemonCronSchedule: prod + all absent → prominent alarm (not stderr) + config-truth fallback", () => {
  const alarm = captureAlarm();
  let schedule: Record<string, CronRule> | undefined;
  const stderr = captureStderr(() => {
    schedule = buildDaemonCronSchedule({}, "production", alarm.sink);
  });
  assert.deepStrictEqual(schedule, EXPECTED_SCHEDULE, "prod also renders the config-truth fallback, keeping the dashboard");
  assert.strictEqual(stderr, "", "the prod path writes no lost stderr line");
  assert.strictEqual(alarm.calls.length, 1, "absence in prod is one prominent alarm, not silent");
  assert.match(alarm.calls[0] ?? "", /NODE_ENV=production/, "the alarm message includes the prod context");
  assert.match(alarm.calls[0] ?? "", /render-monitor-env\.sh/, "the alarm message includes the remediation");
});

test("buildDaemonCronSchedule: dev (NODE_ENV=development) + all absent → stderr warning as before, no alarm", () => {
  const alarm = captureAlarm();
  let schedule: Record<string, CronRule> | undefined;
  const stderr = captureStderr(() => {
    schedule = buildDaemonCronSchedule({}, "development", alarm.sink);
  });
  assert.deepStrictEqual(schedule, EXPECTED_SCHEDULE);
  assert.match(stderr, /WARNING/, "the dev path keeps the existing loud stderr warning (unchanged)");
  assert.strictEqual(alarm.calls.length, 0, "the dev path does not fire the prod alarm");
});
