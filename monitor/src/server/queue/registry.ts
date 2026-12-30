// Session registry writes: register (live + replaced rule + marker clear), deregister (exited + pid-gated marker clear) and the name go-live pass.
// Lock order shared with every queue transaction: registry rows (ascending session id) before any item row.

import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { type Prisma, type QueueItemStatus, QueueItemWithdrawReason, type QueuePermissionHint, type QueueSessionExitReason, type QueueSessionState } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { errnoCode } from "../errno.js";
import { queueChanges } from "./changes.js";
import { hasEnvelopeToken } from "./envelope.js";
import { QueueEnvironmentError, QueueRequestError } from "./errors.js";
import { isRefusedName } from "./name-rule.js";
import { getProcessStartTime } from "./process-start-time.js";
import type { DeregisterBody, NameUpdateBody, PERMISSION_HINTS, RegisterBody } from "./schemas.js";

const DEFAULT_PROFILE_LABEL = "default";
const DEFAULT_CONFIG_DIR_NAME = ".claude";
// $HOME/.claude or $HOME/.claude-<name>; the label column is varchar(64)
const CONFIG_DIR_NAME = /^\.claude(-[A-Za-z0-9._-]{1,56})?$/;
const CONFINED_SOCKET_PATH = /^(?:\/private)?\/tmp\/cc-socks\/([1-9][0-9]{0,9})\.sock$/;
const NAME_REFUSED_REASON =
  "a session name may not claim the owner, the system, the monitor or a verified party, copy the page's own words, look like a session id, or carry an invisible character — choose another name";
// Named rows the go-live pass reads per page (cursor on session id)
const NAME_PASS_PAGE = 500;
/** Awaiting ids a register reply carries at most (newest kept). */
export const AWAITING_IDS_LIMIT = 200;
// Defined here, not in the owner views → registry stays below delivery/owner-views, no import cycle
export const TERMINAL: QueueItemStatus[] = ["delivered", "seen", "withdrawn"];
/** What a session's end moves toward a resume, beside a claim in flight. */
export const EXITED_MOVABLE: QueueItemStatus[] = ["answered", "unacked", "held", "expired"];
/** Every status a settlement can move (getSettledStatus, a relay's lapse). */
export const SETTLEABLE: QueueItemStatus[] = ["delivering", ...EXITED_MOVABLE];
/** Waiting on an ack deadline: a claim in flight, or a socket-era held receipt nothing else moves on a live row. */
export const ACK_WAITING: QueueItemStatus[] = ["delivering", "held"];
/** An item awaits its session's answer: a decision, never a report; atrium-queue.bats binds the CLI's post-time marks to it */
export const AWAITING_WHERE = { kind: "decision" } satisfies Prisma.QueueItemWhereInput;
// Sweep passes in a row (scheduler.ts → SWEEP_INTERVAL_MS) a live session's probe fails before the owner views call it stale
const STALE_AFTER_FAILED_PROBES = 20;
const REOFFER = {
  // Missed deliveries of one attempt before the queue stops offering the item by itself
  MISSES_MAX: 3,
  // How long after its answer an approval is still offered again by itself
  APPROVAL_LIMIT_MS: 60 * 60_000,
} as const;
/** Whether a session is told that its item was withdrawn for this reason → a reason not sorted here fails the build. */
const IS_NOTICE_REASON: Record<QueueItemWithdrawReason, boolean> = {
  monitor_request_gone: true,
  owner_removed: true,
  owner_sent_on: true,
  // the monitor raised the item by itself → its session asked nothing and waits for nothing
  prompt_closed: false,
};
/** The withdrawal notices a session has not acked, for claim, count, wake and ack alike; an allowlist → a stored reason this build does not know is no notice. */
export const UNACKED_NOTICE_WHERE = {
  status: "withdrawn",
  withdrawReason: { in: Object.values(QueueItemWithdrawReason).filter((reason) => IS_NOTICE_REASON[reason]) },
  deliveredAt: null,
} satisfies Prisma.QueueItemWhereInput;

