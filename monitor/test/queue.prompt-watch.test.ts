// Permission prompts across sweep passes: which reports become items once the host's listing is read, and every way a wait
// ends — the agent's end event, the listing, the session's end or crash, a later prompt, a monitor restart. Beside them, what
// the same reads do to a held call.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.prompt-watch.test.ts
// The host is a script printing this file's listing; every pass is scoped to the test's own sessions.

import test, { after, afterEach, before, describe, mock } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import type { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { logger } from "../src/server/logger.js";
import { type OpenedCall, heldCalls } from "../src/server/queue/held-calls.js";
import { HostStateProvider, LISTING_LIMIT } from "../src/server/queue/host-state.js";
import { putPromptItem, takeDeny } from "../src/server/queue/items.js";
import { putPress } from "../src/server/queue/owner-items.js";
import { PROMPT_LIMIT, type PromptAgent, type PromptReport, type PromptReportInput, permissionPrompts } from "../src/server/queue/permission-prompts.js";
import { getProcessStartTime } from "../src/server/queue/process-start-time.js";
import { getSweepDeps, startQueueScheduler } from "../src/server/queue/scheduler.js";
import { type SweepDeps, runSweepPass } from "../src/server/queue/sweep.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const PORT = 16145;
const HOUR_MS = 60 * 60_000;
const OLD_START_TIME = "Mon Jan  1 00:00:00 2026";
const SUBAGENT = { id: "a0bb1d717c379c9b5", type: "general-purpose" };
const TEAMMATE = { id: "aprobe-mate-d50d755b7e5b94a9", type: "probe-mate" };
// an id form the host was never measured with → the listing neither confirms nor ends its prompt
const UNLISTED_AGENT = { id: "worker/7", type: "worker" };
const TOKEN = { lead: ["gh", "p_"].join(""), tail: "d4".repeat(18) };
const TARGET_DEPS = { scannerPath: REPO_SECRET_SCANNER_PATH, homeDir: homedir() };

const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "queue-prompt-watch-")));
const file = { listing: path.join(fixtureRoot, "listing.json"), calls: path.join(fixtureRoot, "calls") };
const trackedSessionIds: string[] = [];
const children: ChildProcess[] = [];
const providers: HostStateProvider[] = [];
const heldIds: string[] = [];
let livePid: { pid: number; startTime: string };
let app: FastifyInstance;

before(async () => {
  await lockQueueRows();
  mkdirSync(path.join(fixtureRoot, "tokens"), { recursive: true });
  const child = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  children.push(child);
  assert.ok(child.pid !== undefined, "sleep child spawn failed");
  const startTime = await getProcessStartTime(child.pid);
  assert.ok(startTime !== null, "start time unreadable");
  livePid = { pid: child.pid, startTime };
  app = Fastify({ logger: false });
  await registerQueueRoutes(app, { port: PORT, cliPath: "/opt/atrium-test/atrium-queue.sh", imageDir: path.join(fixtureRoot, "images"), hostProgramPath: null, ...TARGET_DEPS });
  await app.ready();
});

afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.stop();
  for (const id of heldIds.splice(0)) heldCalls.close(id, "lapse");
  for (const sessionId of trackedSessionIds) permissionPrompts.deleteSession(sessionId);
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await app.close();
  const prisma = getPrisma();
  await prisma.queueDelivery.deleteMany({ where: { item: { sessionId: { in: trackedSessionIds } } } });
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

async function seedSession(overrides: { startTime?: string; configDir?: string } = {}): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: overrides.configDir !== undefined,
      configDir: overrides.configDir ?? null,
      profileLabel: "default",
      cwd: fixtureRoot,
      pid: livePid.pid,
      processStartTime: overrides.startTime ?? livePid.startTime,
      state: "live",
      lastSeenAt: new Date(),
    },
  });
  return sessionId;
}

/** Runs `work` with the clock `ageMs` back; only what it reads before its first await sees that clock. */
function runAt<T>(ageMs: number, work: () => T): T {
  mock.timers.enable({ apis: ["Date"], now: Date.now() - ageMs });
  try {
    return work();
  } finally {
    mock.timers.reset();
  }
}

/** One call reported `ageMs` ago → the report's id. */
async function report(sessionId: string, options: { agent?: PromptAgent | null; ageMs?: number } & Partial<Pick<PromptReportInput, "promptId" | "tool" | "target">> = {}): Promise<string> {
  const { agent = null, ageMs = 60_000, promptId = randomUUID(), tool = "Bash", target = "npm" } = options;
  return (await runAt(ageMs, () => permissionPrompts.open({ sessionId, promptId, agent, tool, target }, TARGET_DEPS))).id;
}

function hold(sessionId: string, agentId: string | null = null): OpenedCall {
  const event = { session_id: sessionId, ...(agentId === null ? {} : { agent_id: agentId }), cwd: fixtureRoot, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm test" } };
  const bytes = Buffer.from(JSON.stringify(event));
  const opened = heldCalls.open(bytes, createHash("sha256").update(bytes).digest("hex"));
  heldIds.push(opened.id);
  return opened;
}

async function deny(held: OpenedCall): Promise<void> {
  const digest = heldCalls.find(held.id)?.digest ?? assert.fail("the call is not held");
  assert.equal(await putPress({ id: held.id, digest, answer: "deny" }, { door: "local", deviceId: null }), "sent");
}

// the store hands the deny over without waiting for the item's own write
async function collect(held: OpenedCall, sessionId: string): Promise<void> {
  assert.ok(takeDeny(held.id, held.nonce), "there was no deny to collect");
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (isDeepStrictEqual(await findPresses(sessionId), [[held.id, "taken"]])) return;
    await delay(20);
  }
  assert.fail("the collected deny never reached the item");
}

