// Host session state: the bounded `claude agents --json` read, its unreadable result, the measured row shapes, the
// single-flight read beside the sweep, and what one listing says of one waiting agent and of one held call.
// Runner: npx tsx --test test/queue.host-state.unit.test.ts (no database, no real claude: each case runs its own script)

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { logger } from "../src/server/logger.js";
import { type HeldWait, type HostListing, type HostListings, HostStateProvider, LISTING_LIMIT, type PromptWait, getHeldWaitVerdict, getWaitVerdict, isAtPrompt, readHostListing } from "../src/server/queue/host-state.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const WORK_DIR_PREFIX = "queue-host-state-";
const WORK_DIR = mkdtempSync(path.join(os.tmpdir(), WORK_DIR_PREFIX));
const SESSION = { job: "90e4a237-77f6-4711-a4ce-62e819c38cf1", terminal: "4d3f6f76-e229-46ef-bde0-7c429e214ef6" };
const AGENT = { subagent: "a0bb1d717c379c9b5", teammate: "aprobe-mate-d50d755b7e5b94a9" };
const JOB = { id: "90e4a237", cwd: "/srv/shop", kind: "background", startedAt: 1797914948948, sessionId: SESSION.job, name: "shop-job" };
const TERMINAL = { pid: 44044, cwd: "/srv/shop", kind: "interactive", startedAt: 1797914952088, sessionId: SESSION.terminal, name: "shop" };
const SHORT_LIMIT_MS = 400;
// far past every limit below → only the limit can end the call
const HANG = "sleep 30";

after(() => {
  deleteTempDirectory(WORK_DIR, WORK_DIR_PREFIX);
});

let scriptCount = 0;

function writeClaude(body: string): string {
  scriptCount += 1;
  const filePath = path.join(WORK_DIR, `claude-${scriptCount}`);
  writeFileSync(filePath, `#!/bin/sh\n${body}\n`);
  chmodSync(filePath, 0o755);
  return filePath;
}

function writeListing(rows: unknown): string {
  return writeClaude(`cat <<'JSON'\n${JSON.stringify(rows)}\nJSON`);
}

type ReadListing = Extract<HostListing, { verdict: "read" }>;

function getReadOrFail(listing: HostListing): ReadListing {
  assert.equal(listing.verdict, "read");
  // the assertion above narrows at run time only
  return listing as ReadListing;
}

const getSessionsOrFail = (listing: HostListing) => getReadOrFail(listing).sessions;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(filePath: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const text = readFileSync(filePath, "utf8");
      if (text !== "") return text;
    } catch {
      // not written yet
    }
    await delay(20);
  }
  assert.fail(`${path.basename(filePath)} was never written`);
}