const PERMISSION_HINT_COLUMN: Record<(typeof PERMISSION_HINTS)[number], QueuePermissionHint> = {
  default: "default",
  acceptEdits: "accept_edits",
  auto: "auto",
  bypassPermissions: "bypass_permissions",
  dontAsk: "dont_ask",
  plan: "plan",
};

export interface LockedSession {
  pid: number;
  state: string;
}

export interface LockedSessionRow {
  sessionId: string;
  state: string;
  exitReason: string | null;
  isProbe: boolean;
}

interface SessionFacts {
  cwd: string;
  worktreeRoot: string | null;
  configDir: string | null;
  processStartTime: string;
  /** undefined → the register sent none, so the stored path stays */
  transcriptPath?: string | null;
}

/** pid + `ps` start time: together they name one process across pid reuse. */
interface ProcessIdentity {
  pid: number;
  startTime: string;
}

// session id → its failed probes in a row; in memory only → a monitor restart counts from zero
let failedProbeCount = new Map<string, number>();

/** Records one pass's failed probes: each named session's count grows by one, every other session's count ends. */
export function putFailedProbes(sessionIds: string[]): void {
  failedProbeCount = new Map(sessionIds.map((sessionId) => [sessionId, (failedProbeCount.get(sessionId) ?? 0) + 1]));
}

/**
 * The state the owner views show: stale for a live session whose probes keep failing.
 * Shown, never stored → a stored stale refuses the session's own wait and takes it off the relay list.
 */
export function getShownState(sessionId: string, storedState: string): string {
  const isUnreadable = (failedProbeCount.get(sessionId) ?? 0) >= STALE_AFTER_FAILED_PROBES;
  return storedState === "live" && isUnreadable ? "stale" : storedState;
}

