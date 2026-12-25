// Shared number and date forms in public/src/ui.jsx — one way to write a percentage, a decimal, a day and a day + time.
import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { buildUiSandbox } from "./client-sandbox.js";

interface UiSurface {
  formatPct: (value: number | null, fixedDigits?: number) => string;
  formatDecimal: (value: number | null, fixedDigits?: number) => string;
  formatKstDay: (iso: string | null) => string;
  formatKstDateTime: (iso: string | null) => string;
  formatUsdCompact: (value: number) => string;
  getMoneyColumnFormat: (values: number[]) => (value: number) => string;
  formatSpendSoFar: (amount: number) => string;
  formatSpendMultiple: (ratio: number, basis: number) => string;
  setDisplayTimezone: (tz: string) => void;
  getDisplayTimezone: () => string;
  tzShortLabel: () => string;
  formatKstFull: (iso: string | null) => string;
  getDayBefore: (day: string) => string;
  formatDayRange: (period: { period_start: string; period_end: string }) => string;
}

const UI = await buildUiSandbox<UiSurface>();

describe("percentage form", () => {
  const rows = [
    { name: "a whole value drops its .0", value: 100, text: "100%" },
    { name: "a fraction keeps one decimal", value: 3.14, text: "3.1%" },
    { name: "a value rounding to a whole drops its .0", value: 11.96, text: "12%" },
    { name: "an exact zero reads 0%", value: 0, text: "0%" },
    { name: "a non-zero value rounding to 0.0 never reads as zero", value: 0.04, text: "<0.1%" },
    { name: "a value under 100 rounding to 100.0 never reads as whole", value: 99.97, text: ">99.9%" },
  ];
  for (const row of rows) {
    test(`a stat percentage carries at most one decimal: ${row.name}`, () => {
      assert.equal(UI.formatPct(row.value), row.text);
    });
  }

  test("a table column fixes its decimals, so every cell of the column has the same precision", () => {
    assert.deepEqual([100, 98.4, 0].map((value) => UI.formatPct(value, 1)), ["100.0%", "98.4%", "0.0%"]);
  });
});

describe("decimal form", () => {
  const rows = [
    { name: "a whole average drops its .0", value: 4.0, text: "4" },
    { name: "a fractional average keeps one decimal", value: 12.46, text: "12.5" },
    { name: "a large average takes thousands separators", value: 1234.56, text: "1,234.6" },
  ];
  for (const row of rows) {
    test(`an average carries at most one decimal: ${row.name}`, () => {
      assert.equal(UI.formatDecimal(row.value), row.text);
    });
  }

  test("a table column fixes its decimals", () => {
    assert.deepEqual([4, 12.46].map((value) => UI.formatDecimal(value, 1)), ["4.0", "12.5"]);
  });
});

describe("money form", () => {
  const rows = [
    { name: "under $100 keeps cents", value: 35.06, text: "$35.06" },
    { name: "$100 and over drops cents", value: 1103.69, text: "$1,104" },
  ];
  for (const row of rows) {
    test(`a compact amount: ${row.name}`, () => {
      assert.equal(UI.formatUsdCompact(row.value), row.text);
    });
  }
});

// spec 44084 §2.1: the amounts of one set (a column, a range, a strip) share one precision
describe("money set form", () => {
  const rows = [
    { name: "one amount under $100 keeps cents on every amount", values: [69.76, 402, 2307], texts: ["$69.76", "$402.00", "$2,307.00"] },
    { name: "an amount just under $100 still keeps cents", values: [99.99, 2307], texts: ["$99.99", "$2,307.00"] },
    { name: "every amount at $100 or over drops cents on every amount", values: [100, 1103.69], texts: ["$100", "$1,104"] },
  ];
  for (const row of rows) {
    test(`a set reads in one precision: ${row.name}`, () => {
      const format = UI.getMoneyColumnFormat(row.values);
      assert.deepEqual(row.values.map(format), row.texts);
    });
  }
});