describe("reading the listing", () => {
  const measured = [
    { name: "a background session just starting, no status yet", row: { ...JOB, state: "working" }, status: null, waitingFor: null },
    { name: "a background session at work", row: { ...JOB, pid: 82039, status: "busy", state: "working" }, status: "busy", waitingFor: null },
    { name: "a background session at rest", row: { ...JOB, pid: 82039, status: "idle", state: "done" }, status: "idle", waitingFor: null },
    { name: "a background session at a permission prompt", row: { ...JOB, pid: 82039, status: "waiting", waitingFor: "permission prompt", state: "blocked" }, status: "waiting", waitingFor: "permission prompt" },
    { name: "a background session at a question", row: { ...JOB, pid: 82039, status: "waiting", waitingFor: "input needed", state: "blocked" }, status: "waiting", waitingFor: "input needed" },
    { name: "an interactive session at a permission prompt", row: { ...TERMINAL, status: "waiting", waitingFor: "permission prompt" }, status: "waiting", waitingFor: "permission prompt" },
    { name: "an interactive session at rest", row: { ...TERMINAL, status: "idle" }, status: "idle", waitingFor: null },
  ];
  for (const { name, row, status, waitingFor } of measured) {
    test(`reads ${name}`, async () => {
      const sessions = getSessionsOrFail(await readHostListing(writeListing([row]), null));
      assert.deepEqual([...sessions], [[row.sessionId, { kind: row.kind, status, waitingFor }]]);
    });
  }

  test("an empty listing is read, never unreadable", async () => {
    assert.equal(getSessionsOrFail(await readHostListing(writeListing([]), null)).size, 0);
  });

  test("a row in another shape is left out and the rows beside it stay", async () => {
    const sessions = getSessionsOrFail(await readHostListing(writeListing([{ kind: "background" }, null, { ...TERMINAL, status: 7 }, { ...JOB, status: "busy" }]), null));
    assert.deepEqual([...sessions.keys()], [SESSION.job]);
  });

  const completeness: Array<{ name: string; rows: unknown[]; isComplete: boolean }> = [
    { name: "a listing whose every row is read is complete", rows: [{ ...JOB, status: "busy" }, { ...TERMINAL, status: "idle" }], isComplete: true },
    { name: "an empty listing is complete", rows: [], isComplete: true },
    { name: "a row in another shape leaves the listing incomplete", rows: [{ ...JOB, status: "busy" }, { ...TERMINAL, status: 7 }], isComplete: false },
    { name: "a session listed twice leaves the listing incomplete", rows: [{ ...JOB, status: "waiting", waitingFor: "permission prompt" }, { ...JOB, status: "busy" }], isComplete: false },
  ];
  for (const { name, rows, isComplete } of completeness) {
    test(name, async () => {
      assert.equal(getReadOrFail(await readHostListing(writeListing(rows), null)).isComplete, isComplete);
    });
  }

  test("the call carries the fixed arguments, the profile's config dir and no other setting of the monitor", async () => {
    const seenPath = path.join(WORK_DIR, "seen");
    const claudePath = writeClaude(`{ echo "$# $*"; env | cut -d= -f1; echo "dir=$CLAUDE_CONFIG_DIR"; } > '${seenPath}'; echo '[]'`);
    process.env.ATRIUM_TEST_MONITOR_ONLY = "1";
    try {
      await readHostListing(claudePath, "/Users/dev/.claude-work");
    } finally {
      delete process.env.ATRIUM_TEST_MONITOR_ONLY;
    }
    const lines = readFileSync(seenPath, "utf8").trim().split("\n");
    assert.equal(lines[0], "2 agents --json");
    assert.equal(lines.at(-1), "dir=/Users/dev/.claude-work");
    assert.ok(!lines.includes("ATRIUM_TEST_MONITOR_ONLY"));
  });

  const unreadable: Array<{ name: string; getPath: () => string | null }> = [
    { name: "no claude on the monitor's PATH", getPath: () => null },
    { name: "a claude that cannot start", getPath: () => path.join(WORK_DIR, "no-such-claude") },
    { name: "a failing call, whatever it printed", getPath: () => writeClaude("echo '[]'; exit 1") },
    { name: "output that is no JSON", getPath: () => writeClaude("echo 'unknown option --json'") },
    { name: "JSON that is no list", getPath: () => writeListing({ sessions: [] }) },
    { name: "output past the size cap", getPath: () => writeClaude(`printf '['; head -c ${LISTING_LIMIT.STDOUT_BYTES} /dev/zero | tr '\\0' ' '; printf ']'`) },
  ];
  for (const row of unreadable) {
    test(`${row.name} is unreadable`, async (t) => {
      const warned = t.mock.method(logger, "warn", () => undefined);
      const claudePath = row.getPath();
      assert.deepEqual(await readHostListing(claudePath, null), { verdict: "unreadable" });
      await delay(50);
      assert.equal(warned.mock.callCount(), claudePath === null ? 0 : 1, "one line per failed call");
    });
  }

  const hanging = [
    { name: "a hanging call", output: "echo '[]'" },
    { name: "a hanging call that closed its output", output: "exec >&-" },
  ];
  for (const [index, { name, output }] of hanging.entries()) {
    test(`${name} is unreadable at the time limit, and its processes are gone`, async () => {
      const pidPath = path.join(WORK_DIR, `hanging-pid-${index}`);
      const claudePath = writeClaude(`${output}; ${HANG} & echo $! > '${pidPath}'; wait`);
      const startedAt = performance.now();
      assert.deepEqual(await readHostListing(claudePath, null, { timeoutMs: SHORT_LIMIT_MS }), { verdict: "unreadable" });
      assert.ok(performance.now() - startedAt < 10_000, "the call outlived its limit");
      const pid = Number(await waitForFile(pidPath));
      for (let attempt = 0; attempt < 100 && isRunning(pid); attempt += 1) await delay(20);
      assert.ok(!isRunning(pid), "a child of the call still runs");
    });
  }

  test("a process that left the call's group and holds its output open delays no result past the limit", async () => {
    const pidPath = path.join(WORK_DIR, "escaped-pid");
    const claudePath = writeClaude(`perl -MPOSIX -e 'exit if fork; POSIX::setsid(); open(F, ">", $ARGV[0]); print F $$; close F; exec "sleep", "30"' '${pidPath}' & echo '[]'; exit 0`);
    const startedAt = performance.now();
    await readHostListing(claudePath, null, { timeoutMs: SHORT_LIMIT_MS });
    const elapsedMs = performance.now() - startedAt;
    const pid = Number(await waitForFile(pidPath));
    if (isRunning(pid)) process.kill(pid, "SIGKILL");
    assert.ok(elapsedMs < 10_000, "the open output held the read");
  });
});