/** Locks one registry row for the transaction; null when the session id is unknown. */
export async function lockSession(tx: Prisma.TransactionClient, sessionId: string): Promise<LockedSession | null> {
  const rows = await tx.$queryRaw<LockedSession[]>`
    SELECT "pid", "state"::text AS "state" FROM "monitor"."queue_sessions" WHERE "session_id" = ${sessionId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

/** Unlocked read, so the state may change right after; null when the session id is unknown. */
export async function findSessionState(sessionId: string): Promise<QueueSessionState | null> {
  const session = await getPrisma().queueSession.findUnique({ where: { sessionId }, select: { state: true } });
  return session?.state ?? null;
}

/** Nearest directory (the cwd itself or an ancestor) holding a `.git` entry; null outside every worktree. */
export async function findWorktreeRoot(cwd: string): Promise<string | null> {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (await hasGitEntry(dir)) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

/** What getDeliveryState reads of an item: an aborted or failed resume was never handed over → neither a miss nor an open window. */
export const DELIVERY_RULE_SELECT = {
  status: true,
  isApprovalClass: true,
  answeredAt: true,
  nextAttempt: true,
  deliveries: { where: { result: "sent" }, select: { route: true, attempt: true, ackDeadlineAt: true } },
} satisfies Prisma.QueueItemSelect;

type DeliveryRuleItem = Prisma.QueueItemGetPayload<{ select: typeof DELIVERY_RULE_SELECT }>;

/** Answered approvals with an unacknowledged delivery of any attempt → a pre-filter; getDeliveryState decides on the current attempt. */
export const REOFFERED_APPROVAL_WHERE = {
  status: "answered",
  isApprovalClass: true,
  deliveries: { some: DELIVERY_RULE_SELECT.deliveries.where },
} satisfies Prisma.QueueItemWhereInput;

/** What an item's deliveries say at one moment (getDeliveryState). */
export interface DeliveryState {
  /** a delivery may still be acked in time */
  isWindowOpen: boolean;
  isResumeWindowOpen: boolean;
  /** `lastAt`: when the last missed one's ack window closed; null without a miss */
  misses: { count: number; lastAt: Date | null };
  /** missed REOFFER.MISSES_MAX times or more; each return of the session adds one delivery past it */
  isSpent: boolean;
  /** an approval past its limit with an unacknowledged delivery, its window over or not; an unknown answer time counts as past it */
  isApprovalOverdue: boolean;
}

/** `wake`: a wait poll or the listener's count, which a claimable item ends · `plain`: a pull or a count the session makes by itself. */
export type ClaimableRead = "wake" | "plain";

/** Items one session's read finds claimable (getClaimableWhere): every kind and withdrawal notice, and the peers' relays and the notices among them. */
export interface WaitingCount {
  answeredWaiting: number;
  relayWaiting: number;
  noticeWaiting: number;
}

export interface RegisterResult extends WaitingCount {
  /** this session's non-terminal items that expect an owner answer, newest first → the lib re-derives its awaiting marks */
  awaitingItemIds: number[];
}

/**
 * Registers a session live: marks a same-process row under another id replaced, clears the session marker
 * and returns the session's resume-pending items to answered. A return settles the items as an exited row's first
 * → the same offer whether or not a sweep pass ran since the session ended; no relay lapses here, its session is back.
 */
export async function registerSession(body: RegisterBody, homeDir: string): Promise<RegisterResult> {
  const facts = await getSessionFactsOrThrow(body, homeDir);
  const identity: ProcessIdentity = { pid: body.pid, startTime: facts.processStartTime };
  const result = await getPrisma().$transaction(async (tx) => {
    const replacedIds = await findReplacedSessionIds(tx, body.sessionId, identity);
    await lockSessions(tx, [body.sessionId, ...replacedIds]);
    const now = new Date();
    if (await isReturn(tx, body.sessionId, identity)) await putSettledItems(tx, body.sessionId, true, now);
    await putLiveSession(tx, body, facts);
    await markReplaced(tx, replacedIds, identity);
    await tx.queueItem.updateMany({ where: { sessionId: body.sessionId, status: "resume_pending" }, data: { status: "answered" } });
    return { ...(await getWaitingCount(tx, body.sessionId, now, "plain")), awaitingItemIds: await findAwaitingItemIds(tx, body.sessionId) };
  });
  queueChanges.publish();
  return result;
}

/** The stored row has exited or names another process; false for a register its own live process repeats → that adds no delivery. */
async function isReturn(tx: Prisma.TransactionClient, sessionId: string, identity: ProcessIdentity): Promise<boolean> {
  const row = await tx.queueSession.findUnique({ where: { sessionId }, select: { state: true, pid: true, processStartTime: true } });
  if (row === null) return false;
  return row.state === "exited" || row.pid !== identity.pid || row.processStartTime !== identity.startTime;
}

/**
 * Moves one session's items by the settle rule, for a sweep pass and a session's return alike; the caller holds the session's row lock.
 * @returns how many items it moved
 */
export async function putSettledItems(tx: Prisma.TransactionClient, sessionId: string, isExited: boolean, now: Date): Promise<number> {
  const items = await tx.queueItem.findMany({
    where: { sessionId, status: { in: SETTLEABLE } },
    select: { id: true, kind: true, ...DELIVERY_RULE_SELECT },
  });
  let movedCount = 0;
  for (const item of items) {
    // a relay never moves toward a resume → settled as on a live row
    const status = getSettledStatus(item, isExited && item.kind !== "relay", now);
    if (status === null) continue;
    const moved = await tx.queueItem.updateMany({ where: { id: item.id, status: item.status }, data: { status } });
    movedCount += moved.count;
  }
  return movedCount;
}

/**
 * - live or stale row, delivering or held with no ack window open → answered, so the next pull claims it again under a new msg id
 * - the same item, its offers spent or its approval overdue → unacked (Resend open, a late ack still delivers); an overdue approval waiting as answered too
 * - delivering on an exited row → resume-pending, except inside a resume's window (its attempt is in flight)
 * - answered · unacked · held · expired on an exited row → resume-pending
 */
function getSettledStatus(item: DeliveryRuleItem, isExited: boolean, now: Date): QueueItemStatus | null {
  const delivery = getDeliveryState(item, now);
  if (isExited) return item.status === "delivering" && delivery.isResumeWindowOpen ? null : "resume_pending";
  if (item.status === "answered") return delivery.isApprovalOverdue ? "unacked" : null;
  if (!ACK_WAITING.includes(item.status) || delivery.isWindowOpen) return null;
  return delivery.isSpent || delivery.isApprovalOverdue ? "unacked" : "answered";
}

/** The register pointer line and the listener poll share this count → both name relays and withdrawal notices apart from owner items. */
export async function getWaitingCount(tx: Prisma.TransactionClient, sessionId: string, now: Date, read: ClaimableRead): Promise<WaitingCount> {
  const where = await getClaimableWhere(tx, sessionId, now, read);
  const [answeredWaiting, relayWaiting, noticeWaiting] = await Promise.all([
    tx.queueItem.count({ where }),
    tx.queueItem.count({ where: { ...where, kind: "relay" } }),
    tx.queueItem.count({ where: { AND: [where, UNACKED_NOTICE_WHERE] } }),
  ]);
  return { answeredWaiting, relayWaiting, noticeWaiting };
}

/** What one session's pull claims: its answered items and its unacked withdrawal notices (the monitor's or the owner's), less the withheld ones. */
export async function getClaimableWhere(tx: Prisma.TransactionClient, sessionId: string, now: Date, read: ClaimableRead): Promise<Prisma.QueueItemWhereInput> {
  return { sessionId, OR: [{ status: "answered" }, UNACKED_NOTICE_WHERE], id: { notIn: await findWithheldIds(tx, sessionId, now, read) } };
}

async function findWithheldIds(tx: Prisma.TransactionClient, sessionId: string, now: Date, read: ClaimableRead): Promise<bigint[]> {
  const items = await tx.queueItem.findMany({
    where: { sessionId, OR: [REOFFERED_APPROVAL_WHERE, { ...UNACKED_NOTICE_WHERE, deliveries: { some: DELIVERY_RULE_SELECT.deliveries.where } }] },
    select: { id: true, ...DELIVERY_RULE_SELECT },
  });
  return items.filter((item) => isWithheld(item, now, read)).map((item) => item.id);
}

/**
 * - answered: an overdue approval, until a sweep pass moves it to unacked
 * - notice: it stays withdrawn → its own open window, not a status move, holds the claim; a spent one wakes no waiting session
 */
function isWithheld(item: DeliveryRuleItem, now: Date, read: ClaimableRead): boolean {
  const delivery = getDeliveryState(item, now);
  if (item.status === "answered") return delivery.isApprovalOverdue;
  return delivery.isWindowOpen || (read === "wake" && delivery.isSpent);
}

/** Items with a missed delivery of any attempt → a pre-filter; getDeliveryState decides on the current attempt. */
export function buildMissedWhere(now: Date) {
  return { deliveries: { some: { ...DELIVERY_RULE_SELECT.deliveries.where, ackDeadlineAt: { lte: now } } } } satisfies Prisma.QueueItemWhereInput;
}

/**
 * The one reading of an item's deliveries, over its current attempt: a window is open while a deadline is ahead, a miss is a deadline passed.
 * A write that follows needs the item read under its session's row lock.
 */
export function getDeliveryState(item: DeliveryRuleItem, now: Date): DeliveryState {
  const current = item.deliveries.filter((delivery) => delivery.attempt === item.nextAttempt);
  const open = current.filter((delivery) => delivery.ackDeadlineAt > now);
  const missed = current.filter((delivery) => delivery.ackDeadlineAt <= now);
  return {
    isWindowOpen: open.length > 0,
    isResumeWindowOpen: open.some((delivery) => delivery.route === "resume"),
    misses: { count: missed.length, lastAt: getLastDeadline(missed) },
    isSpent: missed.length >= REOFFER.MISSES_MAX,
    isApprovalOverdue: current.length > 0 && isPastApprovalLimit(item, now),
  };
}

function getLastDeadline(deliveries: DeliveryRuleItem["deliveries"]): Date | null {
  return deliveries.reduce<Date | null>((last, { ackDeadlineAt }) => (last === null || ackDeadlineAt > last ? ackDeadlineAt : last), null);
}

function isPastApprovalLimit({ isApprovalClass, answeredAt }: Pick<DeliveryRuleItem, "isApprovalClass" | "answeredAt">, now: Date): boolean {
  return isApprovalClass && (answeredAt === null || now.getTime() - answeredAt.getTime() > REOFFER.APPROVAL_LIMIT_MS);
}

/**
 * True when a delivery of a withdrawn item carried its notice: the owner's withdrawal moves the item to a new attempt,
 * so a delivery of an earlier one carried the answer or order the owner then withdrew.
 */
export function isNoticeDelivery({ attempt, item }: { attempt: number; item: { nextAttempt: number } }): boolean {
  return attempt === item.nextAttempt;
}

/**
 * Name-only update from the row's own process: the derived name under the register's name rules, no other column touched
 * → none of a full register's side effects (marker clear, cwd, permission hint, replaced rows).
 * @throws QueueRequestError 404 unknown_session · 409 not_session_process when the row is not live for this pid and start time
 */
export async function putSessionName(body: NameUpdateBody): Promise<void> {
  const startTime = await getProcessStartTime(body.pid);
  const isSaved = await getPrisma().$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<LockedSession & { processStartTime: string }>>`
      SELECT "pid", "state"::text AS "state", "process_start_time" AS "processStartTime"
      FROM "monitor"."queue_sessions" WHERE "session_id" = ${body.sessionId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new QueueRequestError(404, "unknown_session", "session not registered");
    if (row.state !== "live" || row.pid !== body.pid || row.processStartTime !== startTime) {
      throw new QueueRequestError(409, "not_session_process", "only the session's own live process may update its name");
    }
    const nameUpdate = await getNameUpdate(tx, body);
    if (nameUpdate.name === undefined) return false;
    await tx.queueSession.update({ where: { sessionId: body.sessionId }, data: nameUpdate });
    return true;
  });
  if (isSaved) queueChanges.publish();
}

