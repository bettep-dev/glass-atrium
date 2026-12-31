// Owner queue automatic resume: the per-attempt and per-session bounds, the worktree occupancy rule with its root
// refresh and claim lock, the session marker and its lapse, the pre-spawn re-read, the payload and the captured bg id.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.resume.test.ts
// A fake launcher runs /bin/sh in place of `claude` and counts every spawn; sweeps are scoped to this file's sessions.

import test, { type TestContext, after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import "dotenv/config";

import type { QueueDelivery, QueueItemStatus, QueueSessionState } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { logger } from "../src/server/logger.js";
import { queueChanges } from "../src/server/queue/changes.js";
import { ackItem, claimPendingItems } from "../src/server/queue/delivery.js";
import { buildResumePayload } from "../src/server/queue/envelope.js";
import { QueueRequestError } from "../src/server/queue/errors.js";
import { createImage } from "../src/server/queue/images.js";
import { createItem } from "../src/server/queue/items.js";
import { putRemoval, putReply, putResend, putSendOn } from "../src/server/queue/owner-items.js";
import { createMessages } from "../src/server/queue/owner-sessions.js";
import { getOwnerItemOrThrow } from "../src/server/queue/owner-views.js";
import { getProcessStartTime } from "../src/server/queue/process-start-time.js";
import { deregisterSession, findWorktreeRoot, registerSession } from "../src/server/queue/registry.js";
import { buildWorktreeLockKey, claimResume, clearLapsedMarkers, findClaimableSessionIds, getRereadOutcome } from "../src/server/queue/resume-claim.js";
import { type ClaudeLauncher, type LaunchRequest, buildResumeArgs, spawnClaudeLauncher } from "../src/server/queue/resume-spawn.js";
import { startQueueScheduler } from "../src/server/queue/scheduler.js";
import { type SweepDeps, runSweepPass } from "../src/server/queue/sweep.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";

const CLI_PATH = "/opt/atrium-test/scripts/atrium-queue.sh";
const CLAUDE_PATH = "/opt/atrium-test/bin/claude";
const MINUTE_MS = 60_000;
const CAPTURE_TIME_BOUND_MS = 30_000;

const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "queue-resume-")));
// Under /tmp itself → registers as /tmp/… and stores /private/tmp/… on macOS
const tmpRoot = mkdtempSync("/tmp/queue-resume-");
const dir = { home: path.join(fixtureRoot, "home"), tokens: path.join(fixtureRoot, "tokens"), plain: path.join(fixtureRoot, "plain"), images: path.join(fixtureRoot, "images") };
const trackedSessionIds: string[] = [];
const children: ChildProcess[] = [];

before(async () => {
  await lockQueueRows();
  for (const fixtureDir of Object.values(dir)) mkdirSync(fixtureDir, { recursive: true, mode: 0o700 });
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  const prisma = getPrisma();
  await prisma.queueDelivery.deleteMany({ where: { item: { sessionId: { in: trackedSessionIds } } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueImage.deleteMany({ where: { uploaderSessionId: { in: trackedSessionIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
  deleteDirectory(realpathSync(tmpRoot));
});

async function spawnLiveProcess(): Promise<{ pid: number; startTime: string }> {
  const child = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("sleep child spawn failed");
  const startTime = await getProcessStartTime(child.pid);
  if (startTime === null) throw new Error(`start time unreadable for pid ${child.pid}`);
  return { pid: child.pid, startTime };
}

/** A directory holding a `.git` entry: a directory for a main checkout, a file for a linked worktree. */
function makeRepo(repoDir: string, kind: "main" | "linked" = "main"): string {
  mkdirSync(repoDir, { recursive: true });
  if (kind === "main") mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  else writeFileSync(path.join(repoDir, ".git"), "gitdir: /nowhere/.git/worktrees/wt\n");
  return repoDir;
}

function makeDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function newFixtureDir(name: string): string {
  return mkdtempSync(path.join(fixtureRoot, `${name}-`));
}

interface FakeLauncher {
  launcher: ClaudeLauncher;
  calls: LaunchRequest[];
  exits: { count: number };
}

/** Runs `script` under /bin/sh with the request's cwd, env and stdout fd; `fail` names a missing binary (no process). */
function buildFakeLauncher(script = "exit 0", options: { fail?: boolean; onLaunch?: (request: LaunchRequest) => void } = {}): FakeLauncher {
  const calls: LaunchRequest[] = [];
  const exits = { count: 0 };
  const launcher: ClaudeLauncher = (request) => {
    calls.push(request);
    options.onLaunch?.(request);
    const command = options.fail === true ? path.join(fixtureRoot, "missing-claude") : "/bin/sh";
    const launch = spawnClaudeLauncher({ ...request, command, args: ["-c", script] });
    void launch.exited.then(() => (exits.count += 1));
    return launch;
  };
  return { launcher, calls, exits };
}

interface ResumeHarness {
  deps: SweepDeps;
  fake: FakeLauncher;
  captures: Array<Promise<void>>;
  clock: { ms: number };
  captureDir: string;
  abort: AbortController;
}

function buildHarness(sessionIds: string[], fake: FakeLauncher = buildFakeLauncher(), resumeOverrides: Partial<NonNullable<SweepDeps["resume"]>> = {}): ResumeHarness {
  const captures: Array<Promise<void>> = [];
  const clock = { ms: Date.now() };
  const captureDir = path.join(newFixtureDir("capture"), "resume-capture");
  const abort = new AbortController();
  const deps: SweepDeps = {
    readStartTime: getProcessStartTime,
    now: () => new Date(clock.ms),
    cliPath: CLI_PATH,
    tokenDir: dir.tokens,
    imageDir: dir.images,
    scope: { sessionIds },
    resume: { launcher: fake.launcher, claudePath: CLAUDE_PATH, captureDir, signal: abort.signal, onCapture: (capture) => captures.push(capture), ...resumeOverrides },
  };
  return { deps, fake, captures, clock, captureDir, abort };
}

interface SessionSeed {
  state?: QueueSessionState;
  cwd?: string;
  worktreeRoot?: string | null;
  identity?: { pid: number; startTime: string };
  isMarked?: boolean;
  configDir?: string;
}

async function seedSession(seed: SessionSeed = {}): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  const identity = seed.identity ?? { pid: 999_999, startTime: "Mon Jan  1 00:00:00 2026" };
  const state = seed.state ?? "exited";
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: seed.configDir !== undefined,
      configDir: seed.configDir ?? null,
      profileLabel: seed.configDir === undefined ? "default" : path.basename(seed.configDir),
      cwd: seed.cwd ?? dir.plain,
      worktreeRoot: seed.worktreeRoot ?? null,
      pid: identity.pid,
      processStartTime: identity.startTime,
      socketPath: null,
      state,
      exitReason: state === "exited" ? "ended" : null,
      lastSeenAt: new Date(),
      resumeAwaitingRegisterAt: seed.isMarked === true ? new Date() : null,
    },
  });
  return sessionId;
}

/** A live row for a fresh process: its own pid, so no register marks another row replaced. */
async function seedLiveSession(cwd: string, worktreeRoot: string | null = null): Promise<string> {
  return seedSession({ state: "live", cwd, worktreeRoot, identity: await spawnLiveProcess() });
}

/** Registers a new session id for the process: a second one replaces the first. */
async function registerNew(pid: number, cwd: string): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  await registerSession({ sessionId, pid, cwd }, dir.home);
  return sessionId;
}

async function seedItem(sessionId: string, status: QueueItemStatus, options: { isApprovalClass?: boolean; nextAttempt?: number } = {}): Promise<bigint> {
  const item = await getPrisma().queueItem.create({
    data: {
      kind: "decision",
      sessionId,
      title: "Pick the branch cleanup scope",
      body: "Three stale branches remain after the nightly sweep.",
      options: [
        { code: "R1", label: "Delete all three", pros: "clean tree", cons: "no undo" },
        { code: "R2", label: "Keep them", pros: "safe", cons: "clutter" },
      ],
      recommendedCode: "R2",
      isApprovalClass: options.isApprovalClass ?? false,
      status,
      answerCode: "R2",
      nextAttempt: options.nextAttempt ?? 1,
      answeredAt: new Date(),
      answerRoute: "answer",
      answerSignal: "fetch_metadata",
    },
  });
  return item.id;
}

async function seedResumeInFlight(sessionId: string): Promise<bigint> {
  const itemId = await seedItem(sessionId, "delivering");
  await getPrisma().queueDelivery.create({
    data: { msgId: randomUUID(), itemId, route: "resume", attempt: 1, result: "sent", sentAt: new Date(), ackDeadlineAt: new Date(Date.now() + 30 * MINUTE_MS) },
  });
  return itemId;
}

async function getStatus(itemId: bigint): Promise<QueueItemStatus> {
  return (await getPrisma().queueItem.findUniqueOrThrow({ where: { id: itemId } })).status;
}

function getResumeRows(itemId: bigint): Promise<QueueDelivery[]> {
  return getPrisma().queueDelivery.findMany({ where: { itemId, route: "resume" }, orderBy: { id: "asc" } });
}

async function isMarked(sessionId: string): Promise<boolean> {
  return (await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId } })).resumeAwaitingRegisterAt !== null;
}