describe("the read beside the sweep", () => {
  test("starting returns while the call hangs, and a second start is refused until the first ends", async () => {
    const reader = new HostStateProvider(writeClaude(HANG), SHORT_LIMIT_MS);
    const results: HostListings[] = [];
    const first = new Promise<void>((resolve) => {
      assert.equal(reader.start([null], async (listings) => { results.push(listings); resolve(); }), true);
    });
    assert.equal(results.length, 0, "start waited for the call");
    assert.equal(reader.start([null], async () => assert.fail("a second read ran beside the first")), false);
    await first;
    assert.deepEqual([...(results[0] ?? [])], [[null, { verdict: "unreadable" }]]);
    await delay(0);
    assert.equal(reader.start([], async () => undefined), true, "the next pass reads again");
    await reader.stop();
  });

  test("each profile is read once, one call at a time", async () => {
    const logPath = path.join(WORK_DIR, "profile-calls");
    const reader = new HostStateProvider(writeClaude(`echo "start $CLAUDE_CONFIG_DIR" >> '${logPath}'; sleep 0.1; echo "end $CLAUDE_CONFIG_DIR" >> '${logPath}'; echo '[]'`));
    const listings = await new Promise<HostListings>((resolve) => {
      reader.start(["/Users/dev/.claude-a", "/Users/dev/.claude-b", "/Users/dev/.claude-a"], async (read) => resolve(read));
    });
    assert.deepEqual([...listings.keys()], ["/Users/dev/.claude-a", "/Users/dev/.claude-b"]);
    assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["start /Users/dev/.claude-a", "end /Users/dev/.claude-a", "start /Users/dev/.claude-b", "end /Users/dev/.claude-b"]);
    await reader.stop();
  });

  test("two providers of the process run one call at a time, and the start of the later one is told as after the earlier one's end", async () => {
    const logPath = path.join(WORK_DIR, "two-providers");
    const claudePath = writeClaude(`echo start >> '${logPath}'; sleep 0.1; echo end >> '${logPath}'; echo '[]'`);
    const readers = [new HostStateProvider(claudePath), new HostStateProvider(claudePath)];
    const askedMs = performance.now();
    const listings = await Promise.all(readers.map((reader) => new Promise<HostListings>((resolve) => void reader.start([null], async (read) => resolve(read)))));
    assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), ["start", "end", "start", "end"]);
    const [first, second] = listings.map((read) => getReadOrFail(read.get(null) ?? { verdict: "unreadable" }).startedMs);
    assert.ok(first !== undefined && second !== undefined && first >= askedMs && second - first >= 100, `started at ${first} and ${second}`);
    await Promise.all(readers.map((reader) => reader.stop()));
  });

  test("stop ends a read that waits for another provider's call, and that call runs on", async () => {
    const busyReader = new HostStateProvider(writeClaude("sleep 1; echo '[]'"));
    const busyRead = new Promise<HostListings>((resolve) => void busyReader.start([null], async (read) => resolve(read)));
    const startedPath = path.join(WORK_DIR, "never-started");
    const waitingReader = new HostStateProvider(writeClaude(`echo 1 > '${startedPath}'; echo '[]'`));
    let isBusyOver = false;
    void busyRead.then(() => { isBusyOver = true; });
    waitingReader.start([null], async () => assert.fail("a stopped read handed out a result"));

    await waitingReader.stop();

    assert.equal(isBusyOver, false, "stop waited for the other provider's call");
    assert.equal((await busyRead).get(null)?.verdict, "read");
    await delay(50);
    assert.equal(existsSync(startedPath), false, "the stopped read still started its call");
    await busyReader.stop();
  });

  test("a failure in the work on a result is logged and leaves the next read free", async (t) => {
    const logged = t.mock.method(logger, "error", () => undefined);
    const reader = new HostStateProvider(writeListing([]));
    reader.start([null], async () => { throw new Error("the item write failed"); });
    while (!reader.start([null], async () => undefined)) await delay(10);
    assert.equal(logged.mock.callCount(), 1);
    await reader.stop();
  });

  test("stop ends a hanging call at once, hands out no result and starts nothing more", async () => {
    const reader = new HostStateProvider(writeClaude(HANG), 60_000);
    let resultCount = 0;
    const onRead = async () => { resultCount += 1; };
    reader.start([null], onRead, () => { resultCount += 1; });
    const startedAt = performance.now();
    await reader.stop();
    assert.ok(performance.now() - startedAt < 10_000, "stop waited for the time limit");
    assert.equal(reader.start([null], onRead), false);
    assert.equal(resultCount, 0);
  });
});

