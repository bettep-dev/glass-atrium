// Session text secret check for posts and relays: runs the install's one scanner (scripts/lib/secret-scan.sh) with no shell, no argument, a
// constant environment and the text on stdin only; its exit contract is read fail-closed, so only a clean exit passes.

import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";

import { logger } from "../logger.js";
import { TurnLine } from "../turn-line.js";

export const SCAN = {
  // under the queue client's own limit per request (scripts/lib/queue-ops.sh → QUEUE_OPS_MAX_TIME_S, test-bound) → the sender gets the refusal, not its own timeout
  TIMEOUT_MS: 6_000,
  // scanners at once across every route → a burst of posts cannot fork without bound on the machine that is already slow
  PROCESSES_MAX: 4,
  // of those, the most file scans hold → slow uploads never leave a post or a relay without a place
  FILE_PROCESSES_MAX: 3,
  STDOUT_CAP_CHARS: 256,
  EXIT_CLEAN: 0,
  EXIT_MATCH: 3,
} as const;
// bash and grep only; C locale → byte-wise matching, so no input reads as an invalid multibyte sequence
const SCAN_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C" } as const;
const PATTERN_CODE = /^SEC-\d{3}$/;

/** clean → store · match → refuse, naming at most the pattern code · unavailable → refuse (spawn failure, timeout, signal, any other exit). */
export type ScanOutcome = { verdict: "clean" } | { verdict: "match"; pattern: string | null } | { verdict: "unavailable" };

/** What a scan serves, named in its failure log: `post` for a post's text or a file it attaches, `relay` for a relay's text. */
export interface ScanSource {
  route: "post" | "relay";
  timeoutMs?: number;
  /** An attached file's text → held to SCAN.FILE_PROCESSES_MAX. */
  isFile?: boolean;
}

/** The scanner under a GA root, fixed once at route registration. */
export function getSecretScannerPath(gaRoot: string): string {
  return path.join(gaRoot, "scripts", "lib", "secret-scan.sh");
}

/** How one scanner process ended: its exit, or the error that kept it from starting. */
interface ScannerRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  isTimedOut: boolean;
  error?: Error;
}

const scanLine = new TurnLine(SCAN.PROCESSES_MAX);
const fileScanLine = new TurnLine(SCAN.FILE_PROCESSES_MAX);

/**
 * Scans the text in one scanner run; a scanner past its timeout is killed with its whole process group.
 * The timeout covers the wait for a turn too → the sender's own limit holds however long the line is.
 * @param text - every form the checks read, one per line (raw, normalized with case kept, normalized and case-folded)
 */
export async function scanText(scannerPath: string, text: string, { route, timeoutMs = SCAN.TIMEOUT_MS, isFile = false }: ScanSource): Promise<ScanOutcome> {
  const startedAt = performance.now();
  const run = await runScannerInTurn(scannerPath, text, timeoutMs, isFile);
  if (run.error === undefined && run.code === SCAN.EXIT_CLEAN) return { verdict: "clean" };
  if (run.error === undefined && run.code === SCAN.EXIT_MATCH) {
    const pattern = run.stdout.split("\t")[0] ?? "";
    return { verdict: "match", pattern: PATTERN_CODE.test(pattern) ? pattern : null };
  }
  logFailure(route, run, { elapsedMs: Math.round(performance.now() - startedAt), timeoutMs });
  return { verdict: "unavailable" };
}

async function runScannerInTurn(scannerPath: string, text: string, timeoutMs: number, isFile: boolean): Promise<ScannerRun> {
  const endsAt = performance.now() + timeoutMs;
  let giveBack: () => void;
  try {
    const limit = AbortSignal.timeout(timeoutMs);
    giveBack = await (isFile ? takeFileTurn(limit) : scanLine.take(limit));
  } catch {
    // the timeout is the one thing that ends the wait → reported as the timeout it is
    return { code: null, signal: null, stdout: "", isTimedOut: true };
  }
  try {
    return await runScanner(scannerPath, text, endsAt - performance.now());
  } finally {
    giveBack();
  }
}

// The files' own line first → a file waiting for it stands in no post's or relay's way
async function takeFileTurn(limit: AbortSignal): Promise<() => void> {
  const giveBackFileTurn = await fileScanLine.take(limit);
  try {
    const giveBack = await scanLine.take(limit);
    return () => {
      giveBack();
      giveBackFileTurn();
    };
  } catch (error) {
    giveBackFileTurn();
    throw error;
  }
}

function runScanner(scannerPath: string, text: string, timeoutMs: number): Promise<ScannerRun> {
  return new Promise((resolve) => {
    const child = spawn(scannerPath, [], { env: SCAN_ENV, stdio: ["pipe", "pipe", "ignore"], detached: true });
    let stdout = "";
    let isTimedOut = false;
    const timer = setTimeout(() => {
      isTimedOut = true;
      killGroup(child);
    }, timeoutMs);
    // a spawn failure may end in both events → the first one stands, a promise ignores a second resolve
    const settle = (end: Pick<ScannerRun, "code" | "signal" | "error">) => {
      clearTimeout(timer);
      resolve({ ...end, stdout, isTimedOut });
    };
    child.once("error", (error) => settle({ code: null, signal: null, error }));
    child.once("close", (code, signal) => settle({ code, signal }));
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < SCAN.STDOUT_CAP_CHARS) stdout += chunk;
    });
    // a scanner that exits before reading → EPIPE here; its exit status alone decides the outcome
    child.stdin?.once("error", (error) => logger.debug({ err: error }, "secret scanner closed its input early"));
    child.stdin?.end(text);
  });
}

// Never the scanner's output: a broken one may echo the scanned text
function logFailure(route: ScanSource["route"], run: ScannerRun, time: { elapsedMs: number; timeoutMs: number }): void {
  const { code, signal, isTimedOut, error } = run;
  const refused = `${route} refused as scan unavailable`;
  if (error !== undefined) logger.warn({ route, err: error }, `secret scanner failed to start — ${refused}`);
  else if (isTimedOut) logger.warn({ route, code, signal, isTimedOut, ...time }, `secret scanner timed out — ${refused}`);
  else logger.warn({ route, code, signal }, `secret scanner ended outside its exit contract — ${refused}`);
}

// detached → the scanner leads its own group, so its grep or sleep children die with it
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    logger.debug({ err: error, pid: child.pid }, "secret scanner group already gone at its timeout");
  }
}
