// Where the install the monitor serves lives, and the updater script under it. One owner, so
// every route that reads the install or runs its updater looks in the same place.

import { homedir } from "node:os";
import path from "node:path";

// The install root: ~/.glass-atrium, or ATRIUM_ROOT when the server was started with one
// (process env, never request-derived).
export function resolveAtriumRoot(): string {
  const override = process.env.ATRIUM_ROOT;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return path.join(homedir(), ".glass-atrium");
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
