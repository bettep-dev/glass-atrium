// Day-bucket timezone SoT — config.toml [meta].timezone, rendered to ATRIUM_TIMEZONE in monitor/.env
// (render-monitor-env.sh). Routes bind it into SQL (AT TIME ZONE $n) and echo it in response timezone fields.
//
// Resolution priority: explicit (non-'auto') IANA > host detection > UTC. In PRODUCTION the concrete
// host name is resolved at BUILD time by render-monitor-env.sh (via the TZ-immune /etc/localtime symlink),
// so this module normally receives an already-concrete name. The runtime host-detection branch below is
// DEV-ONLY: the launchd job pins TZ=UTC, so runtime `Intl` returns 'UTC' in prod (the TZ shadow) and MUST NOT be trusted as the real host.
// Production boot guard (resolveDayBucketTimezone): under NODE_ENV=production an absent ATRIUM_TIMEZONE
// refuses the DEV-ONLY fallback outright — it raises a prominent, monitor-surfaced alarm and pins the last-resort.
// The last resort is UTC: a machine whose zone cannot be read shows UTC days and times, never another region's.

import { Prisma } from "../generated/prisma/client.js";
import { type ConfigAlarmSink, isProductionEnv, makeConfigAlarm } from "./config-alarm.js";

// Re-exported so timezone.unit.test.ts's `import { type ConfigAlarmSink } from "./timezone.js"` seam stays intact.
export type { ConfigAlarmSink };

const LAST_RESORT_TIMEZONE = "UTC";
const AUTO_SENTINEL = "auto";

const defaultConfigAlarm = makeConfigAlarm("ATRIUM_TIMEZONE");

// Injectable host-tz source seam — defaults to the runtime `Intl` resolver.
// A unit test passes a fake resolver so the auto/host branch runs independent of the runner's ambient tz ('UTC' under the launchd TZ shadow → otherwise flaky).
export type HostTimezoneResolver = () => string | undefined;