describe("what a listing says of one waiting agent", () => {
  const readAt = new Date("2026-12-22T04:50:00.000Z");
  const longAgo = new Date("2026-12-22T04:49:14.352Z");
  const buildListing = (kind: string, status: string | null, waitingFor = status === "waiting" ? "permission prompt" : null): HostListing => ({
    verdict: "read",
    startedAt: readAt,
    startedMs: 0,
    isComplete: true,
    sessions: new Map([[SESSION.job, { kind, status, waitingFor }]]),
  });
  const buildWait = (overrides: Partial<PromptWait>): PromptWait => ({ sessionId: SESSION.job, agentId: null, tools: ["Bash"], newestCallAt: longAgo, isAlone: true, ...overrides });

  // the kinds whose begin and end the host was measured to list
  const confirmed: Array<{ name: string; kind: string; wait: Partial<PromptWait> }> = [
    { name: "an interactive main session's command", kind: "interactive", wait: {} },
    { name: "an interactive main session's file write", kind: "interactive", wait: { tools: ["Write"] } },
    { name: "an interactive main session's file edit", kind: "interactive", wait: { tools: ["Edit"] } },
    { name: "an interactive main session's question", kind: "interactive", wait: { tools: ["AskUserQuestion"] } },
    { name: "an interactive main session's plan approval", kind: "interactive", wait: { tools: ["ExitPlanMode"] } },
    { name: "a background main session's command", kind: "background", wait: {} },
    { name: "a background main session's question", kind: "background", wait: { tools: ["AskUserQuestion"] } },
    { name: "a background main session's plan approval beside a command", kind: "background", wait: { tools: ["Bash", "ExitPlanMode"] } },
  ];
  for (const row of confirmed) {
    test(`${row.name}: a waiting session confirms it, a session no longer waiting ends it`, () => {
      const verdicts = ["waiting", "busy", "idle"].map((status) => getWaitVerdict(buildListing(row.kind, status), buildWait(row.wait)));
      assert.deepEqual(verdicts, ["waiting", "over", "over"]);
    });
  }

  // an agent's dialog may open only after its report → until then the host lists the session at work
  const confirmedOnly: Array<{ name: string; agentId: string }> = [
    { name: "an interactive session's subagent", agentId: AGENT.subagent },
    { name: "an interactive session's teammate", agentId: AGENT.teammate },
  ];
  for (const row of confirmedOnly) {
    test(`${row.name}: a waiting session confirms it, a session no longer waiting does not end it`, () => {
      const verdicts = ["waiting", "busy", "idle"].map((status) => getWaitVerdict(buildListing("interactive", status), buildWait({ agentId: row.agentId })));
      assert.deepEqual(verdicts, ["waiting", "unconfirmed", "unconfirmed"]);
    });
  }

  const unmeasured: Array<{ name: string; kind: string; wait: Partial<PromptWait> }> = [
    { name: "a background session's subagent, whose id never tells foreground from background", kind: "background", wait: { agentId: AGENT.subagent } },
    { name: "a background session's teammate", kind: "background", wait: { agentId: AGENT.teammate } },
    { name: "a question inside a teammate", kind: "interactive", wait: { agentId: AGENT.teammate, tools: ["AskUserQuestion"] } },
    { name: "a tool whose dialog was never measured", kind: "interactive", wait: { tools: ["WebFetch"] } },
    { name: "an MCP server's tool", kind: "interactive", wait: { tools: ["mcp__tracker__createIssue"] } },
    { name: "a tool named like an object member", kind: "background", wait: { tools: ["constructor"] } },
    { name: "a measured tool beside an unmeasured one", kind: "interactive", wait: { tools: ["Bash", "WebFetch"] } },
    { name: "a listed kind beside an unmeasured one", kind: "interactive", wait: { agentId: AGENT.subagent, tools: ["Bash", "AskUserQuestion"] } },
    { name: "an agent id in an unknown form", kind: "background", wait: { agentId: "worker/7" } },
    { name: "a session kind the host never listed before", kind: "remote", wait: {} },
  ];
  for (const row of unmeasured) {
    test(`${row.name} is neither confirmed nor ended by the listing`, () => {
      const verdicts = ["waiting", "busy", "idle"].map((status) => getWaitVerdict(buildListing(row.kind, status), buildWait(row.wait)));
      assert.deepEqual(verdicts, ["unconfirmed", "unconfirmed", "unconfirmed"]);
    });
  }

  test("an agent that waits beside another is confirmed by a waiting session and ended by none", () => {
    const verdicts = ["waiting", "busy", "idle"].map((status) => getWaitVerdict(buildListing("interactive", status), buildWait({ isAlone: false })));
    assert.deepEqual(verdicts, ["waiting", "unconfirmed", "unconfirmed"]);
  });

  test("a prompt known from the listing alone ends when the listing stops showing it", () => {
    const wait = buildWait({ tools: [] });
    assert.deepEqual(["waiting", "idle"].map((status) => getWaitVerdict(buildListing("interactive", status), wait)), ["waiting", "over"]);
  });

  test("a session is at a prompt only while it waits for one of the host's prompt words, never for another open dialog", () => {
    const isListedAtPrompt = (status: string, waitingFor: string | null): boolean =>
      isAtPrompt({ verdict: "read", startedAt: readAt, startedMs: 0, isComplete: true, sessions: new Map([[SESSION.job, { kind: "background", status, waitingFor }]]) }, SESSION.job);
    assert.deepEqual(["permission prompt", "input needed", "sandbox request", "dialog open", null].map((words) => isListedAtPrompt("waiting", words)), [true, true, true, false, false]);
    assert.deepEqual([isListedAtPrompt("busy", "permission prompt"), isAtPrompt({ verdict: "unreadable" }, SESSION.job)], [false, false]);
  });

  const silent: Array<{ name: string; listing: HostListing }> = [
    { name: "an unreadable listing", listing: { verdict: "unreadable" } },
    { name: "a listing without the session", listing: { verdict: "read", startedAt: readAt, startedMs: 0, isComplete: true, sessions: new Map() } },
    { name: "a session with no status", listing: buildListing("background", null) },
    { name: "a status the host never showed before", listing: buildListing("background", "shell") },
    { name: "a session waiting at an open menu", listing: buildListing("background", "waiting", "dialog open") },
    { name: "a waiting session that names no wait", listing: buildListing("background", "waiting", null) },
  ];
  for (const row of silent) {
    test(`${row.name} neither confirms nor ends a prompt`, () => {
      assert.equal(getWaitVerdict(row.listing, buildWait({})), "unconfirmed");
    });
  }

  test("a listing read before the host could show the newest call ends nothing", () => {
    const listing = buildListing("background", "busy");
    const at = (ageMs: number) => buildWait({ newestCallAt: new Date(readAt.getTime() - ageMs) });
    assert.equal(getWaitVerdict(listing, at(LISTING_LIMIT.LAG_MS - 1)), "unconfirmed");
    assert.equal(getWaitVerdict(listing, at(LISTING_LIMIT.LAG_MS)), "over");
  });
});