export interface DeregisterResult {
  /** false when another process's pid only cleared the marker → the session stays live, so the lib keeps its awaiting marks */
  isEnded: boolean;
}

/**
 * Deregisters a session (SessionEnd). Only a pid other than the stored one clears the session marker:
 * under the marker the row still stores the old, dead process's pid.
 */
export async function deregisterSession(body: DeregisterBody): Promise<DeregisterResult> {
  const callerPid = getDeregisterPid(body);
  const { isSaved, ...result } = await getPrisma().$transaction(async (tx) => {
    const session = await lockSession(tx, body.sessionId);
    if (session === null) throw new QueueRequestError(404, "unknown_session", "session not registered");
    const isOtherProcess = callerPid !== null && callerPid !== session.pid;
    const data = buildDeregisterUpdate(session, isOtherProcess);
    const isSaved = Object.keys(data).length > 0;
    if (isSaved) await tx.queueSession.update({ where: { sessionId: body.sessionId }, data });
    return { isEnded: !isOtherProcess, isSaved };
  });
  if (isSaved) queueChanges.publish();
  return result;
}

/**
 * - another process's pid → marker cleared; on a live or stale row the state stays (that process's end proves nothing here)
 * - stored pid or no pid → a live or stale row ends, last seen now; an exited row keeps its reason and time
 */
