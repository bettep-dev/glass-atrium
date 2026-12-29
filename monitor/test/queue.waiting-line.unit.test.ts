// The machine's waiting line: the one fixed call of scripts/ga-wait.sh, what of its listing is answered and in which order,
// what counts as unreadable, how long an answer is kept, and the owner route over it.
// Runner: npx tsx --test test/queue.waiting-line.unit.test.ts (no database: every case but the last runs a stand-in listing, the last the repository's own script under a home folder of its own)

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";

import { killChildGroup } from "../src/server/queue/child-group.js";
import { QueueEnvironmentError } from "../src/server/queue/errors.js";
import { type WaitingLine, WaitingLineProvider } from "../src/server/queue/waiting-line.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const WORK_DIR_PREFIX = "queue-waiting-line-";
const WORK_DIR = mkdtempSync(path.join(os.tmpdir(), WORK_DIR_PREFIX));
const REPO_WAIT_SCRIPT = fileURLToPath(new URL("../../scripts/ga-wait.sh", import.meta.url));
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

after(() => {
  deleteTempDirectory(WORK_DIR, WORK_DIR_PREFIX);
});

let scriptCount = 0;

function writeScript(body: string, filePath = path.join(WORK_DIR, `listing-${(scriptCount += 1)}`)): string {
  writeFileSync(filePath, `#!/bin/sh\n${body}\n`);
  chmodSync(filePath, 0o755);
  return filePath;
}

const getListingBody = (text: string): string => `cat <<'LISTING'\n${text}LISTING`;

/** A stand-in that notes each of its calls. */
function writeCounted(body: string): { scriptPath: string; getCallCount: () => number } {
  const callsPath = path.join(WORK_DIR, `calls-${scriptCount}`);
  const scriptPath = writeScript(`echo call >> '${callsPath}'\n${body}`);
  return { scriptPath, getCallCount: () => (existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").length : 0) };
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
      for (const [name, value] of former) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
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
  const PORT = 16145;
  const URL_PATH = "/api/queue/owner/line";
  const NO_COPY = "private, no-store";
  const PAGE = { host: `127.0.0.1:${PORT}`, "sec-fetch-site": "same-origin" };
  const formerRoot = process.env.ATRIUM_ROOT;

  before(() => {
    process.env.ATRIUM_ROOT = WORK_DIR;
    mkdirSync(path.join(WORK_DIR, "scripts"));
  });
  after(() => {
    if (formerRoot === undefined) delete process.env.ATRIUM_ROOT;
    else process.env.ATRIUM_ROOT = formerRoot;
  });

  async function buildApp(scriptBody: string): Promise<FastifyInstance> {
    writeScript(scriptBody, path.join(WORK_DIR, "scripts", "ga-wait.sh"));
    const app = Fastify({ logger: false });
    askForNoOwnerSession(app);
    await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
    return app;
  }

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

test("the repository's own script lists a real holder and a real waiting call in the shape read here", async () => {
  const home = path.join(WORK_DIR, "home");
  const formerHome = process.env.HOME;
  const calls: ChildProcess[] = [];
  const start = (project: string, command: string[]): void => {
    const cwd = path.join(WORK_DIR, project);
    mkdirSync(cwd);
    // GIT_CEILING_DIRECTORIES: the temp folder may lie inside a repository, whose name would be the project
    const env = { HOME: home, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: WORK_DIR };
    calls.push(spawn(REPO_WAIT_SCRIPT, ["run", "demo", "--", ...command], { cwd, env, stdio: "ignore", detached: true }));
  };
  mkdirSync(home);
  process.env.HOME = home;
  try {
    const provider = new WaitingLineProvider(REPO_WAIT_SCRIPT, { keptMs: 0 });
    assert.deepEqual(await provider.getLineOrThrow(), { holders: [], waiting: [] });
    start("atrium", ["sleep", "60"]);
    await waitForLine(provider, (line) => line.holders.length === 1);
    start("harbor", ["true"]);
    const line = await waitForLine(provider, ({ waiting }) => waiting.length === 1);
    assert.deepEqual(
      [line.holders.map(({ state, lock, project }) => [state, lock, project]), line.waiting.map(({ lock, place, project }) => [lock, place, project])],
      [[["held", "demo", "atrium"]], [["demo", 1, "harbor"]]],
    );
  } finally {
    for (const call of calls) killChildGroup(call, "the call had already ended");
    if (formerHome === undefined) delete process.env.HOME;
    else process.env.HOME = formerHome;
  }
});

async function waitForLine(provider: WaitingLineProvider, isReached: (line: WaitingLine) => boolean): Promise<WaitingLine> {
  let line: WaitingLine | null = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    line = await provider.getLineOrThrow();
    if (isReached(line)) return line;
    await delay(100);
  }
  assert.fail(`the line never came to that: ${JSON.stringify(line)}`);
}
