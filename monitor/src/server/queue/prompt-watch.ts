// Permission prompts beside the sweep: which reports become items, which open items stay, and which waits are over.
// Judged only after the host's listing is read, on each report as the store holds it then → an end event during the read wins.
// The held calls are judged by a stricter rule of their own, each as soon as its profile's listing is read; closing one releases nothing.

import type { Prisma, QueueItem } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { getErrorFacts } from "../errno.js";
import { logger } from "../logger.js";
import { HELD_CALL_LIMIT, heldCalls } from "./held-calls.js";
import { type HeldWait, type HostListing, type HostListings, HostStateProvider, LISTING_LIMIT, getHeldWaitVerdict, getSessionKind, getWaitVerdict, isAtPrompt } from "./host-state.js";
import { type PromptItemReport, putPromptItem, putPromptItemConfirmed, withdrawPromptItems } from "./items.js";
import { storedCallsSchema } from "./owner-views.js";
import { PROMPT_LIMIT, getNewestAt, permissionPrompts } from "./permission-prompts.js";

/** How long a prompt stands before the owner is told → one answered sooner at the terminal leaves no item. */
const PROMPT_RAISE_MS = 30_000;
// ponytail: 200 sessions or open items per pass, unordered → order by the last confirmed time if one machine ever holds more
const READ_LIMIT = 200;
/** Between two looks at new held calls → the first may start before the host lists their dialog. */
const LOOK_GAP_MS = 500;
const WATCHED_COLUMNS = { sessionId: true, isConfigDirSet: true, configDir: true } satisfies Prisma.QueueSessionSelect;
const OPEN_PROMPT = { promptReportId: { not: null }, status: "open" } satisfies Prisma.QueueItemWhereInput;

export interface PromptCheck {
  readonly hostState: HostStateProvider;
  readonly now: () => Date;
  /** The sweep pass's own session scope; empty → every session. */
  readonly scopeWhere: { sessionId?: { in: string[] } };
  /** The monitor's first pass → it also looks for prompts nobody reported, opened while no monitor ran. */
  readonly isStart: boolean;
}

interface WatchedSession {
  readonly sessionId: string;
  readonly configDir: string | null;
}

type PromptItemRow = Pick<QueueItem, "sessionId" | "status" | "askedAt" | "promptReportId" | "promptAgentId" | "promptAgentType" | "promptCalls" | "promptConfirmedAt">;

/** What a verdict did · capped: the prompt waits, but the open items are at a cap → its report stays and a later pass tries again. */
type VerdictOutcome = "kept" | "closed" | "capped";

/** One waiting agent: its report, or after a restart its open item's own facts. */
interface PromptEntry {
  readonly report: PromptItemReport;
  readonly item: PromptItemRow | null;
}

interface VerdictFailure {
  readonly reportId: string;
  readonly error: unknown;
}

/** Everything one read has to judge with. */
interface PromptReading {
  readonly check: PromptCheck;
  readonly listings: ReadonlyMap<string, HostListing>;
  readonly items: ReadonlyMap<string, PromptItemRow>;
}

/**
 * Starts one host read of the profiles whose sessions have a prompt or a held call to judge, and returns without waiting for it.
 * Nothing to judge → no call; a read still running → this pass starts none and the next one tries again.
 */
export async function startPromptCheck(check: PromptCheck): Promise<void> {
  const [sessions, heldSessions] = await Promise.all([findWatchedSessions(check), findHeldSessions(heldCalls.findWaits(), check.scopeWhere)]);
  if (sessions.length + heldSessions.length === 0) return;
  check.hostState.start(
    [...sessions, ...heldSessions].map((session) => session.configDir),
    (listings) => putVerdicts(check, sessions, listings),
    (configDir, listing) => putHeldVerdicts(heldSessions, configDir, listing),
  );
}

/**
 * The looks at the host in a new held call's first seconds, one at a time; the sweep's passes look at it afterwards.
 * A call inside an agent that none of them confirms is let go when they end, whatever became of the host's program.
 */
export class HeldCallWatchService {
  private readonly hostState: HostStateProvider;
  /** By call id, while its first seconds run. */
  private readonly windows = new Map<string, NodeJS.Timeout>();
  private nextLook: NodeJS.Timeout | null = null;

  /** @param hostProgramPath - as HostStateProvider's; a call of the host's program gets no longer than the window it serves */
  constructor(hostProgramPath: string | null) {
    this.hostState = new HostStateProvider(hostProgramPath, HELD_CALL_LIMIT.CONFIRM_MS);
  }

  watch(id: string): void {
    this.windows.set(id, setTimeout(() => this.endWindow(id), HELD_CALL_LIMIT.CONFIRM_MS).unref());
    if (this.nextLook === null) this.look();
  }