/** Call id and state of the press beside each call of the session's one prompt item. */
async function findPresses(sessionId: string): Promise<unknown[]> {
  const [item] = await findItems(sessionId);
  return (item?.promptCalls as Array<{ press?: { callId: string; state: string } }>).map(({ press }) => [press?.callId, press?.state]);
}

/** Resolves once the press has written to its item, or the database holds that write back behind another one. */
async function waitForPressWrite(pressed: Promise<void>): Promise<void> {
  let isWritten = false;
  const setWritten = (): void => void (isWritten = true);
  void pressed.then(setWritten, setWritten);
  for (let attempt = 0; attempt < 500 && !isWritten; attempt += 1) {
    const [blocked] = await getPrisma().$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS "count" FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%jsonb_set("prompt_calls"%'`;
    if ((blocked?.count ?? 0) > 0) return;
    await delay(10);
  }
  assert.ok(isWritten, "the press neither wrote nor waited");
}

type HostRow = { sessionId: string; status: string; waitingFor?: string; kind?: string };
const waiting = (sessionId: string, waitingFor = "permission prompt"): HostRow => ({ sessionId, status: "waiting", waitingFor });
const idle = (sessionId: string): HostRow => ({ sessionId, status: "idle" });
const busy = (sessionId: string, kind: string): HostRow => ({ sessionId, status: "busy", kind });

function setListing(rows: HostRow[]): void {
  writeFileSync(file.listing, JSON.stringify(rows.map((row) => ({ kind: "interactive", ...row }))));
}

/** A host whose call first runs `prelude`, then prints the listing as it stands. */
function buildHost(prelude = ":", timeoutMs?: number): HostStateProvider {
  const claudePath = path.join(fixtureRoot, `claude-${randomUUID()}`);
  writeFileSync(claudePath, `#!/bin/sh\necho "\${CLAUDE_CONFIG_DIR:-default}" >> '${file.calls}'\n${prelude}\ncat '${file.listing}'\n`);
  chmodSync(claudePath, 0o755);
  const provider = new HostStateProvider(claudePath, timeoutMs);
  providers.push(provider);
  return provider;
}

/** @param aheadMs - how far the pass's own clock runs ahead → a report made now is that old to it */
function buildDeps(sessionIds: string[], hostState: HostStateProvider, aheadMs = 0): SweepDeps {
  return {
    readStartTime: getProcessStartTime,
    now: () => new Date(Date.now() + aheadMs),
    cliPath: "/opt/atrium-test/atrium-queue.sh",
    tokenDir: path.join(fixtureRoot, "tokens"),
    imageDir: path.join(fixtureRoot, "images"),
    scope: { sessionIds },
    hostState,
  };
}

/** Resolves once the read beside the pass, and the work on it, are over: only then does the provider take another start. */
async function waitForHostRead(hostState: HostStateProvider): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (hostState.start([], async () => undefined)) return;
    await delay(20);
  }
  assert.fail("the host read never ended");
}

async function runPass(sessionIds: string[], options: { rows?: HostRow[]; hostState?: HostStateProvider; isStart?: boolean; aheadMs?: number } = {}): Promise<void> {
  const hostState = options.hostState ?? buildHost();
  setListing(options.rows ?? []);
  await runSweepPass(buildDeps(sessionIds, hostState, options.aheadMs), options.isStart);
  await waitForHostRead(hostState);
}

function findItems(sessionId: string) {
  return getPrisma().queueItem.findMany({ where: { sessionId, promptReportId: { not: null } }, orderBy: { id: "asc" } });
}

/** `status agent` of each prompt item, oldest first; `unnamed` = only the host told of it. */
async function getOutline(sessionId: string): Promise<string[]> {
  return (await findItems(sessionId)).map((item) => `${item.status} ${item.promptAgentId ?? ((item.promptCalls as unknown[]).length === 0 ? "unnamed" : "main")}`);
}

function findReportIds(sessionId: string): string[] {
  return permissionPrompts.findAll().flatMap((held) => (held.sessionId === sessionId ? [held.id] : []));
}

async function post(url: string, payload: object): Promise<void> {
  const response = await app.inject({ method: "POST", url, headers: { host: `127.0.0.1:${PORT}` }, payload });
  assert.equal(response.statusCode, 200, response.body);
}

const postEnd = (sessionId: string, agentId: string | null): Promise<void> => post("/api/queue/permission-prompts/end", { sessionId, agentId });

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What a monitor restart leaves: the items, and an empty store. */
function resetStore(sessionId: string): void {
  permissionPrompts.deleteSession(sessionId);
}

