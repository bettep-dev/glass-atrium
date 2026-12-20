// The one reader of a rejected promisified execFile: its exit code and what the child wrote.
// Every route that shells out (restore, update, the agent lifecycle CLI) reads a failure here,
// so a failed child is described by one rule whichever route ran it.

export interface ExecFileFailure {
  // The child's exit code. -1 when there is none: a spawn error (ENOENT — the program is
  // missing) or a rejection that is not an execFile error at all.
  code: number;
  stdout: string;
  // What the child wrote to stderr; when it wrote nothing, the error's own message, and
  // failing that the spawn error's string code (ENOENT) — so a failure never reads as empty.
  stderr: string;
}

// The rejection reason is an Error that child_process augments with `code` (number | string)
// and `stdout` / `stderr` (string | Buffer). None of them is on the base Error type, so each
// is narrowed here (unknown + guards, no `any`).
export function readExecFileFailure(error: unknown): ExecFileFailure {
  if (typeof error !== "object" || error === null) {
    return { code: -1, stdout: "", stderr: String(error) };
  }
  const record = error as Record<string, unknown>;
  const code = typeof record.code === "number" ? record.code : -1;
  const stdout = readStream(record.stdout);
  let stderr = readStream(record.stderr);
  if (stderr.length === 0 && typeof record.message === "string") {
    stderr = record.message;
  }
  if (stderr.length === 0 && typeof record.code === "string") {
    stderr = record.code;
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