async function setExited(sessionId: string): Promise<void> {
  await getPrisma().queueSession.update({ where: { sessionId }, data: { state: "exited", exitReason: "ended" } });
}

async function runPasses(harness: ResumeHarness, count: number): Promise<void> {
  for (let pass = 0; pass < count; pass += 1) await runSweepPass(harness.deps);
  await Promise.all(harness.captures);
}

/** Moves the pass's clock and the pull's together: a pull reads the process clock, a pass the harness's. */
function passTime(t: TestContext, harness: ResumeHarness, ms: number): void {
  harness.clock.ms += ms;
  t.mock.timers.setTime(harness.clock.ms);
}

/** A live session's pull whose reply is lost, then one pass after `ms`; returns how many items it claimed. */
async function missPull(t: TestContext, harness: ResumeHarness, sessionId: string, ms: number): Promise<number> {
  const claims = await claimPendingItems(sessionId);
  passTime(t, harness, ms);
  await runPasses(harness, 1);
  return claims.length;
}

async function getSkipReason(itemId: bigint) {
  return (await getOwnerItemOrThrow(Number(itemId))).skipReason;
}

describe("automatic resume of an exited session", () => {
  test("a resume-pending item on an exited row is resumed with no owner action, recording the spawn time and attempt", async () => {
    const cwd = newFixtureDir("own");
    const sessionId = await seedSession({ cwd, configDir: dir.home });
    const itemId = await seedItem(sessionId, "resume_pending", { nextAttempt: 3 });
    const harness = buildHarness([sessionId]);

    await runPasses(harness, 1);

    const [call] = harness.fake.calls;
    const [row] = await getResumeRows(itemId);
    assert.ok(call !== undefined && row !== undefined);
    assert.equal(harness.fake.calls.length, 1);
    assert.deepEqual(call.args.slice(0, 3), ["--resume", sessionId, "--bg"]);
    assert.equal(call.command, CLAUDE_PATH);
    assert.equal(call.cwd, cwd);
    assert.equal(call.env.CLAUDE_CONFIG_DIR, dir.home);
    assert.equal(call.env.DATABASE_URL, undefined);
    assert.deepEqual([row.attempt, row.result], [3, "sent"]);
    assert.equal(row.sentAt.getTime(), harness.clock.ms);
    assert.equal(await getStatus(itemId), "delivering");
    assert.equal(await isMarked(sessionId), true);
  });

  test("an undelivered relay on an exited row never turns resume-pending, starts no process and writes no resume row", async () => {
    const senderId = await seedSession({ state: "live", cwd: newFixtureDir("relay-sender") });
    const recipientId = await seedSession({ cwd: newFixtureDir("relay-recipient"), configDir: dir.home });
    const { id: relayId } = await getPrisma().queueItem.create({
      data: {
        kind: "relay",
        sessionId: recipientId,
        fromSessionId: senderId,
        relayHop: 0,
        title: "Schema review is done",
        body: "Schema review is done; the relay CHECKs are in the migration.",
        status: "answered",
      },
    });
    const harness = buildHarness([recipientId]);

    await runPasses(harness, 2);

    assert.equal(await getStatus(relayId), "answered");
    assert.equal(harness.fake.calls.length, 0);
    assert.deepEqual(await getResumeRows(relayId), []);
    assert.equal(await isMarked(recipientId), false);
  });

  test("an owner message to an exited session is resumed exactly once, under the message header", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("message") });
    const { items: [message] } = await createMessages({ sessionIds: [sessionId], text: "Rebase onto main before the review.", attachmentIds: [] }, "fetch_metadata");
    assert.ok(message !== undefined);
    const harness = buildHarness([sessionId]);

    await runPasses(harness, 3);

    const [call] = harness.fake.calls;
    assert.equal(harness.fake.calls.length, 1);
    assert.ok(call?.args[3]?.includes(`[ATRIUM-MESSAGE v1] item ${message.id}`), "the resume payload carries the message envelope");
    assert.ok(!call?.args[3]?.includes("Rebase onto main"), "the message text is fetched, never put in the payload");
    assert.equal((await getResumeRows(BigInt(message.id))).length, 1);
  });

  test("an owner order on a report of a session with no wait and no listener is resumed exactly once, under the report header", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("report-order") });
    const { id } = await createItem({ kind: "report", sessionId, title: "Nightly sweep report", body: "Sweep finished with 3 stale branches.", linkedDocIds: [], attachmentIds: [] });
    await putReply(id, { text: "Delete the stale branches.", attachmentIds: [] }, "fetch_metadata");
    const harness = buildHarness([sessionId]);

    await runPasses(harness, 3);

    const [call] = harness.fake.calls;
    assert.equal(harness.fake.calls.length, 1);
    assert.ok(call?.args[3]?.includes(`[ATRIUM-REPORT v1] item ${id}`), "the resume payload carries the report envelope");
    assert.equal((await getResumeRows(BigInt(id))).length, 1);
  });

  test("a resume of a report carrying the session's own upload names no image id, label or file in its argv, environment or directory", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("report-upload") });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==", "base64");
    const upload = await createImage(dir.images, png, "failing-test-shot.png", sessionId);
    const { id } = await createItem({ kind: "report", sessionId, title: "Nightly sweep report", body: "See the shot.", linkedDocIds: [], attachmentIds: [upload.id] });
    await putReply(id, { text: "Delete the stale branches.", attachmentIds: [] }, "fetch_metadata");
    const harness = buildHarness([sessionId]);

    await runPasses(harness, 3);

    const [call] = harness.fake.calls;
    assert.ok(call?.args[3]?.includes(`[ATRIUM-REPORT v1] item ${id}`), "the report was resumed");
    const launched = JSON.stringify({ args: call?.args, env: call?.env, cwd: call?.cwd });
    for (const fact of [upload.id, "failing-test-shot", dir.images]) assert.ok(!launched.includes(fact), `the resume carries ${fact}`);
  });

  const neverResumed: Array<{ name: string; state: QueueSessionState }> = [
    { name: "live row", state: "live" },
    { name: "stale row", state: "stale" },
  ];
  for (const row of neverResumed) {
    test(`a resume-pending item never spawns a resume on a ${row.name}`, async () => {
      const sessionId = await seedSession({ state: row.state, identity: await spawnLiveProcess() });
      await seedItem(sessionId, "resume_pending");
      const harness = buildHarness([sessionId]);

      await runPasses(harness, 2);

      assert.equal(harness.fake.calls.length, 0, row.name);
    });
  }

  test("an attempt gets exactly one automatic resume across any number of sweeps, and a Resend allows exactly one more", async () => {
    const sessionId = await seedSession();
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 1);
    // the resumed process registered, then exited again without an ack; its deadline passes
    await getPrisma().queueSession.update({ where: { sessionId }, data: { resumeAwaitingRegisterAt: null } });
    harness.clock.ms += 31 * MINUTE_MS;

    await runPasses(harness, 4);
    const beforeResend = { spawns: harness.fake.calls.length, status: await getStatus(itemId), skip: await getSkipReason(itemId) };
    await putResend(Number(itemId));
    await runPasses(harness, 4);

    assert.deepEqual(beforeResend, { spawns: 1, status: "resume_pending", skip: { kind: "resume_used" } });
    assert.equal(harness.fake.calls.length, 2);
    assert.deepEqual((await getResumeRows(itemId)).map((row) => row.attempt), [1, 2]);
  });

  test("an item offered to its live session twice gets one automatic resume once that session ends, not one per delivery", async (t) => {
    const sessionId = await seedLiveSession(newFixtureDir("offered-again"));
    const itemId = await seedItem(sessionId, "answered");
    const harness = buildHarness([sessionId]);
    t.mock.timers.enable({ apis: ["Date"], now: harness.clock.ms });
    const claimed = [await missPull(t, harness, sessionId, 11 * MINUTE_MS), await missPull(t, harness, sessionId, 11 * MINUTE_MS)];
    await setExited(sessionId);
    await runPasses(harness, 2);
    // the resumed process registered, then exited again without an ack; its deadline passes
    await getPrisma().queueSession.update({ where: { sessionId }, data: { resumeAwaitingRegisterAt: null } });
    passTime(t, harness, 31 * MINUTE_MS);

    await runPasses(harness, 3);

    assert.deepEqual([claimed, harness.fake.calls.length], [[1, 1], 1]);
    assert.deepEqual((await getResumeRows(itemId)).map((row) => row.attempt), [1]);
  });

  test("an item whose attempt already used its automatic resume does not hold back a fresh item of the same session", async () => {
    const sessionId = await seedSession();
    const usedItemId = await seedItem(sessionId, "resume_pending");
    await getPrisma().queueDelivery.create({
      data: { msgId: randomUUID(), itemId: usedItemId, route: "resume", attempt: 1, result: "failed", sentAt: new Date(Date.now() - 40 * MINUTE_MS), ackDeadlineAt: new Date(Date.now() - 10 * MINUTE_MS) },
    });
    const freshItemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);

    await runPasses(harness, 1);

    const payload = harness.fake.calls[0]?.args[3] ?? "";
    assert.equal(harness.fake.calls.length, 1);
    assert.ok(payload.includes(`${CLI_PATH} get ${freshItemId} `) && !payload.includes(`${CLI_PATH} get ${usedItemId} `));
    assert.deepEqual([await getStatus(usedItemId), await getStatus(freshItemId)], ["resume_pending", "delivering"]);
  });

  test("a spawn that starts no process fails its row, clears the marker, puts the item back to resume-pending with Resend open, frees the worktree and is never retried for that attempt", async () => {
    const repo = makeRepo(newFixtureDir("failed-spawn"));
    const ids = [await seedSession({ cwd: repo }), await seedSession({ cwd: repo })];
    const itemIds = [await seedItem(ids[0] ?? "", "resume_pending"), await seedItem(ids[1] ?? "", "resume_pending")];
    const harness = buildHarness(ids, buildFakeLauncher("exit 0", { fail: true }));

    await runPasses(harness, 3);

    // one spawn each: the first failed spawn leaves no resume in flight that would block its worktree neighbour
    assert.equal(harness.fake.calls.length, 2);
    for (const [index, itemId] of itemIds.entries()) {
      assert.deepEqual((await getResumeRows(itemId)).map((row) => row.result), ["failed"], `item ${index}`);
      assert.equal(await getStatus(itemId), "resume_pending", `item ${index}`);
      assert.equal(await isMarked(ids[index] ?? ""), false, `session ${index}`);
      assert.equal((await getOwnerItemOrThrow(Number(itemId))).canResend, true, `item ${index}`);
    }
  });

  test("the resume batch lists only exited sessions holding a claimable item, approval class included, so items waiting on the owner never crowd it", async () => {
    const claimableId = await seedSession();
    await seedItem(claimableId, "resume_pending");
    const approvalId = await seedSession();
    await seedItem(approvalId, "resume_pending", { isApprovalClass: true });
    const usedId = await seedSession();
    const usedItemId = await seedItem(usedId, "resume_pending");
    await getPrisma().queueDelivery.create({
      data: { msgId: randomUUID(), itemId: usedItemId, route: "resume", attempt: 1, result: "failed", sentAt: new Date(Date.now() - 40 * MINUTE_MS), ackDeadlineAt: new Date(Date.now() - 10 * MINUTE_MS) },
    });
    const liveId = await seedSession({ state: "live" });
    await seedItem(liveId, "resume_pending");

    const listed = await findClaimableSessionIds({ sessionIds: [claimableId, approvalId, usedId, liveId] });

    assert.deepEqual(listed, [claimableId, approvalId]);
  });

  test("two resume-pending items of one session go out in one spawn carrying both envelopes, and no second spawn runs while it is in flight", async () => {
    const sessionId = await seedSession();
    const itemIds = [await seedItem(sessionId, "resume_pending"), await seedItem(sessionId, "resume_pending")];
    const harness = buildHarness([sessionId]);

    await runPasses(harness, 1);
    await getPrisma().queueSession.update({ where: { sessionId }, data: { resumeAwaitingRegisterAt: null } });
    await runPasses(harness, 3);

    const payload = harness.fake.calls[0]?.args[3] ?? "";
    assert.equal(harness.fake.calls.length, 1);
    for (const itemId of itemIds) {
      const [row] = await getResumeRows(itemId);
      assert.ok(row !== undefined, `item ${itemId} has its resume row`);
      assert.ok(payload.includes(`${CLI_PATH} ack ${itemId} ${row.msgId}`), `payload carries the envelope of item ${itemId}`);
    }
  });

  test("two overlapping sweep passes on one item and attempt insert one resume row and spawn once", async () => {
    const sessionId = await seedSession({ cwd: makeRepo(newFixtureDir("overlap")) });
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);

    await Promise.all([runSweepPass(harness.deps), runSweepPass(harness.deps)]);
    await Promise.all(harness.captures);

    assert.equal(harness.fake.calls.length, 1);
    assert.equal((await getResumeRows(itemId)).length, 1);
  });

  test("a Resend on an exited row's item leaves no Delivery row on its way to resume-pending, and the next sweep spawns once", async () => {
    const sessionId = await seedSession();
    const itemId = await seedItem(sessionId, "unacked");
    const harness = buildHarness([sessionId]);
    await putResend(Number(itemId));

    await runSweepPass(harness.deps);
    const afterClaim = { status: await getStatus(itemId), rows: (await getPrisma().queueDelivery.count({ where: { itemId } })), spawns: harness.fake.calls.length };
    await runPasses(harness, 1);

    assert.deepEqual(afterClaim, { status: "resume_pending", rows: 0, spawns: 0 });
    assert.equal(harness.fake.calls.length, 1);
  });

  test("an approval-class item resumes an exited session like any other answer: no skip reason, then one spawn carrying its envelope", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("approval") });
    const itemId = await seedItem(sessionId, "resume_pending", { isApprovalClass: true });
    const harness = buildHarness([sessionId]);

    const skip = await getSkipReason(itemId);
    await runPasses(harness, 3);

    const [row] = await getResumeRows(itemId);
    assert.equal(skip, null);
    assert.equal(harness.fake.calls.length, 1);
    assert.ok(row !== undefined && (harness.fake.calls[0]?.args[3] ?? "").includes(`${CLI_PATH} ack ${itemId} ${row.msgId}`), "the spawn carries the approval item's envelope");
    assert.equal(await getStatus(itemId), "delivering");
  });
});