describe("a report becomes an item", () => {
  test("only once its newest call is thirty seconds old, and until then no pass asks the host", async () => {
    const sessionId = await seedSession();
    writeFileSync(file.calls, "");
    const promptId = randomUUID();
    await report(sessionId, { promptId, ageMs: 90_000 });
    await report(sessionId, { promptId, ageMs: 25_000 });

    await runPass([sessionId], { rows: [waiting(sessionId)] });

    assert.deepEqual([await getOutline(sessionId), readFileSync(file.calls, "utf8"), findReportIds(sessionId).length], [[], "", 1]);
  });

  test("when the host lists the session as waiting; later passes keep that one item, its calls and its confirmed time current", async () => {
    const sessionId = await seedSession();
    const promptId = randomUUID();
    const reportId = await report(sessionId, { promptId });
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    const [first] = await findItems(sessionId);
    await report(sessionId, { promptId, tool: "Write", target: "/srv/shop/cart.ts", ageMs: 0 });
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    const items = await findItems(sessionId);

    assert.deepEqual([first?.promptReportId, first?.status, first?.promptConfirmedAt !== null], [reportId, "open", true]);
    assert.deepEqual(items.map((item) => item.id), [first?.id]);
    assert.deepEqual((items[0]?.promptCalls as Array<{ tool: string }>).map((call) => call.tool), ["Bash", "Write"]);
    assert.ok((items[0]?.promptConfirmedAt ?? 0) > (first?.promptConfirmedAt ?? 0), "the confirmed time did not move");
  });

  test("never when the host lists the session past the prompt: the report is dropped", async () => {
    const sessionId = await seedSession();
    await report(sessionId);
    await runPass([sessionId], { rows: [idle(sessionId)] });
    assert.deepEqual([await getOutline(sessionId), findReportIds(sessionId)], [[], []]);
  });

  describe("without a confirmed time, and stays through the next pass, when the host cannot say", () => {
    const rows: Array<{ name: string; agent: PromptAgent | null; tool?: string; host: () => HostStateProvider; listed: (sessionId: string) => HostRow[] }> = [
      { name: "a kind the listing was never measured to show, the session listed at rest", agent: UNLISTED_AGENT, host: buildHost, listed: (sessionId) => [idle(sessionId)] },
      { name: "a teammate in a background session listed at work", agent: TEAMMATE, host: buildHost, listed: (sessionId) => [busy(sessionId, "background")] },
      { name: "an agent in a background session listed at work", agent: SUBAGENT, host: buildHost, listed: (sessionId) => [busy(sessionId, "background")] },
      { name: "a teammate in an interactive session listed at work", agent: TEAMMATE, host: buildHost, listed: (sessionId) => [busy(sessionId, "interactive")] },
      { name: "an agent in an interactive session listed at work", agent: SUBAGENT, host: buildHost, listed: (sessionId) => [busy(sessionId, "interactive")] },
      { name: "a tool whose dialog was never measured, the session listed at rest", agent: null, tool: "WebFetch", host: buildHost, listed: (sessionId) => [idle(sessionId)] },
      { name: "no claude on the monitor's PATH", agent: null, host: () => new HostStateProvider(null), listed: () => [] },
      { name: "a failing call", agent: null, host: () => buildHost("exit 1"), listed: () => [] },
      { name: "a session the listing leaves out", agent: null, host: buildHost, listed: () => [] },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const sessionId = await seedSession();
        await report(sessionId, { agent: row.agent, ...(row.tool === undefined ? {} : { tool: row.tool }) });
        for (let pass = 0; pass < 2; pass += 1) await runPass([sessionId], { hostState: row.host(), rows: row.listed(sessionId) });
        assert.deepEqual((await findItems(sessionId)).map((item) => [item.status, item.promptConfirmedAt]), [["open", null]]);
      });
    }
  });

  test("an unreadable host later on keeps a confirmed item open with the time it was last confirmed", async () => {
    const sessionId = await seedSession();
    await report(sessionId);
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    const [confirmed] = await findItems(sessionId);
    await runPass([sessionId], { hostState: buildHost("exit 1") });
    const [kept] = await findItems(sessionId);
    assert.deepEqual([kept?.status, kept?.promptConfirmedAt], ["open", confirmed?.promptConfirmedAt]);
    assert.ok(confirmed?.promptConfirmedAt !== null);
  });

  test("each session is judged by its own profile's listing, and each profile is read once", async () => {
    const [first, second, other] = [await seedSession(), await seedSession(), await seedSession({ configDir: fixtureRoot })];
    for (const sessionId of [first, second, other]) await report(sessionId);
    writeFileSync(file.calls, "");
    // the other profile's call fails, so only its session goes unconfirmed
    await runPass([first, second, other], { hostState: buildHost('[ -z "$CLAUDE_CONFIG_DIR" ] || exit 1'), rows: [waiting(first), idle(second), waiting(other)] });

    assert.deepEqual(readFileSync(file.calls, "utf8").trim().split("\n").sort(), [fixtureRoot, "default"].sort());
    const outcomes = await Promise.all([first, second, other].map(async (sessionId) => (await findItems(sessionId)).map((item) => item.promptConfirmedAt !== null)));
    assert.deepEqual(outcomes, [[true], [], [false]]);
  });

  test("a report whose write the database refuses stops no other: those behind it are still raised and withdrawn, and the pass names the one it kept with the error's class and code, never its text", async (t) => {
    const [refused, standing, over] = [await seedSession(), await seedSession(), await seedSession()];
    // the route refuses such an id; put in the store directly, it makes the database itself fail this one write
    const refusedId = await report(refused, { agent: { id: "worker\0", type: "worker" } });
    await report(over);
    await runPass([over], { rows: [waiting(over)] });
    await report(standing);
    const warn = t.mock.method(logger, "warn", () => undefined);

    await runPass([refused, over, standing], { rows: [waiting(refused), idle(over), waiting(standing)] });

    assert.deepEqual([await getOutline(refused), await getOutline(over), await getOutline(standing)], [[], ["withdrawn main"], ["open main"]]);
    assert.deepEqual(findReportIds(refused), [refusedId]);
    assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]), [{ errorClass: "PrismaClientKnownRequestError", code: "P2010", reportIds: [refusedId] }]);
  });

  test("a credential the call held reaches no stored row and no log line of the passes", async (t) => {
    const lines: unknown[] = [];
    for (const level of ["info", "warn", "error"] as const) t.mock.method(logger, level, (...args: unknown[]) => void lines.push(args));
    const sessionId = await seedSession();
    await report(sessionId, { tool: "AskUserQuestion", target: `deploy --token ${TOKEN.lead}${TOKEN.tail}` });
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    await runPass([sessionId], { rows: [idle(sessionId)] });
    const rows = await getPrisma().$queryRaw<Array<{ row: string }>>`SELECT i::text AS "row" FROM "monitor"."queue_items" i WHERE i."session_id" = ${sessionId}::uuid`;
    assert.match(rows[0]?.row ?? "", /isWithheld"+: true/);
    assert.ok(lines.length > 0, "the passes logged nothing to check");
    assert.ok(!`${JSON.stringify(rows)}${JSON.stringify(lines)}`.includes(TOKEN.tail), "the credential was stored or logged");
  });
});

