// A daemon the user switched off (`glass-atrium daemons off <name>` writes `enabled = false` into its
// config.toml stanza) is not expected to run, so no surface may call its silence overdue. Covers the
// config read (same value rule as the shell's ga_daemon_is_enabled), the shared verdict resolver, the
// health cards and the dashboard board built on it, and the tone table that labels the verdict.
// Runner: npx tsx --test test/daemon-switch-off.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseSwitchedOffDaemons,
  readSwitchedOffDaemons,
  resolveDaemonConfigPath,
} from "../src/server/daemon-switches.js";
import { resolveDaemonStatuses, type DaemonAggRow } from "../src/server/architecture/live-overlay.js";
import { buildDaemonStatusCards, type DaemonRow } from "../src/server/routes/health-detail.js";
import { buildDaemonStatusItems } from "../src/server/routes/dashboard.js";
import { STALE_MULTIPLIER } from "../src/server/schedule-next-fire.js";
import { buildUiSandbox } from "./client-sandbox.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const DAEMON_SWITCH_DIR_PREFIX = "daemon-switch-";

const NOW = new Date("2026-07-12T12:00:00Z");
const CADENCE_MIN = 1440;
// Well past the overdue point, so only the switch can keep the verdict off 'stale'.
const LONG_SILENCE_MIN = Math.ceil(CADENCE_MIN * STALE_MULTIPLIER) * 4;

function minutesAgo(min: number): Date {
  return new Date(NOW.getTime() - min * 60_000);
}

const STOCK_CONFIG = `
[daemon.autoagent-cycle]
time = "04:30"

[daemon.wiki-compile]
time = "04:50"
`;

test("only enabled = false switches a daemon off; absent, true and unexpected values leave it on", () => {
  assert.deepStrictEqual([...parseSwitchedOffDaemons(STOCK_CONFIG)], []);
  const cases: Array<[string, boolean]> = [
    ["enabled = false", true],
    ['enabled = "false"', true],
    ["enabled=false   # paused to save tokens", true],
    ["  enabled = false", true],
    ["enabled = true", false],
    ["enabled = flase", false],
    ["enabled = 0", false],
    ["enabled =", false],
  ];
  for (const [line, off] of cases) {
    const toml = `[daemon.wiki-compile]\ntime = "04:50"\n${line}\n`;
    assert.strictEqual(parseSwitchedOffDaemons(toml).has("wiki"), off, `'${line}'`);
  }
});

test("the switch is read from the daemon's own stanza, and the first enabled line in it wins", () => {
  const toml = `
[remote_access]
enabled = false

[ daemon.autoagent-cycle ]
enabled = false
enabled = true

[daemon.wiki-compile]
enabled = true

[daemon.other]
enabled = false
`;
  assert.deepStrictEqual([...parseSwitchedOffDaemons(toml)].sort(), ["autoagent"]);
});

test("the config file is found the way the shell finds it, and a missing file reads as all on", async () => {
  assert.strictEqual(resolveDaemonConfigPath({ ATRIUM_CONFIG_TOML: "/x/c.toml", GA_ROOT: "/g" }), "/x/c.toml");
  assert.strictEqual(resolveDaemonConfigPath({ GA_ROOT: "/g" }), "/g/config.toml");
  const dir = mkdtempSync(join(tmpdir(), DAEMON_SWITCH_DIR_PREFIX));
  try {
    const path = join(dir, "config.toml");
    writeFileSync(path, STOCK_CONFIG.replace('time = "04:30"', 'time = "04:30"\nenabled = false'));
    assert.deepStrictEqual([...(await readSwitchedOffDaemons(path))], ["autoagent"]);
    assert.deepStrictEqual([...(await readSwitchedOffDaemons(join(dir, "absent.toml")))], []);
  } finally {
    deleteTempDirectory(dir, DAEMON_SWITCH_DIR_PREFIX);
  }
});

