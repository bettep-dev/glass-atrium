// Which surfaced daemons the user switched off with `glass-atrium daemons off <name>`, which writes
// `enabled = false` into that job's config.toml stanza and stops the daemon's scheduled job.
// Read on each request rather than rendered into monitor/.env: the switch changes while the monitor
// runs, and .env is read only at process start, so a rendered copy would keep calling a switched-off
// daemon overdue until the next restart.
// The value rule mirrors ga_daemon_is_enabled in lib/ga-launchd.sh: only `false` is off; an absent key,
// `true`, or any other value leaves the daemon on.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Monitor daemon name → the config.toml stanza that holds its switch.
const SWITCH_TABLE: Readonly<Record<string, string>> = {
  autoagent: "[daemon.autoagent-cycle]",
  wiki: "[daemon.wiki-compile]",
};

// ATRIUM_CONFIG_TOML (test/sandbox override) → GA_ROOT/config.toml → ~/.glass-atrium/config.toml, the order
// atrium-config.sh's atrium_config_file follows; ATRIUM_ROOT, the monitor's own root override, sits beside GA_ROOT.
export function resolveDaemonConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ATRIUM_CONFIG_TOML;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  const root = env.GA_ROOT || env.ATRIUM_ROOT;
  const base = typeof root === "string" && root.length > 0 ? root : join(homedir(), ".glass-atrium");
  return join(base, "config.toml");
}

// The switched-off daemon names in one config.toml text. Table-scoped like atrium_toml_get: the first
// `enabled =` line inside the stanza wins, a trailing comment and surrounding double quotes are dropped.
export function parseSwitchedOffDaemons(toml: string): Set<string> {
  const wanted = new Map(Object.entries(SWITCH_TABLE).map(([name, table]) => [table, name]));
  const seen = new Set<string>();
  const off = new Set<string>();
  let current: string | null = null;
  for (const line of toml.split("\n")) {
    if (/^\s*\[/.test(line)) {
      current = line.replace(/\s/g, "");
      continue;
    }
    const name = current === null ? undefined : wanted.get(current);
    if (name === undefined || seen.has(name) || !/^\s*enabled\s*=/.test(line)) {
      continue;
    }
    seen.add(name);
    const value = line
      .replace(/^[^=]*=\s*/, "")
      .replace(/\s*(#.*)?$/, "")
      .replace(/^"|"$/g, "");
    if (value === "false") {
      off.add(name);
    }
  }
  return off;
}

// An unreadable or absent config.toml reads as every daemon on — the pre-switch behaviour, so a missing
// file can never hide an overdue daemon behind an Off label.
export async function readSwitchedOffDaemons(
  path: string = resolveDaemonConfigPath(),
): Promise<Set<string>> {
  try {
    return parseSwitchedOffDaemons(await readFile(path, "utf8"));
  } catch {
    return new Set();
  }
}
