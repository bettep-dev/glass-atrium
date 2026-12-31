// Host session state: what `claude agents --json` says of a profile's sessions, and what that proves about one waiting agent
// or one held call.
// The command and its arguments are fixed and the config dir comes from the session registry → no report value reaches a process.
// The host answers per session, not per agent → each of the two verdicts states what a listing proves for it (getWaitVerdict, getHeldWaitVerdict).

import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";

import { z } from "zod";

import { logger } from "../logger.js";
import { buildClaudeChildEnv } from "./child-env.js";
import { killChildGroup } from "./child-group.js";

/**
 * - TIMEOUT_MS: one call, start to end · STDOUT_BYTES: a longer listing counts as unreadable
 * - LAG_MS: how long the host may take to list a fresh prompt (measured: under one second)
 */
export const LISTING_LIMIT = { TIMEOUT_MS: 5_000, STDOUT_BYTES: 1024 * 1024, LAG_MS: 2_000 } as const;
const LISTING_ARGS = ["agents", "--json"] as const;

type Asker = "main" | "teammate" | "subagent" | "unknown";
type Dialog = "permission" | "question" | "plan";

/**
 * The prompt kinds whose wait the listing was measured to show; only the main agent's it also ends (`getWaitVerdict`).
 * A kind outside them, or a tool outside DIALOG_BY_TOOL, is never confirmed or ended by the listing.
 * No subagent or teammate row for a background session: a report never says whether its agent runs in the background, and that one's open dialog was not measured there.
 */
const LISTED_KINDS: ReadonlyArray<{ session: string; asker: Asker; dialog: Dialog }> = [
  { session: "interactive", asker: "main", dialog: "permission" },
  { session: "interactive", asker: "main", dialog: "question" },
  { session: "interactive", asker: "main", dialog: "plan" },
  { session: "interactive", asker: "subagent", dialog: "permission" },
  { session: "interactive", asker: "teammate", dialog: "permission" },
  { session: "background", asker: "main", dialog: "permission" },
  { session: "background", asker: "main", dialog: "question" },
  { session: "background", asker: "main", dialog: "plan" },
];
/** Which dialog each measured tool opens; a tool absent here opens one nobody measured. */
export const DIALOG_BY_TOOL: ReadonlyMap<string, Dialog> = new Map([
  ["Bash", "permission"],
  ["Write", "permission"],
  ["Edit", "permission"],
  ["AskUserQuestion", "question"],
  ["ExitPlanMode", "plan"],
]);
// a subagent: `a` + 16 hex digits · a teammate: `a<its name>-` + 16 hex digits
const AGENT_ID_SHAPE = { subagent: /^a[0-9a-f]{16}$/, teammate: /^a.+-[0-9a-f]{16}$/ } as const;
// the statuses seen once a prompt was over → any other word proves nothing
const OVER_STATUSES: ReadonlySet<string> = new Set(["busy", "idle"]);
// what the host says a session waits for at a prompt → its other waits, such as an open menu, ask nothing
const PROMPT_WAITS: ReadonlySet<string> = new Set(["permission prompt", "input needed", "sandbox request"]);

const listingSchema = z.array(z.unknown());
const sessionSchema = z.object({ sessionId: z.string(), kind: z.string(), status: z.string().optional(), waitingFor: z.string().optional() });

export interface HostSession {
  /** `interactive` or `background` so far; the host's own word. */
  readonly kind: string;
  /** null → the host named none, as for a session just starting. */
  readonly status: string | null;
  /** The host's words for the open prompt, e.g. `permission prompt`; null unless the session waits. */
  readonly waitingFor: string | null;
}

interface HostSessions {
  readonly sessions: ReadonlyMap<string, HostSession>;
  /** false → a row could not be read or a session stands in two rows, so `sessions` may miss or misstate one. */
  readonly isComplete: boolean;
}

