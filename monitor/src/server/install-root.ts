// The install that the Update and Restore routes and the update-status check act on: its root,
// its scripts/update.sh, and the environment that script runs with.

import { homedir } from "node:os";
import path from "node:path";

// ATRIUM_ROOT (the monitor's own override) → GA_ROOT (the name every install script reads) →
// ~/.glass-atrium. Process env of the server, never request-derived.
export function resolveAtriumRoot(): string {
  return process.env.ATRIUM_ROOT || process.env.GA_ROOT || path.join(homedir(), ".glass-atrium");
}

// scripts/update.sh of that install — the entry of both the Update route (--render-oneshot)
// and the Restore route (--restore-agents), so the two always run the same script. A fixed
// path, never request-derived → not a shell-injection / SSRF surface. ATRIUM_UPDATE_SCRIPT
// is a server-startup test seam (process env, never request-derived).
export function resolveUpdateScript(): string {
  const override = process.env.ATRIUM_UPDATE_SCRIPT;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return path.join(resolveAtriumRoot(), "scripts", "update.sh");
}

// update.sh picks the install it acts on from GA_ROOT and never reads ATRIUM_ROOT → every
// call hands it the resolved root.
export function buildUpdateScriptEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GA_ROOT: resolveAtriumRoot() };
}