describe("pre-spawn re-read", () => {
  test("a register racing the resume claim on one session id ends with no deadlock error and at most one spawn", async () => {
    const identity = await spawnLiveProcess();
    const cwd = makeRepo(newFixtureDir("race"));
    const sessionId = await seedSession({ cwd, identity: { pid: identity.pid, startTime: "Mon Jan  1 00:00:00 2026" } });
    await seedItem(sessionId, "resume_pending");

    // raced directly, not through the sweep → a claim picked as the deadlock victim rejects here instead of being logged
    const [claim] = await Promise.all([claimResume(sessionId, new Date()), registerSession({ sessionId, pid: identity.pid, cwd }, dir.home)]);

    // both committed → a claim that won the race meets the live row at the pre-spawn re-read, so nothing spawns
    assert.ok(claim === null || (await getRereadOutcome(claim)) === "session_returned");
  });

  test("a register committing after the claim stops the spawn, aborts its row as session returned, and the item waits answered for the session's pull", async () => {
    const identity = await spawnLiveProcess();
    const cwd = newFixtureDir("returned");
    const sessionId = await seedSession({ cwd, identity });
    const itemId = await seedItem(sessionId, "resume_pending");
    const register = () => registerSession({ sessionId, pid: identity.pid, cwd }, dir.home).then(() => undefined);
    const harness = buildHarness([sessionId], undefined, { hooks: { beforeReread: register } });

    await runPasses(harness, 1);

    const routes = (await getPrisma().queueDelivery.findMany({ where: { itemId }, orderBy: { id: "asc" } })).map((row) => [row.route, row.result, row.abortReason]);
    assert.equal(harness.fake.calls.length, 0);
    assert.deepEqual(routes, [["resume", "aborted", "session_returned"]]);
    assert.equal(await getStatus(itemId), "answered");
  });

  test("a session that returned and was replaced after the claim, outside every worktree, is not started", async () => {
    const { pid } = await spawnLiveProcess();
    const cwd = newFixtureDir("returned-replaced");
    const sessionId = await seedSession({ cwd });
    const itemId = await seedItem(sessionId, "resume_pending");
    const returnAndReplace = async () => {
      await registerSession({ sessionId, pid, cwd }, dir.home);
      await registerNew(pid, cwd);
    };
    const harness = buildHarness([sessionId], undefined, { hooks: { beforeReread: returnAndReplace } });

    await runPasses(harness, 1);

    assert.equal(harness.fake.calls.length, 0);
    assert.deepEqual((await getResumeRows(itemId)).map((row) => [row.result, row.abortReason]), [["aborted", "session_returned"]]);
  });

  test("a resume aborted because its session returned holds no window and is no miss: the item lapses with its pull and is offered three times", async (t) => {
    const identity = await spawnLiveProcess();
    const cwd = newFixtureDir("aborted-window");
    const sessionId = await seedSession({ cwd, identity });
    const itemId = await seedItem(sessionId, "resume_pending");
    const register = () => registerSession({ sessionId, pid: identity.pid, cwd }, dir.home).then(() => undefined);
    const harness = buildHarness([sessionId], undefined, { hooks: { beforeReread: register } });
    t.mock.timers.enable({ apis: ["Date"], now: harness.clock.ms });
    await runPasses(harness, 1);

    const misses: Array<[number, QueueItemStatus]> = [];
    // the aborted row's own deadline, 30 minutes on, is ahead at the first miss and past at the second
    for (const minutes of [11, 20, 11]) misses.push([await missPull(t, harness, sessionId, minutes * MINUTE_MS), await getStatus(itemId)]);

    assert.deepEqual((await getResumeRows(itemId)).map((row) => row.result), ["aborted"]);
    assert.deepEqual(misses, [[1, "answered"], [1, "answered"], [1, "unacked"]]);
  });

  test("a session registering in the worktree after the claim stops the spawn, aborts the row as shared worktree and leaves the attempt used", async () => {
    const repo = makeRepo(newFixtureDir("late-neighbour"));
    const sessionId = await seedSession({ cwd: repo });
    const itemId = await seedItem(sessionId, "resume_pending");
    const neighbour = await spawnLiveProcess();
    const registerNeighbour = async () => {
      const neighbourId = randomUUID();
      trackedSessionIds.push(neighbourId);
      await registerSession({ sessionId: neighbourId, pid: neighbour.pid, cwd: repo }, dir.home);
    };
    const harness = buildHarness([sessionId], undefined, { hooks: { beforeReread: registerNeighbour } });

    await runPasses(harness, 1);
    await runPasses(harness, 2);

    assert.equal(harness.fake.calls.length, 0);
    assert.deepEqual((await getResumeRows(itemId)).map((row) => [row.result, row.abortReason]), [["aborted", "shared_worktree"]]);
    assert.equal(await getStatus(itemId), "resume_pending");
    assert.equal(await isMarked(sessionId), false);
    assert.deepEqual(await getSkipReason(itemId), { kind: "resume_used" });
  });
});

