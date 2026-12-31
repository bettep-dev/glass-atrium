// Owner queue sweep: no socket delivery, the stale / exited rule, overdue and exited-row item moves,
// the monitor's withdrawal of a secret-approval item whose request is gone, the token directory drain, the unused image clean-up and the `claude` child env allowlist.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.sweep.test.ts
// Every sweep pass is scoped to this file's session ids → rows other test files seed are never probed or moved.

import test, { type TestContext, after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import type { Prisma, QueueDelivery, QueueDeliveryRoute, QueueItemStatus, QueueSessionExitReason, QueueSessionState } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { logger } from "../src/server/logger.js";
import { buildClaudeChildEnv } from "../src/server/queue/child-env.js";
import { claimPendingItems } from "../src/server/queue/delivery.js";
import { QueueEnvironmentError } from "../src/server/queue/errors.js";
import { UNUSED_IMAGE_TTL_MS, createImage, createSessionUpload } from "../src/server/queue/images.js";
import { createItem } from "../src/server/queue/items.js";
import { getProcessStartTime } from "../src/server/queue/process-start-time.js";
import { createMessages } from "../src/server/queue/owner-sessions.js";
import { HELD_CALL_LIMIT, heldCalls } from "../src/server/queue/held-calls.js";
import { deregisterSession, registerSession } from "../src/server/queue/registry.js";
import { claimResume } from "../src/server/queue/resume-claim.js";
import { SECRET_REQUEST_LIMIT, getLineHash, secretRequests } from "../src/server/queue/scan-approvals.js";
import { startQueueScheduler } from "../src/server/queue/scheduler.js";
import { BATCH_LIMIT, type SweepDeps, deleteTokenFiles, deleteUnusedImages, runSweepPass } from "../src/server/queue/sweep.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const CLI_PATH = "/opt/atrium-test/scripts/atrium-queue.sh";
const MINUTE_MS = 60_000;
const OLD_START_TIME = "Mon Jan  1 00:00:00 2026";

const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "queue-sweep-")));
const dir = { tokens: path.join(fixtureRoot, "tokens"), home: path.join(fixtureRoot, "home"), cwd: path.join(fixtureRoot, "cwd"), images: path.join(fixtureRoot, "images") };
const trackedSessionIds: string[] = [];
const children: ChildProcess[] = [];
let livePid: { pid: number; startTime: string };

before(async () => {
  await lockQueueRows();
  mkdirSync(dir.tokens, { recursive: true, mode: 0o700 });
  mkdirSync(dir.home, { recursive: true });
  mkdirSync(dir.cwd, { recursive: true });
  livePid = await spawnLiveProcess();
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  const prisma = getPrisma();
  await prisma.queueDelivery.deleteMany({ where: { item: { sessionId: { in: trackedSessionIds } } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

async function spawnLiveProcess(): Promise<{ pid: number; startTime: string }> {
  const child = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  children.push(child);
  const pid = child.pid;
  if (pid === undefined) throw new Error("sleep child spawn failed");
  const startTime = await getProcessStartTime(pid);
  if (startTime === null) throw new Error(`start time unreadable for pid ${pid}`);
  return { pid, startTime };
}

async function getGonePid(): Promise<number> {
  const child = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  if (child.pid === undefined) throw new Error("sleep child spawn failed");
  return child.pid;
}

function buildDeps(sessionIds: string[], overrides: Partial<SweepDeps> = {}): SweepDeps {
  return {
    readStartTime: getProcessStartTime,
    now: () => new Date(),
    cliPath: CLI_PATH,
    tokenDir: dir.tokens,
    imageDir: dir.images,
    scope: { sessionIds },
    ...overrides,
  };
}

interface SessionSeed {
  state?: QueueSessionState;
  pid?: number;
  startTime?: string;
  socketPath?: string;
  exitReason?: QueueSessionExitReason;
  lastSeenAt?: Date;
}

async function seedSession(seed: SessionSeed = {}): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  const pid = seed.pid ?? livePid.pid;
  const state = seed.state ?? "live";
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: dir.cwd,
      pid,
      processStartTime: seed.startTime ?? livePid.startTime,
      socketPath: seed.socketPath ?? null,
      state,
      exitReason: state === "exited" ? (seed.exitReason ?? "ended") : null,
      lastSeenAt: seed.lastSeenAt ?? new Date(),
    },
  });
  return sessionId;
}

async function seedItem(sessionId: string, status: QueueItemStatus, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
  const item = await getPrisma().queueItem.create({
    data: {
      kind: "report",
      sessionId,
      title: "Nightly sweep report",
      body: "Sweep finished with 3 stale branches.",
      status,
      answerText: "Delete the stale branches.",
      answeredAt: new Date(),
      ...overrides,
    },
  });
  return item.id;
}

type DeliveryOverrides = Partial<Pick<QueueDelivery, "attempt" | "result">>;

async function seedDelivery(itemId: bigint, route: QueueDeliveryRoute, deadlineOffsetMs: number, overrides: DeliveryOverrides = {}): Promise<void> {
  const deadline = new Date(Date.now() + deadlineOffsetMs);
  await getPrisma().queueDelivery.create({
    data: { msgId: randomUUID(), itemId, route, attempt: 1, result: "sent", sentAt: new Date(deadline.getTime() - 10 * MINUTE_MS), ackDeadlineAt: deadline, ...overrides },
  });
}

async function getStatus(itemId: bigint): Promise<QueueItemStatus> {
  return (await getPrisma().queueItem.findUniqueOrThrow({ where: { id: itemId } })).status;
}

async function getSession(sessionId: string): Promise<{ state: string; exitReason: string | null }> {
  return getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId }, select: { state: true, exitReason: true } });
}

function getDeliveries(itemId: bigint): Promise<QueueDelivery[]> {
  return getPrisma().queueDelivery.findMany({ where: { itemId } });
}

describe("no socket delivery", () => {
  test("an answered item and an owner message on a live row with a socket path stay answered for the session's pull, with no Delivery row", async () => {
    const sessionId = await seedSession({ socketPath: `/private/tmp/cc-socks/${livePid.pid}.sock` });
    const itemId = await seedItem(sessionId, "answered");
    const { items: [message] } = await createMessages({ sessionIds: [sessionId], text: "Rebase onto main before the review.", attachmentIds: [] }, "origin");
    assert.ok(message !== undefined);

    await runSweepPass(buildDeps([sessionId]));

    const ids = [itemId, BigInt(message.id)];
    assert.deepEqual(await Promise.all(ids.map(getStatus)), ["answered", "answered"]);
    assert.deepEqual((await Promise.all(ids.map(getDeliveries))).flat(), []);
  });
});

