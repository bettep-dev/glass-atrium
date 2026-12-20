// scripts/update.sh --restore-agents seam for the Restore route: resolves the
// script, runs it, and reads its exit code and stderr. Nothing here decides an
// HTTP status (routes/improvement.ts maps the exit codes to replies).

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Resolves scripts/update.sh — git-free recovery entry. --restore-agents <cycle-id> rolls
// every file the cycle holds a before-image for back to it and acquires the shared
// .apply-lock itself, so the Restore route (routes/improvement.ts) takes no lock of its own.
// Fixed home-dir path, never request-derived → not a shell-injection / SSRF surface.
// ATRIUM_UPDATE_SCRIPT is a server-startup test seam (process-env, never request-derived).
function resolveRestoreScript(): string {
  const override = process.env.ATRIUM_UPDATE_SCRIPT;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return path.join(homedir(), ".glass-atrium", "scripts", "update.sh");
}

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
    await execFileAsync(resolveRestoreScript(), ["--restore-agents", cycleId]);
    exitCode = RESTORE_EXIT_OK;
    stderr = "";
  } catch (error) {
    const parsed = parseExecFileError(error);
    exitCode = parsed.code;
    stderr = parsed.stderr;
  }
  return { exitCode, stderr };
}

// Result of inspecting a rejected execFileAsync promise. `code` is the child
// process exit code; -1 sentinel when the failure was a spawn error (e.g. ENOENT
// — script missing) with no numeric exit code, which we treat as an infra-class
// failure (500) rather than a daemon exit-code branch.
interface ExecFileFailure {
  code: number;
  stderr: string;
}

// Type-safe extraction (unknown + guards, no `any`) of the exit code + stderr
// from a rejected promisified execFile. The rejection reason is an Error
// augmented by child_process with optional `code` (number | string) and
// `stderr` (string | Buffer) fields — neither is on the base Error type, so we
// narrow defensively.
function parseExecFileError(error: unknown): ExecFileFailure {
  if (typeof error !== "object" || error === null) {
    return { code: -1, stderr: String(error) };
  }
  const record = error as Record<string, unknown>;

  let code = -1;
  const rawCode = record.code;
  if (typeof rawCode === "number") {
    code = rawCode;
  } else if (typeof rawCode === "string") {
    // Spawn errors surface a string code (e.g. 'ENOENT'); leave numeric code as
    // the -1 infra sentinel and fold the string into stderr for the log.
    code = -1;
  }

  let stderr = "";
  const rawStderr = record.stderr;
  if (typeof rawStderr === "string") {
    stderr = rawStderr;
  } else if (rawStderr instanceof Buffer) {
    stderr = rawStderr.toString("utf8");
  } else if (typeof record.message === "string") {
    stderr = record.message;
  }
  if (typeof rawCode === "string" && stderr.length === 0) {
    stderr = rawCode;
  }

  return { code, stderr };
}