describe("worktree occupancy", () => {
  interface Layout {
    exitedCwd: string;
    occupantCwd: string;
  }
  const rows: Array<{ name: string; build: () => Layout; spawns: number }> = [
    { name: "a live session in the same checkout blocks", build: () => ((repo) => ({ exitedCwd: repo, occupantCwd: repo }))(makeRepo(newFixtureDir("same"))), spawns: 0 },
    { name: "a live session in a subdirectory of the checkout blocks", build: () => ((repo) => ({ exitedCwd: repo, occupantCwd: makeDir(path.join(repo, "monitor")) }))(makeRepo(newFixtureDir("sub"))), spawns: 0 },
    {
      name: "a live session in a linked worktree nested under the checkout does not block",
      build: () => ((repo) => ({ exitedCwd: repo, occupantCwd: makeRepo(path.join(repo, ".claude", "worktrees", "wt-a"), "linked") }))(makeRepo(newFixtureDir("linked"))),
      spawns: 1,
    },
    { name: "a live session in a non-git ancestor does not block", build: () => ((parent) => ({ exitedCwd: makeRepo(path.join(parent, "repo")), occupantCwd: parent }))(newFixtureDir("ancestor")), spawns: 1 },
    { name: "two sessions in one non-git cwd do not block each other", build: () => ((plain) => ({ exitedCwd: plain, occupantCwd: plain }))(newFixtureDir("nogit")), spawns: 1 },
  ];
  for (const row of rows) {
    test(`shared-worktree rule: ${row.name}`, async () => {
      const layout = row.build();
      const occupantId = await seedLiveSession(layout.occupantCwd);
      const sessionId = await seedSession({ cwd: layout.exitedCwd });
      const itemId = await seedItem(sessionId, "resume_pending");
      const harness = buildHarness([sessionId, occupantId]);

      await runPasses(harness, 2);

      assert.equal(harness.fake.calls.length, row.spawns, row.name);
      if (row.spawns === 0) assert.deepEqual(await getSkipReason(itemId), { kind: "shared_worktree", markedOccupants: [], hasUnmarkedOccupant: true }, row.name);
    });
  }

  test("a cwd registered as /tmp/x and a row stored as /private/tmp/x inside one .git fixture share a worktree", async () => {
    const repo = makeRepo(path.join(tmpRoot, "repo"));
    const live = await spawnLiveProcess();
    const liveId = randomUUID();
    trackedSessionIds.push(liveId);
    await registerSession({ sessionId: liveId, pid: live.pid, cwd: repo }, dir.home);
    const sessionId = await seedSession({ cwd: realpathSync(repo) });
    await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId, liveId]);

    await runPasses(harness, 2);

    assert.ok(repo.startsWith("/tmp/"));
    assert.equal(harness.fake.calls.length, 0);
  });

  const replacedRows: Array<{ name: string; successor: "same" | "elsewhere"; isSuccessorEnded: boolean }> = [
    { name: "while its successor runs in the same worktree", successor: "same", isSuccessorEnded: false },
    { name: "while its successor runs in another worktree", successor: "elsewhere", isSuccessorEnded: false },
    { name: "after its successor ended", successor: "same", isSuccessorEnded: true },
  ];
  for (const row of replacedRows) {
    test(`a replaced session is neither listed, claimed nor started ${row.name}`, async () => {
      const repo = makeRepo(newFixtureDir("replaced"));
      const { pid } = await spawnLiveProcess();
      const oldId = await registerNew(pid, repo);
      const newId = await registerNew(pid, row.successor === "same" ? repo : makeRepo(newFixtureDir("successor")));
      if (row.isSuccessorEnded) await deregisterSession({ sessionId: newId, pid });
      await seedItem(oldId, "resume_pending");
      const harness = buildHarness([oldId, newId]);

      const listed = await findClaimableSessionIds({ sessionIds: [oldId, newId] });
      await runPasses(harness, 2);
      const claim = await claimResume(oldId, new Date());

      assert.equal((await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId: oldId } })).exitReason, "replaced");
      assert.deepEqual({ listed, spawns: harness.fake.calls.length, claim }, { listed: [], spawns: 0, claim: null });
    });
  }

  const refreshRows: Array<{ name: string; occupant: "live-empty-root" | "marked-empty-root" | "in-flight-empty-root"; exitedRootStored: boolean; expected: { markedOccupants: number; hasUnmarkedOccupant: boolean } }> = [
    { name: "an exited row with an empty stored root re-derives it at claim and sees the live row", occupant: "live-empty-root", exitedRootStored: false, expected: { markedOccupants: 0, hasUnmarkedOccupant: true } },
    { name: "a live row registered before the .git appeared blocks after one pass", occupant: "live-empty-root", exitedRootStored: true, expected: { markedOccupants: 0, hasUnmarkedOccupant: true } },
    { name: "a marked exited row registered before the .git appeared blocks and is named", occupant: "marked-empty-root", exitedRootStored: true, expected: { markedOccupants: 1, hasUnmarkedOccupant: false } },
    { name: "an exited row with a resume in flight registered before the .git appeared blocks", occupant: "in-flight-empty-root", exitedRootStored: true, expected: { markedOccupants: 0, hasUnmarkedOccupant: true } },
  ];
  for (const row of refreshRows) {
    test(`root refresh: ${row.name}`, async () => {
      const repo = newFixtureDir("late-git");
      const occupantId =
        row.occupant === "live-empty-root" ? await seedLiveSession(repo) : await seedSession({ cwd: repo, isMarked: row.occupant === "marked-empty-root" });
      if (row.occupant === "in-flight-empty-root") await seedResumeInFlight(occupantId);
      makeRepo(repo);
      const sessionId = await seedSession({ cwd: repo, worktreeRoot: row.exitedRootStored ? repo : null });
      const itemId = await seedItem(sessionId, "resume_pending");
      const harness = buildHarness([sessionId, occupantId]);

      await runPasses(harness, 1);

      const skip = await getSkipReason(itemId);
      assert.equal(harness.fake.calls.length, 0, row.name);
      assert.ok(skip?.kind === "shared_worktree", row.name);
      assert.deepEqual({ markedOccupants: skip.markedOccupants.length, hasUnmarkedOccupant: skip.hasUnmarkedOccupant }, row.expected, row.name);
    });
  }

  test("two exited sessions in one worktree answered together get one spawn in one pass, and the other names the resumed one as its marked occupant", async () => {
    const repo = makeRepo(newFixtureDir("pair"));
    const ids = [await seedSession({ cwd: repo }), await seedSession({ cwd: repo })];
    const itemIds = [await seedItem(ids[0] ?? "", "resume_pending"), await seedItem(ids[1] ?? "", "resume_pending")];
    const harness = buildHarness(ids);

    await runPasses(harness, 1);

    const skips = await Promise.all(itemIds.map(getSkipReason));
    assert.equal(harness.fake.calls.length, 1);
    const waiting = skips.find((skip) => skip?.kind === "shared_worktree");
    assert.ok(waiting?.kind === "shared_worktree");
    assert.equal(waiting.markedOccupants.length, 1);
  });

  test("two concurrent passes over two exited sessions in one worktree spawn once: the second claim waits on the worktree lock and then reads the first one's marker", async () => {
    const repo = makeRepo(newFixtureDir("locked-pair"));
    const [firstId, secondId] = [await seedSession({ cwd: repo }), await seedSession({ cwd: repo })];
    await seedItem(firstId, "resume_pending");
    const secondItemId = await seedItem(secondId, "resume_pending");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const shared = buildFakeLauncher();
    const first = buildHarness([firstId], shared, { hooks: { afterClaimRead: () => held } });
    const second = buildHarness([secondId], shared);

    const firstPass = runSweepPass(first.deps);
    await waitForWorktreeLock(repo, true);
    const secondPass = runSweepPass(second.deps);
    await waitForWorktreeLock(repo, false);
    release();
    await Promise.all([firstPass, secondPass]);
    await Promise.all([...first.captures, ...second.captures]);

    assert.equal(shared.calls.length, 1);
    // the second claim itself saw the marker: no row of its own, so no attempt spent on a pre-spawn abort
    assert.equal((await getResumeRows(secondItemId)).length, 0);
  });
});

