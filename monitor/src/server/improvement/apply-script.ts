// daemon-apply.sh seam for the Approve route: resolves the script, runs it in
// its own process group under a timeout, and reads its exit code and stderr.
// Nothing here decides an HTTP status (routes/improvement.ts maps the exit
// codes to replies).

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

import { errnoCode } from "../errno.js";
import type { PreVerifyAxes } from "../types/improvement.js";

// Resolves the daemon-apply.sh path. The script flips status itself (single SoT
// — the route does NOT double-write on apply). Path defaults to the fixed
// `~/.glass-atrium/autoagent` dir (the GA data-separation root — the daemon
// installs there, not under the CLI-owned ~/.claude) — never taken from request
// input, so this execFile is not a shell-injection / SSRF surface. The
// AUTOAGENT_APPLY_SCRIPT env override is a server-startup testing seam —
// process-env, never request-derived. Exported for the path-resolution unit test
// (pure string build — reads no filesystem).
export function resolveApplyScript(): string {
  const override = process.env.AUTOAGENT_APPLY_SCRIPT;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return path.join(homedir(), ".glass-atrium", "autoagent", "daemon-apply.sh");
}

const APPLY_TIMEOUT_MS = 10 * 60 * 1000; // --auto-regen runs a model regen + pre-verify → minutes, never unbounded
const APPLY_STDERR_MAX_CHARS = 64 * 1024;

// AUTOAGENT_APPLY_TIMEOUT_MS: server-startup test seam (process-env, never request-derived).
export function getApplyTimeoutMs(): number {
  const override = Number.parseInt(process.env.AUTOAGENT_APPLY_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(override) && override > 0 ? override : APPLY_TIMEOUT_MS;
}

export interface ApplyRun {
  exitCode: number;
  stderr: string;
  isTimedOut: boolean;
}

// Own process group → the timeout ends the script's python / git children too, which would otherwise hold its pipes open.
// `env` is added to the server's own environment for this one child.
export async function runApplyScript(args: string[], env: Record<string, string>): Promise<ApplyRun> {
  const child = spawn(resolveApplyScript(), args, { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...env } });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length < APPLY_STDERR_MAX_CHARS) stderr += chunk;
  });
  let isTimedOut = false;
  const timer = setTimeout(() => {
    isTimedOut = true;
    killProcessGroup(child.pid);
  }, getApplyTimeoutMs());
  try {
    const exitCode = await new Promise<number>((resolve) => {
      child.once("error", (error) => {
        stderr ||= error.message;
        resolve(-1);
      });
      child.once("close", (code) => resolve(code ?? -1));
    });
    return { exitCode, stderr, isTimedOut };
  } finally {
    clearTimeout(timer);
  }
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") throw error;
  }
}

