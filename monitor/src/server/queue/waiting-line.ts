// The machine's waiting line as scripts/ga-wait.sh lists it: who holds a lock or a heavy slot, then who waits, in the order they will be served.
// Program, argument, folder and environment are fixed here → no value from a request reaches the call.
// The owner's raise is the one thing written: a small file beside the entry it names, in the form hooks/lib/line-store.sh reads (line_raise_load).

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";

import { z } from "zod";

import { type TtlCache, createTtlCache } from "../architecture/ttl-cache.js";
import { logger } from "../logger.js";
import { killChildGroup } from "./child-group.js";
import { getCwdSegments } from "./cwd-tail.js";
import { QueueEnvironmentError, QueueRequestError } from "./errors.js";
import { getDisplayText } from "./prompt-target.js";

/** Code points a shown name has at most → a raise names no longer one. */
export const LINE_NAME_MAX = 64;
/** TIMEOUT_MS: one call, start to end · KEPT_MS: how long an answer serves later reads. */
const LISTING = { ARGUMENTS: ["list"], TIMEOUT_MS: 10_000, KEPT_MS: 10_000, STDOUT_BYTES: 1024 * 1024 } as const;
/** Below the home folder the listing is called with. */
const LINE_FOLDER = path.join(".glass-atrium", "data", "ga-waiting-line");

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

/** What the page shows of a waiting call, its place left out, since that changes while the owner looks. */
export type LineTarget = Pick<LineEntry, "lock" | "project" | "since">;

/** What the audit row names: the entry's file name is its number of arrival and its process. */
export interface RaisedEntry {
  readonly lock: string;
  readonly entry: string;
}

// a word of the owner's setting may hold a path → its last part alone leaves the server
const shownName = z.string().transform((text) => getDisplayText(getCwdSegments(text).at(-1) ?? "", LINE_NAME_MAX));
const common = { lock: shownName.refine((name) => name !== ""), project: shownName.transform((name) => name || null), since: z.iso.datetime() };
// every other field of a record, its process and its file among them, is dropped here
const recordSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["held", "uncertain"]), ...common }),
  z.object({ state: z.literal("damaged"), lock: common.lock }).transform((record) => ({ ...record, project: null, since: null })),
  z.object({ state: z.literal("waiting"), ...common, place: z.coerce.number().int().positive() }),
]);
// a waiting record as a raise needs it, never answered
const raisableSchema = z.object({
  ...common,
  // becomes part of a path → digits and one hyphen alone
  entry: z.string().regex(/^\d{10}-[1-9]\d{0,8}$/),
  start: z.string().min(1),
  // a safe integer → the next one up is exact and one the script still reads; past it a raise is refused, never written to be ignored
  raised: z.coerce.number().int(),
});
type RaisableEntry = z.infer<typeof raisableSchema>;

/** The script under an install's root. */
export function getWaitScriptPath(gaRoot: string): string {
  return path.join(gaRoot, "scripts", "ga-wait.sh");
}

