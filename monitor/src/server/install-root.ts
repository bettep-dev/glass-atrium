// The install that the Update route, the update-status check and the release effort levels act on: its root,
// its scripts/update.sh, the environment that script runs with, and the folder its updater keeps state in.

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { readExecFileFailure } from "./exec-failure.js";

const execFileAsync = promisify(execFile);

// apply-spine.sh is a sourced library with no entry of its own → a fixed command line, the library's path its only argument
const STATE_DIR_CALL = { BASH: "/bin/bash", COMMAND: 'source "$1" && spine_baseline_dir', TIMEOUT_MS: 5_000 } as const;

// ATRIUM_ROOT (the monitor's own override) → GA_ROOT (the name every install script reads) →
// ~/.glass-atrium. Process env of the server, never request-derived.
export function resolveAtriumRoot(): string {
  return process.env.ATRIUM_ROOT || process.env.GA_ROOT || path.join(homedir(), ".glass-atrium");
}

// scripts/update.sh of that install — the entry of the Update route (--render-oneshot). A fixed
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

/**
 * The updater's state folder, asked of the updater's own library → its default and its override are resolved there only.
 * @returns null when the library is missing or fails, the reason on stderr
 */
export async function getUpdateStateDir(): Promise<string | null> {
  const library = path.join(resolveAtriumRoot(), "scripts", "lib", "apply-spine.sh");
  try {
    const { stdout } = await execFileAsync(STATE_DIR_CALL.BASH, ["-c", STATE_DIR_CALL.COMMAND, "update-state-dir", library], {
      env: buildUpdateScriptEnv(),
      timeout: STATE_DIR_CALL.TIMEOUT_MS,
    });
    return stdout.trimEnd();
  } catch (error) {
    process.stderr.write(`[install-root] updater state folder unknown (${library}): ${readExecFileFailure(error).stderr.trimEnd()}\n`);
    return null;
  }
}