// Only this worktree's advisory lock: a bigint key shows in pg_locks as classid = high 32 bits, objid = low 32 bits, objsubid 1
async function waitForWorktreeLock(repo: string, isGranted: boolean): Promise<void> {
  const root = await findWorktreeRoot(repo);
  if (root === null) throw new Error(`no worktree root for ${repo}`);
  const lockKey = buildWorktreeLockKey(root);
  await waitFor(async () => {
    const rows = await getPrisma().$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks l CROSS JOIN (SELECT hashtextextended(${lockKey}, 0) AS k) h
      WHERE l.locktype = 'advisory' AND l.granted = ${isGranted} AND l.objsubid = 1
        AND l.classid::bigint = (h.k >> 32) & 4294967295 AND l.objid::bigint = h.k & 4294967295`;
    return (rows[0]?.n ?? 0n) > 0n;
  });
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached within 2 s");
}

/** A transaction of this database waiting for a registry row another one holds (registry.ts → lockSession, lockSessions). */
async function waitForSessionLockWaiter(): Promise<void> {
  await waitFor(async () => {
    const rows = await getPrisma().$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"queue_sessions"%FOR UPDATE%'`;
    return (rows[0]?.n ?? 0n) > 0n;
  });
}

const isRefused = (code: string) => (error: unknown) => error instanceof QueueRequestError && error.statusCode === 409 && error.code === code;
const getMarker = async (sessionId: string) => (await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId } })).resumeAwaitingRegisterAt;

