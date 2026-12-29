// The machine's waiting line as scripts/ga-wait.sh lists it: who holds a lock or a heavy slot, then who waits, in the order they will be served.
// Program, argument, folder and environment are fixed here → no value from a request reaches the call.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";

import { z } from "zod";

import { type TtlCache, createTtlCache } from "../architecture/ttl-cache.js";
import { killChildGroup } from "./child-group.js";
import { getCwdSegments } from "./cwd-tail.js";
import { QueueEnvironmentError } from "./errors.js";
import { getDisplayText } from "./prompt-target.js";

/** TIMEOUT_MS: one call, start to end · KEPT_MS: how long an answer serves later reads · NAME_LENGTH: code points a shown name has at most. */
const LISTING = { ARGUMENTS: ["list"], TIMEOUT_MS: 10_000, KEPT_MS: 10_000, STDOUT_BYTES: 1024 * 1024, NAME_LENGTH: 64 } as const;

export interface LineHolder {
  /** uncertain → whether its process still runs could not be told · damaged → its record cannot be read; both count as held. */
  readonly state: "held" | "uncertain" | "damaged";
  /** The lock's name, `heavy` for a heavy slot. */
  readonly lock: string;
  /** null → the listing names none, as for a damaged record. */
  readonly project: string | null;
  readonly since: string | null;
}

export interface LineEntry {
  readonly lock: string;
  /** Among those who wait for the same lock. */
  readonly place: number;
  readonly project: string | null;
  readonly since: string;
}

export interface WaitingLine {
  readonly holders: readonly LineHolder[];
  readonly waiting: readonly LineEntry[];
}

// a word of the owner's setting may hold a path → its last part alone leaves the server
const shownName = z.string().transform((text) => getDisplayText(getCwdSegments(text).at(-1) ?? "", LISTING.NAME_LENGTH));
const common = { lock: shownName.refine((name) => name !== ""), project: shownName.transform((name) => name || null), since: z.iso.datetime() };
// every other field of a record, its process and its file among them, is dropped here
const recordSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["held", "uncertain"]), ...common }),
  z.object({ state: z.literal("damaged"), lock: common.lock }).transform((record) => ({ ...record, project: null, since: null })),
  z.object({ state: z.literal("waiting"), ...common, place: z.coerce.number().int().positive() }),
]);

/** The script under an install's root. */
export function getWaitScriptPath(gaRoot: string): string {
  return path.join(gaRoot, "scripts", "ga-wait.sh");
}

/** Reads the line, one call at a time. */
export class WaitingLineProvider {
  private readonly kept: TtlCache<WaitingLine, []>;
  private running: Promise<WaitingLine> | null = null;

  constructor(scriptPath: string, { timeoutMs = LISTING.TIMEOUT_MS, keptMs = LISTING.KEPT_MS }: { timeoutMs?: number; keptMs?: number } = {}) {
    this.kept = createTtlCache(keptMs, () => readLineOrThrow(scriptPath, timeoutMs));
  }

  /**
   * A kept answer, the one a running call brings, or that of a new call; a failure is not kept.
   * @throws QueueEnvironmentError when the script fails, is late or prints another shape → never an empty line in its place
   */
  async getLineOrThrow(): Promise<WaitingLine> {
    this.running ??= this.kept.get().finally(() => {
      this.running = null;
    });
    return this.running;
  }
}

async function readLineOrThrow(scriptPath: string, timeoutMs: number): Promise<WaitingLine> {
  try {
    return getLine(await getListingText(scriptPath, timeoutMs));
  } catch (error) {
    throw new QueueEnvironmentError("the waiting line could not be read", { cause: error });
  }
}

/**
 * The script goes by the data root and the settings file its environment names, but not inside a session
 * → without those variables, and below no project's folder, it reads the line the sessions use.
 * Past a limit its whole process group is killed, and the call settles without waiting for that end.
 */
async function getListingText(scriptPath: string, timeoutMs: number): Promise<string> {
  const child = spawn(scriptPath, LISTING.ARGUMENTS, {
    cwd: "/",
    env: { HOME: homedir(), PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "ignore"],
    detached: true,
  });
  try {
    const [text] = await Promise.all([getOutputOrThrow(child.stdout), once(child, "close", { signal: AbortSignal.timeout(timeoutMs) })]);
    if (child.exitCode === 0) return text;
  } catch (error) {
    killChildGroup(child, "waiting line listing already gone at its end");
    // a process that left the group outlives the kill → without its pipe it cannot keep this read's handles open
    child.stdout.destroy();
    throw error;
  }
  throw new Error(`the listing ended with ${child.exitCode ?? child.signalCode}`);
}

async function getOutputOrThrow(stdout: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let byteCount = 0;
  // no encoding is set on the stream → every chunk is a Buffer
  for await (const chunk of stdout as AsyncIterable<Buffer>) {
    byteCount += chunk.length;
    if (byteCount > LISTING.STDOUT_BYTES) throw new Error(`the listing is past ${LISTING.STDOUT_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// One record per block of key=value lines, blocks apart by an empty line
function getLine(text: string): WaitingLine {
  const blocks = text.split("\n\n").filter((block) => block !== "");
  const records = blocks.map((block) => recordSchema.parse(Object.fromEntries(block.split("\n").map(getField))));
  return {
    holders: records.filter((record) => record.state !== "waiting"),
    waiting: records.filter((record) => record.state === "waiting").map(({ lock, place, project, since }) => ({ lock, place, project, since })),
  };
}

function getField(line: string): [name: string, value: string] {
  const [name = "", ...rest] = line.split("=");
  return [name, rest.join("=")];
}