test("a switched-off daemon silent past the overdue point reads 'disabled', never 'stale'", () => {
  const rows: DaemonAggRow[] = [
    { daemon_name: "autoagent", last_run_at: minutesAgo(LONG_SILENCE_MIN), last_status: "ok" },
    { daemon_name: "wiki", last_run_at: minutesAgo(LONG_SILENCE_MIN), last_status: "ok" },
  ];
  const daemons = resolveDaemonStatuses(rows, NOW.getTime(), minutesAgo(LONG_SILENCE_MIN * 2), new Set(["wiki"]));
  const wiki = daemons.find((d) => d.daemon_name === "wiki");
  const autoagent = daemons.find((d) => d.daemon_name === "autoagent");
  assert.ok(wiki && autoagent);
  assert.strictEqual(wiki.effective_status, "disabled");
  assert.strictEqual(wiki.switched_off, true);
  // the facts stay reported — only the verdict changes
  assert.strictEqual(wiki.staleness_minutes, LONG_SILENCE_MIN);
  assert.strictEqual(wiki.last_run_at, minutesAgo(LONG_SILENCE_MIN).toISOString());
  // the daemon left on is still overdue
  assert.strictEqual(autoagent.effective_status, "stale");
  assert.strictEqual(autoagent.switched_off, false);
});

test("a switched-off daemon that never ran reads 'disabled', even on a system old enough to call it dead", () => {
  const daemons = resolveDaemonStatuses([], NOW.getTime(), minutesAgo(CADENCE_MIN * 10), new Set(["autoagent"]));
  assert.strictEqual(daemons.find((d) => d.daemon_name === "autoagent")?.effective_status, "disabled");
  assert.strictEqual(daemons.find((d) => d.daemon_name === "wiki")?.effective_status, "stale");
});

test("the health card of a switched-off daemon has no next fire and never asks for a credential repair", () => {
  const rows: DaemonRow[] = [
    // a failing last run inside the cadence would otherwise trip needs_auth with the secrets file absent
    { daemon_name: "autoagent", last_run_at: minutesAgo(60), last_status: "error", cost_guard_state: null },
  ];
  const off = buildDaemonStatusCards(rows, NOW, null, true, new Set(["autoagent"]));
  const card = off.find((c) => c.daemon_name === "autoagent");
  assert.ok(card);
  assert.strictEqual(card.effective_status, "disabled");
  assert.strictEqual(card.switched_off, true);
  assert.strictEqual(card.expected_next_at, null);
  assert.strictEqual(card.needs_auth, false);
  assert.strictEqual(card.last_status, "error", "the last reported status is still shown");

  const on = buildDaemonStatusCards(rows, NOW, null, true).find((c) => c.daemon_name === "autoagent");
  assert.ok(on);
  assert.strictEqual(on.switched_off, false);
  assert.strictEqual(on.needs_auth, true);
  assert.notStrictEqual(on.expected_next_at, null);
});

test("the dashboard board keeps a switched-off daemon's last status and drops its next fire", () => {
  const rows: DaemonAggRow[] = [
    { daemon_name: "wiki", last_run_at: minutesAgo(LONG_SILENCE_MIN), last_status: "ok" },
  ];
  const items = buildDaemonStatusItems(rows, NOW, null, new Set(["wiki"]));
  const wiki = items.find((i) => i.daemon_name === "wiki");
  assert.ok(wiki);
  assert.strictEqual(wiki.switched_off, true);
  assert.strictEqual(wiki.last_status, "ok", "never the synthesized 'stale'");
  assert.strictEqual(wiki.expected_next_at, null);
  const autoagent = items.find((i) => i.daemon_name === "autoagent");
  assert.strictEqual(autoagent?.switched_off, false);
});

test("the tone table labels the disabled verdict as a quiet Off, not a critical Overdue", async () => {
  const UI = await buildUiSandbox<{
    daemonStatusTone: (status: string) => string;
    daemonStatusLabel: (status: string) => string;
  }>();
  assert.strictEqual(UI.daemonStatusLabel("disabled"), "Off");
  assert.strictEqual(UI.daemonStatusTone("disabled"), "neutral");
  assert.notStrictEqual(UI.daemonStatusLabel("disabled"), UI.daemonStatusLabel("stale"));
});