// daemon-apply.sh --proposal-id --auto-regen exit-code contract. This says what the script did
// for each code; the HTTP reply for each is chosen in routes/improvement.ts → handleApprove,
// beside its mapping.
//   0  = applied (direct — diff landed, no regen needed; status flipped by script)
//   8  = no-op, already terminal (status applied/rejected/approved/reverted/unadjudicated)
//   9  = apply failed without auto-regen (the Approve route always passes --auto-regen, so
//        the script does not end this way for it; the constant backs the route's fallback branch)
//   10 = applied-after-regen (stale diff → regenerated + pre-verify passed →
//        re-applied + committed; status flipped by script)
//   11 = regen-still-failed (regenerated but the NEW diff still would not land;
//        row left pending)
//   12 = already-applied (change already present in the file → row marked
//        applied, no new commit)
//   13 = regen-invalid (regenerated but 4-axis pre-verify failed; row left
//        pending; failing axes on stderr — "axes: C1=..,C2=..,C3=..,C4=..")
//   14 = regen-unrecoverable (no landable diff could be produced; row left pending)
//   18 = parked-pattern refusal (every covering pattern row is terminal; nothing
//        applied, row untouched; stderr names the rows — Reject is the way out)
//   19 = not found (no proposal with that id; no-op)
//   20 = generation-outcome refusal (stored haiku_status not ok-prefixed; nothing
//        applied, row untouched; stderr names the outcome — Reject is the way out)
//   21 = proposal DB query failed (the lookup errored; nothing applied) — infra, and a
//        retry can succeed
//   23 = proposal row unreadable (the lookup answered but the row did not reassemble
//        or answered for another id; nothing applied) — stored data, so a retry reads
//        the same bytes; stderr names the row — Reject is the way out
//   24 = unknown --actor token (the Approve route's actor is routes/improvement.ts →
//        REVIEW_ACTOR_OPERATOR, a fixed literal and not request input, so the script does not
//        end this way for it)
//   25 = apply-record table unconfirmed (core.autoagent_apply_records absent — the
//        monitor migration has not run, or the probe failed); checked before the first
//        apply, so nothing applied; a retry after the migration succeeds
//   26 = apply record not written (insert failed, or a digest or the landed diff could
//        not be computed) AFTER the bytes landed and the row flipped applied; the JSONL
//        applied row holds the record and stderr names the cause token
//   27 = live-trial refusal (a live trial pre-registered the proposal; its decision state,
//        not the click, picks the actor; nothing applied, row untouched). Its unread-state
//        leg prints no REFUSED line: that is a failed read, not a refusal
//   28 = approval-tier refusal (tier not auto for a non-click actor, or unreadable;
//        nothing applied, row untouched)
//   30 = approve record not taken (none for the value in AUTOAGENT_APPROVE_TOKEN, too old,
//        or naming another proposal; nothing applied). The Approve route writes the record
//        right before it starts the script, so the script does not end this way for it
//   2 = bad arg · 3 = no psql · 6 = DB update failed · 17 = parked-pattern guard gave
//       no verdict (infra-class failures)
export const APPLY_EXIT_APPLIED = 0;
export const APPLY_EXIT_NOOP = 8;
export const APPLY_EXIT_FAILED = 9;
export const APPLY_EXIT_APPLIED_AFTER_REGEN = 10;
export const APPLY_EXIT_REGEN_FAILED = 11;
export const APPLY_EXIT_ALREADY_APPLIED = 12;
export const APPLY_EXIT_REGEN_INVALID = 13;
export const APPLY_EXIT_REGEN_UNRECOVERABLE = 14;
export const APPLY_EXIT_PARKED_PATTERN = 18;
export const APPLY_EXIT_NOT_FOUND = 19;
export const APPLY_EXIT_GENERATION_NOT_OK = 20;
export const APPLY_EXIT_QUERY_FAILED = 21;
export const APPLY_EXIT_ROW_UNREADABLE = 23;
export const APPLY_EXIT_RECORD_TABLE_UNCONFIRMED = 25;
export const APPLY_EXIT_RECORD_NOT_WRITTEN = 26;
export const APPLY_EXIT_LIVE_TRIAL = 27;
export const APPLY_EXIT_TIER_NOT_AUTO = 28;

// Exit-13 axis extraction. daemon-apply.sh emits a loud-fail stderr line
// `... (axes: C1=true,C2=true,C3=false,C4=true)` — parse the C1-C4 booleans out
// of it. Tolerant of casing (jq path → 'true'/'false'; python fallback →
// 'True'/'False') and of any subset of axes being present. Returns undefined
// when no axes pair is found, so the caller omits the `axes` field gracefully.
export function parsePreVerifyAxes(stderr: string): PreVerifyAxes | undefined {
  const axes: PreVerifyAxes = {};
  // Match each Cn=<bool> token independently — does not assume all 4 are present
  // or contiguous, so a partial/garbled daemon line still yields what it can.
  const axisPattern = /\bC([1-4])\s*=\s*(true|false)\b/gi;
  for (const match of stderr.matchAll(axisPattern)) {
    const key = `C${match[1]}` as keyof PreVerifyAxes;
    axes[key] = match[2].toLowerCase() === "true";
  }
  return Object.keys(axes).length > 0 ? axes : undefined;
}

/**
 * Exit-18 parked rows from daemon-apply.sh's `REFUSED proposal id=N … (rows 5120:rejected, 7:applied)` line.
 * Only id:status tokens pass — no other stderr text reaches the reason; undefined when none.
 */
export function parseParkedRows(stderr: string): string | undefined {
  const match = /guard REFUSED proposal id=\d+[^\n]*?\(rows (\d+:[a-z]+(?:, \d+:[a-z]+)*)\)/.exec(stderr);
  return match?.[1];
}

// Exit-20 outcome token — value charset only, so no free stderr text rides into the reason
export function parseGenerationOutcome(stderr: string): string | undefined {
  const match = /use Reject — proposal id=\d+ generation outcome haiku_status=([\w:.<>-]{1,32}) is not ok-prefixed/.exec(stderr);
  return match?.[1];
}

// Exit-26 cause token — value charset only, so no free stderr text rides into the reason
export function getApplyRecordCause(stderr: string): string | undefined {
  const match = /apply record NOT written cause=([a-z_]{1,32})(?=\s)/.exec(stderr);
  return match?.[1];
}
