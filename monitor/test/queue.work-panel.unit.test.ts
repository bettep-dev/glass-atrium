// The work panel's read: the one fixed call of scripts/machine-state.sh, what of its report the page on this Mac and a
// registered device are each told, what a failed read answers, and how long an answer is kept.
// Runner: npx tsx --test test/queue.work-panel.unit.test.ts (no database: a stand-in report, and at the end the repository's own script over a marker folder of the test's own)

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import Fastify, { type FastifyInstance } from "fastify";

import { logger } from "../src/server/logger.js";
import { setListenerContext } from "../src/server/queue/request-gate.js";
import { type WorkPanel, WorkPanelProvider } from "../src/server/queue/work-panel.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { DEVICE_COOKIE } from "../src/server/remote/session.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const WORK_DIR_PREFIX = "queue-work-panel-";
const WORK_DIR = mkdtempSync(path.join(os.tmpdir(), WORK_DIR_PREFIX));
const HOME = path.join(WORK_DIR, "home");
const REPO_SCRIPT = fileURLToPath(new URL("../../scripts/machine-state.sh", import.meta.url));
const PORT = 16145;
const URL_PATH = "/api/queue/owner/work";
const PAGE = { host: `127.0.0.1:${PORT}`, "sec-fetch-site": "same-origin" };
const REMOTE_HOST = "owner-mac.local:16146";

// 2026-12-29T05:02:11Z and 05:10:00Z
const STARTED = { first: 1798520531, second: 1798521000 };
const AGENT = {
  id: "a1f0", type: "glass-atrium-dev-node", name: "glass-atrium-dev-node", is_builder: true, session: "5b1d8c1e-session", project: "/srv/clients/harbor",
  profile: "/srv/profiles/work", is_here: false, started: STARTED.first,
};
const REPORT = {
  state: "strained",
  reason: "memory pressure at warning",
  readings: { time: 1798521060, cpu: 45, cpu_seconds: 1, memory: 87, pressure: 2 },
  settings: { memory_full: 90 },
  agents: {
    live: 3,
    list: [
      AGENT,
      { ...AGENT, id: "a2f0", type: "glass-atrium-qa-debugger", name: "glass-atrium-qa-debugger", project: "/srv/atrium", started: STARTED.second },
      // a teammate's own name, as the script passes it on while it cannot read the registry
      { ...AGENT, id: "aharbor-audit-3f0", type: "harbor-audit", name: "harbor-audit", project: null, started: null },
    ],
  },
};
const MACHINE = { state: "strained", reason: "memory pressure at warning", usedPercent: { cpu: 45, memory: 87 } };
const EXPECTED: WorkPanel = {
  machine: MACHINE,
  agents: [
    { type: "glass-atrium-dev-node", project: "harbor", since: "2026-12-29T05:02:11.000Z" },
    { type: "glass-atrium-qa-debugger", project: "atrium", since: "2026-12-29T05:10:00.000Z" },
    { type: null, project: null, since: null },
  ],
  failure: null,
};
const UNREAD: WorkPanel = { machine: null, agents: null, failure: "panel_unread" };

const FORMER = { ATRIUM_ROOT: process.env.ATRIUM_ROOT, HOME: process.env.HOME, AGENT_REGISTRY_PATH: process.env.AGENT_REGISTRY_PATH };

// an install, a home folder and a registry of this file's own → no agent of the user's is read
before(() => {
  process.env.ATRIUM_ROOT = WORK_DIR;
  process.env.HOME = HOME;
  delete process.env.AGENT_REGISTRY_PATH;
  mkdirSync(path.join(WORK_DIR, "scripts"));
  mkdirSync(path.join(HOME, ".glass-atrium"), { recursive: true });
  const agents = Object.fromEntries(["glass-atrium-dev-node", "glass-atrium-qa-debugger"].map((name) => [name, { domains: ["code"], phase: "implementation" }]));
  writeFileSync(path.join(HOME, ".glass-atrium", "agent-registry.json"), JSON.stringify({ version: "1", agents }));
});
after(() => {
  for (const [name, value] of Object.entries(FORMER)) restoreEnv(name, value);
  deleteTempDirectory(WORK_DIR, WORK_DIR_PREFIX);
});

let scriptCount = 0;

function writeScript(body: string, filePath = path.join(WORK_DIR, `report-${(scriptCount += 1)}`)): string {
  writeFileSync(filePath, `#!/bin/sh\n${body}\n`);
  chmodSync(filePath, 0o755);
  return filePath;
}