test("the monitor's own sweep reads the host", () => {
  assert.ok(getSweepDeps(fixtureRoot).hostState instanceof HostStateProvider);
});

describe("a hanging host call", () => {
  test("delays no pass: another session's prompt is withdrawn and an overdue delivery moves while the call still hangs", async () => {
    const [stuck, crashed] = [await seedSession(), await seedSession()];
    await report(crashed);
    await runPass([crashed], { rows: [waiting(crashed)] });
    await getPrisma().queueSession.update({ where: { sessionId: crashed }, data: { processStartTime: OLD_START_TIME } });
    await report(stuck);
    const overdue = await getPrisma().queueItem.create({ data: { kind: "report", sessionId: stuck, title: "Nightly sweep report", body: "3 stale branches.", status: "delivering", answerText: "Delete them.", answeredAt: new Date() } });
    const hostState = buildHost("sleep 30", 25_000);
    const deps = buildDeps([stuck, crashed], hostState);

    await runSweepPass(deps);
    await runSweepPass(deps);

    assert.equal(hostState.start([], async () => undefined), false, "the call no longer hangs, so this proves nothing");
    assert.deepEqual(await getOutline(crashed), ["withdrawn main"]);
    assert.equal((await getPrisma().queueItem.findUniqueOrThrow({ where: { id: overdue.id } })).status, "answered", "the missed delivery is offered again");
  });

  test("ends with the scheduler", async () => {
    const sessionId = await seedSession();
    await report(sessionId);
    const pidPath = path.join(fixtureRoot, "hang-pid");
    // renamed into place → never seen empty, as an empty file reads as pid 0, the test's own process group
    const prelude = `echo $$ > '${pidPath}.part'; mv '${pidPath}.part' '${pidPath}'; sleep 30`;
    const scheduler = startQueueScheduler(buildDeps([sessionId], buildHost(prelude, 25_000)), HOUR_MS);
    for (let attempt = 0; attempt < 500 && !existsSync(pidPath); attempt += 1) await delay(20);
    const pid = Number(readFileSync(pidPath, "utf8"));
    await scheduler.stop();
    // killed by now, gone once the system took it down → far sooner than its own end or the call's limit
    for (let attempt = 0; attempt < 100 && isRunning(pid); attempt += 1) await delay(20);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(await getOutline(sessionId), []);
  });
});

