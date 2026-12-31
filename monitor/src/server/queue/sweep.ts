// Database-driven sweep pass: the worktree root refresh, the stale / exited rule on live and stale rows, the session marker's lapse,
// the automatic resume of exited sessions, the withdrawal of a secret-approval item whose request is gone, then overdue and exited-row
// item moves, the relay lapse and the permission prompts. An answered item waits for its session's pull; a missed one goes back to answered.
// No delivery window lives in a process timer → a restart loses nothing.
// Every transaction touching items locks the registry row first (registry.ts lock order).

import { readdir, unlink } from "node:fs/promises";
import path from "node:path";

import type { QueueImageType, QueueSessionExitReason, QueueSessionState } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { errnoCode } from "../errno.js";
import { logger } from "../logger.js";
import { queueChanges } from "./changes.js";
import { buildResumePayload } from "./envelope.js";
import type { HostStateProvider } from "./host-state.js";
import { deleteImageFile, getImagePath, getStoredImageId, getUnusedCutoff } from "./images.js";
import { endExitedSessionPrompts, startPromptCheck } from "./prompt-watch.js";
import { ACK_WAITING, EXITED_MOVABLE, REOFFERED_APPROVAL_WHERE, SETTLEABLE, lockSession, putFailedProbes, putSettledItems } from "./registry.js";
import { RELAY } from "./relay.js";
import { type ResumeClaim, claimResume, clearLapsedMarkers, findClaimableSessionIds, getRereadOutcome, putSpawnAborted, putSpawnFailed, putWorktreeRoots } from "./resume-claim.js";
import { type ResumeDeps, SESSION_ID_SHAPE, startResumeSpawn } from "./resume-spawn.js";
import { secretRequests } from "./scan-approvals.js";

export const BATCH_LIMIT = 200;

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
  /** Absent → no report raises an item; a prompt of an ended session is still closed. */
  hostState?: HostStateProvider;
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

/**
 * The marker lapse runs before the resume claims → a worktree it frees is claimable in the same pass.
 * Resume claims run before the settle step → an item turned resume-pending in this pass resumes on the next one.
 * The host read of the prompt check outlives the pass: its own result work writes the items.
 */
export async function runSweepPass(deps: SweepDeps, isStart = false): Promise<void> {
  await putWorktreeRoots(getScopeWhere(deps));
  await putSessionStates(deps);
  await clearLapsedMarkers(getScopeWhere(deps), deps.now());
  await resumeExitedSessions(deps);
  await withdrawGoneScanApprovals(deps);
  await settleItems(deps);
  await endExitedSessionPrompts(getScopeWhere(deps));
  if (deps.hostState !== undefined) await startPromptCheck({ hostState: deps.hostState, now: deps.now, scopeWhere: getScopeWhere(deps), isStart });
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
  await putSessionState(row, isSameProcess ? "live" : "exited", deps.now());
}

// Guarded on the read pid + state → a register that committed meanwhile wins
async function putSessionState(row: SessionProbeRow, state: "live" | "exited", now: Date): Promise<void> {
  if (state === row.state) return;
  const moved = await getPrisma().queueSession.updateMany({
    where: { sessionId: row.sessionId, pid: row.pid, state: row.state },
    data: { state, exitReason: state === "exited" ? "dead" : null, lastSeenAt: now },
  });
  if (moved.count > 0) queueChanges.publish();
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
  if (withdrawnCount === 0) return;
  queueChanges.publish();
  logger.info({ withdrawnCount }, "secret-approval items withdrawn by the monitor — their requests are gone");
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
    where: { ...getScopeWhere(deps), OR: [{ status: { in: ACK_WAITING } }, { status: { in: EXITED_MOVABLE }, session: { state: "exited" } }, REOFFERED_APPROVAL_WHERE] },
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
  const movedCount = await getPrisma().$transaction(async (tx) => {
    if ((await lockSession(tx, sessionId)) === null) return 0;
    const session = await tx.queueSession.findUniqueOrThrow({ where: { sessionId }, select: { state: true, exitReason: true, lastSeenAt: true } });
    const lapsed = isRelayLapsed(session, now)
      ? await tx.queueItem.updateMany({ where: { sessionId, kind: "relay", status: { in: SETTLEABLE } }, data: { status: "withdrawn", relayClosedAt: now } })
      : { count: 0 };
    return lapsed.count + (await putSettledItems(tx, sessionId, session.state === "exited", now));
  });
  if (movedCount > 0) queueChanges.publish();
}

// A replaced id never returns; an ended or dead row gets the lapse bound, counted from its end (its last-seen time), to come back under its own id
function isRelayLapsed(session: SettleSession, now: Date): boolean {
  if (session.state !== "exited") return false;
  return session.exitReason === "replaced" || now.getTime() - session.lastSeenAt.getTime() >= RELAY.LAPSE_MS;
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