const defaultHostResolver: HostTimezoneResolver = () => {
  // DEV-ONLY runtime detection (see module header — shadowed to 'UTC' in prod).
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

// Validate against the runtime IANA database via the Intl constructor (throws on unknown); alias-tolerant.
function isValidIana(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// supportedValuesOf gate (canonical IANA set) + Intl-constructor fallback.
// A historical alias outside the canonical set still validates, and an older runtime without supportedValuesOf still works.
function isKnownTimezone(tz: string): boolean {
  try {
    if (Intl.supportedValuesOf("timeZone").includes(tz)) {
      return true;
    }
  } catch {
    // supportedValuesOf unavailable on this runtime — fall through to the ctor check.
  }
  return isValidIana(tz);
}

// auto/host path: resolved-host tz, null-guarded + IANA-validated → UTC last-resort.
// Never throws — an unresolvable host degrades to last-resort, not a boot abort (only an EXPLICIT invalid config is a loud boot failure).
function detectHostTimezone(resolver: HostTimezoneResolver): string {
  const detected = resolver();
  // Null-guard: older macOS Node returned undefined here (fixed ≥18.19/20/22/24).
  if (detected === undefined || detected === "") {
    return LAST_RESORT_TIMEZONE;
  }
  return isKnownTimezone(detected) ? detected : LAST_RESORT_TIMEZONE;
}

// When an EXPLICIT (non-'auto') tz diverges from the detected host, emit a one-line stderr boot warning (boot proceeds with the explicit value).
// Skipped when host detection is untrustworthy — resolver yields nothing or 'UTC' (the launchd TZ-shadow sentinel; a real UTC-host divergence is caught by the build-time render warning instead).
// Keeps the DEV signal meaningful without flooding every prod boot under the TZ shadow.
function warnOnHostDivergence(explicitTz: string, resolver: HostTimezoneResolver): void {
  const host = resolver();
  if (host === undefined || host === "" || host === "UTC") {
    return;
  }
  if (host !== explicitTz) {
    process.stderr.write(
      `[timezone] WARNING: explicit ATRIUM_TIMEZONE '${explicitTz}' differs from ` +
        `detected host '${host}' — daemon schedule display may diverge from actual ` +
        `launchd fire (set [meta].timezone='auto' to follow the host).\n`,
    );
  }
}

// auto/empty/undefined → host detection (never throws); explicit IANA → validate + boot-throw on invalid, warn on host divergence.
export function resolveDayBucketTimezone(
  raw: string | undefined,
  hostResolver: HostTimezoneResolver = defaultHostResolver,
  nodeEnv: string | undefined = process.env.NODE_ENV,
  alarm: ConfigAlarmSink = defaultConfigAlarm,
): string {
  if (raw === undefined || raw === "" || raw === AUTO_SENTINEL) {
    // Production boot guard: TZ=UTC shadows the launchd job, so the DEV-ONLY Intl host-detection
    // resolves to 'UTC' — never the real host. An absent ATRIUM_TIMEZONE in production means
    // render-monitor-env.sh never ran; degrading via the untrusted Intl fallback would silently pick
    // a wrong bucket. Raise a prominent, monitor-surfaced alarm and pin the declared last-resort
    // without consulting the shadow (both read UTC; the alarm is what tells the operator the zone was
    // never rendered). Development keeps the host-detection fallback unchanged.
    if (isProductionEnv(nodeEnv)) {
      alarm(
        `ATRIUM_TIMEZONE absent under NODE_ENV=production — the DEV-ONLY Intl host-detection is ` +
          `TZ=UTC-shadowed and untrusted; pinning last-resort '${LAST_RESORT_TIMEZONE}'. Run ` +
          `render-monitor-env.sh then restart the monitor to render [meta].timezone from config.toml.`,
      );
      return LAST_RESORT_TIMEZONE;
    }
    return detectHostTimezone(hostResolver);
  }
  // An invalid EXPLICIT value must fail at boot, never at first query (PG would
  // reject it per-request). Module-load throw aborts ESM evaluation before listen().
  if (!isValidIana(raw)) {
    throw new Error(
      `invalid ATRIUM_TIMEZONE '${raw}' — must be an IANA timezone name ` +
        `(e.g. America/New_York) or '${AUTO_SENTINEL}'`,
    );
  }
  warnOnHostDivergence(raw, hostResolver);
  return raw;
}

// Module-load resolution — the single SoT. Invalid explicit value → loud boot failure in the launchd log, not a silent wrong bucket.
export const DAY_BUCKET_TIMEZONE: string = resolveDayBucketTimezone(process.env.ATRIUM_TIMEZONE);

/** Day-bucket timezone's "today" as an ISO calendar day (YYYY-MM-DD, en-CA format) — the day the KPI path buckets on via SQL NOW() AT TIME ZONE. */
export function computeBucketTzToday(now: Date, timeZone: string = DAY_BUCKET_TIMEZONE): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Canonical "last N days" window of every cost read: [today - (days-1) .. today] inclusive,
 * `today` = the bucket-tz calendar day (computeBucketTzToday), never session-tz CURRENT_DATE
 * → every "last N days" card covers the same bucket-tz day-set as the KPI band.
 * Safe Prisma.raw: `days` allowlist-validated ({7, 30, 90}); `days - 1` is a derived integer.
 */
export function buildDayWindow(
  todayIso: string,
  days: number,
): { firstDay: Prisma.Sql; lastDay: Prisma.Sql } {
  return {
    firstDay: Prisma.sql`${todayIso}::date - ${Prisma.raw(`INTERVAL '${days - 1} days'`)}`,
    lastDay: Prisma.sql`${todayIso}::date`,
  };
}

export type DayWindow = ReturnType<typeof buildDayWindow>;

/** Timestamptz column inside the bucket-tz day window, cut on instants so the column's index range-scans. */
export function buildWindowFilter(column: Prisma.Sql, dayWindow: DayWindow): Prisma.Sql {
  return Prisma.sql`${column} >= ((${dayWindow.firstDay})::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)
    AND ${column} < ((${dayWindow.lastDay} + 1)::timestamp AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text)`;
}

/** ISO calendar day (YYYY-MM-DD) moved by `offset` days — calendar arithmetic, no timezone involved. */
export function shiftIsoDay(isoDay: string, offset: number): string {
  const day = new Date(`${isoDay}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}