describe("stale / exited rule", () => {
  test("the same pid read twice gives the same start time under any parent TZ", async () => {
    const savedTz = process.env.TZ;
    try {
      process.env.TZ = "Asia/Seoul";
      const first = await getProcessStartTime(livePid.pid);
      process.env.TZ = "America/Los_Angeles";
      const second = await getProcessStartTime(livePid.pid);
      assert.ok(first !== null && first !== "");
      assert.equal(second, first);
      assert.equal(first, livePid.startTime);
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  const rows: Array<{ name: string; state: QueueSessionState; getIdentity: () => Promise<{ pid: number; startTime: string }>; expected: { state: string; exitReason: string | null } }> = [
    { name: "live row whose process still runs stays live", state: "live", getIdentity: spawnLiveProcess, expected: { state: "live", exitReason: null } },
    { name: "stale row whose process still runs returns to live", state: "stale", getIdentity: spawnLiveProcess, expected: { state: "live", exitReason: null } },
    { name: "stale row whose start time changed ends dead", state: "stale", getIdentity: async () => ({ pid: (await spawnLiveProcess()).pid, startTime: OLD_START_TIME }), expected: { state: "exited", exitReason: "dead" } },
    { name: "live row whose pid is gone ends dead", state: "live", getIdentity: async () => ({ pid: await getGonePid(), startTime: OLD_START_TIME }), expected: { state: "exited", exitReason: "dead" } },
    { name: "live row whose start time changed ends dead", state: "live", getIdentity: async () => ({ pid: (await spawnLiveProcess()).pid, startTime: OLD_START_TIME }), expected: { state: "exited", exitReason: "dead" } },
  ];
  for (const row of rows) {
    test(`the process start time alone decides the row state: ${row.name}`, async () => {
      const identity = await row.getIdentity();
      const sessionId = await seedSession({ ...identity, state: row.state });

      await runSweepPass(buildDeps([sessionId]));

      assert.deepEqual(await getSession(sessionId), row.expected, row.name);
    });
  }

  test("an answered item whose row ends in the pass goes to resume-pending with no Delivery row", async () => {
    const sessionId = await seedSession({ pid: await getGonePid(), startTime: OLD_START_TIME });
    const itemId = await seedItem(sessionId, "answered");

    await runSweepPass(buildDeps([sessionId]));

    assert.equal(await getStatus(itemId), "resume_pending");
    assert.equal((await getDeliveries(itemId)).length, 0);
  });

  test("a resume-pending item returns to answered when its row registers live and stays answered through the next sweep", async () => {
    const identity = await spawnLiveProcess();
    const sessionId = await seedSession({ ...identity, state: "exited" });
    const itemId = await seedItem(sessionId, "resume_pending");

    await registerSession({ sessionId, pid: identity.pid, cwd: dir.cwd }, dir.home);
    await runSweepPass(buildDeps([sessionId]));

    assert.equal(await getStatus(itemId), "answered");
    assert.equal((await getDeliveries(itemId)).length, 0);
  });
});

describe("sweep moves of delivering and deviating items", () => {
  const rows: Array<{ name: string; state: QueueSessionState; status: QueueItemStatus; route?: QueueDeliveryRoute; deadlineOffsetMs?: number; expected: QueueItemStatus }> = [
    { name: "pull delivery past its deadline on a live row → answered", state: "live", status: "delivering", route: "pull", deadlineOffsetMs: -MINUTE_MS, expected: "answered" },
    { name: "socket delivery before its deadline on a live row stays", state: "live", status: "delivering", route: "socket", deadlineOffsetMs: MINUTE_MS, expected: "delivering" },
    { name: "socket delivery past its deadline on a stale row → answered", state: "stale", status: "delivering", route: "socket", deadlineOffsetMs: -MINUTE_MS, expected: "answered" },
    { name: "held past its latest delivery's deadline on a live row → answered", state: "live", status: "held", route: "socket", deadlineOffsetMs: -MINUTE_MS, expected: "answered" },
    { name: "held past its latest delivery's deadline on a stale row → answered", state: "stale", status: "held", route: "socket", deadlineOffsetMs: -MINUTE_MS, expected: "answered" },
    { name: "held before its latest delivery's deadline on a live row stays", state: "live", status: "held", route: "socket", deadlineOffsetMs: MINUTE_MS, expected: "held" },
    { name: "socket delivery past its deadline on an exited row → resume-pending", state: "exited", status: "delivering", route: "socket", deadlineOffsetMs: -MINUTE_MS, expected: "resume_pending" },
    { name: "socket delivery before its deadline on an exited row → resume-pending", state: "exited", status: "delivering", route: "socket", deadlineOffsetMs: MINUTE_MS, expected: "resume_pending" },
    { name: "pull delivery before its deadline on an exited row → resume-pending", state: "exited", status: "delivering", route: "pull", deadlineOffsetMs: MINUTE_MS, expected: "resume_pending" },
    { name: "resume delivery before its deadline on an exited row stays delivering", state: "exited", status: "delivering", route: "resume", deadlineOffsetMs: MINUTE_MS, expected: "delivering" },
    { name: "resume delivery past its deadline on an exited row → resume-pending", state: "exited", status: "delivering", route: "resume", deadlineOffsetMs: -MINUTE_MS, expected: "resume_pending" },
    { name: "unacked on an exited row → resume-pending", state: "exited", status: "unacked", expected: "resume_pending" },
    { name: "held on an exited row → resume-pending", state: "exited", status: "held", expected: "resume_pending" },
    { name: "expired on an exited row → resume-pending", state: "exited", status: "expired", expected: "resume_pending" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const sessionId = await seedSession({ state: row.state });
      const itemId = await seedItem(sessionId, row.status);
      if (row.route !== undefined) await seedDelivery(itemId, row.route, row.deadlineOffsetMs ?? 0);

      await runSweepPass(buildDeps([sessionId]));

      assert.equal(await getStatus(itemId), row.expected, row.name);
    });
  }

  test("an unacked item missed once stays unacked in the pass that returns an overdue one of the same live session to answered", async () => {
    const sessionId = await seedSession();
    const [strandedId, overdueId] = [await seedItem(sessionId, "unacked"), await seedItem(sessionId, "delivering")];
    for (const itemId of [strandedId, overdueId]) await seedDelivery(itemId, "pull", -MINUTE_MS);

    await runSweepPass(buildDeps([sessionId]));

    assert.deepEqual([await getStatus(strandedId), await getStatus(overdueId)], ["unacked", "answered"]);
  });
});

type DeliverySeed = DeliveryOverrides & { route: QueueDeliveryRoute; deadlineOffsetMs: number };
const MISSED: DeliverySeed = { route: "pull", deadlineOffsetMs: -MINUTE_MS };
const OPEN: DeliverySeed = { route: "pull", deadlineOffsetMs: MINUTE_MS };
const HOUR_MS = 60 * MINUTE_MS;
const buildApproval = (answeredAgoMs: number): Partial<Prisma.QueueItemUncheckedCreateInput> => ({
  kind: "decision",
  options: [
    { code: "R1", label: "Drop the table", pros: "frees 40 GB", cons: "no undo" },
    { code: "R2", label: "Keep it", pros: "safe", cons: "disk stays full" },
  ],
  recommendedCode: "R2",
  answerCode: "R1",
  isApprovalClass: true,
  answeredAt: new Date(Date.now() - answeredAgoMs),
});
const PAST_HOUR = buildApproval(HOUR_MS + MINUTE_MS);

async function seedDeliveries(itemId: bigint, deliveries: DeliverySeed[]): Promise<void> {
  for (const { route, deadlineOffsetMs, ...overrides } of deliveries) await seedDelivery(itemId, route, deadlineOffsetMs, overrides);
}

describe("what the deliveries of an item's current attempt decide", () => {
  const rows: Array<{ name: string; state?: QueueSessionState; status?: QueueItemStatus; item?: Partial<Prisma.QueueItemUncheckedCreateInput>; deliveries: DeliverySeed[]; expected: QueueItemStatus }> = [
    { name: "two missed → answered", deliveries: [MISSED, MISSED], expected: "answered" },
    { name: "three missed → unacked", deliveries: [MISSED, MISSED, MISSED], expected: "unacked" },
    { name: "three missed, answered again by the session's return → stays answered for one more delivery", status: "answered", deliveries: [MISSED, MISSED, MISSED], expected: "answered" },
    { name: "two missed and a later one inside its window → stays delivering", deliveries: [MISSED, MISSED, OPEN], expected: "delivering" },
    { name: "an earlier attempt's misses count for nothing after a Resend", item: { nextAttempt: 2 }, deliveries: [MISSED, MISSED, { ...MISSED, attempt: 2 }], expected: "answered" },
    { name: "a failed resume past its deadline is no miss", deliveries: [{ route: "resume", deadlineOffsetMs: -MINUTE_MS, result: "failed" }, MISSED, MISSED], expected: "answered" },
    { name: "an approval missed inside the hour after its answer → answered", item: buildApproval(HOUR_MS - MINUTE_MS), deliveries: [MISSED], expected: "answered" },
    { name: "an approval missed past the hour → unacked", item: PAST_HOUR, deliveries: [MISSED], expected: "unacked" },
    { name: "an approval missed and waiting answered past the hour on a live row → unacked", status: "answered", item: PAST_HOUR, deliveries: [MISSED], expected: "unacked" },
    { name: "an approval missed and waiting answered past the hour on a stale row → unacked", state: "stale", status: "answered", item: PAST_HOUR, deliveries: [MISSED], expected: "unacked" },
    { name: "an approval missed past the hour on an exited row → resume-pending, for its one automatic resume", state: "exited", status: "answered", item: PAST_HOUR, deliveries: [MISSED], expected: "resume_pending" },
    { name: "an approval waiting answered past the hour, its delivery still inside its window → unacked", status: "answered", item: PAST_HOUR, deliveries: [OPEN], expected: "unacked" },
    { name: "an approval waiting answered inside the hour, its delivery still inside its window → stays answered", status: "answered", item: buildApproval(HOUR_MS - MINUTE_MS), deliveries: [OPEN], expected: "answered" },
    { name: "an approval never delivered stays answered past the hour", status: "answered", item: PAST_HOUR, deliveries: [], expected: "answered" },
    { name: "an approval missed only before the owner's Resend stays answered past the hour", status: "answered", item: { ...PAST_HOUR, nextAttempt: 2 }, deliveries: [MISSED], expected: "answered" },
    { name: "an approval missed once, its later delivery inside its window past the hour → stays delivering", item: PAST_HOUR, deliveries: [MISSED, OPEN], expected: "delivering" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const sessionId = await seedSession({ state: row.state });
      const itemId = await seedItem(sessionId, row.status ?? "delivering", row.item);
      await seedDeliveries(itemId, row.deliveries);

      await runSweepPass(buildDeps([sessionId]));

      assert.equal(await getStatus(itemId), row.expected, row.name);
    });
  }

  test("a session that registers again after its third miss is offered the item once more at each return, and each miss ends the offering again", async (t) => {
    const identity = await spawnLiveProcess();
    const sessionId = await seedSession(identity);
    const itemId = await seedItem(sessionId, "answered");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const missDelivery = async (): Promise<[number, QueueItemStatus]> => {
      const claims = await claimPendingItems(sessionId);
      t.mock.timers.tick(11 * MINUTE_MS);
      await runSweepPass(buildDeps([sessionId]));
      return [claims.length, await getStatus(itemId)];
    };

    const missAfterReturn = async (isPassBetween: boolean): Promise<Array<[number, QueueItemStatus]>> => {
      await deregisterSession({ sessionId, pid: identity.pid });
      if (isPassBetween) await runSweepPass(buildDeps([sessionId]));
      await registerSession({ sessionId, pid: identity.pid, cwd: dir.cwd }, dir.home);
      return [await missDelivery(), await missDelivery()];
    };

    const beforeReturn = [await missDelivery(), await missDelivery(), await missDelivery(), await missDelivery()];
    const returns = { afterPass: await missAfterReturn(true), beforePass: [await missAfterReturn(false), await missAfterReturn(false)] };

    const onceMore = [[1, "unacked"], [0, "unacked"]];
    assert.deepEqual(beforeReturn, [[1, "answered"], [1, "answered"], [1, "unacked"], [0, "unacked"]]);
    assert.deepEqual(returns, { afterPass: onceMore, beforePass: [onceMore, onceMore] });
  });
});

describe("a session that registers again", () => {
  const RELAY: Partial<Prisma.QueueItemUncheckedCreateInput> = { kind: "relay", relayHop: 0, answerText: null, answeredAt: null };
  const rows: Array<{ name: string; session?: () => Promise<SessionSeed>; status: QueueItemStatus; item?: Partial<Prisma.QueueItemUncheckedCreateInput>; deliveries: DeliverySeed[]; offered: number }> = [
    { name: "an answer whose third miss no pass has settled is offered", status: "delivering", deliveries: [MISSED, MISSED, MISSED], offered: 1 },
    { name: "an answer still inside its pull's window is offered", status: "delivering", deliveries: [OPEN], offered: 1 },
    { name: "an answer still inside its resume's window is not", status: "delivering", deliveries: [{ ...OPEN, route: "resume" }], offered: 0 },
    {
      name: "an answer of a session whose process died with no deregister is offered",
      session: async () => ({ state: "live", pid: await getGonePid(), startTime: OLD_START_TIME }),
      status: "unacked",
      deliveries: [MISSED, MISSED, MISSED],
      offered: 1,
    },
    { name: "an approval missed three times inside the hour after its answer is offered", status: "unacked", item: buildApproval(HOUR_MS - MINUTE_MS), deliveries: [MISSED, MISSED, MISSED], offered: 1 },
    { name: "an approval missed three times and past the hour is not", status: "unacked", item: PAST_HOUR, deliveries: [MISSED, MISSED, MISSED], offered: 0 },
    { name: "an approval past the hour, still inside its pull's window, is not", status: "delivering", item: PAST_HOUR, deliveries: [OPEN], offered: 0 },
    { name: "a relay missed once is offered", status: "delivering", item: RELAY, deliveries: [MISSED], offered: 1 },
    { name: "a relay still inside its pull's window is not", status: "delivering", item: RELAY, deliveries: [OPEN], offered: 0 },
    { name: "a relay missed three times is not", status: "unacked", item: RELAY, deliveries: [MISSED, MISSED, MISSED], offered: 0 },
  ];
  for (const row of rows) {
    test(`with or without a pass since it ended: ${row.name}`, async () => {
      const returnOnce = async (isPassBetween: boolean): Promise<[number, number]> => {
        const sessionId = await seedSession((await row.session?.()) ?? { state: "exited" });
        const itemId = await seedItem(sessionId, row.status, { ...row.item, ...(row.item?.kind === "relay" ? { fromSessionId: await seedSession() } : {}) });
        await seedDeliveries(itemId, row.deliveries);
        if (isPassBetween) await runSweepPass(buildDeps([sessionId]));
        const { answeredWaiting } = await registerSession({ sessionId, pid: (await spawnLiveProcess()).pid, cwd: dir.cwd }, dir.home);
        return [answeredWaiting, (await claimPendingItems(sessionId)).length];
      };

      const returned = { afterPass: await returnOnce(true), beforePass: await returnOnce(false) };

      assert.deepEqual(returned, { afterPass: [row.offered, row.offered], beforePass: [row.offered, row.offered] });
    });
  }

  test("from its own live process adds no delivery: a repeated register is no return", async () => {
    const identity = await spawnLiveProcess();
    const sessionId = await seedSession(identity);
    const itemIds = [await seedItem(sessionId, "unacked"), await seedItem(sessionId, "delivering")] as const;
    await seedDeliveries(itemIds[0], [MISSED, MISSED, MISSED]);
    await seedDeliveries(itemIds[1], [OPEN]);

    const { answeredWaiting } = await registerSession({ sessionId, pid: identity.pid, cwd: dir.cwd }, dir.home);

    assert.deepEqual([answeredWaiting, await Promise.all(itemIds.map(getStatus))], [0, ["unacked", "delivering"]]);
  });

  test("is offered its own items alone: those of the session it replaces in the same process stay as they were", async () => {
    const identity = await spawnLiveProcess();
    const [sessionId, replacedId] = [await seedSession({ state: "exited" }), await seedSession(identity)];
    const [ownId, otherId] = [await seedItem(sessionId, "unacked"), await seedItem(replacedId, "unacked")];
    for (const itemId of [ownId, otherId]) await seedDeliveries(itemId, [MISSED, MISSED, MISSED]);

    const { answeredWaiting } = await registerSession({ sessionId, pid: identity.pid, cwd: dir.cwd }, dir.home);

    assert.deepEqual([answeredWaiting, await getStatus(ownId), await getStatus(otherId)], [1, "answered", "unacked"]);
    assert.deepEqual(await getSession(replacedId), { state: "exited", exitReason: "replaced" });
  });
});

describe("a failure of one session in a pass", () => {
  const seedOverdueItem = async (sessionId: string): Promise<bigint> => {
    const itemId = await seedItem(sessionId, "delivering");
    await seedDelivery(itemId, "pull", -MINUTE_MS);
    return itemId;
  };
  /** Every registry row lock of one session is refused, as a failing database would; every other statement runs unchanged. */
  const refuseRowLock = (t: TestContext, sessionId: string): void => {
    const prisma = getPrisma();
    const original = prisma.$transaction;
    const buildRefusingTx = (tx: Prisma.TransactionClient): Prisma.TransactionClient =>
      new Proxy(tx, {
        get: (target, key) => {
          if (key !== "$queryRaw") return Reflect.get(target, key) as unknown;
          return (sql: TemplateStringsArray, ...values: unknown[]) =>
            values.includes(sessionId) ? Promise.reject(new Error("canceling statement due to lock timeout")) : target.$queryRaw(sql, ...values);
        },
      });
    const intercepted = (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => original.call(prisma, (tx: Prisma.TransactionClient) => work(buildRefusingTx(tx)));
    // the client is a Proxy node:test's mock.method finds no method descriptor on → a plain swap
    prisma.$transaction = intercepted as typeof original;
    t.after(() => {
      prisma.$transaction = original;
    });
  };
  const getLoggedSessionIds = (calls: Array<{ arguments: unknown[] }>): string[][] => calls.map((call) => [...(call.arguments[0] as { sessionIds: string[] }).sessionIds].sort());

  test("an unreadable process start time stops no other session, and its own sessions keep their stored state, by which their items settle", async (t) => {
    const warn = t.mock.method(logger, "warn", () => undefined);
    const unreadable = await spawnLiveProcess();
    const sessionIds = [
      await seedSession(unreadable),
      await seedSession({ ...unreadable, state: "stale" }),
      await seedSession(),
      await seedSession({ pid: await getGonePid(), startTime: OLD_START_TIME }),
    ];
    const itemIds = await Promise.all(sessionIds.map(seedOverdueItem));
    const readStartTime = async (pid: number): Promise<string | null> => {
      if (pid === unreadable.pid) throw new QueueEnvironmentError(`ps start-time read failed for pid ${pid}`, { cause: new Error("spawn /bin/ps EAGAIN") });
      return getProcessStartTime(pid);
    };

    await runSweepPass(buildDeps(sessionIds, { readStartTime }));

    const states = (await Promise.all(sessionIds.map(getSession))).map((session) => session.state);
    const [unreadableLive, unreadableStale, readableLive, ended] = await Promise.all(itemIds.map(getStatus));
    assert.deepEqual(states, ["live", "stale", "live", "exited"]);
    assert.equal(ended, "resume_pending");
    assert.notEqual(readableLive, "delivering", "the readable session's overdue item did not settle");
    assert.deepEqual([unreadableLive, unreadableStale], [readableLive, readableLive], "an unreadable session's overdue item settles as a readable live one's does");
    assert.deepEqual(getLoggedSessionIds(warn.mock.calls), [sessionIds.slice(0, 2).sort()], "one log line for the pass");
  });

  test("a settlement that fails on every pass stops no other session's, and each pass logs it once", async (t) => {
    const warn = t.mock.method(logger, "warn", () => undefined);
    const failing = await seedSession();
    const others = [await seedSession(), await seedSession()];
    const failingItemId = await seedOverdueItem(failing);
    const otherItemIds = await Promise.all(others.map(seedOverdueItem));
    refuseRowLock(t, failing);

    for (let pass = 0; pass < 2; pass += 1) await runSweepPass(buildDeps([failing, ...others]));

    const settled = await Promise.all(otherItemIds.map(getStatus));
    assert.equal(await getStatus(failingItemId), "delivering");
    assert.ok(settled.every((status) => status !== "delivering"), `another session's overdue item did not settle: ${settled.join(", ")}`);
    assert.deepEqual(getLoggedSessionIds(warn.mock.calls), [[failing], [failing]]);
  });

  test("a waiting mark whose check fails stays for the next pass, and the other session's old mark is cleared", async (t) => {
    t.mock.method(logger, "warn", () => undefined);
    const [failing, other] = [await seedSession({ state: "exited" }), await seedSession({ state: "exited" })];
    for (const sessionId of [failing, other]) {
      await seedItem(sessionId, "resume_pending");
      await claimResume(sessionId, new Date(Date.now() - 31 * MINUTE_MS));
    }
    // this pass gives the items back and leaves both marks to the next one
    await runSweepPass(buildDeps([failing, other]));
    refuseRowLock(t, failing);

    await runSweepPass(buildDeps([failing, other]));

    const marked = await getPrisma().queueSession.findMany({ where: { sessionId: { in: [failing, other] }, resumeAwaitingRegisterAt: { not: null } }, select: { sessionId: true } });
    assert.deepEqual(marked, [{ sessionId: failing }]);
  });
});

describe("relay settlement", () => {
  const DAY_MS = 24 * 60 * MINUTE_MS;
  const seedRelay = async (recipient: SessionSeed, status: QueueItemStatus): Promise<{ recipient: string; relay: bigint }> => {
    const id = { sender: await seedSession(), recipient: await seedSession(recipient) };
    const relay = await getPrisma().queueItem.create({
      data: { kind: "relay", sessionId: id.recipient, fromSessionId: id.sender, relayHop: 0, title: "Lint is green", body: "Lint is green on feature/queue-mcp.", status },
    });
    return { recipient: id.recipient, relay: relay.id };
  };
  const rows: Array<{ name: string; recipient: SessionSeed; status: QueueItemStatus; missedCount?: number; expected: QueueItemStatus }> = [
    { name: "an undelivered relay on a row that died stays answered and never turns resume-pending", recipient: { state: "exited", exitReason: "dead" }, status: "answered", expected: "answered" },
    { name: "a relay claim past its deadline on an exited row goes back to answered, never resume-pending", recipient: { state: "exited", exitReason: "dead" }, status: "delivering", missedCount: 1, expected: "answered" },
    { name: "a relay missed three times on an exited row turns unacked, never resume-pending", recipient: { state: "exited", exitReason: "dead" }, status: "delivering", missedCount: 3, expected: "unacked" },
    { name: "a relay on a replaced row lapses at the next pass", recipient: { state: "exited", exitReason: "replaced" }, status: "answered", expected: "withdrawn" },
    { name: "an unacked relay on a row ended past the lapse bound lapses", recipient: { state: "exited", exitReason: "ended", lastSeenAt: new Date(Date.now() - 3 * DAY_MS - MINUTE_MS) }, status: "unacked", expected: "withdrawn" },
    { name: "a relay on a row ended inside the lapse bound stays", recipient: { state: "exited", exitReason: "ended", lastSeenAt: new Date(Date.now() - 3 * DAY_MS + 60 * MINUTE_MS) }, status: "answered", expected: "answered" },
    { name: "a relay on a live row unseen past the lapse bound stays", recipient: { state: "live", lastSeenAt: new Date(Date.now() - 4 * DAY_MS) }, status: "answered", expected: "answered" },
    { name: "a delivered relay on a replaced row stays delivered", recipient: { state: "exited", exitReason: "replaced" }, status: "delivered", expected: "delivered" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const id = await seedRelay(row.recipient, row.status);
      for (let missed = 0; missed < (row.missedCount ?? 0); missed += 1) await seedDelivery(id.relay, "pull", -MINUTE_MS);

      await runSweepPass(buildDeps([id.recipient]));

      const settled = await getPrisma().queueItem.findUniqueOrThrow({ where: { id: id.relay }, select: { status: true, relayClosedAt: true } });
      assert.deepEqual([settled.status, settled.relayClosedAt !== null], [row.expected, row.expected === "withdrawn"], row.name);
    });
  }

  const ends: Array<{ name: string; getPid: () => Promise<number>; end: (sessionId: string, pid: number) => Promise<unknown> }> = [
    { name: "signs off", getPid: async () => livePid.pid, end: (sessionId, pid) => deregisterSession({ sessionId, pid }) },
    { name: "is found dead by a pass", getPid: getGonePid, end: (sessionId) => runSweepPass(buildDeps([sessionId])) },
  ];
  for (const row of ends) {
    test(`a relay to a session of four days that ${row.name} stays for three days from that end, then lapses`, async () => {
      const pid = await row.getPid();
      const id = await seedRelay({ pid, lastSeenAt: new Date(Date.now() - 4 * DAY_MS) }, "answered");
      await row.end(id.recipient, pid);
      const endedMs = Date.now();
      const getStatusAfter = async (ms: number): Promise<QueueItemStatus> => {
        await runSweepPass(buildDeps([id.recipient], { now: () => new Date(endedMs + ms) }));
        return getStatus(id.relay);
      };

      const statuses = [await getStatusAfter(0), await getStatusAfter(3 * DAY_MS - MINUTE_MS), await getStatusAfter(3 * DAY_MS)];

      assert.equal((await getSession(id.recipient)).state, "exited");
      assert.deepEqual(statuses, ["answered", "answered", "withdrawn"]);
    });
  }
});

describe("scheduler start sweep", () => {
  test("a scheduler started after a restart moves an overdue delivering item back to answered in its start pass", async () => {
    const sessionId = await seedSession();
    const itemId = await seedItem(sessionId, "delivering");
    await seedDelivery(itemId, "pull", -MINUTE_MS);

    const scheduler = startQueueScheduler(buildDeps([sessionId]), 60 * MINUTE_MS);
    await scheduler.stop();

    assert.equal(await getStatus(itemId), "answered");
  });
});

describe("scan-approval expiry", () => {
  test("a scheduler pass removes the scan-approval requests expired at its clock and keeps the unexpired ones", async () => {
    const createRequest = (): string => {
      const line = `sentinel_${randomUUID().replaceAll("-", "")} = 3`;
      return secretRequests.create({
        sessionId: randomUUID(),
        agent: { id: "a3f9c2d17b4e8f05", type: "glass-atrium-dev-node" },
        path: "/Users/owner/Desktop/git/glass-atrium/monitor/src/server/config.ts",
        rule: "SEC-013",
        lines: [{ text: line, hash: getLineHash(line) }],
      });
    };
    const approvedId = createRequest();
    secretRequests.approve(approvedId);
    const pendingId = createRequest();
    const clock = new Date(Date.now() + SECRET_REQUEST_LIMIT.APPROVED_MS + MINUTE_MS);

    const scheduler = startQueueScheduler(buildDeps([], { now: () => clock }), 60 * MINUTE_MS);
    await scheduler.stop();

    assert.deepEqual([secretRequests.find(approvedId), secretRequests.find(pendingId)?.state], [null, "pending"]);
  });
});

describe("held-call lapse", () => {
  test("on a monitor nobody asks, a pass removes the call whose hook stopped asking and leaves the one record of its end", async (t) => {
    const sessionId = randomUUID();
    const bytes = Buffer.from(JSON.stringify({ session_id: sessionId, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm test" } }));
    const { id } = heldCalls.open(bytes, createHash("sha256").update(bytes).digest("hex"));
    const where = { actionKind: "queue-held-call.close", payload: { path: ["change", "callId"], equals: id } };
    const getElapsedMs = performance.now.bind(performance);
    t.mock.method(performance, "now", () => getElapsedMs() + HELD_CALL_LIMIT.LAPSE_MS);

    const scheduler = startQueueScheduler(buildDeps([]), 60 * MINUTE_MS);
    await scheduler.stop();

    // read from the record alone: any call to the store would itself remove what lapsed
    for (let attempt = 0; attempt < 80 && (await getPrisma().auditLog.count({ where })) === 0; attempt += 1) await delay(25);
    const rows = await getPrisma().auditLog.findMany({ where, select: { payload: true } });
    await getPrisma().auditLog.deleteMany({ where });
    assert.deepEqual(rows, [{ payload: { change: { sessionId, callId: id, reason: "lapse" } } }]);
  });
});

describe("monitor withdrawal of a secret-approval item whose request is gone", () => {
  const createRequest = (sessionId: string): string => {
    const line = `retries_${randomUUID().replaceAll("-", "")} = 3`;
    return secretRequests.create({
      sessionId,
      agent: { id: "a3f9c2d17b4e8f05", type: "glass-atrium-dev-node" },
      path: "/Users/owner/Desktop/git/glass-atrium/monitor/src/server/config.ts",
      rule: "SEC-013",
      lines: [{ text: line, hash: getLineHash(line) }],
    });
  };
  /** A posted, linked secret-approval item and its request. */
  const postApproval = async (sessionId: string): Promise<{ itemId: bigint; requestId: string }> => {
    const requestId = createRequest(sessionId);
    const { id } = await createItem({ kind: "secret-approval", sessionId, requestId });
    return { itemId: BigInt(id), requestId };
  };
  /** The row a refused link leaves when its removal fails: the item committed, its request still held unlinked. */
  const seedLeftover = async (sessionId: string): Promise<{ itemId: bigint; requestId: string }> => {
    const posted = await postApproval(sessionId);
    const { title, body, options, recommendedCode } = await getPrisma().queueItem.delete({ where: { id: posted.itemId } });
    secretRequests.delete(posted.requestId);
    const requestId = createRequest(sessionId);
    const item = await getPrisma().queueItem.create({
      data: { kind: "decision", sessionId, title, body, options: options ?? [], recommendedCode, isApprovalClass: true, secretRequestId: requestId },
    });
    return { itemId: item.id, requestId };
  };
  const getWithdrawal = (itemId: bigint) =>
    getPrisma().queueItem.findUniqueOrThrow({ where: { id: itemId }, select: { status: true, withdrawReason: true, answerCode: true, answeredAt: true, relayClosedAt: true, closedAt: true } });
  const runScheduledPass = async (deps: SweepDeps): Promise<void> => {
    const scheduler = startQueueScheduler(deps, 60 * MINUTE_MS);
    await scheduler.stop();
  };

  test("a link-cap leftover whose request is held unlinked stays open on every pass until its 15-minute lapse, then is withdrawn on the next pass", async () => {
    const sessionId = await seedSession();
    const { itemId, requestId } = await seedLeftover(sessionId);
    const createdAt = secretRequests.find(requestId)?.createdAt.getTime() ?? Number.NaN;

    const states: string[] = [];
    for (const offsetMs of [0, SECRET_REQUEST_LIMIT.UNLINKED_MS - MINUTE_MS, SECRET_REQUEST_LIMIT.UNLINKED_MS]) {
      await runScheduledPass(buildDeps([sessionId], { now: () => new Date(createdAt + offsetMs) }));
      states.push((await getWithdrawal(itemId)).status);
    }

    assert.deepEqual(states, ["open", "open", "withdrawn"]);
  });

  test("after a store reset standing in for a restart, the start pass withdraws every open secret-approval item in scope with the monitor's reason", async () => {
    const sessionId = await seedSession();
    const posted = [await postApproval(sessionId), await postApproval(sessionId), await seedLeftover(sessionId)];
    for (const { requestId } of posted) secretRequests.delete(requestId);

    await runScheduledPass(buildDeps([sessionId]));

    const rows = await Promise.all(posted.map(({ itemId }) => getWithdrawal(itemId)));
    assert.deepEqual(rows.map((row) => [row.status, row.withdrawReason]), posted.map(() => ["withdrawn", "monitor_request_gone"]));
  });

  test("a pass between the item's commit and its request's link never withdraws it", async (t) => {
    const sessionId = await seedSession();
    const requestId = createRequest(sessionId);
    const prisma = getPrisma();
    const original = prisma.$transaction;
    // restored before the pass → the pass's own transactions run unintercepted
    const intercepted = async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      prisma.$transaction = original;
      const result = await original.call(prisma, work);
      await runSweepPass(buildDeps([sessionId]));
      return result;
    };
    // the client is a Proxy node:test's mock.method finds no method descriptor on → a plain swap; the item post uses the callback form only
    prisma.$transaction = intercepted as typeof original;
    t.after(() => {
      prisma.$transaction = original;
    });

    const { id } = await createItem({ kind: "secret-approval", sessionId, requestId });
    await runSweepPass(buildDeps([sessionId]));

    assert.deepEqual([(await getWithdrawal(BigInt(id))).status, secretRequests.find(requestId)?.state], ["open", "pending"]);
  });

  test("a pass leaves every request the store holds exactly as it was", async () => {
    const sessionId = await seedSession();
    const held = [await postApproval(sessionId), await seedLeftover(sessionId), await postApproval(sessionId)];
    secretRequests.approve(held[2].requestId);
    const gone = await postApproval(sessionId);
    secretRequests.delete(gone.requestId);
    const before = held.map(({ requestId }) => secretRequests.find(requestId));

    await runSweepPass(buildDeps([sessionId]));

    assert.deepEqual(held.map(({ requestId }) => secretRequests.find(requestId)), before);
    assert.equal((await getWithdrawal(gone.itemId)).status, "withdrawn");
  });

  test("a withdrawn item gets a close time and no answer code, answer time or relay close stamp", async () => {
    const sessionId = await seedSession();
    const { itemId, requestId } = await postApproval(sessionId);
    secretRequests.delete(requestId);

    await runSweepPass(buildDeps([sessionId]));

    const { closedAt, ...row } = await getWithdrawal(itemId);
    assert.deepEqual(row, { status: "withdrawn", withdrawReason: "monitor_request_gone", answerCode: null, answeredAt: null, relayClosedAt: null });
    assert.ok(closedAt !== null, "a withdrawn item has no close time");
  });

  test("only an open secret-approval item in the pass's scope is withdrawn; an answered one, a plain decision and another scope's item stay as they were", async () => {
    const sessionId = await seedSession();
    const outside = await seedSession();
    const answered = await postApproval(sessionId);
    await getPrisma().queueItem.update({ where: { id: answered.itemId }, data: { status: "answered", answerCode: "R2", answeredAt: new Date() } });
    const foreign = await postApproval(outside);
    for (const { requestId } of [answered, foreign]) secretRequests.delete(requestId);
    const plain = await getPrisma().queueItem.create({
      data: { kind: "decision", sessionId, title: "Pick the cache backend", body: "Two options fit.", options: [{ code: "R1", label: "Postgres", pros: "no new service", cons: "slower" }, { code: "R2", label: "Redis", pros: "fast", cons: "one more daemon" }], recommendedCode: "R1" },
    });

    await runSweepPass(buildDeps([sessionId]));

    const rows = await Promise.all([answered.itemId, plain.id, foreign.itemId].map(getWithdrawal));
    assert.deepEqual(rows.map((row) => [row.status, row.withdrawReason]), [["answered", null], ["open", null], ["open", null]]);
  });

  test("a gone item behind more held items than one read batch is still withdrawn in the same pass, and every held item stays open", async (t) => {
    const sessionId = await seedSession();
    const held: Array<{ itemId: bigint; requestId: string }> = [];
    for (let count = 0; count <= BATCH_LIMIT; count += 1) held.push(await postApproval(sessionId));
    // frees the store's linked-request ceiling for the tests after this one
    t.after(() => {
      for (const { requestId } of held) secretRequests.delete(requestId);
    });
    const gone = await postApproval(sessionId);
    secretRequests.delete(gone.requestId);

    await runSweepPass(buildDeps([sessionId]));

    const heldOpenCount = await getPrisma().queueItem.count({ where: { id: { in: held.map(({ itemId }) => itemId) }, status: "open" } });
    assert.deepEqual([(await getWithdrawal(gone.itemId)).status, heldOpenCount], ["withdrawn", held.length]);
  });
});

describe("token directory drain", () => {
  test("every session token file is removed whatever its session's state or age; a non-session entry stays", async () => {
    const liveId = await seedSession();
    const exitedId = await seedSession({ state: "exited" });
    const files = { live: liveId, exited: exitedId, unknownOld: randomUUID(), unknownFresh: randomUUID(), notUuid: "notes.txt" };
    const tokenDir = path.join(fixtureRoot, "drain-tokens");
    mkdirSync(tokenDir, { mode: 0o700 });
    const hourAgo = new Date(Date.now() - 60 * MINUTE_MS);
    for (const [key, name] of Object.entries(files)) {
      writeFileSync(path.join(tokenDir, name), randomUUID(), { mode: 0o600 });
      if (key !== "unknownFresh") utimesSync(path.join(tokenDir, name), hourAgo, hourAgo);
    }

    await deleteTokenFiles(buildDeps([liveId, exitedId, files.unknownOld, files.unknownFresh], { tokenDir }));

    assert.deepEqual(readdirSync(tokenDir), [files.notUuid]);
  });
});

describe("unused image clean-up", () => {
  // a real 3 × 2 PNG
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==", "base64");

  test("an upload no claim took within the window, the owner's or a session's, is deleted with its file; a fresh, a claimed or another folder's upload stays", async (t) => {
    const imageDir = path.join(fixtureRoot, "clean-images");
    const otherDir = path.join(fixtureRoot, "other-images");
    const now = new Date();
    const pastWindow = new Date(now.getTime() - UNUSED_IMAGE_TTL_MS - MINUTE_MS);
    const images = {
      unusedOld: await createImage(imageDir, png, "old.png", null),
      sessionUnusedOld: await createImage(imageDir, png, "session-old.png", await seedSession()),
      unusedFresh: await createImage(imageDir, png, "fresh.png", null),
      usedOld: await createImage(imageDir, png, "used.png", null),
      otherFolderOld: await createImage(otherDir, png, "elsewhere.png", null),
    };
    const ids = Object.values(images).map((image) => image.id);
    t.after(() => getPrisma().queueImage.deleteMany({ where: { id: { in: ids } } }));
    await getPrisma().queueImage.updateMany({ where: { id: { in: [images.unusedOld.id, images.otherFolderOld.id] } }, data: { createdAt: pastWindow } });
    await getPrisma().queueImage.update({ where: { id: images.sessionUnusedOld.id }, data: { createdAt: pastWindow } });
    await getPrisma().queueImage.update({ where: { id: images.usedOld.id }, data: { createdAt: pastWindow, usedAt: pastWindow } });
    writeFileSync(path.join(imageDir, "notes.txt"), "kept");

    await deleteUnusedImages(buildDeps([], { imageDir, now: () => now }));

    const kept = await getPrisma().queueImage.findMany({ where: { id: { in: ids } }, select: { id: true } });
    assert.deepEqual(new Set(kept.map((row) => row.id)), new Set([images.unusedFresh.id, images.usedOld.id, images.otherFolderOld.id]));
    assert.deepEqual(readdirSync(imageDir).sort(), [`${images.unusedFresh.id}.png`, `${images.usedOld.id}.png`, "notes.txt"].sort());
    assert.deepEqual(readdirSync(otherDir), [`${images.otherFolderOld.id}.png`]);
  });
});

describe("unused session file clean-up", () => {
  test("a session's text file or PDF no post claimed within the window is deleted with its file; a fresh one stays", async (t) => {
    const imageDir = path.join(fixtureRoot, "clean-files");
    const now = new Date();
    const sessionId = await seedSession();
    const files = {
      textOld: await createSessionUpload(imageDir, Buffer.from("build log\n"), "run.log", sessionId, REPO_SECRET_SCANNER_PATH),
      pdfOld: await createSessionUpload(imageDir, Buffer.from("%PDF-1.4\n%%EOF\n"), "plan.pdf", sessionId, REPO_SECRET_SCANNER_PATH),
      textFresh: await createSessionUpload(imageDir, Buffer.from("notes\n"), "notes.md", sessionId, REPO_SECRET_SCANNER_PATH),
    };
    const ids = Object.values(files).map((file) => file.id);
    t.after(() => getPrisma().queueImage.deleteMany({ where: { id: { in: ids } } }));
    await getPrisma().queueImage.updateMany({ where: { id: { in: [files.textOld.id, files.pdfOld.id] } }, data: { createdAt: new Date(now.getTime() - UNUSED_IMAGE_TTL_MS - MINUTE_MS) } });

    await deleteUnusedImages(buildDeps([sessionId], { imageDir, now: () => now }));

    const kept = await getPrisma().queueImage.findMany({ where: { id: { in: ids } }, select: { id: true } });
    assert.deepEqual(kept.map((row) => row.id), [files.textFresh.id]);
    assert.deepEqual(readdirSync(imageDir), [`${files.textFresh.id}.txt`]);
  });
});

describe("session rows that hold uploads", () => {
  // a real 3 × 2 PNG
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==", "base64");

  async function seedUploads(imageDir: string, uploader: string, pastWindow: Date): Promise<{ unusedOld: string; unusedFresh: string; usedOld: string }> {
    const ids = {
      unusedOld: (await createImage(imageDir, png, "old.png", uploader)).id,
      unusedFresh: (await createImage(imageDir, png, "fresh.png", uploader)).id,
      usedOld: (await createImage(imageDir, png, "used.png", uploader)).id,
    };
    await getPrisma().queueImage.update({ where: { id: ids.unusedOld }, data: { createdAt: pastWindow } });
    await getPrisma().queueImage.update({ where: { id: ids.usedOld }, data: { createdAt: pastWindow, usedAt: pastWindow } });
    return ids;
  }

  test("a session row still holding uploads cannot be deleted, and its uploads and their files stay", async (t) => {
    const imageDir = path.join(fixtureRoot, "held-images");
    const sessionId = await seedSession({ state: "exited" });
    const ids = await seedUploads(imageDir, sessionId, new Date(Date.now() - UNUSED_IMAGE_TTL_MS - MINUTE_MS));
    t.after(() => getPrisma().queueImage.deleteMany({ where: { id: { in: Object.values(ids) } } }));

    await assert.rejects(getPrisma().queueSession.delete({ where: { sessionId } }));

    assert.equal(await getPrisma().queueSession.count({ where: { sessionId } }), 1);
    assert.equal(await getPrisma().queueImage.count({ where: { id: { in: Object.values(ids) } } }), 3);
    assert.equal(readdirSync(imageDir).length, 3);
  });

  test("a replaced row's unclaimed past-window upload is swept with its file, its fresh and claimed uploads stay, and the row is kept", async (t) => {
    const imageDir = path.join(fixtureRoot, "replaced-images");
    const now = new Date();
    const sessionId = await seedSession();
    const ids = await seedUploads(imageDir, sessionId, new Date(now.getTime() - UNUSED_IMAGE_TTL_MS - MINUTE_MS));
    t.after(() => getPrisma().queueImage.deleteMany({ where: { id: { in: Object.values(ids) } } }));
    await getPrisma().queueSession.update({ where: { sessionId }, data: { state: "exited", exitReason: "replaced" } });

    await deleteUnusedImages(buildDeps([sessionId], { imageDir, now: () => now }));

    const kept = await getPrisma().queueImage.findMany({ where: { id: { in: Object.values(ids) } }, select: { id: true, uploaderSessionId: true } });
    assert.deepEqual(new Set(kept.map((row) => row.id)), new Set([ids.unusedFresh, ids.usedOld]));
    assert.ok(kept.every((row) => row.uploaderSessionId === sessionId));
    assert.deepEqual(readdirSync(imageDir).sort(), [`${ids.unusedFresh}.png`, `${ids.usedOld}.png`].sort());
    assert.deepEqual(await getSession(sessionId), { state: "exited", exitReason: "replaced" });
  });
});

describe("claude child env", () => {
  const source = { HOME: "/Users/owner", PATH: "/opt/homebrew/bin:/usr/bin", USER: "owner", LANG: "en_US.UTF-8", TMPDIR: "/var/tmp/", DATABASE_URL: "fixture", CLAUDE_CONFIG_DIR: "/Users/owner/.claude-other", GA_ROOT: "/x" };
  const base = { HOME: source.HOME, PATH: source.PATH, USER: source.USER, LANG: source.LANG, TMPDIR: source.TMPDIR };
  const rows = [
    { name: "default profile: no CLAUDE_CONFIG_DIR even when the monitor env has one", configDir: null, expected: base },
    { name: "recorded config dir: CLAUDE_CONFIG_DIR is the row's value", configDir: "/Users/owner/.claude-work", expected: { ...base, CLAUDE_CONFIG_DIR: "/Users/owner/.claude-work" } },
  ];
  for (const row of rows) {
    test(`the child env is exactly the allowlist: ${row.name}`, () => {
      assert.deepEqual(buildClaudeChildEnv(row.configDir, source), row.expected);
    });
  }
});