// its own sandbox: the zone a page shows before any health read seeds one is only readable on a fresh module
describe("the display zone before and after it is seeded", () => {
  const iso = "2026-11-14T15:20:05Z";

  test("an unseeded page reads every time in UTC, labelled UTC", async () => {
    const fresh = await buildUiSandbox<UiSurface>();
    assert.deepEqual(
      [fresh.getDisplayTimezone(), fresh.tzShortLabel(), fresh.formatKstDateTime(iso), fresh.formatKstFull(iso)],
      ["UTC", "UTC", "11-14 15:20", "2026-11-14 15:20:05 UTC"],
    );
  });

  test("a page whose shell brought the server's zone reads in it from the start", async () => {
    const fresh = await buildUiSandbox<UiSurface>("ga_owner_1=x; ga_zone=Asia%2FSeoul; theme=dark");
    assert.deepEqual(
      [fresh.getDisplayTimezone(), fresh.tzShortLabel(), fresh.formatKstFull(iso)],
      ["Asia/Seoul", "KST", "2026-11-15 00:20:05 KST"],
    );
  });

  test("a shell zone that is unknown, mangled or under another name leaves the page on UTC", async () => {
    for (const cookie of ["ga_zone=Not%2FA_Zone", "ga_zone=%E0%A4%A", "ga_zone=", "xga_zone=Asia%2FSeoul", ""]) {
      const fresh = await buildUiSandbox<UiSurface>(cookie);
      assert.equal(fresh.getDisplayTimezone(), "UTC", JSON.stringify(cookie));
    }
  });

  test("a missing or unknown zone keeps the zone in use; Asia/Seoul still reads KST", async () => {
    const fresh = await buildUiSandbox<UiSurface>();
    fresh.setDisplayTimezone("");
    fresh.setDisplayTimezone("Not/A_Zone");
    assert.equal(fresh.getDisplayTimezone(), "UTC");
    fresh.setDisplayTimezone("Asia/Seoul");
    assert.deepEqual([fresh.tzShortLabel(), fresh.formatKstFull(iso)], ["KST", "2026-11-15 00:20:05 KST"]);
    fresh.setDisplayTimezone("Not/A_Zone");
    assert.equal(fresh.getDisplayTimezone(), "Asia/Seoul");
  });
});

// New York reads EST (UTC-5) in winter and EDT (UTC-4) in summer; its clocks go back on 2026-11-01 at 06:00Z
describe("a full timestamp names the zone in force at that time, whatever today's is", () => {
  const rows = [
    { name: "a winter time", iso: "2026-01-15T17:00:00Z", text: "2026-01-15 12:00:00 EST" },
    { name: "a summer time", iso: "2026-07-15T16:00:00Z", text: "2026-07-15 12:00:00 EDT" },
    { name: "the last second before the clocks go back", iso: "2026-11-01T05:59:59Z", text: "2026-11-01 01:59:59 EDT" },
    { name: "the first second after the clocks go back", iso: "2026-11-01T06:00:00Z", text: "2026-11-01 01:00:00 EST" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const fresh = await buildUiSandbox<UiSurface>("ga_zone=America%2FNew_York");
      assert.equal(fresh.formatKstFull(row.iso), row.text);
    });
  }
});

describe("day and day + time forms in the display zone", () => {
  // 2026-11-14T15:20Z is 11-15 00:20 in Asia/Seoul — the day turns over in the zone, not in UTC
  const iso = "2026-11-14T15:20:00Z";

  test("a timestamp's day is MM-DD in the display zone", () => {
    UI.setDisplayTimezone("Asia/Seoul");
    assert.equal(UI.formatKstDay(iso), "11-15");
  });

  test("a server day key is already a display-zone day and keeps its own month and day", () => {
    UI.setDisplayTimezone("America/Los_Angeles");
    assert.equal(UI.formatKstDay("2026-11-14"), "11-14");
    UI.setDisplayTimezone("Asia/Seoul");
  });

  test("day + time is MM-DD HH:mm, 24-hour, with the day form's separator", () => {
    UI.setDisplayTimezone("Asia/Seoul");
    assert.equal(UI.formatKstDateTime(iso), "11-15 00:20");
    assert.equal(UI.formatKstDateTime(iso).slice(0, 5), UI.formatKstDay(iso));
  });
});

describe("the calendar's day before a day", () => {
  const rows = [
    { name: "inside a month", day: "2026-09-23", before: "2026-09-22" },
    { name: "the first of a month", day: "2027-03-01", before: "2027-02-28" },
    { name: "the first of March in a leap year", day: "2028-03-01", before: "2028-02-29" },
    { name: "the first of a year", day: "2027-01-01", before: "2026-12-31" },
  ];
  for (const row of rows) {
    test(`it is the day before, and the last day of a period that ends there: ${row.name}`, () => {
      assert.equal(UI.getDayBefore(row.day), row.before);
      assert.equal(UI.formatDayRange({ period_start: row.before, period_end: row.day }), `${row.before.slice(5)} – ${row.before.slice(5)}`);
    });
  }
});

// the spend alarm's two shared clauses (spec 44084 §3.4) — the amount in the compact dollar form, the multiple at one decimal
describe("spend alarm clauses", () => {
  const rows = [
    { name: "a figure of $100 or more drops its cents", amount: 1_790, ratio: 1.297, basis: 1_380, soFar: "$1,790 so far today", multiple: "1.3× the 7-day average ($1,380/day)" },
    { name: "a figure under $100 keeps two decimals", amount: 3, ratio: 1.5, basis: 2, soFar: "$3.00 so far today", multiple: "1.5× the 7-day average ($2.00/day)" },
    { name: "a whole multiple keeps its one decimal", amount: 30, ratio: 3, basis: 10, soFar: "$30.00 so far today", multiple: "3.0× the 7-day average ($10.00/day)" },
  ];
  for (const row of rows) {
    test(`the alarm states the amount so far and its multiple of the 7-day average: ${row.name}`, () => {
      assert.equal(UI.formatSpendSoFar(row.amount), row.soFar);
      assert.equal(UI.formatSpendMultiple(row.ratio, row.basis), row.multiple);
    });
  }
});