interface ReadListing extends HostSessions {
  readonly verdict: "read";
  readonly startedAt: Date;
  /** The same instant on the process's elapsed clock → order against a held call survives a change of the wall clock. */
  readonly startedMs: number;
}

/** unreadable: no `claude`, a failed or late call, or output in another shape — it says nothing about any session. */
export type HostListing = ReadListing | { readonly verdict: "unreadable" };

/** One listing per profile, keyed by its config dir; null = the default profile. */
export type HostListings = ReadonlyMap<string | null, HostListing>;

type ListingsWork = (listings: HostListings) => Promise<void>;
type ListingListener = (configDir: string | null, listing: HostListing) => void;

/** What the monitor holds of one waiting agent, from its report or from its stored item. */
export interface PromptWait {
  readonly sessionId: string;
  readonly agentId: string | null;
  /** Empty → nobody reported the prompt: a listing showed it. */
  readonly tools: readonly string[];
  readonly newestCallAt: Date;
  /** No other agent of the session waits, and none did since a listing last showed this wait → the only case an end was measured in. */
  readonly isAlone: boolean;
}

/** What the monitor holds of one held call's wait; both times on the process's elapsed clock. */
export interface HeldWait {
  readonly id: string;
  readonly sessionId: string;
  /** null → the main session. */
  readonly agentId: string | null;
  readonly openedMs: number;
  /** Start of the latest listing that showed the session at a prompt; null → none did since the call opened. */
  readonly seenMs: number | null;
}

/**
 * - waiting: the host lists the session at a prompt · over: the listing ends the wait, by the rule of the verdict asked
 * - unconfirmed: the listing ends nothing → an item stays and reads "not confirmed", a report is never dropped, a call is not closed by it
 */
export type WaitVerdict = "waiting" | "over" | "unconfirmed";

/** Settles with the newest call of any provider → the next call starts after it. */
let lastCall: Promise<unknown> = Promise.resolve();

interface ListingOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** One call of a program that prints a listing. */
export interface ListingCall {
  readonly program: string;
  readonly args: readonly string[];
  /** The whole environment of the call → nothing of the monitor's own is added. */
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly stopSignal?: AbortSignal | undefined;
}

/** Reads the profiles' listings beside its caller, a sweep pass or a look at new held calls: a hanging `claude` holds up neither. */
export class HostStateProvider {
  private readonly abort = new AbortController();
  private running: Promise<void> | null = null;

  /** @param executablePath - the `claude` found at start, absolute; null → every listing is unreadable */
  constructor(
    private readonly executablePath: string | null,
    private readonly timeoutMs: number = LISTING_LIMIT.TIMEOUT_MS,
  ) {}

  /**
   * Starts one read of each named profile, in the order given, and returns at once.
   * @param onRead - the work on all the listings; the next read starts only after it ends
   * @param onListing - told of each listing as soon as it is read → a later profile that hangs keeps none back
   * @returns false when a read still runs or the provider is stopped → the caller tries again later
   */
  start(configDirs: Iterable<string | null>, onRead: ListingsWork, onListing?: ListingListener): boolean {
    if (this.running !== null || this.abort.signal.aborted) return false;
    this.running = this.read(new Set(configDirs), onRead, onListing)
      .catch((error: unknown) => logger.error({ err: error }, "queue host state work failed — a later sweep pass or look reads again"))
      .finally(() => {
        this.running = null;
      });
    return true;
  }

  /** Ends a running call and waits for the work already begun on a result; nothing starts afterwards. */
  async stop(): Promise<void> {
    this.abort.abort();
    await this.running;
  }

  // one after another: each call starts a whole CLI process
  private async read(configDirs: ReadonlySet<string | null>, onRead: ListingsWork, onListing?: ListingListener): Promise<void> {
    const listings = new Map<string | null, HostListing>();
    for (const configDir of configDirs) {
      const listing = await readHostListing(this.executablePath, configDir, { timeoutMs: this.timeoutMs, signal: this.abort.signal });
      if (this.abort.signal.aborted) return;
      onListing?.(configDir, listing);
      listings.set(configDir, listing);
    }
    await onRead(listings);
  }
}