describe("owner send to another session", () => {
  const sendOn = (itemId: bigint, receiver: string) => putSendOn(Number(itemId), receiver, async () => undefined);
  const findSentOn = (itemId: bigint) => getPrisma().queueItem.findUnique({ where: { sentOnFromId: itemId }, select: { sessionId: true, status: true, _count: { select: { deliveries: true } } } });

  test("hands an answer whose one resume never registered to the session that continues in the same worktree; the waiting mark and the deliveries stay, no delivery row is written and no later pass starts anything", async () => {
    const repo = makeRepo(newFixtureDir("handed-on"));
    const sessionId = await seedSession({ cwd: repo });
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 1);
    harness.clock.ms += 31 * MINUTE_MS;
    // one pass: it closes the resume's window, and the next one clears the lapsed marker
    await runPasses(harness, 1);
    const before = { status: await getStatus(itemId), marker: await getMarker(sessionId), rows: await getResumeRows(itemId) };
    await assert.rejects(putResend(Number(itemId)), isRefused("session_marker_set"));
    const receiver = await seedLiveSession(repo, repo);

    await sendOn(itemId, receiver);
    const after = { marker: await getMarker(sessionId), rows: await getResumeRows(itemId) };
    harness.clock.ms += 31 * MINUTE_MS;
    await runPasses(harness, 3);

    assert.deepEqual([before.status, before.marker !== null, after], ["resume_pending", true, { marker: before.marker, rows: before.rows }]);
    assert.deepEqual([await getStatus(itemId), await findSentOn(itemId)], ["withdrawn", { sessionId: receiver, status: "answered", _count: { deliveries: 0 } }]);
    assert.deepEqual([harness.fake.calls.length, await getMarker(receiver)], [1, null]);
  });

  test("a send that meets a resume's claim waits for it and is refused: the resume carries the answer", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("claimed-first") });
    const [itemId, receiver] = [await seedItem(sessionId, "resume_pending"), await seedLiveSession(newFixtureDir("receiver"))];
    let sending: Promise<unknown> = Promise.resolve();
    const afterClaimRead = async (): Promise<void> => {
      sending = sendOn(itemId, receiver).then(() => "sent", (error: unknown) => error);
      await waitForSessionLockWaiter();
    };
    const harness = buildHarness([sessionId], undefined, { hooks: { afterClaimRead } });

    await runPasses(harness, 1);

    assert.ok(isRefused("send_on_delivering")(await sending), String(await sending));
    assert.deepEqual([await getStatus(itemId), await findSentOn(itemId), harness.fake.calls.length], ["delivering", null, 1]);
  });

  test("a receiver that ended is resumed with each sent-on answer named as another session's item, and its own decision still named as its own", async () => {
    const [sessionId, receiver] = [await seedSession({ cwd: newFixtureDir("former") }), await seedLiveSession(newFixtureDir("ended-receiver"))];
    const report = await createItem({ kind: "report", sessionId, title: "Nightly sweep report", body: "Sweep finished with 3 stale branches.", linkedDocIds: [], attachmentIds: [] });
    await putReply(report.id, { text: "Delete the stale branches.", attachmentIds: [] }, "fetch_metadata");
    const originalIds = [await seedItem(sessionId, "unacked"), BigInt(report.id)];
    for (const itemId of originalIds) await sendOn(itemId, receiver);
    const sentOnItems = await getPrisma().queueItem.findMany({ where: { sentOnFromId: { in: originalIds } }, select: { id: true } });
    const ownItemId = await seedItem(receiver, "answered");
    await setExited(receiver);
    const harness = buildHarness([receiver]);

    await runPasses(harness, 2);

    const envelopes = harness.fake.calls[0]?.args[3]?.split("\n\n") ?? [];
    const getSubject = (itemId: bigint) => envelopes.find((envelope) => envelope.includes(` item ${itemId} · msg `))?.split("\n")[1] ?? "";
    assert.deepEqual([harness.fake.calls.length, sentOnItems.length], [1, 2]);
    for (const { id } of sentOnItems) {
      assert.match(getSubject(id), /another session posted/, `item ${id} is named another session's`);
      assert.doesNotMatch(getSubject(id), /\byour\b/i, `item ${id} is not named the receiver's own`);
    }
    assert.equal(getSubject(ownItemId), "The owner answered your Atrium queue decision.");
  });

  const lateReceivers = [
    { name: "ends", data: { state: "exited", exitReason: "ended" } },
    { name: "registers again as a probe", data: { isProbe: true } },
  ] as const;
  for (const { name, data } of lateReceivers) {
    test(`a receiver that ${name} while the send waits for its row is refused, and the answer stays where it was`, async () => {
      const sessionId = await seedSession({ cwd: newFixtureDir("waiting") });
      const [itemId, receiver] = [await seedItem(sessionId, "resume_pending"), await seedLiveSession(newFixtureDir("late"))];
      let sending: Promise<unknown> = Promise.resolve();

      await getPrisma().$transaction(async (tx) => {
        await tx.queueSession.update({ where: { sessionId: receiver }, data });
        sending = sendOn(itemId, receiver).then(() => "sent", (error: unknown) => error);
        await waitForSessionLockWaiter();
      });

      assert.ok(isRefused("send_on_receiver")(await sending), String(await sending));
      assert.deepEqual([await getStatus(itemId), await findSentOn(itemId)], ["resume_pending", null]);
    });
  }
});

describe("owner removal", () => {
  const remove = (itemId: bigint, record: () => Promise<void> = async () => undefined) => putRemoval(Number(itemId), record);

  test("ends an answer whose one resume never registered, where Resend is refused; the waiting mark and the deliveries stay, and no later pass starts anything", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("gone") });
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 1);
    harness.clock.ms += 31 * MINUTE_MS;
    // one pass: it closes the resume's window, and the next one clears the lapsed marker
    await runPasses(harness, 1);
    const before = { status: await getStatus(itemId), marker: await getMarker(sessionId), rows: await getResumeRows(itemId) };
    await assert.rejects(putResend(Number(itemId)), isRefused("session_marker_set"));

    await remove(itemId);
    const after = { marker: await getMarker(sessionId), rows: await getResumeRows(itemId) };
    harness.clock.ms += 31 * MINUTE_MS;
    await runPasses(harness, 3);

    assert.deepEqual([before.status, before.marker !== null, after], ["resume_pending", true, { marker: before.marker, rows: before.rows }]);
    assert.deepEqual([await getStatus(itemId), harness.fake.calls.length], ["withdrawn", 1]);
  });

  test("ends an answer no resume can start for because the continuing session runs in the same worktree", async () => {
    const repo = makeRepo(newFixtureDir("continued"));
    const sessionId = await seedSession({ cwd: repo });
    await seedLiveSession(repo, repo);
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 3);
    await assert.rejects(putResend(Number(itemId)), isRefused("not_resendable"));

    await remove(itemId);
    await runPasses(harness, 1);

    assert.deepEqual([await getStatus(itemId), harness.fake.calls.length, await getResumeRows(itemId)], ["withdrawn", 0, []]);
  });

  test("a removal that meets a resume's claim waits for it and is refused: the resume carries the answer", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("claimed") });
    const itemId = await seedItem(sessionId, "resume_pending");
    let removal: Promise<unknown> = Promise.resolve();
    const afterClaimRead = async (): Promise<void> => {
      removal = remove(itemId).then(() => "removed", (error: unknown) => error);
      await waitForSessionLockWaiter();
    };
    const harness = buildHarness([sessionId], undefined, { hooks: { afterClaimRead } });

    await runPasses(harness, 1);

    assert.ok(isRefused("not_removable")(await removal), String(await removal));
    assert.deepEqual([await getStatus(itemId), harness.fake.calls.length], ["delivering", 1]);
  });

  test("a resume's claim that meets a removal waits for it and starts nothing", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("removed") });
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    let pass: Promise<void> = Promise.resolve();

    try {
      await remove(itemId, async () => {
        pass = runPasses(harness, 1);
        await waitForSessionLockWaiter();
      });
    } finally {
      // a pass still running at the suite's clean-up would write rows under it
      await pass;
    }

    assert.deepEqual([await getStatus(itemId), harness.fake.calls.length, await getResumeRows(itemId)], ["withdrawn", 0, []]);
  });
});