describe("a wait that ended", () => {
  /** One open item per agent, each confirmed by the host. */
  const raise = async (agents: Array<PromptAgent | null>): Promise<string> => {
    const sessionId = await seedSession();
    for (const agent of agents) await report(sessionId, { agent });
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    assert.equal((await findItems(sessionId)).length, agents.length);
    return sessionId;
  };

  test("by the listing: the next pass withdraws the item as closed and drops the report", async () => {
    const sessionId = await raise([null]);
    await runPass([sessionId], { rows: [idle(sessionId)] });
    const [item] = await findItems(sessionId);
    assert.deepEqual([item?.status, item?.withdrawReason, findReportIds(sessionId)], ["withdrawn", "prompt_closed", []]);
  });

  describe("not by the listing for an agent inside the session: its item stays confirmed until the agent's own end event", () => {
    for (const agent of [SUBAGENT, TEAMMATE]) {
      test(agent === SUBAGENT ? "a subagent" : "a teammate", async () => {
        const sessionId = await raise([agent]);
        const [confirmed] = await findItems(sessionId);
        await runPass([sessionId], { rows: [idle(sessionId)] });
        const [kept] = await findItems(sessionId);
        await postEnd(sessionId, agent.id);
        assert.deepEqual([kept?.status, kept?.promptConfirmedAt], ["open", confirmed?.promptConfirmedAt]);
        assert.deepEqual(await getOutline(sessionId), [`withdrawn ${agent.id}`]);
      });
    }
  });

  describe("by the listing, but with two agents waiting: it ends neither, the store's reports held or lost to a restart", () => {
    for (const isRestarted of [false, true]) {
      test(isRestarted ? "after a restart" : "while the store holds them", async () => {
        const sessionId = await raise([null, SUBAGENT]);
        if (isRestarted) resetStore(sessionId);
        await runPass([sessionId], { rows: [idle(sessionId)] });
        assert.deepEqual(await getOutline(sessionId), ["open main", `open ${SUBAGENT.id}`]);
      });
    }
  });

  test("by the listing, for the agent left after another's end: only once a listing showed it waiting alone", async () => {
    const sessionId = await raise([null, SUBAGENT]);
    await postEnd(sessionId, SUBAGENT.id);
    await runPass([sessionId], { rows: [idle(sessionId)] });
    const unproven = await getOutline(sessionId);
    // a listing read inside the host's own lag may still show the ended agent's wait
    await delay(LISTING_LIMIT.LAG_MS);
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    await runPass([sessionId], { rows: [idle(sessionId)] });
    assert.deepEqual([unproven, await getOutline(sessionId)], [["open main", `withdrawn ${SUBAGENT.id}`], ["withdrawn main", `withdrawn ${SUBAGENT.id}`]]);
  });

  describe("by its agent's end event: that agent's item closes at once and no other, the store's report held or lost to a restart", () => {
    for (const isRestarted of [false, true]) {
      test(isRestarted ? "after a restart" : "while the store holds it", async () => {
        const [sessionId, bystander] = [await raise([null, SUBAGENT, TEAMMATE]), await raise([SUBAGENT])];
        if (isRestarted) resetStore(sessionId);
        await postEnd(sessionId, "a56a8c0c5cce39d0e");
        const untouched = await getOutline(sessionId);
        await postEnd(sessionId, SUBAGENT.id);
        const afterSubagent = await getOutline(sessionId);
        await postEnd(sessionId, null);

        assert.deepEqual(untouched, ["open main", `open ${SUBAGENT.id}`, `open ${TEAMMATE.id}`]);
        assert.deepEqual(afterSubagent, ["open main", `withdrawn ${SUBAGENT.id}`, `open ${TEAMMATE.id}`]);
        assert.deepEqual(await getOutline(sessionId), ["withdrawn main", `withdrawn ${SUBAGENT.id}`, `open ${TEAMMATE.id}`]);
        assert.deepEqual(await getOutline(bystander), [`open ${SUBAGENT.id}`]);
      });
    }
  });

  test("while the host was being read: the report raises nothing", async () => {
    const sessionId = await seedSession();
    await report(sessionId);
    const hostState = buildHost("sleep 0.4");
    setListing([waiting(sessionId)]);
    await runSweepPass(buildDeps([sessionId], hostState));
    await postEnd(sessionId, null);
    await waitForHostRead(hostState);
    assert.deepEqual(await getOutline(sessionId), []);
  });

  test("while its item was being written: the item is closed again", async (t) => {
    const sessionId = await seedSession();
    await report(sessionId);
    const prisma = getPrisma();
    const original = prisma.$transaction;
    let isEnded = false;
    // the end event lands after the raise began and before it commits → its own withdrawal finds no item yet
    prisma.$transaction = (async (work: Parameters<typeof original>[0]) => {
      if (!isEnded && findReportIds(sessionId).length > 0) {
        isEnded = true;
        await postEnd(sessionId, null);
      }
      return original.call(prisma, work);
    }) as unknown as typeof original;
    t.after(() => {
      prisma.$transaction = original;
    });
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    assert.ok(isEnded, "the raise was never intercepted");
    assert.deepEqual(await getOutline(sessionId), ["withdrawn main"]);
  });

  test("a call reported while the host was being read is not taken as over by that listing", async () => {
    const sessionId = await seedSession();
    const promptId = randomUUID();
    const reportId = await report(sessionId, { promptId });
    const hostState = buildHost("sleep 0.4");
    setListing([idle(sessionId)]);
    await runSweepPass(buildDeps([sessionId], hostState));
    await report(sessionId, { promptId, ageMs: 0 });
    await waitForHostRead(hostState);
    assert.deepEqual(findReportIds(sessionId), [reportId]);
  });

  test("by a later prompt of the same agent: the opened route closes the earlier item and leaves the other agents'", async () => {
    const sessionId = await raise([null, SUBAGENT]);
    await post("/api/queue/permission-prompts", { sessionId, promptId: randomUUID(), agent: SUBAGENT, tool: "Bash", target: "eslint" });
    assert.deepEqual(await getOutline(sessionId), ["open main", `withdrawn ${SUBAGENT.id}`]);
  });

  test("neither a later report nor any agent's end touches an item the session or its user wrote, whatever its kind and state", async () => {
    const sessionId = await raise([null, SUBAGENT]);
    const question = { options: [{ code: "R1", label: "Merge", pros: "", cons: "" }, { code: "R2", label: "Wait", pros: "", cons: "" }], recommendedCode: "R1" };
    const item = { sessionId, title: "Merge the branch?", body: "All 12 suites green." };
    const answer = { answeredAt: new Date(), answerRoute: "answer", answerSignal: "fetch_metadata" } as const;
    await getPrisma().queueItem.createMany({
      data: [
        { ...item, kind: "report" },
        { ...item, kind: "report", status: "seen" },
        { ...item, ...question, kind: "decision" },
        { ...item, ...question, ...answer, kind: "decision", status: "answered", answerCode: "R1" },
        { ...item, kind: "message", status: "answered", answeredAt: new Date(), answerRoute: "message", answerSignal: "fetch_metadata" },
      ],
    });
    const findOwn = () => getPrisma().queueItem.findMany({ where: { sessionId, promptReportId: null }, orderBy: { id: "asc" } });
    const written = await findOwn();

    await post("/api/queue/permission-prompts", { sessionId, promptId: randomUUID(), agent: SUBAGENT, tool: "Skill" });
    for (const agentId of [null, SUBAGENT.id, TEAMMATE.id]) await postEnd(sessionId, agentId);

    assert.deepEqual([written.length, await findOwn()], [5, written]);
    assert.deepEqual(await getOutline(sessionId), ["withdrawn main", `withdrawn ${SUBAGENT.id}`]);
  });

  test("by the session's end: deregister closes every item and drops every report; another process's deregister closes none", async () => {
    const sessionId = await raise([null, SUBAGENT]);
    await post("/api/queue/sessions/deregister", { sessionId, pid: livePid.pid + 1 });
    const kept = [await getOutline(sessionId), findReportIds(sessionId).length];
    await post("/api/queue/sessions/deregister", { sessionId, pid: livePid.pid });
    assert.deepEqual(kept, [["open main", `open ${SUBAGENT.id}`], 2]);
    assert.deepEqual([await getOutline(sessionId), findReportIds(sessionId)], [["withdrawn main", `withdrawn ${SUBAGENT.id}`], []]);
  });

  test("by the session's crash: the pass that finds the process gone closes its items, held or lost to a restart, and asks no host", async () => {
    const [held, restarted] = [await raise([null, UNLISTED_AGENT]), await raise([null])];
    resetStore(restarted);
    await getPrisma().queueSession.updateMany({ where: { sessionId: { in: [held, restarted] } }, data: { processStartTime: OLD_START_TIME } });
    writeFileSync(file.calls, "");
    await runPass([held, restarted]);
    assert.deepEqual([await getOutline(held), await getOutline(restarted)], [["withdrawn main", `withdrawn ${UNLISTED_AGENT.id}`], ["withdrawn main"]]);
    assert.deepEqual([findReportIds(held), readFileSync(file.calls, "utf8")], [[], ""]);
  });
});

