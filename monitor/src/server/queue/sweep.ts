// Database-driven sweep pass: the worktree root refresh, the stale / exited rule on live and stale rows, the automatic
// resume of exited sessions, the withdrawal of a secret-approval item whose request is gone, then overdue and exited-row
// item moves and the relay lapse. An answered item waits for its session's pull; a missed one goes back to answered.
// No delivery window lives in a process timer → a restart loses nothing.
// Every transaction touching items locks the registry row first (registry.ts lock order).

import { readdir, unlink } from "node:fs/promises";
import path from "node:path";

import type { Prisma, QueueImageType, QueueItemStatus, QueueSessionExitReason, QueueSessionState } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { errnoCode } from "../errno.js";
import { logger } from "../logger.js";
import { buildResumePayload } from "./envelope.js";
import { deleteImageFile, getImagePath, getStoredImageId, getUnusedCutoff } from "./images.js";
import { DELIVERY_RULE_SELECT, buildMissedApprovalWhere, getDeliveryState, lockSession, putFailedProbes } from "./registry.js";
import { RELAY } from "./relay.js";
import { type ResumeClaim, claimResume, findClaimableSessionIds, getRereadOutcome, putSpawnAborted, putSpawnFailed, putWorktreeRoots } from "./resume-claim.js";
import { type ResumeDeps, SESSION_ID_SHAPE, startResumeSpawn } from "./resume-spawn.js";
import { secretRequests } from "./scan-approvals.js";

export const BATCH_LIMIT = 200;
const EXITED_MOVABLE: QueueItemStatus[] = ["answered", "unacked", "held", "expired"];
// Waiting on an ack deadline: a claim in flight, or a socket-era held receipt nothing else moves on a live row
const ACK_WAITING: QueueItemStatus[] = ["delivering", "held"];

export interface SweepDeps {
  readStartTime: (pid: number) => Promise<string | null>;
  now: () => Date;
  /** Absolute queue CLI literal printed in every resume envelope. */
  cliPath: string;
  /** Socket-era messaging token copies, drained every pass. */
  tokenDir: string;
  /** Owner image folder; an upload no send claimed within the window is deleted from it. */
  imageDir: string;
  /** Limits the pass to these sessions (isolation on a shared test database); absent → every session. */
  scope?: { sessionIds: string[] };
  /** Absent → no automatic resume (no `claude` found at start). */
  resume?: ResumeDeps;
}

interface SessionProbeRow {
  sessionId: string;
  pid: number;
  processStartTime: string;
  state: QueueSessionState;
}

interface SessionFailure {
  sessionId: string;
  error: unknown;
}

interface SettleSession {
  state: QueueSessionState;
  exitReason: QueueSessionExitReason | null;
  lastSeenAt: Date;
}

interface ScanApprovalItem {
  id: bigint;
  secretRequestId: string | null;
}

const SETTLE_SELECT = { id: true, kind: true, ...DELIVERY_RULE_SELECT } satisfies Prisma.QueueItemSelect;
type SettleItem = Prisma.QueueItemGetPayload<{ select: typeof SETTLE_SELECT }>;

/** Resume claims run before the settle step → an item turned resume-pending in this pass resumes on the next one. */
export async function runSweepPass(deps: SweepDeps): Promise<void> {
  await putWorktreeRoots(getScopeWhere(deps));
  await putSessionStates(deps);
  await resumeExitedSessions(deps);
  await withdrawGoneScanApprovals(deps);
  await settleItems(deps);
}

/** Removes every session token file (nothing reads them any more), contents never read; other names stay, logged. */
export async function deleteTokenFiles(deps: SweepDeps): Promise<void> {
  const names = await getDirectoryNames(deps.tokenDir);
  const strayCount = names.filter((name) => !SESSION_ID_SHAPE.test(name)).length;
  if (strayCount > 0) logger.warn({ tokenDir: deps.tokenDir, strayCount }, "queue token dir holds non-session entries — left in place");
  const scoped = names.filter((name) => SESSION_ID_SHAPE.test(name) && (deps.scope?.sessionIds.includes(name) ?? true));
  await Promise.all(scoped.map((name) => deleteFile(path.join(deps.tokenDir, name))));
}

/**
 * Deletes each upload no send or reply claimed within the window, row first, then its file.
 * Only rows whose files sit in `imageDir` → a test's folder never reaches another suite's rows on a shared database.
 */