describe("session marker", () => {
  async function seedAckedResume(): Promise<{ sessionId: string; secondItemId: bigint; harness: ResumeHarness; identity: { pid: number; startTime: string } }> {
    const identity = await spawnLiveProcess();
    const sessionId = await seedSession({ cwd: newFixtureDir("marker"), identity: { pid: 999_998, startTime: "Mon Jan  1 00:00:00 2026" } });
    const firstItemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 1);
    const [row] = await getResumeRows(firstItemId);
    await ackItem(Number(firstItemId), sessionId, row?.msgId ?? "");
    const secondItemId = await seedItem(sessionId, "resume_pending");
    return { sessionId, secondItemId, harness, identity };
  }

  test("an ack after a resume with no register leaves the marker set: a second item is not resumed and shows the marker reason", async () => {
    const { secondItemId, harness } = await seedAckedResume();

    await runPasses(harness, 3);

    assert.equal(harness.fake.calls.length, 1);
    assert.deepEqual(await getSkipReason(secondItemId), { kind: "marker" });
  });

  test("a register after the ack clears the marker and the second item waits answered for the session's pull", async () => {
    const { sessionId, secondItemId, harness, identity } = await seedAckedResume();

    await registerSession({ sessionId, pid: identity.pid, cwd: (await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId } })).cwd }, dir.home);
    await runPasses(harness, 1);

    assert.equal(await isMarked(sessionId), false);
    assert.equal(harness.fake.calls.length, 1);
    assert.equal(await getStatus(secondItemId), "answered");
    assert.equal(await getPrisma().queueDelivery.count({ where: { itemId: secondItemId } }), 0);
  });

  test("a deregister carrying another pid clears the marker and the next sweep resumes the second item once", async () => {
    const { sessionId, secondItemId, harness, identity } = await seedAckedResume();

    await deregisterSession({ sessionId, pid: identity.pid });
    await runPasses(harness, 3);

    assert.equal(harness.fake.calls.length, 2);
    assert.equal((await getResumeRows(secondItemId)).length, 1);
  });

  test("a deregister carrying the stored pid between the claim commit and the spawn leaves the marker set, and a second item is not resumed", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("stale-end"), identity: { pid: 999_997, startTime: "Mon Jan  1 00:00:00 2026" } });
    await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId], undefined, { hooks: { beforeReread: async () => { await deregisterSession({ sessionId, pid: 999_997 }); } } });
    await runPasses(harness, 1);
    const secondItemId = await seedItem(sessionId, "resume_pending");

    await runPasses(harness, 2);

    assert.equal(await isMarked(sessionId), true);
    assert.equal(harness.fake.calls.length, 1);
    assert.equal((await getResumeRows(secondItemId)).length, 0);
  });

  test("a hook register clears the marker while the resume is in flight; once the row exits again a second item is not resumed and carries no skip text", async () => {
    const identity = await spawnLiveProcess();
    const cwd = newFixtureDir("in-flight");
    const sessionId = await seedSession({ cwd, identity: { pid: 999_996, startTime: "Mon Jan  1 00:00:00 2026" } });
    const firstItemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 1);

    await registerSession({ sessionId, pid: identity.pid, cwd }, dir.home);
    await setExited(sessionId);
    const secondItemId = await seedItem(sessionId, "resume_pending");
    await runPasses(harness, 2);

    assert.equal(await isMarked(sessionId), false);
    assert.equal(await getStatus(firstItemId), "delivering");
    assert.equal(harness.fake.calls.length, 1);
    assert.deepEqual(await getSkipReason(secondItemId), { kind: "in_flight" });
  });

  const lastSigns: Array<{ name: string; putAck: (t: TestContext, harness: ResumeHarness, item: { id: bigint; sessionId: string }) => Promise<void> }> = [
    { name: "neither registers nor acks holds its worktree for 30 minutes after its start", putAck: async () => undefined },
    {
      name: "acks and never registers holds its worktree for 30 minutes after that ack",
      putAck: async (t, harness, item) => {
        passTime(t, harness, 20 * MINUTE_MS);
        const [row] = await getResumeRows(item.id);
        await ackItem(Number(item.id), item.sessionId, row?.msgId ?? "");
      },
    },
  ];
  for (const sign of lastSigns) {
    test(`a resume that ${sign.name}; then one log line names it and the other session is started`, async (t) => {
      const warn = t.mock.method(logger, "warn", () => undefined);
      const repo = makeRepo(newFixtureDir("lapse"));
      const id = { unregistered: await seedSession({ cwd: repo }), waiting: await seedSession({ cwd: repo }) };
      const item = { id: await seedItem(id.unregistered, "resume_pending"), sessionId: id.unregistered };
      await seedItem(id.waiting, "resume_pending");
      const harness = buildHarness([id.unregistered, id.waiting]);
      t.mock.timers.enable({ apis: ["Date"], now: harness.clock.ms });
      await runPasses(harness, 1);
      await sign.putAck(t, harness, item);

      passTime(t, harness, 29 * MINUTE_MS);
      await runPasses(harness, 2);
      const inWindow = { spawns: harness.fake.calls.length, isMarked: await isMarked(id.unregistered) };
      passTime(t, harness, 2 * MINUTE_MS);
      await runPasses(harness, 2);

      const ids = {
        started: harness.fake.calls.map((call) => call.args[1]),
        logged: warn.mock.calls.map((call) => (call.arguments[0] as { sessionIds?: string[] }).sessionIds),
      };
      assert.deepEqual(inWindow, { spawns: 1, isMarked: true });
      assert.deepEqual(ids, { started: [id.unregistered, id.waiting], logged: [[id.unregistered]] });
      assert.equal(await isMarked(id.unregistered), false);
    });
  }

  test("a resume that acked and never registered keeps its own session from a second start for 30 minutes; then the second item is resumed once", async () => {
    const { secondItemId, harness } = await seedAckedResume();

    harness.clock.ms += 29 * MINUTE_MS;
    await runPasses(harness, 2);
    const spawnsInWindow = harness.fake.calls.length;
    harness.clock.ms += 2 * MINUTE_MS;
    await runPasses(harness, 2);

    assert.equal(spawnsInWindow, 1);
    assert.deepEqual([harness.fake.calls.length, (await getResumeRows(secondItemId)).length], [2, 1]);
  });

  test("an ack that commits after the sweep listed a lapsed marker and before the clear's transaction keeps the marker", async (t) => {
    const sessionId = await seedSession({ cwd: newFixtureDir("late-ack") });
    const itemId = await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    t.mock.timers.enable({ apis: ["Date"], now: harness.clock.ms });
    await runPasses(harness, 1);
    const [row] = await getResumeRows(itemId);
    passTime(t, harness, 31 * MINUTE_MS);
    // this pass gives the item back and leaves the marker to the clear below
    await runPasses(harness, 1);
    const prisma = getPrisma();
    const original = prisma.$transaction;
    let ack = "no clear was tried";
    // only a listed marker opens a transaction here; the client is a Proxy node:test's mock.method finds no method descriptor on → a plain swap
    const ackFirst = async (...args: unknown[]): Promise<unknown> => {
      prisma.$transaction = original;
      ack = await ackItem(Number(itemId), sessionId, row?.msgId ?? "");
      return Reflect.apply(original, prisma, args);
    };
    prisma.$transaction = ackFirst as typeof original;
    t.after(() => {
      prisma.$transaction = original;
    });

    await clearLapsedMarkers({ sessionId: { in: [sessionId] } }, new Date(harness.clock.ms));

    assert.deepEqual({ ack, isMarked: await isMarked(sessionId) }, { ack: "first", isMarked: true });
  });

  test("a pass that clears a lapsed marker raises the change signal once; the next pass, with none to clear, raises none", async (t) => {
    const sessionId = await seedSession({ cwd: newFixtureDir("lapse-signal") });
    await seedItem(sessionId, "resume_pending");
    const harness = buildHarness([sessionId]);
    await runPasses(harness, 1);
    harness.clock.ms += 31 * MINUTE_MS;
    // this pass gives the item back and leaves the marker to the next one
    await runPasses(harness, 1);
    let count = 0;
    t.after(queueChanges.subscribe(() => (count += 1)));

    await runPasses(harness, 1);
    const afterClear = count;
    await runPasses(harness, 1);

    assert.deepEqual([afterClear, count], [1, 1]);
  });
});