function buildDeregisterUpdate(session: LockedSession, isOtherProcess: boolean): Prisma.QueueSessionUpdateInput {
  if (isOtherProcess) return { resumeAwaitingRegisterAt: null };
  if (session.state === "exited") return {};
  return { state: "exited", exitReason: "ended", lastSeenAt: new Date() };
}

function getDeregisterPid(body: DeregisterBody): number | null {
  if (body.pid !== undefined) return body.pid;
  if (body.socketPath === undefined) return null;
  const match = CONFINED_SOCKET_PATH.exec(body.socketPath);
  if (match === null) throw new QueueRequestError(400, "invalid_socket_path", "socket path is not a cc-socks/<pid>.sock path");
  return Number(match[1]);
}

/** Rows a refused-name read counts per session state: live · stale · an exited row's exit reason. */
export type RefusedNameCounts = Record<Exclude<QueueSessionState, "exited"> | QueueSessionExitReason, number>;

interface NamedSessionRow {
  sessionId: string;
  name: string;
  isNameExplicit: boolean;
  state: QueueSessionState;
  exitReason: QueueSessionExitReason | null;
}

/**
 * Go-live pass (server start, before the queue routes listen): every row in any state whose stored name the name rule
 * refuses loses its name and explicit flag; its id, items and relays stay, so the session may register a permitted name.
 * Idempotent: a cleared row holds no name. Each write is guarded by the name read → a rename in between is kept.
 * @param scope - only these session ids (tests); absent → every row
 * @returns the cleared row count
 */
