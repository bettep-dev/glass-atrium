// scripts/update.sh --restore-agents seam for the Restore route: resolves the
// script, runs it, and reads its exit code and stderr. Nothing here decides an
// HTTP status (routes/improvement.ts maps the exit codes to replies).

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readExecFileFailure } from "../exec-failure.js";
import { buildUpdateScriptEnv, resolveUpdateScript } from "../install-root.js";

const execFileAsync = promisify(execFile);

// scripts/update.sh is the git-free recovery entry (install-root.ts → resolveUpdateScript).
// --restore-agents <cycle-id> rolls every file the cycle holds a before-image for back to it
// and acquires the shared .apply-lock itself, so the Restore route (routes/improvement.ts) takes no lock
// of its own.

// scripts/update.sh --restore-agents <cycle-id> exit-code contract:
//   0  = restored (agent .md files rolled back from the before-image)
//   10 = restore failed — no agents-bak snapshot (pruned past the 14-day window, or the
//        proposal never landed, or a per-file write failure); update.sh loud-fails the reason.
//   2 / other (bad arg / lock held / no python3 / spawn ENOENT) → infra-class default 500.
export const RESTORE_EXIT_OK = 0;
export const RESTORE_EXIT_FAILED = 10;

export interface RestoreRun {
  exitCode: number;
  stderr: string;
}

export async function runRestoreScript(cycleId: string): Promise<RestoreRun> {
  let exitCode: number;
  let stderr: string;
  try {
    // execFile (not exec) — argv array, no shell interpolation. cycleId is a
    // server-derived <date>_p<int> token; update.sh independently rejects path
    // separators in it (defense-in-depth atop the int + DB-date derivation).
    await execFileAsync(resolveUpdateScript(), ["--restore-agents", cycleId], {
      env: buildUpdateScriptEnv(),
    });
    exitCode = RESTORE_EXIT_OK;
    stderr = "";
  } catch (error) {
    // code -1 = no exit code (a spawn error such as a missing script) → the route's infra branch
    const failure = readExecFileFailure(error);
    exitCode = failure.code;
    stderr = failure.stderr;
  }
  return { exitCode, stderr };
}