/** Reads the line and raises an entry of it, one call of the script at a time. */
export class WaitingLineProvider {
  private readonly kept: TtlCache<WaitingLine, []>;
  private running: Promise<string> | null = null;
  /** The listing that ran while a raise was written: it may lack the raise → it answers nobody. */
  private outdated: Promise<string> | null = null;
  /** The latest time a raise got here: a look begun before that raise was written does not show it. */
  private lastRaised = 0;
  /** The writes of the raises, one after another: two raises of one call go to one file, where the later one has to stay. */
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly scriptPath: string,
    private readonly limits: { timeoutMs?: number; keptMs?: number } = {},
  ) {
    this.kept = createTtlCache(limits.keptMs ?? LISTING.KEPT_MS, () => this.readOrThrow(getLine));
  }

  /**
   * A kept answer, the one a running call brings, or that of a new call, none begun before the last raise; a failure is not kept.
   * @throws QueueEnvironmentError when the script fails, is late or prints another shape → never an empty line in its place
   */
  async getLineOrThrow(): Promise<WaitingLine> {
    return this.kept.get();
  }

  /**
   * Puts a waiting call ahead of the line, the latest raise first; whoever holds a lock or a slot keeps it.
   * Looks at the line itself, never at a kept answer. Of two calls the page cannot tell apart the one further back moves.
   * @throws QueueRequestError 409 when no such call waits · QueueEnvironmentError when the line cannot be read or written
   */
  async putRaise(target: LineTarget): Promise<RaisedEntry> {
    const entries = await this.readOrThrow(getRaisableEntries);
    try {
      const entry = entries.filter(({ lock, project, since }) => lock === target.lock && project === target.project && since === target.since).at(-1);
      if (entry === undefined) throw new QueueRequestError(409, "not_waiting", "this entry is no longer waiting");
      const raised = this.createTimeOrThrow(entries);
      const write = () => createRaiseOrThrow(entry, raised);
      // behind a failed write too
      this.writing = this.writing.then(write, write);
      await this.writing;
      this.outdated = this.running;
      return { lock: entry.lock, entry: entry.entry };
    } finally {
      // a refusal too: the kept answer still shows the call that is gone
      this.kept.reset();
    }
  }

  /** Later than every raise of the line and every time given here, whatever the clock says: it may have been set back, or stand at the same millisecond. */
  private createTimeOrThrow(entries: readonly RaisableEntry[]): number {
    const raised = Math.max(Date.now(), this.lastRaised + 1, ...entries.map((entry) => entry.raised + 1));
    // past the safe integers one more is the same number → refused, never written as a tie
    if (raised === this.lastRaised) throw new QueueEnvironmentError("no later time is left for a raise", { cause: raised });
    this.lastRaised = raised;
    return raised;
  }

  private async readOrThrow<T>(getParsed: (text: string) => T): Promise<T> {
    try {
      return getParsed(await this.getTextOrThrow());
    } catch (error) {
      throw new QueueEnvironmentError("the waiting line could not be read", { cause: error });
    }
  }

  private async getTextOrThrow(): Promise<string> {
    const listing = (this.running ??= getListingText(this.scriptPath, this.limits.timeoutMs ?? LISTING.TIMEOUT_MS).finally(() => {
      this.running = null;
    }));
    const text = await listing;
    return listing === this.outdated ? this.getTextOrThrow() : text;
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

function getLine(text: string): WaitingLine {
  const records = getRecords(text).map((record) => recordSchema.parse(record));
  return {
    holders: records.filter((record) => record.state !== "waiting"),
    waiting: records.filter((record) => record.state === "waiting").map(({ lock, place, project, since }) => ({ lock, place, project, since })),
  };
}

function getRaisableEntries(text: string): RaisableEntry[] {
  return getRecords(text).filter(({ state }) => state === "waiting").map((record) => raisableSchema.parse(record));
}

// One record per block of key=value lines, blocks apart by an empty line
function getRecords(text: string): Array<Record<string, string>> {
  const blocks = text.split("\n\n").filter((block) => block !== "");
  return blocks.map((block) => Object.fromEntries(block.split("\n").map(getField)));
}

function getField(line: string): [name: string, value: string] {
  const [name = "", ...rest] = line.split("=");
  return [name, rest.join("=")];
}

/**
 * The raise of one entry, whole by a rename and for this account alone.
 * The script's short lock is not needed: a raise whose entry left meanwhile, or whose start is another's, raises nothing and is cleared by the next waiting call.
 */
async function createRaiseOrThrow({ entry, start }: RaisableEntry, raised: number): Promise<void> {
  const linePath = path.join(homedir(), LINE_FOLDER);
  const entriesPath = path.join(linePath, "entries");
  try {
    await checkOwnFolderOrThrow(linePath);
    await checkOwnFolderOrThrow(entriesPath);
    await putFileOrThrow(path.join(entriesPath, `raise-${entry}`), `start=${start}\nraised=${raised}\n`);
  } catch (error) {
    throw new QueueEnvironmentError("the raise could not be written", { cause: error });
  }
}

async function checkOwnFolderOrThrow(folderPath: string): Promise<void> {
  const stats = await lstat(folderPath);
  if (!stats.isDirectory() || stats.uid !== process.getuid?.()) throw new Error("the line's folder is a link or another account's");
}

// The draft is always a new file under a name the script never looks for; the rename replaces a link and writes through none
async function putFileOrThrow(filePath: string, text: string): Promise<void> {
  const draftPath = path.join(path.dirname(filePath), `.raise-draft.${randomUUID()}`);
  try {
    await writeFile(draftPath, text, { flag: "wx", mode: 0o600 });
    await rename(draftPath, filePath);
  } catch (error) {
    await unlink(draftPath).catch((cause: unknown) => logger.debug({ err: cause }, "no draft of a raise left to remove"));
    throw error;
  }
}