export async function clearRefusedNames(scope?: { sessionIds: string[] }): Promise<number> {
  const rows = await findRefusedNameRows(scope);
  if (rows.length === 0) return 0;
  const cleared = await getPrisma().queueSession.updateMany({
    where: { OR: rows.map(({ sessionId, name }) => ({ sessionId, name })) },
    data: { name: null, isNameExplicit: false },
  });
  return cleared.count;
}

/** Dry form of clearRefusedNames for the deploy's check of the live rows: counts only, no write, no name. */
export async function getRefusedNameCounts(scope?: { sessionIds: string[] }): Promise<RefusedNameCounts> {
  const counts: RefusedNameCounts = { live: 0, stale: 0, ended: 0, dead: 0, replaced: 0 };
  for (const row of await findRefusedNameRows(scope)) counts[getCountKey(row)] += 1;
  return counts;
}

async function findRefusedNameRows(scope: { sessionIds: string[] } | undefined): Promise<NamedSessionRow[]> {
  const refused: NamedSessionRow[] = [];
  for (let after: string | undefined; ; ) {
    const page = await findNamedSessionPage(scope, after);
    refused.push(...page.filter((row) => isRefusedName(row.name, row.isNameExplicit ? "explicit" : "derived")));
    if (page.length < NAME_PASS_PAGE) return refused;
    after = page.at(-1)?.sessionId;
  }
}

async function findNamedSessionPage(scope: { sessionIds: string[] } | undefined, after: string | undefined): Promise<NamedSessionRow[]> {
  const rows = await getPrisma().queueSession.findMany({
    where: { name: { not: null }, AND: [scope === undefined ? {} : { sessionId: { in: scope.sessionIds } }, after === undefined ? {} : { sessionId: { gt: after } }] },
    orderBy: { sessionId: "asc" },
    take: NAME_PASS_PAGE,
    select: { sessionId: true, name: true, isNameExplicit: true, state: true, exitReason: true },
  });
  return rows.flatMap((row) => (row.name === null ? [] : [{ ...row, name: row.name }]));
}

// exited ⇔ exit reason set (queue_sessions_exit_reason_check) → an exited row counts under its reason
function getCountKey(row: NamedSessionRow): keyof RefusedNameCounts {
  if (row.state !== "exited") return row.state;
  if (row.exitReason === null) throw new Error(`session row ${row.sessionId} is exited without an exit reason`);
  return row.exitReason;
}

