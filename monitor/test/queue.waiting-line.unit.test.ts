// The machine's waiting line: the one fixed call of scripts/ga-wait.sh, what of its listing is answered and in which order,
// what counts as unreadable, how long an answer is kept, the raise of a waiting entry, and the owner routes over both.
// Runner: npx tsx --test test/queue.waiting-line.unit.test.ts (no database: a stand-in listing, and at the end the repository's own script; every raise goes to a line folder under a home folder of the test's own)

import test, { after, afterEach, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";

import { logger } from "../src/server/logger.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { killChildGroup } from "../src/server/queue/child-group.js";
import { QueueEnvironmentError } from "../src/server/queue/errors.js";
import { type WaitingLine, WaitingLineProvider } from "../src/server/queue/waiting-line.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";
import { TEST_DB_SELECTED_ENV } from "../src/server/test-db-guard.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const WORK_DIR_PREFIX = "queue-waiting-line-";
const WORK_DIR = mkdtempSync(path.join(os.tmpdir(), WORK_DIR_PREFIX));
const REPO_WAIT_SCRIPT = fileURLToPath(new URL("../../scripts/ga-wait.sh", import.meta.url));
const PORT = 16145;
const URL_PATH = "/api/queue/owner/line";
const NO_COPY = "private, no-store";
const PAGE = { host: `127.0.0.1:${PORT}`, "sec-fetch-site": "same-origin" };
const SINCE = { held: "2026-12-29T05:02:11Z", first: "2026-12-29T05:10:00Z", second: "2026-12-29T05:09:00Z", third: "2026-12-29T05:12:30Z" };

const HOLDER = `state=held\nlock=heavy\nlease=heavy.1\nproject=atrium\nsince=${SINCE.held}\nprocess=4711\nstart=Tue_Dec_29_14:02:11_2026\n\n`;
// the raised second call stands first: the order is the listing's, not the time of arrival
const WAITING =
  `state=waiting\nlock=heavy\nplace=1\nraised=1798006776123\nentry=0000000008-812\nproject=harbor\nsince=${SINCE.first}\nprocess=812\nstart=Tue_Dec_29_14:10:00_2026\n\n` +
  `state=waiting\nlock=heavy\nplace=2\nraised=0\nentry=0000000007-811\nproject=atrium\nsince=${SINCE.second}\nprocess=811\nstart=Tue_Dec_29_14:09:00_2026\n\n` +
  `state=waiting\nlock=release\nplace=1\nraised=0\nentry=0000000009-813\nproject=\nsince=${SINCE.third}\nprocess=813\nstart=Tue_Dec_29_14:12:30_2026\n\n`;
const EXPECTED: WaitingLine = {
  holders: [{ state: "held", lock: "heavy", project: "atrium", since: SINCE.held }],
  waiting: [
    { lock: "heavy", place: 1, project: "harbor", since: SINCE.first },
    { lock: "heavy", place: 2, project: "atrium", since: SINCE.second },
    { lock: "release", place: 1, project: null, since: SINCE.third },
  ],
};

const FORMER = { ATRIUM_ROOT: process.env.ATRIUM_ROOT, HOME: process.env.HOME };

// an install of this file's own, whose script buildApp writes
before(() => {
  process.env.ATRIUM_ROOT = WORK_DIR;
  mkdirSync(path.join(WORK_DIR, "scripts"));
});
after(() => {
  restoreEnv("ATRIUM_ROOT", FORMER.ATRIUM_ROOT);
  deleteTempDirectory(WORK_DIR, WORK_DIR_PREFIX);
});

let scriptCount = 0;

function writeScript(body: string, filePath = path.join(WORK_DIR, `listing-${(scriptCount += 1)}`)): string {
  writeFileSync(filePath, `#!/bin/sh\n${body}\n`);
  chmodSync(filePath, 0o755);
  return filePath;
}

const getListingBody = (text: string): string => `cat <<'LISTING'\n${text}LISTING`;

/** A stand-in that notes each of its calls; `$call` in its body is the number of the one that runs. */
function writeCounted(body: string): { scriptPath: string; getCallCount: () => number } {
  const callsPath = path.join(WORK_DIR, `calls-${scriptCount}`);
  const scriptPath = writeScript(`echo call >> '${callsPath}'\ncall=$(grep -c . '${callsPath}')\n${body}`);
  return { scriptPath, getCallCount: () => (existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").length : 0) };
}

/** The queue routes over the install's script, the audit trail before them where a test asks for it. */
async function buildApp(scriptBody: string, { isAudited = false } = {}): Promise<FastifyInstance> {
  writeScript(scriptBody, path.join(WORK_DIR, "scripts", "ga-wait.sh"));
  const app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  if (isAudited) registerAuditLogHook(app);
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
  return app;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const readListing = (text: string): Promise<WaitingLine> => new WaitingLineProvider(writeScript(getListingBody(text))).getLineOrThrow();

describe("what is answered", () => {
  test("a holder and three waiting calls come back in the listing's order, with nothing of the process, the record or the session", async () => {
    assert.deepEqual(await readListing(HOLDER + WAITING), EXPECTED);
  });

  test("a holder that cannot be judged and a damaged record are holders, the damaged one with its lock alone", async () => {
    const line = await readListing(`${HOLDER.replace("state=held", "state=uncertain")}state=damaged\nlock=release\nlease=release\n\n`);
    assert.deepEqual(line, {
      holders: [
        { state: "uncertain", lock: "heavy", project: "atrium", since: SINCE.held },
        { state: "damaged", lock: "release", project: null, since: null },
      ],
      waiting: [],
    });
  });

  test("a listing of nothing is a line with nobody in it", async () => {
    assert.deepEqual(await readListing(""), { holders: [], waiting: [] });
  });

  const projects = [
    { name: "a setting's word that holds a path", given: "work/clients/harbor", shown: "harbor" },
    { name: "a reordering character", given: "har\u202Ebor", shown: "har\uFFFDbor" },
    { name: "a name with an equals sign", given: "a=b", shown: "a=b" },
    { name: "a very long name", given: "x".repeat(300), shown: `${"x".repeat(63)}…` },
  ];
  for (const { name, given, shown } of projects) {
    test(`${name} is shown as one short name`, async () => {
      const line = await readListing(HOLDER.replace("project=atrium", `project=${given}`));
      assert.equal(line.holders[0]?.project, shown);
    });
  }
});

describe("the call", () => {
  test("carries the one fixed argument, the home folder and a fixed path, from the root folder, and no root, setting or mark of the monitor", async () => {
    const seenPath = path.join(WORK_DIR, "seen");
    const scriptPath = writeScript(`{ echo "$# $*"; pwd; env | cut -d= -f1 | sort | tr '\\n' ' '; } > '${seenPath}'`);
    const own = { GA_DATA_ROOT: "/srv/other", GA_ROOT: "/srv/other", ATRIUM_CONFIG_TOML: "/srv/other/config.toml", CLAUDECODE: "1" };
    const former = Object.keys(own).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, own);
    try {
      await new WaitingLineProvider(scriptPath).getLineOrThrow();
    } finally {
      for (const [name, value] of former) restoreEnv(name, value);
    }
    const [args, folder, names = ""] = readFileSync(seenPath, "utf8").split("\n");
    assert.deepEqual([args, folder], ["1 list", "/"]);
    // the shell sets some of its own
    assert.deepEqual(names.trim().split(" ").filter((name) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name)), ["HOME", "PATH"]);
  });

  const unreadable: Array<{ name: string; getPath: () => string }> = [
    { name: "a line the script cannot read, whatever it printed", getPath: () => writeScript(`${getListingBody(HOLDER)}\necho 'ga-wait: state=unreadable' >&2; exit 69`) },
    { name: "no script", getPath: () => path.join(WORK_DIR, "no-such-script") },
    { name: "a record of an unknown state", getPath: () => writeScript(getListingBody(HOLDER.replace("state=held", "state=lent"))) },
    { name: "a holder without a time", getPath: () => writeScript(getListingBody(HOLDER.replace(/since=.*\n/, ""))) },
    { name: "a time in another form", getPath: () => writeScript(getListingBody(HOLDER.replace(SINCE.held, "yesterday"))) },
    { name: "a waiting call without a place", getPath: () => writeScript(getListingBody(WAITING.replace("place=1\n", ""))) },
    { name: "text that is no record", getPath: () => writeScript("echo hello") },
    { name: "output without an end", getPath: () => writeScript("exec yes state=held") },
  ];
  for (const { name, getPath } of unreadable) {
    test(`${name} is an error, never an empty line`, async () => {
      await assert.rejects(new WaitingLineProvider(getPath()).getLineOrThrow(), QueueEnvironmentError);
    });
  }

  test("a listing that hangs and ignores the request to end is an error at the time limit, and its processes are gone", async () => {
    const pidPath = path.join(WORK_DIR, "hanging-pid");
    // the ignored signal passes on to the child, so only a kill of the whole group ends both
    const scriptPath = writeScript(`trap '' TERM\nsleep 30 &\necho $! > '${pidPath}'\nwait`);
    const startedMs = performance.now();
    await assert.rejects(new WaitingLineProvider(scriptPath, { timeoutMs: 2_000 }).getLineOrThrow(), QueueEnvironmentError);
    assert.ok(performance.now() - startedMs < 10_000, "the call outlived its limit");
    const pid = Number(readFileSync(pidPath, "utf8"));
    for (let attempt = 0; attempt < 100 && isRunning(pid); attempt += 1) await delay(20);
    assert.ok(!isRunning(pid), "a child of the call still runs");
  });
});

describe("how long an answer is kept", () => {
  test("reads at the same time and reads soon after share one call", async () => {
    const { scriptPath, getCallCount } = writeCounted(getListingBody(HOLDER));
    const provider = new WaitingLineProvider(scriptPath);
    const lines = [...(await Promise.all([provider.getLineOrThrow(), provider.getLineOrThrow()])), await provider.getLineOrThrow()];
    assert.deepEqual([lines.map((line) => line.holders.length), getCallCount()], [[1, 1, 1], 1]);
  });

  test("a read after that time calls again", async () => {
    const { scriptPath, getCallCount } = writeCounted(getListingBody(HOLDER));
    const provider = new WaitingLineProvider(scriptPath, { keptMs: 0 });
    await provider.getLineOrThrow();
    await provider.getLineOrThrow();
    assert.equal(getCallCount(), 2);
  });

  test("a failed read is not kept: the next one calls again", async () => {
    const { scriptPath, getCallCount } = writeCounted("exit 69");
    const provider = new WaitingLineProvider(scriptPath);
    await assert.rejects(provider.getLineOrThrow());
    await assert.rejects(provider.getLineOrThrow());
    assert.equal(getCallCount(), 2);
  });
});

describe("the owner route", () => {
  test("answers the page with the line of the install's own script, takes no word of a request, and lets no cache keep a copy", async () => {
    const app = await buildApp(getListingBody(HOLDER + WAITING));
    try {
      const read = await app.inject({ method: "GET", url: URL_PATH, headers: PAGE });
      assert.deepEqual([read.statusCode, read.json(), read.headers["cache-control"]], [200, EXPECTED, NO_COPY]);
      const refused = await app.inject({ method: "GET", url: `${URL_PATH}?lock=heavy`, headers: PAGE });
      assert.deepEqual([refused.statusCode, refused.headers["cache-control"]], [400, NO_COPY]);
      assert.equal((await app.inject({ method: "GET", url: URL_PATH, headers: { host: PAGE.host } })).statusCode, 403);
    } finally {
      await app.close();
    }
  });

  test("answers a line that cannot be read with a fixed code and nothing the script wrote", async () => {
    const app = await buildApp("echo 'ga-wait: /srv/private' >&2; exit 69");
    try {
      const read = await app.inject({ method: "GET", url: URL_PATH, headers: PAGE });
      assert.deepEqual([read.statusCode, read.json(), read.headers["cache-control"]], [500, { error: "queue_environment_failure" }, NO_COPY]);
    } finally {
      await app.close();
    }
  });
});

describe("a raise", () => {
  const RAISED = { lock: "heavy", project: "atrium", since: SINCE.second };
  const RAISE_FILE = "raise-0000000007-811";
  let entriesPath = "";

  beforeEach(() => {
    setOwnHome();
    entriesPath = path.join(getLinePath(), "entries");
    mkdirSync(entriesPath, { recursive: true });
  });
  afterEach(() => restoreEnv("HOME", FORMER.HOME));

  const getRaise = (file = RAISE_FILE): Record<string, string> =>
    Object.fromEntries(readFileSync(path.join(entriesPath, file), "utf8").trimEnd().split("\n").map((line) => line.split("=") as [string, string]));

  test("is one file of the entry's own start and a time behind every raise of the line, for the user alone", async () => {
    const later = Date.now() + 60_000;
    const scriptPath = writeScript(getListingBody(WAITING.replace("raised=1798006776123", `raised=${later}`)));
    assert.deepEqual(await new WaitingLineProvider(scriptPath).putRaise(RAISED), { lock: "heavy", entry: "0000000007-811" });
    assert.deepEqual(readdirSync(entriesPath), [RAISE_FILE]);
    assert.deepEqual(getRaise(), { start: "Tue_Dec_29_14:09:00_2026", raised: String(later + 1) });
    assert.equal(statSync(path.join(entriesPath, RAISE_FILE)).mode & 0o777, 0o600);
  });

  test("of two calls the page cannot tell apart moves the one further back", async () => {
    const twin = WAITING.replace(SINCE.first, SINCE.second).replace("project=harbor", "project=atrium");
    await new WaitingLineProvider(writeScript(getListingBody(twin))).putRaise(RAISED);
    assert.deepEqual(readdirSync(entriesPath), [RAISE_FILE]);
  });

  test("is seen by the next read, whatever answer was kept", async () => {
    const { scriptPath, getCallCount } = writeCounted(getListingBody(WAITING));
    const provider = new WaitingLineProvider(scriptPath);
    await provider.getLineOrThrow();
    await provider.putRaise(RAISED);
    await provider.getLineOrThrow();
    assert.equal(getCallCount(), 3);
  });

  test("is in every answer after it, though a listing begun before it ends behind it", async () => {
    const endPath = path.join(WORK_DIR, "second-call-may-end");
    const { scriptPath, getCallCount } = writeCounted(
      `while [ "$call" = 2 ] && [ ! -e '${endPath}' ]; do sleep 0.02; done\ncat <<LISTING\n${WAITING.replace("project=harbor", "project=call-$call")}LISTING`,
    );
    const provider = new WaitingLineProvider(scriptPath);
    const raise = provider.putRaise(RAISED);
    // refused at the end of the look both share → its read begins before the raise is written
    const during = provider.putRaise({ ...RAISED, since: SINCE.third }).then(() => assert.fail("raised"), () => provider.getLineOrThrow());
    await raise;
    const behind = provider.getLineOrThrow();
    writeFileSync(endPath, "");
    const lines = [await during, await behind, await provider.getLineOrThrow()];
    assert.deepEqual([lines.map(({ waiting }) => waiting[0]?.project), getCallCount()], [["call-3", "call-3", "call-3"], 3]);
  });

  test("a refused one is gone from the next read, whatever answer was kept", async () => {
    const listingPath = path.join(WORK_DIR, "changing-listing");
    const provider = new WaitingLineProvider(writeScript(`cat '${listingPath}'`));
    writeFileSync(listingPath, WAITING);
    await provider.getLineOrThrow();
    writeFileSync(listingPath, HOLDER);
    await assert.rejects(provider.putRaise(RAISED), { code: "not_waiting" });
    assert.deepEqual((await provider.getLineOrThrow()).waiting, []);
  });

  const gone = [
    { name: "one that began to wait at another time", target: { ...RAISED, since: SINCE.third } },
    { name: "one that waits for another lock", target: { ...RAISED, lock: "release" } },
    { name: "one of another project", target: { ...RAISED, project: null } },
    { name: "one that already runs", target: { ...RAISED, since: SINCE.held } },
  ];
  for (const { name, target } of gone) {
    test(`${name} is refused as no longer waiting, and nothing is written`, async () => {
      const provider = new WaitingLineProvider(writeScript(getListingBody(HOLDER + WAITING)));
      await assert.rejects(provider.putRaise(target), { name: "QueueRequestError", statusCode: 409, code: "not_waiting" });
      assert.deepEqual(readdirSync(entriesPath), []);
    });
  }

  test("goes through no link: a linked folder is an error, a link in the raise's place is replaced", async () => {
    const outside = path.join(WORK_DIR, `outside-${path.basename(process.env.HOME ?? "")}`);
    mkdirSync(outside);
    writeFileSync(path.join(outside, "note"), "kept");
    const provider = new WaitingLineProvider(writeScript(getListingBody(WAITING)));
    symlinkSync(path.join(outside, "note"), path.join(entriesPath, RAISE_FILE));
    await provider.putRaise(RAISED);
    assert.deepEqual([readFileSync(path.join(outside, "note"), "utf8"), getRaise().start], ["kept", "Tue_Dec_29_14:09:00_2026"]);

    for (const linked of [entriesPath, getLinePath()]) {
      renameSync(linked, `${linked}-moved`);
      symlinkSync(outside, linked);
      mkdirSync(path.join(outside, "entries"), { recursive: true });
      await assert.rejects(provider.putRaise(RAISED), QueueEnvironmentError, linked);
      assert.deepEqual([readdirSync(outside).sort(), readdirSync(path.join(outside, "entries"))], [["entries", "note"], []], linked);
    }
  });

  const unwritable = [
    { name: "a name that leads out of the folder", listing: WAITING.replace("0000000007-811", "../../0000000007-811") },
    { name: "an entry without its process's start", listing: WAITING.replace("start=Tue_Dec_29_14:09:00_2026", "start=") },
    { name: "an entry without a name", listing: WAITING.replace("entry=0000000007-811\n", "") },
    { name: "a raise of another entry that no later time can pass", listing: WAITING.replace("raised=1798006776123", "raised=9999999999999999") },
  ];
  for (const { name, listing } of unwritable) {
    test(`${name} is an error, and nothing is written`, async () => {
      const getFiles = () => readdirSync(path.dirname(getLinePath()), { recursive: true });
      const before = getFiles();
      await assert.rejects(new WaitingLineProvider(writeScript(getListingBody(listing))).putRaise(RAISED), QueueEnvironmentError);
      assert.deepEqual(getFiles(), before);
    });
  }

  test("a call pressed again behind another one goes ahead of it, though all three presses share one look", async () => {
    const provider = new WaitingLineProvider(writeScript(getListingBody(WAITING)));
    const other = { lock: "heavy", project: "harbor", since: SINCE.first };
    // both raises of the one call go to one file: written at the same time, either could be the one that stays
    for (let round = 1; round <= 20; round += 1) {
      await Promise.all([RAISED, other, RAISED].map((target) => provider.putRaise(target)));
      assert.ok(Number(getRaise().raised) > Number(getRaise("raise-0000000008-812").raised), `round ${round}`);
    }
  });

  test("one that could not be written does not stop the next one", async () => {
    const provider = new WaitingLineProvider(writeScript(getListingBody(WAITING)));
    renameSync(entriesPath, `${entriesPath}-moved`);
    await assert.rejects(provider.putRaise(RAISED), QueueEnvironmentError);
    renameSync(`${entriesPath}-moved`, entriesPath);
    await provider.putRaise(RAISED);
    assert.deepEqual(readdirSync(entriesPath), [RAISE_FILE]);
  });

  describe("clears what a monitor that ended while it wrote has left", () => {
    const LEFT_DRAFT = ".raise-draft.3f0c2b1e-8d5a-4c77-9b1f-2a6d9e0c4b58";

    test("the draft is gone after the next raise, and every other file of the folder stays", async () => {
      // the script's own draft, an entry and the raise of another call
      const others = [".draft.812", "0000000008-812", "raise-0000000008-812"];
      for (const name of [LEFT_DRAFT, ...others]) writeFileSync(path.join(entriesPath, name), name);
      await new WaitingLineProvider(writeScript(getListingBody(WAITING))).putRaise(RAISED);
      assert.deepEqual(readdirSync(entriesPath).sort(), [...others, RAISE_FILE].sort());
      assert.deepEqual(others.map((name) => readFileSync(path.join(entriesPath, name), "utf8")), others);
    });

    test("one that cannot be cleared stops no raise", async (t) => {
      const warned = t.mock.method(logger, "warn", () => undefined);
      mkdirSync(path.join(entriesPath, LEFT_DRAFT));
      await new WaitingLineProvider(writeScript(getListingBody(WAITING))).putRaise(RAISED);
      assert.deepEqual([getRaise().start, warned.mock.callCount()], ["Tue_Dec_29_14:09:00_2026", 1]);
    });

    test("one that both listeners of a monitor clear at once is no warning", async (t) => {
      const warned = t.mock.method(logger, "warn", () => undefined);
      const providers = [1, 2].map(() => new WaitingLineProvider(writeScript(getListingBody(WAITING)), { keptMs: 60_000 }));
      for (let round = 1; round <= 40; round += 1) {
        writeFileSync(path.join(entriesPath, LEFT_DRAFT), "");
        await Promise.all(providers.map((provider) => provider.putRaise(RAISED)));
      }
      assert.deepEqual([warned.mock.callCount(), readdirSync(entriesPath)], [0, [RAISE_FILE]]);
    });

    test("a draft another listener of this monitor still writes is left alone", async () => {
      // each listener has its own provider, and neither waits for the other's writes
      const providers = [1, 2].map(() => new WaitingLineProvider(writeScript(getListingBody(WAITING)), { keptMs: 60_000 }));
      for (let round = 1; round <= 40; round += 1) {
        const raises = await Promise.allSettled(providers.flatMap((provider) => [provider.putRaise(RAISED), provider.putRaise(RAISED), provider.putRaise(RAISED)]));
        assert.deepEqual(raises.filter(({ status }) => status === "rejected"), [], `round ${round}`);
      }
    });
  });

  test("the second of two presses that share one look is refused when no later time is left, never written with the first one's", async () => {
    const listing = WAITING.replace("raised=1798006776123", `raised=${Number.MAX_SAFE_INTEGER}`);
    const provider = new WaitingLineProvider(writeScript(getListingBody(listing)));
    const first = provider.putRaise(RAISED);
    await assert.rejects(provider.putRaise({ lock: "release", project: null, since: SINCE.third }), QueueEnvironmentError);
    await first;
    assert.deepEqual(readdirSync(entriesPath), [RAISE_FILE]);
  });

  describe("from the page", () => {
    let app: FastifyInstance;
    afterEach(() => app.close());

    const press = async (payload: object, headers: Record<string, string> = PAGE): Promise<{ status: number; body: unknown; cache: unknown }> => {
      const answer = await app.inject({ method: "POST", url: `${URL_PATH}/raise`, headers, payload });
      return { status: answer.statusCode, body: answer.json(), cache: answer.headers["cache-control"] };
    };

    test("a press raises the entry, twice as well as once, and one on an entry that is gone is told so", async () => {
      app = await buildApp(getListingBody(WAITING));
      assert.deepEqual(await press(RAISED), { status: 200, body: { ok: true }, cache: NO_COPY });
      assert.deepEqual(await press(RAISED), { status: 200, body: { ok: true }, cache: NO_COPY });
      assert.deepEqual(readdirSync(entriesPath), [RAISE_FILE]);
      assert.deepEqual(await press({ ...RAISED, since: SINCE.third }), {
        status: 409,
        body: { error: "not_waiting", reason: "this entry is no longer waiting" },
        cache: NO_COPY,
      });
    });

    test("a call that is not from the page, and one with anything beside the entry's three values, raise nothing", async () => {
      app = await buildApp(getListingBody(WAITING));
      const refused = [
        await press(RAISED, { host: PAGE.host }),
        await press(RAISED, { ...PAGE, "sec-fetch-site": "cross-site" }),
        await press({ ...RAISED, entry: "0000000007-811" }),
        await press({ lock: RAISED.lock, since: RAISED.since }),
      ];
      assert.deepEqual(refused.map(({ status, body }) => [status, (body as { error: string }).error]), [
        [403, "not_page_origin"], [403, "not_page_origin"], [400, "invalid_input"], [400, "invalid_input"],
      ]);
      assert.deepEqual(readdirSync(entriesPath), []);
    });

    test("the longest name the page shows is taken, and one character more is refused", async () => {
      // two UTF-16 units each
      app = await buildApp(getListingBody(WAITING.replace("project=atrium", `project=${"𠮷".repeat(300)}`)));
      const line = (await app.inject({ method: "GET", url: URL_PATH, headers: PAGE })).json() as WaitingLine;
      const project = line.waiting[1]?.project;
      const answers = [await press({ ...RAISED, project }), await press({ ...RAISED, project: `${project}x` })];
      assert.deepEqual(answers.map(({ status }) => status), [200, 400]);
    });

    test("no audit row, no raise", async (t) => {
      const marker = process.env[TEST_DB_SELECTED_ENV];
      t.after(() => restoreEnv(TEST_DB_SELECTED_ENV, marker));
      // no test database is chosen → the row cannot be written
      delete process.env[TEST_DB_SELECTED_ENV];
      app = await buildApp(getListingBody(WAITING), { isAudited: true });
      const { status, body } = await press(RAISED);
      assert.deepEqual([status, body, readdirSync(entriesPath)], [503, { error: "audit_unavailable" }, []]);
    });
  });
});

describe("the repository's own script", () => {
  const calls: ChildProcess[] = [];
  const provider = new WaitingLineProvider(REPO_WAIT_SCRIPT, { keptMs: 0 });

  beforeEach(setOwnHome);
  afterEach(() => {
    for (const call of calls.splice(0)) killChildGroup(call, "the call had already ended");
    restoreEnv("HOME", FORMER.HOME);
  });

  async function start(project: string, command: string[], isReached: (line: WaitingLine) => boolean): Promise<{ call: ChildProcess; line: WaitingLine }> {
    const cwd = path.join(process.env.HOME ?? "", project);
    mkdirSync(cwd);
    // GIT_CEILING_DIRECTORIES: the temp folder may lie inside a repository, whose name would be the project
    const env = { HOME: process.env.HOME, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: WORK_DIR };
    const call = spawn(REPO_WAIT_SCRIPT, ["run", "demo", "--", ...command], { cwd, env, stdio: "ignore", detached: true });
    calls.push(call);
    return { call, line: await waitForLine(provider, isReached) };
  }

  const getShown = ({ holders, waiting }: WaitingLine) => [
    holders.map(({ state, lock, project }) => [state, lock, project]),
    waiting.map(({ lock, place, project }) => [lock, place, project]),
  ];

  test("lists a real holder and a real waiting call in the shape read here", async () => {
    assert.deepEqual(await provider.getLineOrThrow(), { holders: [], waiting: [] });
    await start("atrium", ["sleep", "60"], ({ holders }) => holders.length === 1);
    const { line } = await start("harbor", ["true"], ({ waiting }) => waiting.length === 1);
    assert.deepEqual(getShown(line), [[["held", "demo", "atrium"]], [["demo", 1, "harbor"]]]);
  });

  test("lists a raised call first and the latest raise ahead, leaves the holder, and a call that ended can no longer be raised", async () => {
    await start("atrium", ["sleep", "60"], ({ holders }) => holders.length === 1);
    await start("harbor", ["true"], ({ waiting }) => waiting.length === 1);
    await start("meadow", ["true"], ({ waiting }) => waiting.length === 2);
    const { call, line } = await start("orchard", ["true"], ({ waiting }) => waiting.length === 3);
    const [harbor, meadow, orchard] = line.waiting;
    assert.ok(harbor && meadow && orchard);

    await provider.putRaise(meadow);
    await provider.putRaise(orchard);
    const HOLDERS = [["held", "demo", "atrium"]];
    assert.deepEqual(getShown(await provider.getLineOrThrow()), [HOLDERS, [["demo", 1, "orchard"], ["demo", 2, "meadow"], ["demo", 3, "harbor"]]]);

    killChildGroup(call, "the call had already ended");
    await waitForLine(provider, ({ waiting }) => waiting.length === 2);
    await assert.rejects(provider.putRaise(orchard), { code: "not_waiting" });
    assert.deepEqual(getShown(await provider.getLineOrThrow()), [HOLDERS, [["demo", 1, "meadow"], ["demo", 2, "harbor"]]]);
  });

  test("of two presses that share one look at the line the later one stands first", async (t) => {
    await start("atrium", ["sleep", "60"], ({ holders }) => holders.length === 1);
    await start("harbor", ["true"], ({ waiting }) => waiting.length === 1);
    const { line } = await start("meadow", ["true"], ({ waiting }) => waiting.length === 2);
    const [harbor, meadow] = line.waiting;
    assert.ok(harbor && meadow);

    // the clock gives both presses one time, and among equal ones harbor's earlier arrival would decide
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await Promise.all([provider.putRaise(harbor), provider.putRaise(meadow)]);
    assert.deepEqual((await provider.getLineOrThrow()).waiting.map(({ project }) => project), ["meadow", "harbor"]);
  });

  test("a raise goes ahead of the latest one the script reads or is refused, and never stands behind it unsaid", async () => {
    await start("atrium", ["sleep", "60"], ({ holders }) => holders.length === 1);
    await start("harbor", ["true"], ({ waiting }) => waiting.length === 1);
    const { line } = await start("meadow", ["true"], ({ waiting }) => waiting.length === 2);
    const [harbor, meadow] = line.waiting;
    assert.ok(harbor && meadow);
    const entries = { harbor: (await provider.putRaise(harbor)).entry, meadow: (await provider.putRaise(meadow)).entry };

    for (const digits of [14, 15, 16]) {
      setRaised(entries.harbor, "9".repeat(digits));
      setRaised(entries.meadow, "1");
      const isRefused = await provider.putRaise(meadow).then(() => false, (error: unknown) => error instanceof QueueEnvironmentError);
      const { waiting } = await provider.getLineOrThrow();
      assert.equal(waiting[0]?.project, isRefused ? "harbor" : "meadow", `behind a raise of ${digits} digits`);
    }
  });
});

/** The line folder under the home folder of the moment, which has to be one of this file's. */
function getLinePath(): string {
  assert.ok(os.homedir().startsWith(WORK_DIR), "the home folder is not the test's own");
  return path.join(os.homedir(), ".glass-atrium", "data", "ga-waiting-line");
}

/** Gives an entry's raise another time, as no act of the monitor would. */
function setRaised(entry: string, raised: string): void {
  const raisePath = path.join(getLinePath(), "entries", `raise-${entry}`);
  writeFileSync(raisePath, readFileSync(raisePath, "utf8").replace(/raised=.*/, `raised=${raised}`));
}

/** A home folder of the test's own → the user's line is neither read nor written. */
function setOwnHome(): void {
  process.env.HOME = mkdtempSync(path.join(WORK_DIR, "home-"));
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function waitForLine(provider: WaitingLineProvider, isReached: (line: WaitingLine) => boolean): Promise<WaitingLine> {
  let line: WaitingLine | null = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    line = await provider.getLineOrThrow();
    if (isReached(line)) return line;
    await delay(100);
  }
  assert.fail(`the line never came to that: ${JSON.stringify(line)}`);
}