/**
 * One bounded call for one profile, after every call already asked for in this process; its limit runs from its own start.
 * It settles at the time limit whatever the process does, and never rejects.
 */
export async function readHostListing(claudePath: string | null, configDir: string | null, options: ListingOptions = {}): Promise<HostListing> {
  if (claudePath === null) return { verdict: "unreadable" };
  const turn = lastCall;
  const call = turn.then(() => readListingNow(claudePath, configDir, options));
  lastCall = call.catch(() => undefined);
  await waitForTurn(turn, options.signal);
  return options.signal?.aborted === true ? { verdict: "unreadable" } : call;
}

/**
 * An agent's wait is confirmed, never ended: its dialog may open only after the permission hook returned, and until then
 * the host lists the session at work → the end comes from the agent's own next event or the session's end.
 */
export function getWaitVerdict(listing: HostListing, wait: PromptWait): WaitVerdict {
  const session = listing.verdict === "read" ? listing.sessions.get(wait.sessionId) : undefined;
  if (listing.verdict !== "read" || session === undefined || !isListedKind(session, wait)) return "unconfirmed";
  if (isAtPrompt(listing, wait.sessionId)) return "waiting";
  const isCurrent = listing.startedAt.getTime() - wait.newestCallAt.getTime() >= LISTING_LIMIT.LAG_MS;
  const canEnd = wait.agentId === null && wait.isAlone && isCurrent;
  return canEnd && session.status !== null && OVER_STATUSES.has(session.status) ? "over" : "unconfirmed";
}

/**
 * Stricter than getWaitVerdict, as it ends a hold: only a complete listing started after the call opened counts, and nothing ends before a listing showed a prompt.
 * - main agent: over once a later listing shows its session at work or at rest; an unknown status or a missing session proves nothing
 * - inside an agent: over once a later listing shows no prompt → a hold must not keep back the dialog of an agent in the background
 */
export function getHeldWaitVerdict(listing: HostListing, wait: HeldWait): WaitVerdict {
  if (listing.verdict !== "read" || !listing.isComplete || listing.startedMs <= wait.openedMs) return "unconfirmed";
  if (isAtPrompt(listing, wait.sessionId)) return "waiting";
  if (wait.seenMs === null || listing.startedMs <= wait.seenMs) return "unconfirmed";
  const status = listing.sessions.get(wait.sessionId)?.status ?? null;
  return wait.agentId !== null || (status !== null && OVER_STATUSES.has(status)) ? "over" : "unconfirmed";
}

/** The host's word for the session; null → an unreadable or incomplete listing, or one without the session. */
export function getSessionKind(listing: HostListing, sessionId: string): string | null {
  return listing.verdict === "read" && listing.isComplete ? (listing.sessions.get(sessionId)?.kind ?? null) : null;
}

/** The listing itself names a prompt open in the session, whichever agent opened it. */
export function isAtPrompt(listing: HostListing, sessionId: string): boolean {
  const session = listing.verdict === "read" ? listing.sessions.get(sessionId) : undefined;
  return session?.status === "waiting" && session.waitingFor !== null && PROMPT_WAITS.has(session.waitingFor);
}

/** Resolves at the turn, or at the stop when that comes first. */
function waitForTurn(turn: Promise<unknown>, stopSignal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const settle = (): void => {
      stopSignal?.removeEventListener("abort", settle);
      resolve();
    };
    stopSignal?.addEventListener("abort", settle);
    void turn.then(settle);
  });
}

async function readListingNow(claudePath: string, configDir: string | null, { timeoutMs = LISTING_LIMIT.TIMEOUT_MS, signal }: ListingOptions): Promise<HostListing> {
  if (signal?.aborted === true) return { verdict: "unreadable" };
  const started = { startedAt: new Date(), startedMs: performance.now() };
  const text = await getListingText(claudePath, configDir, timeoutMs, signal);
  const parsed = text === null ? null : parseSessions(text);
  return parsed === null ? { verdict: "unreadable" } : { verdict: "read", ...started, ...parsed };
}

