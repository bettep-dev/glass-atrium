// Who raises the queue's change signal: every act that saves an item, a delivery or a session raises it once; a refused or rolled-back act,
// an ask that claims nothing and a read raise none → a page's own read never causes its next one.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.changes.test.ts

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import "dotenv/config";

import type { Prisma, QueueItemStatus } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { queueChanges } from "../src/server/queue/changes.js";
import { ackItem, claimPendingItems, getPendingCount, withdrawItem } from "../src/server/queue/delivery.js";
import { heldCalls } from "../src/server/queue/held-calls.js";
import { type PromptItemReport, createItem, getCount, getItemOrThrow, putPromptItem, takeDeny, withdrawPromptItems } from "../src/server/queue/items.js";
import { putAnswer, putLater, putPress, putRedaction, putRemoval, putReply, putResend, putSeen, putSendOn } from "../src/server/queue/owner-items.js";
import { createMessages, getOwnerSessions } from "../src/server/queue/owner-sessions.js";
import { getOwnerItemOrThrow, getOwnerItems, getOwnerOrders, getRecentResumes, getSessionIdPrefix } from "../src/server/queue/owner-views.js";
import { getProcessStartTime } from "../src/server/queue/process-start-time.js";
import { deregisterSession, putSessionName, registerSession } from "../src/server/queue/registry.js";
import { createRelay } from "../src/server/queue/relay.js";
import { claimResume, putBgId, putSpawnFailed } from "../src/server/queue/resume-claim.js";
import { ownerListQuerySchema, ownerOrdersQuerySchema, ownerSessionsQuerySchema, recentResumesQuerySchema } from "../src/server/queue/schemas.js";
import { type SweepDeps, runSweepPass } from "../src/server/queue/sweep.js";
import type { PageOriginSignal } from "../src/server/request-guards.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const MINUTE_MS = 60_000;
const OLD_START_TIME = "Mon Jan  1 00:00:00 2026";
const SIGNAL: PageOriginSignal = "origin";
const REPORT = { kind: "report", title: "Nightly sweep report", body: "Sweep finished with 3 stale branches.", linkedDocIds: [], attachmentIds: [] } as const;

const DECISION = {
  kind: "decision",
  options: [
    { code: "R1", label: "Merge", pros: "", cons: "" },
    { code: "R2", label: "Hold", pros: "", cons: "" },
  ],
  recommendedCode: "R1",
} satisfies Partial<Prisma.QueueItemUncheckedCreateInput>;

const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "queue-changes-")));
const dir = { home: path.join(fixtureRoot, "home"), cwd: path.join(fixtureRoot, "cwd"), images: path.join(fixtureRoot, "images"), tokens: path.join(fixtureRoot, "tokens") };
const trackedSessionIds: string[] = [];
let sleeper: ChildProcess;
let live: { pid: number; startTime: string };

type Act = () => Promise<unknown>;
/** `arrange` seeds the rows and hands back the act → no signal of the seeding is counted. */
interface Row {
  name: string;
  arrange: () => Promise<Act>;
}

before(async () => {
  await lockQueueRows();
  mkdirSync(dir.home, { recursive: true });
  mkdirSync(dir.cwd, { recursive: true });
  sleeper = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  assert.ok(sleeper.pid !== undefined);
  const startTime = await getProcessStartTime(sleeper.pid);
  assert.ok(startTime !== null);
  live = { pid: sleeper.pid, startTime };
});