async function getSessionFactsOrThrow(body: RegisterBody, homeDir: string): Promise<SessionFacts> {
  const cwd = await getExistingDirectoryOrThrow(body.cwd, "cwd");
  const [worktreeRoot, configDir, processStartTime] = await Promise.all([
    findWorktreeRoot(cwd),
    body.configDir === undefined ? null : getConfigDirOrThrow(body.configDir, homeDir),
    getProcessStartTime(body.pid),
  ]);
  if (processStartTime === null) throw new QueueRequestError(400, "invalid_pid", "pid names no running process");
  if (body.transcriptPath === undefined) return { cwd, worktreeRoot, configDir, processStartTime };
  const profileDir = configDir ?? path.join(await getRealHomeOrThrow(homeDir), DEFAULT_CONFIG_DIR_NAME);
  return { cwd, worktreeRoot, configDir, processStartTime, transcriptPath: await getTranscriptPath(body.transcriptPath, body.sessionId, profileDir) };
}

/**
 * Kept only as `<config dir>/projects/<one folder>/<session id>.jsonl`, the id in any letter case, symlinks resolved;
 * anything else → null, never a refusal. The kept name is the file's own spelling → a case-sensitive disk still finds it.
 */
async function getTranscriptPath(transcriptPath: string, sessionId: string, profileDir: string): Promise<string | null> {
  const candidate = path.resolve(transcriptPath);
  const file = path.parse(candidate);
  if (file.ext !== ".jsonl" || file.name.toLowerCase() !== sessionId) return null;
  const [projectsDir, expectedDir] = await Promise.all([
    getRealPathOrNull(path.dirname(path.dirname(candidate))),
    getRealPathOrNull(path.join(profileDir, "projects")),
  ]);
  if (projectsDir === null || projectsDir !== expectedDir) return null;
  return path.join(projectsDir, path.basename(path.dirname(candidate)), path.basename(candidate));
}

async function getRealPathOrNull(candidate: string): Promise<string | null> {
  try {
    return await realpath(candidate);
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw new QueueEnvironmentError("transcript path resolve failed", { cause: error });
  }
}

async function getConfigDirOrThrow(configDir: string, homeDir: string): Promise<string> {
  const [resolved, home] = await Promise.all([getExistingDirectoryOrThrow(configDir, "configDir"), getRealHomeOrThrow(homeDir)]);
  if (path.dirname(resolved) !== home || !CONFIG_DIR_NAME.test(path.basename(resolved))) {
    throw new QueueRequestError(400, "invalid_config_dir", "config dir must resolve to $HOME/.claude or $HOME/.claude-<name>");
  }
  return resolved;
}

async function getRealHomeOrThrow(homeDir: string): Promise<string> {
  try {
    return await realpath(homeDir);
  } catch (error) {
    throw new QueueEnvironmentError("home dir resolve failed", { cause: error });
  }
}

async function getExistingDirectoryOrThrow(candidate: string, field: string): Promise<string> {
  try {
    const resolved = await realpath(candidate);
    if ((await stat(resolved)).isDirectory()) return resolved;
  } catch (error) {
    if (!isMissingPath(error)) throw new QueueEnvironmentError(`${field} resolve failed`, { cause: error });
  }
  throw new QueueRequestError(400, `invalid_${field}`, `${field} must be an existing directory`);
}

async function hasGitEntry(dir: string): Promise<boolean> {
  try {
    await lstat(path.join(dir, ".git"));
    return true;
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw new QueueEnvironmentError("worktree root lookup failed", { cause: error });
  }
}