export async function deleteUnusedImages(deps: SweepDeps): Promise<void> {
  const ids = (await getDirectoryNames(deps.imageDir)).flatMap((name) => getStoredImageId(name) ?? []);
  if (ids.length === 0) return;
  // ponytail: a file whose row insert failed and whose unlink also failed stays; add an mtime-aged orphan pass if one ever shows
  const deleted = await getPrisma().$queryRaw<Array<{ id: string; type: QueueImageType }>>`
    DELETE FROM "monitor"."queue_images"
    WHERE "id" = ANY(${ids}::uuid[]) AND "used_at" IS NULL AND "created_at" <= ${getUnusedCutoff(deps.now())}
    RETURNING "id"::text AS "id", "type"`;
  await Promise.all(deleted.map((row) => deleteImageFile(getImagePath(deps.imageDir, row.id, row.type))));
  if (deleted.length > 0) logger.info({ count: deleted.length }, "queue unused images deleted");
}

function getScopeWhere(deps: SweepDeps): { sessionId?: { in: string[] } } {
  return deps.scope === undefined ? {} : { sessionId: { in: deps.scope.sessionIds } };
}

async function putSessionStates(deps: SweepDeps): Promise<void> {
  const rows = await getPrisma().queueSession.findMany({
    where: { ...getScopeWhere(deps), state: { in: ["live", "stale"] } },
    select: { sessionId: true, pid: true, processStartTime: true, state: true },
    // ponytail: unordered, 200 per pass → past 200 live/stale rows some go unprobed; add a lastProbedAt order if one machine ever runs that many
    take: BATCH_LIMIT,
  });
  const failures: SessionFailure[] = [];
  await Promise.all(rows.map((row) => putProbedState(row, deps).catch((error: unknown) => void failures.push({ sessionId: row.sessionId, error }))));
  putFailedProbes(failures.map((failure) => failure.sessionId));
  logFailures(failures, "queue session probe failed — stored state kept until the next pass");
}

// One line per step and pass; the first error stands for the rest
function logFailures(failures: SessionFailure[], message: string): void {
  const first = failures[0];
  if (first !== undefined) logger.warn({ err: first.error, sessionIds: failures.map((failure) => failure.sessionId) }, message);
}

// The start time alone decides: a match is the same process (a stale row returns to live), a mismatch or no process ends it
async function putProbedState(row: SessionProbeRow, deps: SweepDeps): Promise<void> {
  const isSameProcess = (await deps.readStartTime(row.pid)) === row.processStartTime;
  await putSessionState(row, isSameProcess ? "live" : "exited");
}

// Guarded on the read pid + state → a register that committed meanwhile wins
async function putSessionState(row: SessionProbeRow, state: "live" | "exited"): Promise<void> {
  if (state === row.state) return;
  const data: Prisma.QueueSessionUpdateManyMutationInput = state === "exited" ? { state, exitReason: "dead" } : { state, exitReason: null, lastSeenAt: new Date() };
  await getPrisma().queueSession.updateMany({ where: { sessionId: row.sessionId, pid: row.pid, state: row.state }, data });
}

async function resumeExitedSessions(deps: SweepDeps): Promise<void> {
  const resume = deps.resume;
  if (resume === undefined) return;
  for (const sessionId of await findClaimableSessionIds(deps.scope)) {
    // a claim that lost a race rolls back and spawns nothing; the next pass re-checks the session
    await resumeSession(sessionId, resume, deps).catch((error: unknown) => logger.warn({ err: error, sessionId }, "queue resume claim rolled back — no spawn"));
  }
}

// One spawn per session; the pre-spawn re-read stops it when the session returned or the worktree gained an occupant
async function resumeSession(sessionId: string, resume: ResumeDeps, deps: SweepDeps): Promise<void> {
  const claim = await claimResume(sessionId, deps.now(), resume.hooks);
  if (claim === null) return;
  await resume.hooks?.beforeReread?.();
  const outcome = await getRereadOutcome(claim);
  if (outcome !== "spawn") {
    await putSpawnAborted(claim, outcome);
    return;
  }
  await spawnClaimed(claim, resume, deps);
}

async function spawnClaimed(claim: ResumeClaim, resume: ResumeDeps, deps: SweepDeps): Promise<void> {
  const isStarted = await startResumeSpawn(claim, buildResumePayload(claim.items, deps.cliPath), resume, deps.now);
  if (!isStarted) await putSpawnFailed(claim);
}

/**
 * Withdraws each open secret-approval item whose request the running store no longer holds: gone is permanent (no id returns),
 * and the store is the one source of "still held" → no age or database-only signal. Reads the store only, changes no request.
 * Guarded on id + open → an owner answer committed first wins and this write matches no row.
 */