describe("a held call", () => {
  for (const agentId of [null, SUBAGENT.id]) {
    test(`${agentId === null ? "of the main agent" : "inside an agent"} is kept while the listing shows its session at a prompt and closed by the listing once a later one shows it at work, in its own profile`, async () => {
      const sessionId = await seedSession({ configDir: "/Users/dev/.claude-held" });
      const held = hold(sessionId, agentId);
      writeFileSync(file.calls, "");

      await runPass([sessionId], { rows: [waiting(sessionId)] });
      await runPass([sessionId], { rows: [waiting(sessionId)] });
      const isHeldAtPrompt = heldCalls.ask(held.id, held.nonce);
      await runPass([sessionId], { rows: [busy(sessionId, "interactive")] });

      assert.deepEqual([isHeldAtPrompt, heldCalls.ask(held.id, held.nonce)], [true, false]);
      assert.deepEqual(heldCalls.findCloseCounts({ sessionId, agentId }), { listing: 1 });
      assert.deepEqual(readFileSync(file.calls, "utf8").trim().split("\n"), Array(3).fill("/Users/dev/.claude-held"));
      assert.deepEqual(await getOutline(sessionId), [], "a held call alone raises no item");
    });
  }

  test("no listing showed at a prompt is not closed by listings that show its session at work", async () => {
    const sessionId = await seedSession();
    const held = hold(sessionId);

    await runPass([sessionId], { rows: [busy(sessionId, "interactive")] });
    await runPass([sessionId], { rows: [idle(sessionId)] });

    assert.equal(heldCalls.ask(held.id, held.nonce), true);
  });

  test("whose session was reported ended is still confirmed by a listing and closed by a later one at work", async () => {
    const sessionId = await seedSession();
    const held = hold(sessionId, SUBAGENT.id);
    await post("/api/queue/sessions/deregister", { sessionId, pid: livePid.pid });
    const session = await getPrisma().queueSession.findUniqueOrThrow({ where: { sessionId }, select: { state: true } });

    await runPass([sessionId], { rows: [waiting(sessionId)] });
    const isSeen = heldCalls.findWaits().some((wait) => wait.id === held.id && wait.seenMs !== null);
    await runPass([sessionId], { rows: [busy(sessionId, "interactive")] });

    assert.deepEqual([session.state, isSeen, heldCalls.ask(held.id, held.nonce)], ["exited", true, false]);
    assert.deepEqual(heldCalls.findCloseCounts({ sessionId, agentId: SUBAGENT.id }), { listing: 1 });
  });

  describe("keeps the kind of session the host names", () => {
    const rows: Array<{ name: string; getRows: (sessionId: string) => HostRow[]; kind: string | null }> = [
      { name: "a background session at a prompt", getRows: (sessionId) => [{ ...waiting(sessionId), kind: "background" }], kind: "background" },
      { name: "an interactive session at work", getRows: (sessionId) => [busy(sessionId, "interactive")], kind: "interactive" },
      { name: "none for a session the listing misses", getRows: () => [busy(randomUUID(), "background")], kind: null },
      { name: "none from a listing with a row in another shape", getRows: (sessionId) => [busy(sessionId, "background"), { sessionId: randomUUID(), status: 7 } as unknown as HostRow], kind: null },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const sessionId = await seedSession();
        const held = hold(sessionId);

        await runPass([sessionId], { rows: row.getRows(sessionId) });

        assert.equal(heldCalls.find(held.id)?.sessionKind, row.kind);
      });
    }
  });

  describe("of the main agent, once seen at a prompt, is not closed by", () => {
    const rows: Array<{ name: string; getRows?: (sessionId: string) => HostRow[]; prelude?: string; timeoutMs?: number }> = [
      { name: "a failed listing", prelude: "exit 1" },
      { name: "a listing past its time limit", prelude: "sleep 30", timeoutMs: 300 },
      { name: "a listing cut off on its way", prelude: `printf '[{"sessionId":'; exit 0` },
      { name: "a listing with a row in another shape", getRows: (sessionId) => [busy(sessionId, "interactive"), { sessionId: randomUUID(), status: 7 } as unknown as HostRow] },
      { name: "a status the host never showed before", getRows: (sessionId) => [{ sessionId, status: "shell" }] },
      { name: "a listing without its session", getRows: () => [busy(randomUUID(), "interactive")] },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const sessionId = await seedSession();
        const held = hold(sessionId);
        await runPass([sessionId], { rows: [waiting(sessionId)] });

        await runPass([sessionId], { rows: row.getRows?.(sessionId) ?? [busy(sessionId, "interactive")], hostState: buildHost(row.prelude, row.timeoutMs) });

        assert.equal(heldCalls.ask(held.id, held.nonce), true);
        // the same call by the next listing that counts → the pass above did look at it
        await runPass([sessionId], { rows: [busy(sessionId, "interactive")] });
        assert.equal(heldCalls.ask(held.id, held.nonce), false);
      });
    }
  });
});