const getReportBody = (report: object): string => `cat <<'REPORT'\n${JSON.stringify(report)}\nREPORT`;

/** A stand-in that notes each of its calls. */
function writeCounted(body: string): { scriptPath: string; getCallCount: () => number } {
  const callsPath = path.join(WORK_DIR, `calls-${scriptCount}`);
  const scriptPath = writeScript(`echo call >> '${callsPath}'\n${body}`);
  return { scriptPath, getCallCount: () => (existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").length : 0) };
}

const readReport = (report: object): Promise<WorkPanel> => new WorkPanelProvider(writeScript(getReportBody(report))).getPanel();

/** The queue routes over the install's own script, as the page on this Mac reaches them. */
async function buildLocalApp(scriptBody: string): Promise<FastifyInstance> {
  writeScript(scriptBody, path.join(WORK_DIR, "scripts", "machine-state.sh"));
  const app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
  return app;
}

/**
 * The same routes behind the remote gate, which admits one device; the route's class is given here, never read from the signed table.
 * @param preAuthRoutes - routes the gate lets a request reach with no device
 */
async function buildRemoteApp(scriptBody: string, preAuthRoutes: ReadonlySet<string> = new Set()): Promise<{ app: FastifyInstance; device: Record<string, string> }> {
  writeScript(scriptBody, path.join(WORK_DIR, "scripts", "machine-state.sh"));
  const app = Fastify({ logger: false });
  const presented = randomBytes(32).toString("base64url");
  const names = { getHosts: () => new Set([REMOTE_HOST]), getPageOrigins: () => new Set([`https://${REMOTE_HOST}`]) };
  setListenerContext(app, { kind: "remote", ...names });
  await registerRemoteGate(app, {
    ...names,
    findDevice: async (candidate) => (candidate === presented ? { id: 1n, label: "device 1" } : null),
    getRouteClass: () => "page",
    preAuthRoutes,
    connections: new DeviceConnections(),
    audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
  });
  askForNoOwnerSession(app);
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
  return { app, device: { host: REMOTE_HOST, "sec-fetch-site": "same-origin", cookie: `${DEVICE_COOKIE.NAME}=${presented}` } };
}

describe("what is answered", () => {
  test("three running agents come back with type, project and start, a name the registry does not list left out, and nothing of a path, a session or an id", async () => {
    assert.deepEqual(await readReport(REPORT), EXPECTED);
  });

  test("a machine on which nobody runs is an empty list, no failure", async () => {
    assert.deepEqual(await readReport({ ...REPORT, agents: { live: 0, list: [] } }), { machine: MACHINE, agents: [], failure: null });
  });

  test("a reading the script could not take is no number, and the rest stands", async () => {
    const { machine } = await readReport({ ...REPORT, readings: { cpu: "failed", memory: "absent" } });
    assert.deepEqual(machine, { ...MACHINE, usedPercent: { cpu: null, memory: null } });
  });

  const projects = [
    { name: "a folder with a reordering character", given: "/srv/har\u202Ebor", shown: "har\uFFFDbor" },
    { name: "a very long folder name", given: `/srv/${"x".repeat(300)}`, shown: `${"x".repeat(63)}…` },
    { name: "the root folder", given: "/", shown: null },
  ];
  for (const { name, given, shown } of projects) {
    test(`${name} is shown as one short name or none`, async () => {
      const { agents } = await readReport({ ...REPORT, agents: { list: [{ ...AGENT, project: given }] } });
      assert.equal(agents?.[0]?.project, shown);
    });
  }

  const longest = "memory in use 95 %, full from 90 %; heavy heat, level 4; memory pressure critical; not read: cpu, swapouts";
  const reasons = [
    { name: "the longest reason the script gives this call, whole as it came,", given: longest, shown: longest },
    { name: "a reason with a line end and a reordering character", given: "memory\npress\u202Eure", shown: "memory\uFFFDpress\uFFFDure" },
    { name: "a very long reason", given: "x".repeat(5_000), shown: `${"x".repeat(199)}…` },
  ];
  for (const { name, given, shown } of reasons) {
    test(`${name} is shown on one line of bounded length`, async () => {
      assert.equal((await readReport({ ...REPORT, reason: given })).machine?.reason, shown);
    });
  }

  test("a start no date can hold is none, and the other agents stand", async () => {
    const { agents } = await readReport({ ...REPORT, agents: { list: [{ ...AGENT, started: 1e18 }, AGENT] } });
    assert.deepEqual(agents?.map(({ since }) => since), [null, EXPECTED.agents?.[0]?.since]);
  });
});

test("the call carries the one fixed argument, the home folder and a fixed path, from the root folder, and nothing else of the monitor", async () => {
  const seenPath = path.join(WORK_DIR, "seen");
  const scriptPath = writeScript(`{ echo "$# $*"; pwd; env | cut -d= -f1 | sort | tr '\\n' ' '; } > '${seenPath}'`);
  await new WorkPanelProvider(scriptPath).getPanel();
  const [args, folder, names = ""] = readFileSync(seenPath, "utf8").split("\n");
  assert.deepEqual([args, folder], ["1 --json", "/"]);
  // the shell sets some of its own
  assert.deepEqual(names.trim().split(" ").filter((name) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name)), ["HOME", "PATH"]);
});

describe("a failed read", () => {
  const failures: Array<{ name: string; getPath: () => string }> = [
    { name: "a script that fails, whatever it printed", getPath: () => writeScript(`${getReportBody(REPORT)}\nexit 4`) },
    { name: "a script that fails and says why in its error output", getPath: () => writeScript("echo 'cannot read /srv/clients/harbor' >&2\nexit 4") },
    { name: "no script", getPath: () => path.join(WORK_DIR, "no-such-script") },
    { name: "text that is no report", getPath: () => writeScript("echo /srv/private: broken") },
    { name: "a report without a state", getPath: () => writeScript(getReportBody({ ...REPORT, state: undefined })) },
    { name: "a state that is no word", getPath: () => writeScript(getReportBody({ ...REPORT, state: "/srv/private" })) },
    { name: "a report without its agents", getPath: () => writeScript(getReportBody({ ...REPORT, agents: undefined })) },
    { name: "a report that comes past the time limit", getPath: () => writeScript(`sleep 8\n${getReportBody(REPORT)}`) },
  ];
  for (const { name, getPath } of failures) {
    test(`${name} is an empty state with its code, never an empty list, and the script's text is neither answered nor logged`, async (t) => {
      const warned = t.mock.method(logger, "warn", () => undefined);
      assert.deepEqual(await new WorkPanelProvider(getPath(), { timeoutMs: 3_000 }).getPanel(), UNREAD);
      const lines = warned.mock.calls.map((call) => inspect(call.arguments, { depth: null }));
      assert.equal(lines.length, 1);
      assert.doesNotMatch(lines[0] ?? "", /\/srv\/|harbor|5b1d8c1e/);
    });
  }

  test("agents the script could not read leave the machine's state standing, with a code of their own", async () => {
    assert.deepEqual(await readReport({ ...REPORT, agents: null }), { machine: MACHINE, agents: null, failure: "agents_unread" });
  });

  const unlisted = [
    { name: "agents that run are not read, never agents of no registered type", list: REPORT.agents.list, expected: { machine: MACHINE, agents: null, failure: "agents_unread" } },
    { name: "a machine on which nobody runs stays an empty list", list: [], expected: { machine: MACHINE, agents: [], failure: null } },
  ];
  for (const { name, list, expected } of unlisted) {
    test(`with a registry that cannot be read, ${name}`, async (t) => {
      process.env.AGENT_REGISTRY_PATH = path.join(WORK_DIR, "no-such-registry.json");
      t.after(() => delete process.env.AGENT_REGISTRY_PATH);
      assert.deepEqual(await readReport({ ...REPORT, agents: { list } }), expected);
    });
  }
});

describe("how long an answer is kept", () => {
  const kept = [
    { name: "a report", body: getReportBody(REPORT) },
    { name: "a failure", body: "exit 4" },
  ];
  for (const { name, body } of kept) {
    test(`${name} serves reads at the same time and reads soon after with one call`, async () => {
      const { scriptPath, getCallCount } = writeCounted(body);
      const provider = new WorkPanelProvider(scriptPath);
      const [first, second] = await Promise.all([provider.getPanel(), provider.getPanel()]);
      assert.deepEqual([second, await provider.getPanel(), getCallCount()], [first, first, 1]);
    });
  }

  test("a read after that time calls again", async () => {
    const { scriptPath, getCallCount } = writeCounted(getReportBody(REPORT));
    const provider = new WorkPanelProvider(scriptPath, { keptMs: 0 });
    await provider.getPanel();
    await provider.getPanel();
    assert.equal(getCallCount(), 2);
  });
});

describe("the owner route", () => {
  test("tells the page on this Mac the whole panel, takes no word of a request, and lets no cache keep a copy", async (t) => {
    const app = await buildLocalApp(getReportBody(REPORT));
    t.after(() => app.close());
    const read = await app.inject({ method: "GET", url: URL_PATH, headers: PAGE });
    assert.deepEqual([read.statusCode, read.json(), read.headers["cache-control"]], [200, EXPECTED, "private, no-store"]);
    const refused = await app.inject({ method: "GET", url: `${URL_PATH}?type=x`, headers: PAGE });
    assert.deepEqual([refused.statusCode, refused.headers["cache-control"]], [400, "private, no-store"]);
    assert.equal((await app.inject({ method: "GET", url: URL_PATH, headers: { host: PAGE.host } })).statusCode, 403);
  });

  const shown = [
    {
      name: "how many agents of which type run, and no project, time, name, path or state of the machine",
      body: getReportBody({ ...REPORT, agents: { list: [...REPORT.agents.list, { ...AGENT, id: "a4f0", project: "/srv/meadow" }] } }),
      expected: {
        agentTypes: [{ type: "glass-atrium-dev-node", count: 2 }, { type: "glass-atrium-qa-debugger", count: 1 }, { type: null, count: 1 }],
        failure: null,
      },
    },
    { name: "that the agents could not be read", body: getReportBody({ ...REPORT, agents: null }), expected: { agentTypes: null, failure: "agents_unread" } },
    { name: "that nothing could be read", body: "echo /srv/private; exit 4", expected: { agentTypes: null, failure: "panel_unread" } },
  ];
  for (const { name, body, expected } of shown) {
    test(`tells a registered device ${name}`, async (t) => {
      const { app, device } = await buildRemoteApp(body);
      t.after(() => app.close());
      const read = await app.inject({ method: "GET", url: URL_PATH, headers: device });
      assert.deepEqual([read.statusCode, read.json(), read.headers["cache-control"]], [200, expected, "no-store"]);
    });
  }

  test("tells a request that came to the remote listener without a device the counts alone", async (t) => {
    // the gate lets a pre-auth route pass → the wiring fault that would bring such a request to the handler
    const { app } = await buildRemoteApp(getReportBody(REPORT), new Set([`GET ${URL_PATH}`]));
    t.after(() => app.close());
    const read = await app.inject({ method: "GET", url: URL_PATH, headers: { host: REMOTE_HOST, "sec-fetch-site": "same-origin" }, remoteAddress: "203.0.113.7" });
    const agentTypes = ["glass-atrium-dev-node", "glass-atrium-qa-debugger", null].map((type) => ({ type, count: 1 }));
    assert.deepEqual([read.statusCode, read.json()], [200, { agentTypes, failure: null }]);
  });
});

test("the repository's own script over a marker folder with three agents gives their types, projects and starts, and this machine's state with its readings", async () => {
  const markersPath = path.join(HOME, ".glass-atrium", "data", "live-children");
  mkdirSync(markersPath, { recursive: true });
  // the form hooks/agent-tracker.sh writes
  const markers = [
    { id: "a1f0", type: "glass-atrium-dev-node", project: "/srv/clients/harbor", started: STARTED.first },
    { id: "a2f0", type: "glass-atrium-qa-debugger", project: "/srv/atrium", started: STARTED.second },
    { id: "a3f0", type: "harbor-audit", project: "/srv/meadow", started: STARTED.second },
  ];
  for (const { id, type, project, started } of markers) {
    writeFileSync(path.join(markersPath, id), `type=${type}\nname=${type}\nsession=5b1d8c1e\nproject=${project}\ntranscript=/srv/profiles/work/projects/p/s.jsonl\nstarted=${started}\n`);
  }
  const { machine, agents, failure } = await new WorkPanelProvider(REPO_SCRIPT).getPanel();
  assert.deepEqual([agents, failure], [[
    { type: "glass-atrium-dev-node", project: "harbor", since: "2026-12-29T05:02:11.000Z" },
    { type: "glass-atrium-qa-debugger", project: "atrium", since: "2026-12-29T05:10:00.000Z" },
    { type: null, project: "meadow", since: "2026-12-29T05:10:00.000Z" },
  ], null]);
  assert.ok(machine);
  assert.match(machine.state, /^(free|busy|cpu-full|strained|over-limit)$/);
  const { cpu, memory } = machine.usedPercent;
  assert.ok(memory !== null && memory >= 0 && memory <= 100, `memory in use: ${memory}`);
  // the script names each reading it could not take → one that is null without that was lost on the way here
  assert.equal(cpu === null, machine.reason.includes("not read: cpu"), `processor in use: ${cpu}, reason: ${machine.reason}`);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