  /** Ends a running look; nothing is looked at or let go afterwards. */
  async stop(): Promise<void> {
    for (const timer of this.windows.values()) clearTimeout(timer);
    this.windows.clear();
    if (this.nextLook !== null) clearTimeout(this.nextLook);
    await this.hostState.stop();
  }

  private endWindow(id: string): void {
    this.windows.delete(id);
    const wait = heldCalls.findWaits().find((held) => held.id === id);
    if (wait !== undefined && wait.agentId !== null && wait.seenMs === null) heldCalls.close(id, "unconfirmed");
  }

  private look(): void {
    const waits = heldCalls.findWaits().filter((wait) => this.windows.has(wait.id) && wait.seenMs === null);
    this.nextLook = waits.length === 0 ? null : setTimeout(() => this.look(), LOOK_GAP_MS).unref();
    if (waits.length > 0) void startHeldCheck(this.hostState, waits);
  }
}

/**
 * One agent's own end event → its report and its open item go; the item is found without its report too, as after a restart.
 * An agent nobody named is never the one that ended → its item is left to the listing and the session's end.
 * @returns the report's id; null when the agent had none
 */
export async function endAgentPrompt(sessionId: string, agentId: string | null): Promise<string | null> {
  const reportId = permissionPrompts.deleteAgent(sessionId, agentId);
  await withdrawPromptItems({ sessionId, promptAgentId: agentId, hasCall: true });
  return reportId;
}

/** The session ended → every agent's report and open item go with it. */
export async function endSessionPrompts(sessionId: string): Promise<void> {
  permissionPrompts.deleteSession(sessionId);
  await withdrawPromptItems({ sessionId });
}

/** The prompts of sessions whose end no deregister told of: crashed, or replaced by another id. */
export async function endExitedSessionPrompts(scopeWhere: PromptCheck["scopeWhere"]): Promise<void> {
  const reportedIds = permissionPrompts.findAll().map((report) => report.sessionId);
  const exited = await getPrisma().queueSession.findMany({
    where: { AND: [scopeWhere, { state: "exited", OR: [{ sessionId: { in: reportedIds } }, { items: { some: OPEN_PROMPT } }] }] },
    select: { sessionId: true },
    take: READ_LIMIT,
  });
  for (const { sessionId } of exited) await endSessionPrompts(sessionId);
}

async function findWatchedSessions({ now, scopeWhere, isStart }: PromptCheck): Promise<WatchedSession[]> {
  const dueIds = permissionPrompts.findAll().flatMap((report) => (isDue(report, now()) ? [report.sessionId] : []));
  const watched: Prisma.QueueSessionWhereInput = isStart ? {} : { OR: [{ sessionId: { in: dueIds } }, { items: { some: OPEN_PROMPT } }] };
  const rows = await getPrisma().queueSession.findMany({
    where: { AND: [scopeWhere, watched, { state: { in: ["live", "stale"] } }] },
    select: WATCHED_COLUMNS,
    take: READ_LIMIT,
  });
  return rows.map(toWatchedSession);
}

/**
 * In any state: a reported end may be forged, and it must not keep a hold from being looked at.
 * In the calls' order, the oldest first → within one look, a newer call's hanging profile keeps no older call waiting.
 */
async function findHeldSessions(waits: readonly HeldWait[], scopeWhere: PromptCheck["scopeWhere"] = {}): Promise<WatchedSession[]> {
  if (waits.length === 0) return [];
  const rows = await getPrisma().queueSession.findMany({
    where: { AND: [scopeWhere, { sessionId: { in: waits.map((wait) => wait.sessionId) } }] },
    select: WATCHED_COLUMNS,
    take: HELD_CALL_LIMIT.MACHINE.CALLS,
  });
  const sessions = new Map(rows.map((row) => [row.sessionId, toWatchedSession(row)]));
  return waits.flatMap((wait) => sessions.get(wait.sessionId) ?? []);
}

function toWatchedSession(row: Prisma.QueueSessionGetPayload<{ select: typeof WATCHED_COLUMNS }>): WatchedSession {
  return { sessionId: row.sessionId, configDir: row.isConfigDirSet ? row.configDir : null };
}

/** A read still running → this one is skipped and the next look tries again. */
async function startHeldCheck(hostState: HostStateProvider, waits: readonly HeldWait[]): Promise<void> {
  try {
    const sessions = await findHeldSessions(waits);
    hostState.start(
      sessions.map((session) => session.configDir),
      async () => undefined,
      (configDir, listing) => putHeldVerdicts(sessions, configDir, listing),
    );
  } catch (error) {
    logger.warn({ err: error }, "held calls not looked at — their sessions could not be read");
  }
}