after(async () => {
  sleeper.kill("SIGKILL");
  const prisma = getPrisma();
  const owned = { sessionId: { in: trackedSessionIds } };
  await prisma.queueDelivery.deleteMany({ where: { item: owned } });
  // an item sent on or answered by a relay is named by the later one → newest first
  for (const { id } of await prisma.queueItem.findMany({ where: owned, orderBy: { id: "desc" }, select: { id: true } })) await prisma.queueItem.delete({ where: { id } });
  await prisma.queueSession.deleteMany({ where: owned });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

async function getSignalCount(act: Act): Promise<number> {
  let count = 0;
  const end = queueChanges.subscribe(() => (count += 1));
  try {
    await act();
  } finally {
    end();
  }
  return count;
}

async function seedSession(overrides: Partial<Prisma.QueueSessionUncheckedCreateInput> = {}): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  await getPrisma().queueSession.create({
    data: { sessionId, isConfigDirSet: false, profileLabel: "default", cwd: dir.cwd, pid: live.pid, processStartTime: live.startTime, state: "live", lastSeenAt: new Date(), ...overrides },
  });
  return sessionId;
}

const seedEndedSession = (): Promise<string> => seedSession({ state: "exited", exitReason: "ended" });

async function seedItem(sessionId: string, status: QueueItemStatus, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<number> {
  const answer = status === "open" ? {} : { answerText: "Delete the stale branches.", answeredAt: new Date(), answerRoute: "reply" as const, answerSignal: SIGNAL };
  const item = await getPrisma().queueItem.create({ data: { sessionId, kind: "report", title: REPORT.title, body: REPORT.body, status, ...answer, ...overrides } });
  return Number(item.id);
}

async function seedMissedDelivery(itemId: number): Promise<void> {
  const deadline = new Date(Date.now() - MINUTE_MS);
  await getPrisma().queueDelivery.create({
    data: { msgId: randomUUID(), itemId: BigInt(itemId), route: "pull", attempt: 1, result: "sent", sentAt: new Date(deadline.getTime() - 10 * MINUTE_MS), ackDeadlineAt: deadline },
  });
}

async function seedClaim(): Promise<{ sessionId: string; item: number; msg: string }> {
  const sessionId = await seedSession();
  await seedItem(sessionId, "answered");
  const [claim] = await claimPendingItems(sessionId);
  assert.ok(claim);
  return { sessionId, ...claim.id };
}

async function seedRelay(): Promise<{ receiver: string; itemId: number }> {
  const [sender, receiver] = [await seedSession(), await seedSession()];
  const outcome = await createRelay({ sessionId: sender, recipients: [getSessionIdPrefix(receiver)], text: "The build of the harbor branch is green.", linkedDocIds: [] }, REPO_SECRET_SCANNER_PATH);
  assert.ok("relay" in outcome, JSON.stringify(outcome));
  const [copy] = outcome.relay.copies;
  assert.ok(copy);
  return { receiver, itemId: copy.id };
}

async function seedResume() {
  const sessionId = await seedEndedSession();
  await seedItem(sessionId, "resume_pending");
  const claim = await claimResume(sessionId, new Date());
  assert.ok(claim);
  return claim;
}

function buildReport(sessionId: string): PromptItemReport {
  const at = new Date();
  return { id: randomUUID(), sessionId, agent: null, openedAt: at, calls: [{ tool: "Bash", target: null, isWithheld: false, reportedAt: at }] };
}

async function seedPrompt(): Promise<{ report: PromptItemReport; itemId: number }> {
  const report = buildReport(await seedSession());
  const item = await putPromptItem(report, null);
  assert.ok(item);
  return { report, itemId: item.id };
}

/** A call the hook waits on, with its item, and the press that denies it. */
async function seedHeldCall(): Promise<{ press: Act; take: () => unknown }> {
  const { report } = await seedPrompt();
  const event = { session_id: report.sessionId, cwd: "/srv/shop", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm run deploy-7731" } };
  const bytes = Buffer.from(JSON.stringify(event));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const { id, nonce } = heldCalls.open(bytes, digest);
  return { press: () => putPress({ id, digest, answer: "deny" }, { door: "local", deviceId: null }), take: () => takeDeny(id, nonce) };
}

/** Ends with the next signal: the taken deny is marked on its item after the hook has its answer. */
function waitForSignal(start: () => unknown): Promise<void> {
  return new Promise((resolve) => {
    const end = queueChanges.subscribe(() => {
      end();
      resolve();
    });
    start();
  });
}

function buildSweepDeps(sessionId: string): SweepDeps {
  return { readStartTime: getProcessStartTime, now: () => new Date(), cliPath: "/opt/atrium-test/scripts/atrium-queue.sh", tokenDir: dir.tokens, imageDir: dir.images, scope: { sessionIds: [sessionId] } };
}

const noRecord = async (): Promise<void> => undefined;

describe("one saved act raises the signal once", { timeout: 60_000 }, () => {
  const rows: Row[] = [
    {
      name: "a session registers",
      arrange: async () => {
        const sessionId = randomUUID();
        trackedSessionIds.push(sessionId);
        return () => registerSession({ sessionId, pid: live.pid, cwd: dir.cwd }, dir.home);
      },
    },
    {
      name: "a session takes a name",
      arrange: async () => {
        const sessionId = await seedSession();
        return () => putSessionName({ sessionId, pid: live.pid, derivedName: "harbor lights" });
      },
    },
    {
      name: "a session ends",
      arrange: async () => {
        const sessionId = await seedSession();
        return () => deregisterSession({ sessionId });
      },
    },
    {
      name: "a session posts an item",
      arrange: async () => {
        const sessionId = await seedSession();
        return () => createItem({ ...REPORT, linkedDocIds: [], attachmentIds: [], sessionId });
      },
    },
    {
      name: "a session claims its answers, two in one act",
      arrange: async () => {
        const sessionId = await seedSession();
        await seedItem(sessionId, "answered");
        await seedItem(sessionId, "answered");
        return () => claimPendingItems(sessionId);
      },
    },
    {
      name: "a session acks a delivery",
      arrange: async () => {
        const claim = await seedClaim();
        return () => ackItem(claim.item, claim.sessionId, claim.msg);
      },
    },
    {
      name: "a session withdraws its item",
      arrange: async () => {
        const sessionId = await seedSession();
        const id = await seedItem(sessionId, "open");
        return () => withdrawItem(id, sessionId);
      },
    },
    {
      name: "a session relays to another",
      arrange: async () => {
        const [sender, receiver] = [await seedSession(), await seedSession()];
        return () => createRelay({ sessionId: sender, recipients: [getSessionIdPrefix(receiver)], text: "The build is green.", linkedDocIds: [] }, REPO_SECRET_SCANNER_PATH);
      },
    },
    {
      name: "a session fetches a relay for the first time",
      arrange: async () => {
        const { receiver, itemId } = await seedRelay();
        return () => getItemOrThrow(itemId, receiver, dir.images);
      },
    },
    {
      name: "the owner answers",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "open", DECISION);
        return () => putAnswer(id, { code: "R1", attachmentIds: [] }, SIGNAL);
      },
    },
    {
      name: "the owner replies",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "open");
        return () => putReply(id, { text: "Go on.", attachmentIds: [] }, SIGNAL);
      },
    },
    {
      name: "the owner marks a report as read",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "open");
        return () => putSeen(id);
      },
    },
    {
      name: "the owner puts an item off",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "open");
        return () => putLater(id);
      },
    },
    {
      name: "the owner offers a missed answer again",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "unacked");
        return () => putResend(id);
      },
    },
    {
      name: "the owner removes an item",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "unacked");
        return () => putRemoval(id, noRecord);
      },
    },
    {
      name: "the owner sends an answer on",
      arrange: async () => {
        const id = await seedItem(await seedEndedSession(), "resume_pending");
        const receiver = await seedSession();
        return () => putSendOn(id, receiver, noRecord);
      },
    },
    {
      name: "the owner redacts a relay",
      arrange: async () => {
        const { itemId } = await seedRelay();
        return () => putRedaction(itemId, noRecord);
      },
    },
    {
      name: "the owner sends an order to two sessions",
      arrange: async () => {
        const sessionIds = [await seedSession(), await seedSession()];
        return () => createMessages({ sessionIds, text: "Rebase before the review.", attachmentIds: [] }, SIGNAL);
      },
    },
    {
      name: "a permission prompt is shown",
      arrange: async () => {
        const report = buildReport(await seedSession());
        return () => putPromptItem(report, null);
      },
    },
    {
      name: "a shown prompt is brought up to date",
      arrange: async () => {
        const { report } = await seedPrompt();
        return () => putPromptItem(report, new Date());
      },
    },
    {
      name: "the owner marks a prompt as read",
      arrange: async () => {
        const { itemId } = await seedPrompt();
        return () => putSeen(itemId);
      },
    },
    {
      name: "a prompt is over",
      arrange: async () => {
        const { report } = await seedPrompt();
        return () => withdrawPromptItems({ promptReportId: report.id });
      },
    },
    { name: "the owner denies a held call", arrange: async () => (await seedHeldCall()).press },
    {
      name: "the hook takes the deny",
      arrange: async () => {
        const { press, take } = await seedHeldCall();
        await press();
        return () => waitForSignal(take);
      },
    },
    {
      name: "a resume claims its items",
      arrange: async () => {
        const sessionId = await seedEndedSession();
        await seedItem(sessionId, "resume_pending");
        return () => claimResume(sessionId, new Date());
      },
    },
    {
      name: "a resume that started nothing gives its items back",
      arrange: async () => {
        const claim = await seedResume();
        return () => putSpawnFailed(claim);
      },
    },
    {
      name: "a resumed process is named",
      arrange: async () => {
        const claim = await seedResume();
        return () => putBgId(claim, "bg-4711");
      },
    },
    {
      name: "a sweep pass finds a session's process gone",
      arrange: async () => {
        const sessionId = await seedSession({ processStartTime: OLD_START_TIME });
        return () => runSweepPass(buildSweepDeps(sessionId));
      },
    },
    {
      name: "a sweep pass offers a missed answer again",
      arrange: async () => {
        const sessionId = await seedSession();
        await seedMissedDelivery(await seedItem(sessionId, "delivering"));
        return () => runSweepPass(buildSweepDeps(sessionId));
      },
    },
    {
      name: "a sweep pass closes the relays of a session that never returns",
      arrange: async () => {
        const { receiver } = await seedRelay();
        await getPrisma().queueSession.update({ where: { sessionId: receiver }, data: { state: "exited", exitReason: "replaced" } });
        return () => runSweepPass(buildSweepDeps(receiver));
      },
    },
    {
      name: "a sweep pass withdraws a scan approval whose request is gone",
      arrange: async () => {
        const sessionId = await seedSession();
        await seedItem(sessionId, "open", { ...DECISION, isApprovalClass: true, secretRequestId: randomUUID() });
        return () => runSweepPass(buildSweepDeps(sessionId));
      },
    },
    {
      name: "a sweep pass corrects a worktree root",
      arrange: async () => {
        const sessionId = await seedSession({ worktreeRoot: "/srv/former-root" });
        return () => runSweepPass(buildSweepDeps(sessionId));
      },
    },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const act = await row.arrange();
      assert.equal(await getSignalCount(act), 1);
    });
  }
});

