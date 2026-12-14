// Unit tests for src/server/timezone.ts (config.toml [meta].timezone →
// ATRIUM_TIMEZONE resolution — T20 config externalization, T11 host-resolution).
// Runner: npx tsx --test test/timezone.unit.test.ts
// No DB needed — pure function checks.
//
// resolveDayBucketTimezone's auto/host branches are verified only through the INJECTED host-detection seam
// (the HostTimezoneResolver 2nd argument) — depending on the runner's ambient tz ('UTC' under the launchd
// TZ=UTC shadow) would be flaky, so it is never used.

import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveDayBucketTimezone,
  type ConfigAlarmSink,
  type HostTimezoneResolver,
} from "../src/server/timezone.js";

// Deterministic fake host resolvers (independent of ambient tz).
const hostUndefined: HostTimezoneResolver = () => undefined;
const hostEmpty: HostTimezoneResolver = () => "";
const hostUtc: HostTimezoneResolver = () => "UTC";
const hostValid: HostTimezoneResolver = () => "Europe/Paris";
const hostInvalid: HostTimezoneResolver = () => "Not/A_Zone";

// ── auto branch: explicit 'auto' → host detection ─────────────────────────

test("auto + host detection succeeds (valid IANA) → adopts the detected host tz", () => {
  assert.strictEqual(resolveDayBucketTimezone("auto", hostValid), "Europe/Paris");
});

test("auto + host unresolved (undefined) → last-resort UTC (not a throw)", () => {
  assert.strictEqual(resolveDayBucketTimezone("auto", hostUndefined), "UTC");
});

test("auto + host empty string → last-resort UTC", () => {
  assert.strictEqual(resolveDayBucketTimezone("auto", hostEmpty), "UTC");
});

test("auto + host invalid name → last-resort UTC (the auto path doesn't abort boot)", () => {
  assert.strictEqual(resolveDayBucketTimezone("auto", hostInvalid), "UTC");
});

test("auto + host in Asia/Seoul → that host zone, as detected", () => {
  assert.strictEqual(resolveDayBucketTimezone("auto", () => "Asia/Seoul"), "Asia/Seoul");
});

// ── empty/undefined branch: treated the same as auto ──

test("env undefined → host detection path same as auto (adopts host when valid)", () => {
  assert.strictEqual(resolveDayBucketTimezone(undefined, hostValid), "Europe/Paris");
});

test("empty string → host detection path same as auto, UTC when host unresolved", () => {
  assert.strictEqual(resolveDayBucketTimezone("", hostUndefined), "UTC");
});

// ── explicit branch: non-'auto' concrete IANA ────────────────────────────

test("an explicit valid IANA passes through as is (the value itself is honored regardless of divergence from host)", () => {
  // Injecting host 'UTC' → suppresses the divergence warning (in code, warn is skipped when host==='UTC').
  assert.strictEqual(resolveDayBucketTimezone("America/New_York", hostUtc), "America/New_York");
  assert.strictEqual(resolveDayBucketTimezone("Europe/Berlin", hostUtc), "Europe/Berlin");
  assert.strictEqual(resolveDayBucketTimezone("UTC", hostUtc), "UTC");
  assert.strictEqual(resolveDayBucketTimezone("Asia/Seoul", hostUtc), "Asia/Seoul");
});

test("explicit invalid name → loud fail at boot (throw, including the env-var name)", () => {
  assert.throws(
    () => resolveDayBucketTimezone("Not/A_Zone", hostUtc),
    /invalid ATRIUM_TIMEZONE 'Not\/A_Zone'/,
    "invalid IANA name throws with the env-var name in the message",
  );
});

// ── production boot guard: NODE_ENV=production + ATRIUM_TIMEZONE absent ──────
// launchd shadows TZ=UTC, so the DEV-ONLY Intl detection returns 'UTC' (not the real host).
// Absent in prod → misconfiguration where render-monitor-env.sh didn't run → no silent degrade:
// fire a prominent/surfaced alarm + pin the last resort (the host resolver is never consulted). dev unchanged.

// Injected alarm sink — captures the emitted message in-process (no default logger.error, deterministic).
function captureAlarm(): { sink: ConfigAlarmSink; calls: string[] } {
  const calls: string[] = [];
  return { sink: (message) => calls.push(message), calls };
}

// Host resolver counting calls — the prod guard must not run the Intl fallback at all.
function countingResolver(value: string | undefined): { resolver: HostTimezoneResolver; count: () => number } {
  let n = 0;
  return {
    resolver: () => {
      n += 1;
      return value;
    },
    count: () => n,
  };
}

test("prod + ATRIUM_TIMEZONE absent (undefined) → alarm fired + last resort pinned, Intl fallback not run", () => {
  const alarm = captureAlarm();
  const host = countingResolver("Europe/Paris"); // a concrete host answer, which prod must not adopt
  const resolved = resolveDayBucketTimezone(undefined, host.resolver, "production", alarm.sink);
  assert.strictEqual(resolved, "UTC", "absent in prod → last-resort UTC, not whatever the runtime resolver says");
  assert.strictEqual(alarm.calls.length, 1, "absence in prod is one prominent alarm, not silent");
  assert.match(alarm.calls[0] ?? "", /NODE_ENV=production/, "the alarm message includes the prod context");
  assert.match(alarm.calls[0] ?? "", /render-monitor-env\.sh/, "the alarm message includes the remediation");
  assert.strictEqual(host.count(), 0, "the prod guard never calls the DEV-ONLY Intl fallback");
});

test("prod + explicit 'auto' (equivalent to absent) → same alarm + last resort pinned", () => {
  const alarm = captureAlarm();
  const resolved = resolveDayBucketTimezone("auto", hostValid, "production", alarm.sink);
  assert.strictEqual(resolved, "UTC");
  assert.strictEqual(alarm.calls.length, 1);
  assert.match(alarm.calls[0] ?? "", /last-resort 'UTC'/, "the alarm names the zone it pinned");
});

test("dev (NODE_ENV=development) + absent → Intl fallback runs as before (unchanged), no alarm", () => {
  const alarm = captureAlarm();
  const resolved = resolveDayBucketTimezone(undefined, hostValid, "development", alarm.sink);
  assert.strictEqual(resolved, "Europe/Paris", "dev adopts the host-detection fallback as is");
  assert.strictEqual(alarm.calls.length, 0, "the dev path does not fire the prod alarm");
});

test("prod + explicit valid IANA present → guard not triggered (explicit value honored, no alarm)", () => {
  const alarm = captureAlarm();
  const resolved = resolveDayBucketTimezone("America/New_York", hostUtc, "production", alarm.sink);
  assert.strictEqual(resolved, "America/New_York", "with an explicit value the prod guard doesn't intervene");
  assert.strictEqual(alarm.calls.length, 0);
});