async function getListingText(claudePath: string, configDir: string | null, timeoutMs: number, stopSignal: AbortSignal | undefined): Promise<string | null> {
  try {
    return await getListingTextOrThrow({ program: claudePath, args: LISTING_ARGS, env: buildClaudeChildEnv(configDir), timeoutMs, stopSignal });
  } catch (error) {
    if (stopSignal?.aborted !== true) logger.warn({ err: error, configDir }, "queue host session listing unreadable");
    return null;
  }
}

/**
 * What the program prints, once it ended with 0. It runs in a process group of its own: at a limit or the stop that whole
 * group is killed, and the call settles at that moment, without waiting for its end.
 * @throws when the program cannot start, fails, is late or stopped, or prints more than LISTING_LIMIT.STDOUT_BYTES
 */
export async function getListingTextOrThrow({ program, args, env, cwd, timeoutMs, stopSignal }: ListingCall): Promise<string> {
  const limit = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(stopSignal === undefined ? [] : [stopSignal])]);
  const child = spawn(program, [...args], { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true });
  let isEnded = false;
  child.once("close", () => {
    isEnded = true;
  });
  try {
    return await Promise.race([getOutputOrThrow(child), rejectAtLimit(limit, timeoutMs)]);
  } catch (error) {
    // never told by the pipe: a program can close its output and run on
    if (!isEnded) killChildGroup(child, "listing already gone at its end");
    // a process that left the group outlives the kill → without its pipe it cannot keep this read's handles open
    child.stdout.destroy();
    throw error;
  }
}

function getOutputOrThrow(child: ChildProcessByStdio<null, Readable, null>): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let byteCount = 0;
    child.once("error", reject);
    child.stdout.once("error", reject);
    child.once("close", (code, signal) => (code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Error(`the call ended with ${code ?? signal}`))));
    child.stdout.on("data", (chunk: Buffer) => {
      byteCount += chunk.length;
      if (byteCount > LISTING_LIMIT.STDOUT_BYTES) reject(new Error(`the listing is past ${LISTING_LIMIT.STDOUT_BYTES} bytes`));
      else chunks.push(chunk);
    });
  });
}

function rejectAtLimit(limit: AbortSignal, timeoutMs: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    limit.addEventListener("abort", () => reject(new Error(`the call passed its limit of ${timeoutMs} ms`)), { once: true });
  });
}

// a row in another shape is left out → its session reads as not listed, so nothing about it is confirmed or ended
function parseSessions(text: string): HostSessions | null {
  const rows = parseRows(text);
  if (rows === null) return null;
  const read = rows.flatMap((row) => sessionSchema.safeParse(row).data ?? []);
  const sessions = new Map(read.map((row) => [row.sessionId, { kind: row.kind, status: row.status ?? null, waitingFor: row.waitingFor ?? null }]));
  return { sessions, isComplete: sessions.size === rows.length };
}

function parseRows(text: string): unknown[] | null {
  try {
    return listingSchema.parse(JSON.parse(text));
  } catch {
    logger.warn("queue host session listing unreadable — its output is no JSON list");
    return null;
  }
}

// no tool reported → a listing showed the prompt, so its kind is listed
function isListedKind(session: HostSession, wait: PromptWait): boolean {
  const asker = getAsker(wait.agentId);
  return wait.tools.every((tool) => {
    const dialog = DIALOG_BY_TOOL.get(tool);
    return LISTED_KINDS.some((kind) => kind.session === session.kind && kind.asker === asker && kind.dialog === dialog);
  });
}

function getAsker(agentId: string | null): Asker {
  if (agentId === null) return "main";
  if (AGENT_ID_SHAPE.subagent.test(agentId)) return "subagent";
  return AGENT_ID_SHAPE.teammate.test(agentId) ? "teammate" : "unknown";
}