async function withdrawGoneScanApprovals(deps: SweepDeps): Promise<void> {
  let withdrawnCount = 0;
  let afterId: bigint | undefined;
  let items: ScanApprovalItem[];
  do {
    items = await findOpenScanApprovals(deps, afterId);
    for (const item of items) {
      if (item.secretRequestId === null || secretRequests.find(item.secretRequestId) !== null) continue;
      const moved = await getPrisma().queueItem.updateMany({ where: { id: item.id, status: "open" }, data: { status: "withdrawn", withdrawReason: "monitor_request_gone" } });
      withdrawnCount += moved.count;
    }
    afterId = items.at(-1)?.id;
  } while (items.length === BATCH_LIMIT);
  if (withdrawnCount > 0) logger.info({ withdrawnCount }, "secret-approval items withdrawn by the monitor — their requests are gone");
}

// One batch in id order after the last id read → held items filling a batch never hide a gone one behind them
function findOpenScanApprovals(deps: SweepDeps, afterId: bigint | undefined): Promise<ScanApprovalItem[]> {
  return getPrisma().queueItem.findMany({
    where: { ...getScopeWhere(deps), status: "open", kind: "decision", secretRequestId: { not: null }, ...(afterId === undefined ? {} : { id: { gt: afterId } }) },
    select: { id: true, secretRequestId: true },
    orderBy: { id: "asc" },
    take: BATCH_LIMIT,
  });
}

async function settleItems(deps: SweepDeps): Promise<void> {
  const candidates = await getPrisma().queueItem.findMany({
    where: { ...getScopeWhere(deps), OR: [{ status: { in: ACK_WAITING } }, { status: { in: EXITED_MOVABLE }, session: { state: "exited" } }, buildMissedApprovalWhere(deps.now())] },
    select: { sessionId: true },
    distinct: ["sessionId"],
    take: BATCH_LIMIT,
  });
  const failures: SessionFailure[] = [];
  for (const { sessionId } of candidates) {
    await settleSessionItems(sessionId, deps.now()).catch((error: unknown) => void failures.push({ sessionId, error }));
  }
  logFailures(failures, "queue item settlement failed — the session's items kept until the next pass");
}

async function settleSessionItems(sessionId: string, now: Date): Promise<void> {
  await getPrisma().$transaction(async (tx) => {
    if ((await lockSession(tx, sessionId)) === null) return;
    const session = await tx.queueSession.findUniqueOrThrow({ where: { sessionId }, select: { state: true, exitReason: true, lastSeenAt: true } });
    const items: SettleItem[] = await tx.queueItem.findMany({
      where: { sessionId, status: { in: ["delivering", ...EXITED_MOVABLE] } },
      select: SETTLE_SELECT,
    });
    for (const item of items) {
      const data = item.kind === "relay" ? getRelaySettlement(item, session, now) : toStatusData(getSettledStatus(item, session.state === "exited", now));
      if (data !== null) await tx.queueItem.updateMany({ where: { id: item.id, status: item.status }, data });
    }
  });
}

function toStatusData(status: QueueItemStatus | null): Prisma.QueueItemUpdateManyMutationInput | null {
  return status === null ? null : { status };
}

/** A relay never moves toward a resume: it lapses (withdrawn, close stamp) or settles as on a live row. */
function getRelaySettlement(item: SettleItem, session: SettleSession, now: Date): Prisma.QueueItemUpdateManyMutationInput | null {
  if (isRelayLapsed(session, now)) return { status: "withdrawn", relayClosedAt: now };
  return toStatusData(getSettledStatus(item, false, now));
}

// A replaced id never returns; an ended or dead row gets the lapse bound to come back under its own id
function isRelayLapsed(session: SettleSession, now: Date): boolean {
  if (session.state !== "exited") return false;
  return session.exitReason === "replaced" || now.getTime() - session.lastSeenAt.getTime() >= RELAY.LAPSE_MS;
}

/**
 * - live or stale row, delivering or held with no ack window open → answered, so the next pull claims it again under a new msg id
 * - the same item, its offers spent or its approval overdue → unacked (Resend open, a late ack still delivers); an overdue approval waiting as answered too
 * - delivering on an exited row → resume-pending, except inside a resume's window (its attempt is in flight)
 * - answered · unacked · held · expired on an exited row → resume-pending
 */
function getSettledStatus(item: SettleItem, isExited: boolean, now: Date): QueueItemStatus | null {
  const delivery = getDeliveryState(item, now);
  if (isExited) return item.status === "delivering" && delivery.isResumeWindowOpen ? null : "resume_pending";
  if (item.status === "answered") return delivery.isApprovalOverdue ? "unacked" : null;
  if (!ACK_WAITING.includes(item.status) || delivery.isWindowOpen) return null;
  return delivery.isSpent || delivery.isApprovalOverdue ? "unacked" : "answered";
}

async function getDirectoryNames(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function deleteFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
}