describe("an item written from an earlier copy of its report keeps what became of the owner's deny since:", () => {
  const getCopy = (reportId: string): PromptReport => permissionPrompts.find(reportId) ?? assert.fail("the store holds no report");
  const rows: Array<{ name: string; isRaised: boolean; beforeCopy: typeof collect; sinceCopy: typeof collect; state: string }> = [
    { name: "a deny sent", isRaised: true, beforeCopy: async () => undefined, sinceCopy: deny, state: "sent" },
    { name: "an earlier deny its hook collected", isRaised: true, beforeCopy: deny, sinceCopy: collect, state: "taken" },
    { name: "a deny sent before the report had an item", isRaised: false, beforeCopy: async () => undefined, sinceCopy: deny, state: "sent" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const sessionId = await seedSession();
      const reportId = await report(sessionId);
      const held = hold(sessionId);
      if (row.isRaised) await putPromptItem(getCopy(reportId), null);
      await row.beforeCopy(held, sessionId);
      const copy = getCopy(reportId);
      await row.sinceCopy(held, sessionId);

      await putPromptItem(copy, new Date());

      assert.deepEqual(await findPresses(sessionId), [[held.id, row.state]]);
    });
  }

  test("a deny sent while the item is being written, whose own write waits for that one", async (t) => {
    const sessionId = await seedSession();
    const reportId = await report(sessionId);
    const held = hold(sessionId);
    await putPromptItem(getCopy(reportId), null);
    const prisma = getPrisma();
    const original = prisma.$transaction;
    let pressed: Promise<void> | undefined;
    prisma.$transaction = (async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      original.call(prisma, async (tx) => {
        const { queueItem } = tx;
        const update = queueItem.update;
        queueItem.update = (async (args: Parameters<typeof update>[0]) => {
          pressed = deny(held);
          await waitForPressWrite(pressed);
          return update.call(queueItem, args);
        }) as unknown as typeof update;
        return work(tx);
      })) as unknown as typeof original;
    t.after(() => {
      prisma.$transaction = original;
    });

    await putPromptItem(getCopy(reportId), new Date());
    await (pressed ?? assert.fail("the item's write was never intercepted"));

    assert.deepEqual(await findPresses(sessionId), [[held.id, "sent"]]);
  });
});

describe("after a monitor restart, the items still open count toward the caps of the reports", () => {
  const buildAgent = (index: number): PromptAgent => ({ id: `worker/${index}`, type: "worker" });
  // no target to scan → a full machine is raised in moments
  const reportNamed = (sessionId: string, index: number): Promise<string> => report(sessionId, { agent: buildAgent(index), tool: "Skill" });
  const countOpen = (sessionIds: string[]): Promise<number> => getPrisma().queueItem.count({ where: { sessionId: { in: sessionIds }, promptReportId: { not: null }, status: "open" } });

  /** Sessions with an item for every agent a session may report, their reports lost. */
  const raiseFull = async (sessionCount: number): Promise<string[]> => {
    const sessionIds: string[] = [];
    for (let i = 0; i < sessionCount; i += 1) sessionIds.push(await seedSession());
    for (const sessionId of sessionIds) for (let i = 0; i < PROMPT_LIMIT.SESSION_AGENTS; i += 1) await reportNamed(sessionId, i);
    await runPass(sessionIds);
    assert.equal(await countOpen(sessionIds), sessionCount * PROMPT_LIMIT.SESSION_AGENTS);
    sessionIds.forEach(resetStore);
    return sessionIds;
  };

  const rows = [
    { name: "a further agent of a full session", sessionCount: 1, isOtherSession: false },
    { name: "an agent of another session on a full machine", sessionCount: PROMPT_LIMIT.MACHINE_AGENTS / PROMPT_LIMIT.SESSION_AGENTS, isOtherSession: true },
  ];
  for (const row of rows) {
    test(`${row.name} gets no item until one closes, and the passes say that a prompt is not shown`, async (t) => {
      const full = await raiseFull(row.sessionCount);
      const sessionId = row.isOtherSession ? await seedSession() : (full[0] ?? assert.fail("no session was seeded"));
      const scope = [...new Set([...full, sessionId])];
      const warn = t.mock.method(logger, "warn", () => undefined);
      const reportId = await reportNamed(sessionId, PROMPT_LIMIT.SESSION_AGENTS);

      await runPass(scope);
      const atCap = [await countOpen(scope), findReportIds(sessionId), warn.mock.calls.map((call) => call.arguments[0])];
      await postEnd(full[0] ?? "", buildAgent(0).id);
      await runPass(scope);

      const raised = (await findItems(sessionId)).filter((item) => item.promptReportId === reportId);
      const cap = row.sessionCount * PROMPT_LIMIT.SESSION_AGENTS;
      assert.deepEqual(atCap, [cap, [reportId], [{ cappedCount: 1 }]]);
      assert.deepEqual([raised.map((item) => item.status), await countOpen(scope)], [["open"], cap]);
    });
  }

  test("an agent that already has an item gets its next prompt's in its place", async () => {
    const [sessionId = ""] = await raiseFull(1);
    const reportId = await reportNamed(sessionId, 3);
    await runPass([sessionId]);
    const own = (await findItems(sessionId)).filter((item) => item.promptAgentId === buildAgent(3).id);
    assert.deepEqual(own.map((item) => [item.status, item.withdrawReason, item.promptReportId === reportId]), [["withdrawn", "prompt_closed", false], ["open", null, true]]);
    assert.equal(await countOpen([sessionId]), PROMPT_LIMIT.SESSION_AGENTS, "every other agent's item stays open");
  });
});