describe("what a listing says of one held call", () => {
  const MS = { opened: 5_000, seen: 6_000, later: 7_000 };
  const buildRead = (status: string | null, overrides: Partial<ReadListing> = {}): ReadListing => ({
    verdict: "read",
    startedAt: new Date("2026-12-22T04:50:00.000Z"),
    startedMs: MS.later,
    isComplete: true,
    sessions: new Map([[SESSION.job, { kind: "background", status, waitingFor: status === "waiting" ? "permission prompt" : null }]]),
    ...overrides,
  });
  const buildHeld = (overrides: Partial<HeldWait> = {}): HeldWait => ({ id: "1f0e8a52-3c5b-4d4c-9a63-6f1f8f0c2b11", sessionId: SESSION.job, agentId: null, openedMs: MS.opened, seenMs: MS.seen, ...overrides });

  for (const agentId of [null, AGENT.subagent, AGENT.teammate]) {
    const asker = agentId === null ? "the main agent's" : `agent ${agentId}'s`;
    test(`${asker} call seen waiting: a later listing at a prompt keeps it, one at work or at rest ends it`, () => {
      assert.deepEqual(["waiting", "busy", "idle"].map((status) => getHeldWaitVerdict(buildRead(status), buildHeld({ agentId }))), ["waiting", "over", "over"]);
    });

    test(`${asker} call never seen waiting: a listing at a prompt confirms it, none ends it`, () => {
      assert.deepEqual(["waiting", "busy", "idle", null].map((status) => getHeldWaitVerdict(buildRead(status), buildHeld({ agentId, seenMs: null }))), ["waiting", "unconfirmed", "unconfirmed", "unconfirmed"]);
    });

    describe(`${asker} call: no evidence either way, whatever the session's row says, in`, () => {
      const rows: Array<{ name: string; getListing: (status: string) => HostListing }> = [
        { name: "an unreadable listing", getListing: () => ({ verdict: "unreadable" }) },
        { name: "a listing with a row nobody could read", getListing: (status) => buildRead(status, { isComplete: false }) },
        { name: "a listing started before the call opened", getListing: (status) => buildRead(status, { startedMs: MS.opened - 1 }) },
        { name: "a listing started as the call opened", getListing: (status) => buildRead(status, { startedMs: MS.opened }) },
      ];
      for (const row of rows) {
        test(row.name, () => {
          assert.deepEqual(["waiting", "busy"].map((status) => getHeldWaitVerdict(row.getListing(status), buildHeld({ agentId }))), ["unconfirmed", "unconfirmed"]);
        });
      }
    });
  }

  test("a listing started before the one that showed the dialog ends nothing, however late it is read", () => {
    assert.deepEqual([MS.seen - 1, MS.seen].map((startedMs) => getHeldWaitVerdict(buildRead("busy", { startedMs }), buildHeld())), ["unconfirmed", "unconfirmed"]);
  });

  const other = { kind: "background", status: "busy", waitingFor: null };
  const unclear: Array<{ name: string; listing: ReadListing }> = [
    { name: "a status the host never showed before", listing: buildRead("shell") },
    { name: "no status", listing: buildRead(null) },
    { name: "a session waiting at an open menu", listing: buildRead("waiting", { sessions: new Map([[SESSION.job, { ...other, status: "waiting", waitingFor: "dialog open" }]]) }) },
    { name: "no row of the session", listing: buildRead("busy", { sessions: new Map() }) },
    { name: "only a session whose id starts alike", listing: buildRead("busy", { sessions: new Map([[SESSION.job.slice(0, 8), other]]) }) },
    { name: "only the session's id in capitals", listing: buildRead("busy", { sessions: new Map([[SESSION.job.toUpperCase(), other]]) }) },
  ];
  for (const { name, listing } of unclear) {
    test(`${name}: the main agent's seen call stays, an agent's is let go as no longer shown waiting`, () => {
      assert.deepEqual([null, AGENT.subagent].map((agentId) => getHeldWaitVerdict(listing, buildHeld({ agentId }))), ["unconfirmed", "over"]);
    });
  }
});
