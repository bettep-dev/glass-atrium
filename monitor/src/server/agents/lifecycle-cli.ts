// Agent lifecycle CLI seam: runs `python -m agent_lifecycle` as a child process
// and reads its exit code and stderr. The CLI owns the registry-mutation lock;
// nothing here decides an HTTP status (routes/agents.ts maps the exit codes).

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { putChildStdin } from "../child-stdin.js";

const execFileAsync = promisify(execFile);

// server-startup seams (NEVER request-derived)

// Python interpreter + the agent_lifecycle package cwd are pinned at server
// startup. `python -m agent_lifecycle` resolves the package only when cwd is the
// `scripts/` dir that contains it, so cwd is part of the contract — not an
// argv element a request could influence. Env overrides are process-env test
// seams (mirrors improvement/apply-script.ts resolveApplyScript + model-config.ts path seams).
function resolvePythonBin(): string {
  const override = process.env.AGENT_LIFECYCLE_PYTHON;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return "python3";
}

function resolveAgentLifecycleCwd(): string {
  const override = process.env.AGENT_LIFECYCLE_CWD;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  // The package lives under ~/.glass-atrium/scripts/agent_lifecycle — cwd is its
  // parent so `-m agent_lifecycle` imports it. Pinned home-dir constant.
  return path.join(homedir(), ".glass-atrium", "scripts");
}

// exit-code contract

// agent_lifecycle CLI named exit codes (cli.py:46-50) → API result states.
//   0 EXIT_OK             committed
//   2 EXIT_USAGE          argv bug (post-validation) → 500 internal, NOT a client 400
//   4 EXIT_HALT           gate / pre-flight refusal, zero writes → 409
//   5 EXIT_TX_FAILED      forward step failed, rolled back cleanly → 500
//   6 EXIT_ROLLBACK_FAILED rollback failed, recovery marker written → 500
export const CLI_EXIT_OK = 0;
export const CLI_EXIT_USAGE = 2;
export const CLI_EXIT_HALT = 4;
export const CLI_EXIT_TX_FAILED = 5;
export const CLI_EXIT_ROLLBACK_FAILED = 6;

// execFile invocation + exit-code → state mapping

export interface CliInvocation {
  code: number;
  stdout: string;
  stderr: string;
}

// Run the CLI / preview snippet. cwd is pinned at server startup; env (PATH +
// PYTHONUNBUFFERED) is inherited. stdin carries the preview JSON (commit passes
// no stdin). Resolves with {code:0,...} on success; a non-zero exit rejects and
// is normalized by parseCliError into the same shape.
export async function runCli(
  args: string[],
  opts: { timeoutMs: number; stdin?: string },
): Promise<CliInvocation> {
  try {
    const child = execFileAsync(resolvePythonBin(), args, {
      cwd: resolveAgentLifecycleCwd(),
      timeout: opts.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    // exit code and stdout still decide the result
    putChildStdin(child.child, opts.stdin, {
      fields: { file: child.child.spawnfile, args },
      message: "lifecycle CLI stdin not written: child closed its input",
    });
    const { stdout, stderr } = await child;
    return { code: CLI_EXIT_OK, stdout, stderr };
  } catch (error) {
    return parseCliError(error);
  }
}

// Type-safe extraction of exit code + stdout + stderr from a rejected
// promisified execFile (mirrors improvement/restore-script.ts parseExecFileError). -1 sentinel
// = spawn error (ENOENT — python missing / cwd wrong), treated as infra 500.
function parseCliError(error: unknown): CliInvocation {
  if (typeof error !== "object" || error === null) {
    return { code: -1, stdout: "", stderr: String(error) };
  }
  const record = error as Record<string, unknown>;

  let code = -1;
  if (typeof record.code === "number") {
    code = record.code;
  }
  const stdout = readStream(record.stdout);
  let stderr = readStream(record.stderr);
  if (stderr.length === 0 && typeof record.message === "string") {
    stderr = record.message;
  }
  if (typeof record.code === "string" && stderr.length === 0) {
    stderr = record.code; // spawn error string code (ENOENT)
  }
  return { code, stdout, stderr };
}

function readStream(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw instanceof Buffer) {
    return raw.toString("utf8");
  }
  return "";
}

// CLI HALT stderr carries one or more "HALT: ..." lines (gate reasons joined by
// "; "). Split into discrete reason strings for the client; fall back to the
// trimmed whole on no recognizable structure.
export function splitReasons(stderr: string): string[] {
  const cleaned = stderr.replace(/^HALT:\s*/im, "").trim();
  if (cleaned.length === 0) {
    return ["gate refused (no reason text emitted)"];
  }
  return cleaned
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// Recovery marker is printed by cli.py as `  recovery marker: <path>` on stderr
// (exit 6). Extract the path; empty string when not parseable.
export function parseRecoveryMarker(stderr: string): string {
  const match = /recovery marker:\s*(.+)\s*$/im.exec(stderr);
  return match === null ? "" : match[1].trim();
}

// Single-line, length-clamped CLI output for user-facing bodies + logs.
export function truncateCli(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 400 ? `${oneLine.slice(0, 399)}…` : oneLine;
}