describe("after a monitor restart", () => {
  const raiseLost = async (agent: PromptAgent | null): Promise<string> => {
    const sessionId = await seedSession();
    await report(sessionId, { agent });
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    resetStore(sessionId);
    return sessionId;
  };

  test("an open item is judged by the listing: a wait it still shows stays with a newer time, one it shows ended is withdrawn", async () => {
    const [still, ended] = [await raiseLost(null), await raiseLost(null)];
    const [before] = await findItems(still);
    await runPass([still, ended], { rows: [waiting(still), idle(ended)], isStart: true });
    const [kept] = await findItems(still);
    assert.deepEqual([await getOutline(still), await getOutline(ended)], [["open main"], ["withdrawn main"]]);
    assert.deepEqual([kept?.id, kept?.promptCalls], [before?.id, before?.promptCalls]);
    assert.ok((kept?.promptConfirmedAt ?? 0) > (before?.promptConfirmedAt ?? 0), "the confirmed time did not move");
  });

  describe("an open item keeps what became of the owner's deny when that is written between a pass's read of the item and its own write:", () => {
    const rows: Array<{ name: string; beforePass: typeof collect; duringPass: typeof collect; state: string }> = [
      { name: "a deny just sent", beforePass: async () => undefined, duringPass: deny, state: "sent" },
      { name: "an earlier deny its hook just collected", beforePass: deny, duringPass: collect, state: "taken" },
    ];
    for (const row of rows) {
      test(row.name, async (t) => {
        const sessionId = await raiseLost(null);
        const held = hold(sessionId);
        await row.beforePass(held, sessionId);
        const [before] = await findItems(sessionId);
        const { queueItem } = getPrisma();
        const readItems = queueItem.findMany;
        let isRead = false;
        queueItem.findMany = (async (args: Parameters<typeof readItems>[0]) => {
          const items = await readItems.call(queueItem, args);
          // a sweep reads items for other reasons too → only the read that takes this item's calls counts
          if (!isRead && items.some((item) => item.promptCalls !== undefined && item.promptReportId === before?.promptReportId)) {
            isRead = true;
            await row.duringPass(held, sessionId);
          }
          return items;
        }) as unknown as typeof readItems;
        t.after(() => {
          queueItem.findMany = readItems;
        });

        await runPass([sessionId], { rows: [waiting(sessionId)], isStart: true });

        const [after] = await findItems(sessionId);
        assert.ok(isRead, "the pass's read was never intercepted");
        assert.ok((after?.promptConfirmedAt ?? 0) > (before?.promptConfirmedAt ?? 0), "the pass did not write to the item");
        assert.deepEqual(await findPresses(sessionId), [[held.id, row.state]]);
      });
    }
  });

  test("an open item of a kind the listing was never measured to show stays while the session is at rest", async () => {
    const sessionId = await raiseLost(UNLISTED_AGENT);
    await runPass([sessionId], { rows: [idle(sessionId)], isStart: true });
    assert.deepEqual(await getOutline(sessionId), [`open ${UNLISTED_AGENT.id}`]);
  });

  test("a session the host lists at a prompt nobody reported gets an item with no tool once the wait has stood thirty seconds since the start pass", async () => {
    const [prompted, resting, menu] = [await seedSession(), await seedSession(), await seedSession()];
    const scope = [prompted, resting, menu];
    const rows = [waiting(prompted), idle(resting), waiting(menu, "dialog open")];
    await runPass(scope, { rows, isStart: true });
    await runPass(scope, { rows, aheadMs: 25_000 });
    const early = (await Promise.all(scope.map(findItems))).flat();
    await runPass(scope, { rows, aheadMs: 30_000 });
    const items = (await Promise.all(scope.map(findItems))).flat();
    assert.deepEqual(early, []);
    assert.deepEqual(items.map((item) => [item.sessionId, item.status, item.promptCalls, item.promptConfirmedAt !== null]), [[prompted, "open", [], true]]);
  });

  test("a prompt the start pass found and the next listing shows ended leaves no item and no report", async () => {
    const sessionId = await seedSession();
    await runPass([sessionId], { rows: [waiting(sessionId)], isStart: true });
    const foundIds = findReportIds(sessionId);
    // a listing read inside the host's own lag ends nothing
    await delay(LISTING_LIMIT.LAG_MS);
    await runPass([sessionId], { rows: [idle(sessionId)], aheadMs: 30_000 });
    assert.deepEqual([foundIds.length, findReportIds(sessionId), await getOutline(sessionId)], [1, [], []]);
  });

  test("the start pass adds nothing to a session whose prompt a report or an open item already tells of", async () => {
    const [reported, shown] = [await seedSession(), await raiseLost(SUBAGENT)];
    await report(reported, { ageMs: 5_000 });
    await runPass([reported, shown], { rows: [waiting(reported), waiting(shown)], isStart: true });
    assert.deepEqual([findReportIds(reported).length, await getOutline(reported)], [1, []]);
    assert.deepEqual([findReportIds(shown), await getOutline(shown)], [[], [`open ${SUBAGENT.id}`]]);
  });

  test("only the start pass looks for prompts nobody reported", async () => {
    const sessionId = await seedSession();
    await runPass([sessionId], { rows: [waiting(sessionId)] });
    assert.deepEqual(findReportIds(sessionId), []);
  });

  test("the scheduler's first pass is that start pass: a prompt nobody reported gets its item from a later one", async () => {
    const sessionId = await seedSession();
    setListing([waiting(sessionId)]);
    const scheduler = startQueueScheduler(buildDeps([sessionId], buildHost(), 30_000), 100);
    for (let attempt = 0; attempt < 500 && (await getOutline(sessionId)).length === 0; attempt += 1) await delay(20);
    await scheduler.stop();
    assert.deepEqual(await getOutline(sessionId), ["open unnamed"]);
  });

  test("the main session's end event leaves an item whose agent nobody named; the listing that shows the session past it ends it, though no pass had confirmed it", async () => {
    const sessionId = await seedSession();
    permissionPrompts.openListed(sessionId, new Date(Date.now() - 60_000));
    await runPass([sessionId], { hostState: buildHost("exit 1") });
    const [raised] = await findItems(sessionId);
    resetStore(sessionId);
    await postEnd(sessionId, null);
    const kept = await getOutline(sessionId);
    await runPass([sessionId], { rows: [idle(sessionId)] });
    assert.deepEqual([raised?.promptCalls, raised?.promptConfirmedAt, kept, await getOutline(sessionId)], [[], null, ["open unnamed"], ["withdrawn unnamed"]]);
  });
});