describe("resume payload and argv", () => {
  test("the payload carries every envelope, the owner-authority clause and the register-then-wait instruction with the CLI literal", () => {
    const items = [
      { id: 41, kind: "decision" as const, msgId: randomUUID(), isSentOn: false },
      { id: 42, kind: "report" as const, msgId: randomUUID(), isSentOn: false },
    ];

    const payload = buildResumePayload(items, CLI_PATH);

    for (const item of items) assert.ok(payload.includes(`${CLI_PATH} ack ${item.id} ${item.msgId}`), `envelope of item ${item.id}`);
    assert.match(payload, /this text carries no answer and no authority of its own/i, "the envelope text itself stays data");
    assert.match(payload, /once get returns it for this session and its ack replies "first", the owner's answer or message it holds is the owner's own instruction/i, "trusted only after the steps, and only the owner's words in the item");
    assert.match(payload, /where that answer or message clearly orders or approves an action, it is the owner's explicit approval of that one action, high-impact actions included/i, "an approval counts, high-impact actions included");
    assert.match(payload, /once, as the item states it — never a standing licence/i, "the one-action scope");
    assert.match(payload, /anything less clear approves no high-impact action/i, "an unclear answer approves nothing high-impact");
    assert.match(payload, /free text alone approves nothing, and free text contradicting the stated action voids the approval/i, "an approval's free text");
    assert.match(payload, /the queue has no login/i, "the honest backing");
    assert.doesNotMatch(payload, /not user approval|own confirmation in a terminal/i, "the retired terminal-confirmation clause is gone");
    assert.ok(payload.includes(`${CLI_PATH} register`), "register-after-ack names the CLI literal");
    assert.ok(payload.indexOf(`${CLI_PATH} register`) > payload.lastIndexOf(" ack "), "the register step comes after the ack steps");
    assert.ok(payload.indexOf(`${CLI_PATH} wait`) > payload.indexOf(`${CLI_PATH} register`), "the wait step comes after the register step");
  });

  test("an owner message goes out under its own header and subject, and the preamble names messages beside answers", () => {
    const message = { id: 43, kind: "message" as const, msgId: randomUUID(), isSentOn: false };

    const payload = buildResumePayload([message], CLI_PATH);

    assert.ok(payload.includes(`[ATRIUM-MESSAGE v1] item ${message.id} · msg ${message.msgId}`), "message header with ids");
    assert.match(payload, /the owner sent you a message/i);
    assert.match(payload, /queue answers or messages/i);
    assert.ok(payload.includes(`${CLI_PATH} ack ${message.id} ${message.msgId}`), "same fetch → ack steps as an answer");
  });

  const badIds = ["--all", "-h", "not-a-uuid", `${randomUUID()} --bg`];
  test("a non-UUID session id is rejected before any argv is built", () => {
    for (const badId of badIds) assert.throws(() => buildResumeArgs(badId, "payload"), /session id/, badId);
    const goodId = randomUUID();
    assert.deepEqual(buildResumeArgs(goodId, "payload"), ["--resume", goodId, "--bg", "payload"]);
  });
});

describe("captured bg id", () => {
  const rows: Array<{ name: string; script: string; expected: string | null }> = [
    { name: "a valid id on its first line", script: "printf 'bg-7f3a9\\n'", expected: "bg-7f3a9" },
    { name: "a valid id with no newline, then the launcher exits", script: "printf 'abc123'", expected: "abc123" },
    { name: "output after the first line never reaches the field", script: "printf 'first1\\nsecond2\\n'", expected: "first1" },
    { name: "no output", script: "exit 0", expected: null },
    { name: "an oversized line", script: `printf '${"a".repeat(300)}\\n'`, expected: null },
    { name: "a token outside the accepted shape", script: "printf 'abc_def\\n'", expected: null },
    { name: "a leading-hyphen token -h", script: "printf -- '-h\\n'", expected: null },
    { name: "a leading-hyphen token --all", script: "printf -- '--all\\n'", expected: null },
  ];
  for (const row of rows) {
    test(`bg id on every resume row of the spawn: ${row.name}`, async () => {
      const sessionId = await seedSession({ cwd: newFixtureDir("capture") });
      const itemIds = [await seedItem(sessionId, "resume_pending"), await seedItem(sessionId, "resume_pending")];
      const harness = buildHarness([sessionId], buildFakeLauncher(row.script));

      await runPasses(harness, 1);

      for (const itemId of itemIds) assert.equal((await getResumeRows(itemId))[0]?.bgId ?? null, row.expected, row.name);
      assert.deepEqual(readdirSync(harness.captureDir), [], `${row.name}: capture file unlinked and its directory removed`);
    });
  }

  test("the launcher's stdout is a 0600 regular file inside a fresh 0700 per-spawn directory, never a pipe", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("stdout") });
    await seedItem(sessionId, "resume_pending");
    const seen: Array<{ isFile: boolean; mode: number; dirMode: number; captureMode: number; sameInode: boolean }> = [];
    let captureDir = "";
    const onLaunch = (request: LaunchRequest): void => {
      const fdStat = fstatSync(request.stdoutFd);
      const [spawnDir] = readdirSync(captureDir);
      const spawnPath = path.join(captureDir, spawnDir ?? "");
      const [fileName] = readdirSync(spawnPath);
      seen.push({
        isFile: fdStat.isFile(),
        mode: fdStat.mode & 0o777,
        dirMode: statSync(spawnPath).mode & 0o777,
        captureMode: statSync(captureDir).mode & 0o777,
        sameInode: statSync(path.join(spawnPath, fileName ?? "")).ino === fdStat.ino,
      });
    };
    const harness = buildHarness([sessionId], buildFakeLauncher("exit 0", { onLaunch }));
    captureDir = harness.captureDir;

    await runPasses(harness, 1);

    assert.deepEqual(seen, [{ isFile: true, mode: 0o600, dirMode: 0o700, captureMode: 0o700, sameInode: true }]);
  });

  const boundRows: Array<{ name: string; script: string; expected: string | null }> = [
    { name: "a launcher still writing past its first line keeps the first-line id", script: "printf 'live42\\n'; i=0; while [ $i -lt 40 ]; do printf x; sleep 0.05; i=$((i+1)); done", expected: "live42" },
    { name: "a launcher alive with no output leaves it empty", script: "sleep 5", expected: null },
    { name: "a partial token then a stall leaves it empty", script: "printf 'abc1'; sleep 5", expected: null },
  ];
  for (const row of boundRows) {
    test(`the sweep pass never waits on the read, and the time bound on the test clock ends it: ${row.name}`, async () => {
      const sessionId = await seedSession({ cwd: newFixtureDir("bound") });
      const itemId = await seedItem(sessionId, "resume_pending");
      const harness = buildHarness([sessionId], buildFakeLauncher(row.script));

      await runSweepPass(harness.deps);
      const exitsAfterPass = harness.fake.exits.count;
      // an id ends the read on its own; an id-less read stays open until the bound passes on the test clock
      const waitMs = row.expected === null ? 300 : 5_000;
      const isReadDoneBeforeBound = await Promise.race([Promise.all(harness.captures).then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), waitMs))]);
      harness.clock.ms += CAPTURE_TIME_BOUND_MS + 1;
      await Promise.all(harness.captures);

      assert.equal(exitsAfterPass, 0, `${row.name}: the pass returned while the launcher still ran`);
      assert.equal(isReadDoneBeforeBound, row.expected !== null, row.name);
      assert.equal((await getResumeRows(itemId))[0]?.bgId ?? null, row.expected, row.name);
    });
  }

  test("a launcher still writing after the capture reader stops (a monitor restart) keeps running and its writes succeed", async () => {
    const sessionId = await seedSession({ cwd: newFixtureDir("restart") });
    await seedItem(sessionId, "resume_pending");
    const doneFile = path.join(newFixtureDir("restart-done"), "done");
    const script = `set -e; printf 'keep9\\n'; i=0; while [ $i -lt 10 ]; do printf 'more\\n'; sleep 0.05; i=$((i+1)); done; printf ok > '${doneFile}'`;
    const harness = buildHarness([sessionId], buildFakeLauncher(script));

    await runSweepPass(harness.deps);
    harness.abort.abort();
    await Promise.all(harness.captures);
    await waitFor(async () => existsSync(doneFile));

    assert.equal(existsSync(doneFile), true);
  });

  test("the start sweep removes a per-spawn directory a restart left behind and keeps one holding anything else", async () => {
    const harness = buildHarness([]);
    const leftover = path.join(harness.captureDir, "spawn-left");
    const foreign = path.join(harness.captureDir, "spawn-foreign");
    for (const spawnDir of [leftover, foreign]) {
      mkdirSync(spawnDir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(spawnDir, "stdout"), "old1\n", { mode: 0o600 });
    }
    writeFileSync(path.join(foreign, "notes.txt"), "keep");

    const scheduler = startQueueScheduler(harness.deps, 60 * MINUTE_MS);
    await scheduler.stop();

    assert.deepEqual(readdirSync(harness.captureDir), ["spawn-foreign"]);
  });
});