describe("what saved nothing raises no signal", { timeout: 60_000 }, () => {
  const rows: Row[] = [
    { name: "a post of a session nobody registered", arrange: async () => () => assert.rejects(createItem({ ...REPORT, linkedDocIds: [], attachmentIds: [], sessionId: randomUUID() }), { code: "unknown_session" }) },
    {
      name: "an owner's act whose audit row fails, so that it rolls back",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "unacked");
        return async () => {
          await assert.rejects(putRemoval(id, () => Promise.reject(new Error("audit row not written"))), /audit row not written/);
          assert.equal((await getPrisma().queueItem.findUniqueOrThrow({ where: { id: BigInt(id) } })).status, "unacked");
        };
      },
    },
    {
      name: "a wait's ask with nothing there",
      arrange: async () => {
        const sessionId = await seedSession();
        return async () => assert.deepEqual(await claimPendingItems(sessionId, { pid: live.pid }), []);
      },
    },
    {
      name: "a second ack",
      arrange: async () => {
        const claim = await seedClaim();
        await ackItem(claim.item, claim.sessionId, claim.msg);
        return () => ackItem(claim.item, claim.sessionId, claim.msg);
      },
    },
    {
      name: "a relay fetched again",
      arrange: async () => {
        const { receiver, itemId } = await seedRelay();
        await getItemOrThrow(itemId, receiver, dir.images);
        return () => getItemOrThrow(itemId, receiver, dir.images);
      },
    },
    {
      name: "an order repeated under its key",
      arrange: async () => {
        const body = { sessionIds: [await seedSession()], text: "Rebase before the review.", attachmentIds: [], sendKey: randomUUID() };
        await createMessages(body, SIGNAL);
        return () => createMessages(body, SIGNAL);
      },
    },
    {
      name: "a second end of a session",
      arrange: async () => {
        const sessionId = await seedEndedSession();
        return () => deregisterSession({ sessionId });
      },
    },
    {
      name: "the end of a prompt that is already closed",
      arrange: async () => {
        const { report } = await seedPrompt();
        await withdrawPromptItems({ promptReportId: report.id });
        return () => withdrawPromptItems({ promptReportId: report.id });
      },
    },
    {
      name: "a resume with nothing to claim",
      arrange: async () => {
        const sessionId = await seedEndedSession();
        return () => claimResume(sessionId, new Date());
      },
    },
    {
      name: "a sweep pass over a session with nothing due",
      arrange: async () => {
        const sessionId = await seedSession();
        await seedItem(sessionId, "open");
        return () => runSweepPass(buildSweepDeps(sessionId));
      },
    },
    {
      name: "a session's count of what waits for it",
      arrange: async () => {
        const sessionId = await seedSession();
        await seedItem(sessionId, "answered");
        return () => getPendingCount(sessionId, { pid: live.pid });
      },
    },
    {
      name: "every read of the page",
      arrange: async () => {
        const id = await seedItem(await seedSession(), "open");
        return async () => {
          await getOwnerItems(ownerListQuerySchema.parse({}));
          await getOwnerItemOrThrow(id);
          await getOwnerSessions(ownerSessionsQuerySchema.parse({}));
          await getOwnerOrders(ownerOrdersQuerySchema.parse({}));
          await getRecentResumes(recentResumesQuerySchema.parse({}));
          await getCount();
        };
      },
    },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const act = await row.arrange();
      assert.equal(await getSignalCount(act), 0);
    });
  }
});