/** Judges each call of the profile's sessions as the store holds it now; one that opened during the read is too new for this listing. */
function putHeldVerdicts(sessions: readonly WatchedSession[], configDir: string | null, listing: HostListing): void {
  if (listing.verdict !== "read") return;
  const sessionIds = new Set(sessions.filter((session) => session.configDir === configDir).map((session) => session.sessionId));
  for (const wait of heldCalls.findWaits()) {
    if (!sessionIds.has(wait.sessionId)) continue;
    const sessionKind = getSessionKind(listing, wait.sessionId);
    if (sessionKind !== null) heldCalls.setSessionKind(wait.id, sessionKind);
    const verdict = getHeldWaitVerdict(listing, wait);
    if (verdict === "waiting") heldCalls.setSeen(wait.id, listing.startedMs);
    if (verdict === "over") heldCalls.close(wait.id, "listing");
  }
}

async function putVerdicts(check: PromptCheck, sessions: readonly WatchedSession[], byProfile: HostListings): Promise<void> {
  const listings = new Map(sessions.map(({ sessionId, configDir }) => [sessionId, byProfile.get(configDir) ?? { verdict: "unreadable" as const }]));
  const reading: PromptReading = { check, listings, items: await findPromptItems([...listings.keys()]) };
  const reportIds = new Set([...getHeldIds(listings), ...reading.items.keys()]);
  const outcomes: VerdictOutcome[] = [];
  const failures: VerdictFailure[] = [];
  for (const reportId of reportIds) {
    // contained to its own report → text a local program chose never keeps another prompt from being judged
    await putVerdict(reportId, reading).then(
      (outcome) => void outcomes.push(outcome),
      (error: unknown) => void failures.push({ reportId, error }),
    );
  }
  const closedCount = outcomes.filter((outcome) => outcome === "closed").length;
  const cappedCount = outcomes.filter((outcome) => outcome === "capped").length;
  if (closedCount > 0) logger.info({ closedCount }, "permission prompt items withdrawn — the host shows their prompts closed");
  if (cappedCount > 0) logger.warn({ cappedCount }, "permission prompts not shown — the open prompt items are at their session or machine cap");
  logFailures(failures);
  if (check.isStart) putUnreported(reading);
}

// One line per pass; the first error stands for the rest
function logFailures(failures: readonly VerdictFailure[]): void {
  const first = failures[0];
  if (first !== undefined) logger.warn({ ...getErrorFacts(first.error), reportIds: failures.map((failure) => failure.reportId) }, "permission prompt verdicts failed — their prompts are judged again on the next pass");
}

/** Open prompt items of these sessions, and the closed ones whose report is still held, by report id. */
async function findPromptItems(sessionIds: string[]): Promise<Map<string, PromptItemRow>> {
  const heldIds = permissionPrompts.findAll().map((report) => report.id);
  const rows = await getPrisma().queueItem.findMany({
    where: { sessionId: { in: sessionIds }, OR: [OPEN_PROMPT, { promptReportId: { in: heldIds } }] },
    select: { sessionId: true, status: true, askedAt: true, promptReportId: true, promptAgentId: true, promptAgentType: true, promptCalls: true, promptConfirmedAt: true },
    take: READ_LIMIT,
  });
  return new Map(rows.flatMap((row) => (row.promptReportId === null ? [] : [[row.promptReportId, row]])));
}

function getHeldIds(listings: PromptReading["listings"]): string[] {
  return permissionPrompts.findAll().flatMap((report) => (listings.has(report.sessionId) ? [report.id] : []));
}

async function putVerdict(reportId: string, reading: PromptReading): Promise<VerdictOutcome> {
  const entry = findEntry(reportId, reading.items);
  const listing = entry === null ? undefined : reading.listings.get(entry.report.sessionId);
  if (entry === null || listing === undefined) return "kept";
  if (entry.item === null && !isDue(entry.report, reading.check.now())) return "kept";
  const verdict = getEntryVerdict(entry, listing, reading.items);
  if (verdict !== "over") return putItem(entry, verdict === "waiting" && listing.verdict === "read" ? listing.startedAt : null, reading.check.scopeWhere);
  permissionPrompts.delete(reportId);
  return closeItem(reportId);
}

async function putItem({ report, item }: PromptEntry, confirmedAt: Date | null, scopeWhere: PromptCheck["scopeWhere"]): Promise<VerdictOutcome> {
  if (permissionPrompts.find(report.id) === null) {
    // these calls are the item's own, read earlier in the pass → written back they would undo a press recorded since
    if (confirmedAt !== null) await putPromptItemConfirmed(report.id, confirmedAt);
    return "kept";
  }
  if (item === null && !(await hasItemRoom(report, scopeWhere))) return "capped";
  await putPromptItem(report, confirmedAt);
  // an end that arrived while the item was being written found nothing to withdraw
  return permissionPrompts.find(report.id) === null ? closeItem(report.id) : "kept";
}