function isMissingPath(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

async function findReplacedSessionIds(tx: Prisma.TransactionClient, sessionId: string, identity: ProcessIdentity): Promise<string[]> {
  const rows = await tx.queueSession.findMany({
    where: { pid: identity.pid, processStartTime: identity.startTime, sessionId: { not: sessionId }, state: { not: "exited" } },
    select: { sessionId: true },
  });
  return rows.map((row) => row.sessionId);
}

/** Locks the registry rows in ascending session id (the shared lock order); unknown ids are simply absent. */
export async function lockSessions(tx: Prisma.TransactionClient, sessionIds: string[]): Promise<LockedSessionRow[]> {
  return tx.$queryRaw<LockedSessionRow[]>`
    SELECT "session_id"::text AS "sessionId", "state"::text AS "state", "exit_reason"::text AS "exitReason", "is_probe" AS "isProbe"
    FROM "monitor"."queue_sessions"
    WHERE "session_id" = ANY(${sessionIds}::uuid[]) ORDER BY "session_id" FOR UPDATE`;
}

async function putLiveSession(tx: Prisma.TransactionClient, body: RegisterBody, facts: SessionFacts): Promise<void> {
  const row = {
    isConfigDirSet: facts.configDir !== null,
    configDir: facts.configDir,
    profileLabel: facts.configDir === null ? DEFAULT_PROFILE_LABEL : path.basename(facts.configDir),
    cwd: facts.cwd,
    worktreeRoot: facts.worktreeRoot,
    pid: body.pid,
    processStartTime: facts.processStartTime,
    // Retired column → cleared, else a legacy path naming the old pid fails the socket-path CHECK on the new pid
    socketPath: null,
    permissionHint: body.permissionHint === undefined ? null : PERMISSION_HINT_COLUMN[body.permissionHint],
    state: "live" as const,
    exitReason: null,
    lastSeenAt: new Date(),
    resumeAwaitingRegisterAt: null,
    isProbe: body.isProbe === true,
    ...(facts.transcriptPath === undefined ? {} : { transcriptPath: facts.transcriptPath }),
  };
  const nameUpdate = await getNameUpdate(tx, body);
  await tx.queueSession.upsert({ where: { sessionId: body.sessionId }, create: { sessionId: body.sessionId, ...row, ...nameUpdate }, update: { ...row, ...nameUpdate } });
}

/**
 * Name precedence, read under the registry row lock: an explicit name (`register --name`) always wins and is flagged;
 * a derived name (job state, transcript title — re-sent at every SessionStart) replaces only a derived or absent one;
 * neither → the stored name stays. An envelope token or the name rule (name-rule.ts) refuses an explicit name and drops a
 * derived one (a resumed session's title may quote its own envelope, and a refused register would leave it unregistered).
 * @throws QueueRequestError 400 envelope_token · 400 name_refused, whose body never carries the name
 */
async function getNameUpdate(
  tx: Prisma.TransactionClient,
  body: Pick<RegisterBody, "sessionId" | "name" | "derivedName">,
): Promise<{ name?: string; isNameExplicit?: boolean }> {
  if (body.name !== undefined && hasEnvelopeToken(body.name)) throw new QueueRequestError(400, "envelope_token", "a session name may not carry an envelope token");
  if (body.name !== undefined && isRefusedName(body.name, "explicit")) throw new QueueRequestError(400, "name_refused", NAME_REFUSED_REASON);
  if (body.name !== undefined) return { name: body.name, isNameExplicit: true };
  if (body.derivedName === undefined || hasEnvelopeToken(body.derivedName) || isRefusedName(body.derivedName, "derived")) return {};
  const stored = await tx.queueSession.findUnique({ where: { sessionId: body.sessionId }, select: { isNameExplicit: true } });
  return stored?.isNameExplicit === true ? {} : { name: body.derivedName, isNameExplicit: false };
}

// Re-checked under the lock: the pre-lock read may be stale
async function markReplaced(tx: Prisma.TransactionClient, sessionIds: string[], identity: ProcessIdentity): Promise<void> {
  if (sessionIds.length === 0) return;
  await tx.queueSession.updateMany({
    where: { sessionId: { in: sessionIds }, pid: identity.pid, processStartTime: identity.startTime, state: { not: "exited" } },
    data: { state: "exited", exitReason: "replaced" },
  });
}

async function findAwaitingItemIds(tx: Prisma.TransactionClient, sessionId: string): Promise<number[]> {
  const rows = await tx.queueItem.findMany({
    where: { sessionId, status: { notIn: TERMINAL }, ...AWAITING_WHERE },
    orderBy: { id: "desc" },
    take: AWAITING_IDS_LIMIT,
    select: { id: true },
  });
  return rows.map((row) => Number(row.id));
}