async function closeItem(reportId: string): Promise<VerdictOutcome> {
  return (await withdrawPromptItems({ promptReportId: reportId })) > 0 ? "closed" : "kept";
}

/** Counted in the database: a restart empties the store and leaves the items. The agent's own earlier item gives its place to the new one. */
async function hasItemRoom(report: PromptItemReport, scopeWhere: PromptCheck["scopeWhere"]): Promise<boolean> {
  const rows = await getPrisma().queueItem.findMany({
    where: { AND: [scopeWhere, OPEN_PROMPT] },
    select: { sessionId: true, promptAgentId: true, promptCalls: true },
    take: PROMPT_LIMIT.MACHINE_AGENTS + 1,
  });
  const others = rows.filter((row) => !isSameAgent(row, report));
  return others.length < PROMPT_LIMIT.MACHINE_AGENTS && others.filter((row) => row.sessionId === report.sessionId).length < PROMPT_LIMIT.SESSION_AGENTS;
}

function isSameAgent(row: Pick<PromptItemRow, "sessionId" | "promptAgentId" | "promptCalls">, { sessionId, agent, calls }: PromptItemReport): boolean {
  if (row.sessionId !== sessionId || row.promptAgentId !== (agent?.id ?? null)) return false;
  return (storedCallsSchema.parse(row.promptCalls).length > 0) === (calls.length > 0);
}

// The store's report first: it may hold a newer call than the row, or be gone since the read began
function findEntry(reportId: string, items: PromptReading["items"]): PromptEntry | null {
  const item = items.get(reportId) ?? null;
  const report = permissionPrompts.find(reportId) ?? (item === null ? null : toItemReport(reportId, item));
  return report === null ? null : { report, item };
}

function toItemReport(reportId: string, item: PromptItemRow): PromptItemReport {
  return {
    id: reportId,
    sessionId: item.sessionId,
    agent: item.promptAgentId === null ? null : { id: item.promptAgentId, type: item.promptAgentType ?? "" },
    calls: storedCallsSchema.parse(item.promptCalls).map((call) => ({ ...call, reportedAt: new Date(call.reportedAt) })),
    openedAt: item.askedAt,
  };
}

function getEntryVerdict(entry: PromptEntry, listing: HostListing, items: PromptReading["items"]): ReturnType<typeof getWaitVerdict> {
  const { report } = entry;
  return getWaitVerdict(listing, {
    sessionId: report.sessionId,
    agentId: report.agent?.id ?? null,
    tools: report.calls.map((call) => call.tool),
    newestCallAt: getNewestAt(report),
    isAlone: isWaitingAlone(entry, items),
  });
}

/** When a listing last showed the wait: the item's confirmed time, or before it has one the time the start pass found it. */
function getListedAt({ report, item }: PromptEntry): Date | null {
  if (item !== null && item.promptConfirmedAt !== null) return item.promptConfirmedAt;
  return permissionPrompts.find(report.id)?.promptId === null ? report.openedAt : null;
}

function isWaitingAlone(entry: PromptEntry, items: PromptReading["items"]): boolean {
  const { report } = entry;
  const held = permissionPrompts.findAll();
  const openItems = [...items.values()].filter((other) => other.status === "open").map((other) => ({ id: other.promptReportId, sessionId: other.sessionId }));
  if ([...held, ...openItems].some((other) => other.sessionId === report.sessionId && other.id !== report.id)) return false;
  const sharedAt = held.find((own) => own.id === report.id)?.sharedAt ?? null;
  const listedAt = getListedAt(entry);
  return sharedAt === null || (listedAt !== null && listedAt.getTime() - sharedAt.getTime() >= LISTING_LIMIT.LAG_MS);
}

/** Held as opened now, since the host does not say when: a later pass raises it if the wait still stands. */
function putUnreported({ listings, items }: PromptReading): void {
  const known = new Set([...permissionPrompts.findAll(), ...[...items.values()].filter((item) => item.status === "open")].map((entry) => entry.sessionId));
  for (const [sessionId, listing] of listings) {
    if (listing.verdict !== "read" || known.has(sessionId) || !isAtPrompt(listing, sessionId)) continue;
    permissionPrompts.openListed(sessionId, listing.startedAt);
  }
}

function isDue(report: PromptItemReport, now: Date): boolean {
  return now.getTime() - getNewestAt(report).getTime() >= PROMPT_RAISE_MS;
}
