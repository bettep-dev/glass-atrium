// Permission-prompt routes: a local hook's session-only reports that an agent waits at a prompt, and that its wait ended.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.permission-prompts.route.test.ts
import test, { after, afterEach, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import "dotenv/config";

import Fastify, { type FastifyBaseLogger, type FastifyInstance, type LightMyRequestResponse } from "fastify";
import pino from "pino";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { PROMPT_LIMIT, type PromptReport, permissionPrompts } from "../src/server/queue/permission-prompts.js";
import { TARGET_LIMIT } from "../src/server/queue/prompt-target.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const PORT = 16145;
const HOST = `127.0.0.1:${PORT}`;
const OPENED = "/api/queue/permission-prompts";
const ENDED = "/api/queue/permission-prompts/end";
const AUDITED_RESOURCE = "queue-permission-prompt";
const SUBAGENT = { id: "a0bb1d717c379c9b5", type: "general-purpose" };
const TEAMMATE = { id: "aprobe-mate-d50d755b7e5b94a9", type: "probe-mate" };
const TOKEN = { lead: ["gh", "p_"].join(""), tail: "b2".repeat(18) };
const CREDENTIAL = `${TOKEN.lead}${TOKEN.tail}`;

const suiteStart = new Date();
const trackedSessionIds: string[] = [];
let logged = "";
let app: FastifyInstance;

before(async () => {
  const sink = new Writable({
    write(chunk, _encoding, done) {
      logged += String(chunk);
      done();
    },
  });
  const loggerInstance: FastifyBaseLogger = pino({ level: "trace" }, sink);
  app = Fastify({ loggerInstance });
  registerAuditLogHook(app);
  await registerQueueRoutes(app, { port: PORT, homeDir: homedir(), cliPath: "/opt/atrium-test/atrium-queue.sh", imageDir: "/opt/atrium-test/images", scannerPath: REPO_SECRET_SCANNER_PATH, hostProgramPath: null });
  await app.ready();
});

// the store is the process's one → a report left behind would count against the next test's caps
afterEach(() => {
  for (const sessionId of trackedSessionIds) permissionPrompts.deleteSession(sessionId);
});

after(async () => {
  await app.close();
  await getPrisma().auditLog.deleteMany({ where: { targetTable: { in: [AUDITED_RESOURCE, "queue-session"] }, eventTs: { gte: suiteStart } } });
  await getPrisma().queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await disconnectPrisma();
});

function createSessionId(): string {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  return sessionId;
}

function buildOpened(sessionId: string, overrides: object = {}): object {
  return { sessionId, promptId: "4c73730f-0c1e-4e55-8f0a-2d9b6c1e7a44", agent: null, tool: "Bash", target: "npm", ...overrides };
}

function post(url: string, payload: object, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url, headers: { host: HOST, ...headers }, payload });
}

function findReports(sessionId: string): PromptReport[] {
  return permissionPrompts.findAll().filter((report) => report.sessionId === sessionId);
}

/** The session's audit rows, oldest first, once `count` have landed → the hook writes after the reply, unawaited. */
async function findAuditRows(sessionId: string, count: number) {
  const where = { targetTable: AUDITED_RESOURCE, actor: `session:${sessionId}` };
  for (let attempt = 0; attempt < 40 && (await getPrisma().auditLog.count({ where })) < count; attempt += 1) await delay(25);
  return getPrisma().auditLog.findMany({ where, orderBy: { id: "asc" }, select: { actionKind: true, resultCode: true, payload: true } });
}

describe("an opened report", () => {
  test("is held for the agent it names and answered with its id alone", async () => {
    const sessionId = createSessionId();
    const response = await post(OPENED, buildOpened(sessionId, { agent: TEAMMATE }));
    const [report] = findReports(sessionId);
    assert.deepEqual([response.statusCode, response.json()], [200, { reportId: report?.id }]);
    assert.deepEqual([report?.agent, report?.calls.map((call) => [call.tool, call.target, call.isWithheld])], [TEAMMATE, [["Bash", "npm", false]]]);
  });

  test("shows a path under the monitor's own home by its last two parts", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId, { tool: "Write", target: `${homedir()}/work/harbor/src/server.ts` }));
    assert.equal(findReports(sessionId)[0]?.calls[0]?.target, "~/…/src/server.ts");
  });

  test("naming no tool and no agent, as the host's notification does, is held with no call; one for a turn already reported adds nothing", async () => {
    const noticed = createSessionId();
    const reported = createSessionId();
    const promptId = randomUUID();
    const first = await post(OPENED, { sessionId: noticed, promptId });
    const repeat = await post(OPENED, { sessionId: noticed, promptId });
    await post(OPENED, buildOpened(reported, { promptId, agent: SUBAGENT }));
    const covered = await post(OPENED, { sessionId: reported, promptId });
    assert.deepEqual(findReports(noticed).map((report) => [report.id, report.agent, report.calls]), [[first.json().reportId, null, []]]);
    assert.deepEqual(findReports(reported).map((report) => report.agent), [SUBAGENT]);
    assert.deepEqual([repeat, covered].map((response) => [response.statusCode, response.json()]), [[200, { reportId: null }], [200, { reportId: null }]]);
  });
});

describe("an ended report", () => {
  test("clears the waiting call of the agent it names and of no other agent or session", async () => {
    const sessionId = createSessionId();
    const otherSessionId = createSessionId();
    for (const agent of [null, SUBAGENT, TEAMMATE]) await post(OPENED, buildOpened(sessionId, { agent }));
    await post(OPENED, buildOpened(otherSessionId, { agent: SUBAGENT }));
    const endedId = findReports(sessionId).find((report) => report.agent?.id === SUBAGENT.id)?.id;
    const ended = await post(ENDED, { sessionId, agentId: SUBAGENT.id });
    assert.deepEqual([ended.statusCode, ended.json()], [200, { reportId: endedId }]);
    assert.deepEqual(findReports(sessionId).map((report) => report.agent), [null, TEAMMATE]);
    assert.equal(findReports(otherSessionId).length, 1);
    await post(ENDED, { sessionId, agentId: null });
    assert.deepEqual(findReports(sessionId).map((report) => report.agent), [TEAMMATE]);
  });

  // the host also ends agents that never asked, while the waiting one still waits
  test("naming an agent that reported nothing clears nothing", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId, { agent: SUBAGENT }));
    const response = await post(ENDED, { sessionId, agentId: "af14a59d1ae488b88" });
    assert.deepEqual([response.statusCode, response.json(), findReports(sessionId).length], [200, { reportId: null }, 1]);
  });
});

describe("a session id in another letter case names the same session", () => {
  test("a call reported under it joins the agent's report, and one end clears it, whichever spelling either came in", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId.toUpperCase()));
    await post(OPENED, buildOpened(sessionId));
    const opened = findReports(sessionId).map((report) => report.calls.length);

    const ended = await post(ENDED, { sessionId: sessionId.toUpperCase(), agentId: null });

    assert.deepEqual([opened, typeof ended.json().reportId, permissionPrompts.findAll().length], [[2], "string", 0]);
  });

  test("the host's notice under it adds nothing to a turn already reported", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId));

    const noticed = await post(OPENED, { sessionId: sessionId.toUpperCase(), promptId: "4c73730f-0c1e-4e55-8f0a-2d9b6c1e7a44" });

    assert.deepEqual([noticed.json(), permissionPrompts.findAll().length], [{ reportId: null }, 1]);
  });

  test("the session's end under it clears its report", async () => {
    const sessionId = createSessionId();
    await getPrisma().queueSession.create({
      data: { sessionId, pid: 712_345, isConfigDirSet: false, profileLabel: "default", cwd: "/srv/shop", processStartTime: "Mon Nov  9 08:01:12 2026", state: "live", lastSeenAt: new Date() },
    });
    await post(OPENED, buildOpened(sessionId));

    const ended = await post("/api/queue/sessions/deregister", { sessionId: sessionId.toUpperCase() });

    assert.deepEqual([ended.statusCode, ended.json().isEnded, findReports(sessionId).length], [200, true, 0]);
  });
});

describe("refusals leave the store as it was", () => {
  test("a browser signal on either route is refused 403", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId));
    const rows: Array<{ name: string; headers: Record<string, string> }> = [
      { name: "the monitor page's own origin", headers: { origin: `http://${HOST}`, "sec-fetch-site": "same-origin" } },
      { name: "a foreign Origin", headers: { origin: "https://evil.example" } },
      { name: "a Referer alone", headers: { referer: `http://${HOST}/queue` } },
      { name: "a Cookie alone", headers: { cookie: "theme=dark" } },
    ];
    for (const row of rows) {
      const replies = [await post(OPENED, buildOpened(sessionId, { agent: SUBAGENT }), row.headers), await post(ENDED, { sessionId, agentId: null }, row.headers)];
      assert.deepEqual(replies.map((response) => [response.statusCode, response.json().error]), [[403, "browser_request_refused"], [403, "browser_request_refused"]], row.name);
    }
    assert.deepEqual(findReports(sessionId).map((report) => report.agent), [null]);
  });

  test("a malformed body is refused 400", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId, { agent: SUBAGENT }));
    const held = findReports(sessionId);
    const overlongId = "a".repeat(PROMPT_LIMIT.NAME_LENGTH + 1);
    const rows: Array<{ name: string; url: string; body: object }> = [
      { name: "a session id that is no UUID", url: OPENED, body: buildOpened("session-1") },
      { name: "a tool with no word on which agent", url: OPENED, body: buildOpened(sessionId, { agent: undefined }) },
      { name: "an empty agent id", url: OPENED, body: buildOpened(sessionId, { agent: { id: "", type: "" } }) },
      { name: "an agent id past its cap", url: OPENED, body: buildOpened(sessionId, { agent: { id: overlongId, type: "" } }) },
      { name: "an agent id holding a NUL", url: OPENED, body: buildOpened(sessionId, { agent: { id: "a\0b", type: "" } }) },
      { name: "an agent id holding a lone surrogate", url: OPENED, body: buildOpened(sessionId, { agent: { id: "a\ud800b", type: "" } }) },
      { name: "a prompt id past its cap", url: OPENED, body: buildOpened(sessionId, { promptId: overlongId }) },
      { name: "an empty tool", url: OPENED, body: buildOpened(sessionId, { tool: "" }) },
      { name: "a target that is no text", url: OPENED, body: buildOpened(sessionId, { target: { command: "npm" } }) },
      { name: "a decision", url: OPENED, body: buildOpened(sessionId, { decision: "allow" }) },
      { name: "a notification naming an agent", url: OPENED, body: { sessionId, promptId: randomUUID(), agent: SUBAGENT } },
      { name: "an end with no word on which agent", url: ENDED, body: { sessionId } },
      { name: "an end with an empty agent id", url: ENDED, body: { sessionId, agentId: "" } },
      { name: "an end naming a decision", url: ENDED, body: { sessionId, agentId: SUBAGENT.id, decision: "deny" } },
    ];
    for (const row of rows) {
      const response = await post(row.url, row.body);
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], row.name);
    }
    assert.deepEqual(findReports(sessionId), held);
  });

  test("a session at its agent cap is refused 429, and a body past the route's limit 413", async () => {
    const sessionId = createSessionId();
    for (let i = 0; i < PROMPT_LIMIT.SESSION_AGENTS; i += 1) await post(OPENED, buildOpened(sessionId, { agent: { id: `a${i}`, type: "" }, tool: "Skill", target: undefined }));
    const overCap = await post(OPENED, buildOpened(sessionId, { agent: SUBAGENT }));
    const overLimit = await post(OPENED, buildOpened(sessionId, { agent: { id: "a0", type: "" }, target: "x".repeat(192 * 1024) }));
    assert.deepEqual([overCap.statusCode, overCap.json().error, overLimit.statusCode], [429, "prompt_report_cap", 413]);
    assert.deepEqual(findReports(sessionId).map((report) => report.calls.length), Array.from({ length: PROMPT_LIMIT.SESSION_AGENTS }, () => 1));
  });
});

describe("text the monitor withholds", () => {
  test("a target too long to scan and a tool name past its cap still report the prompt: the one withheld, the other shortened", async () => {
    const sessionId = createSessionId();
    await post(OPENED, buildOpened(sessionId, { tool: "AskUserQuestion", target: "x".repeat(TARGET_LIMIT.SCANNED_BYTES + 1) }));
    await post(OPENED, buildOpened(sessionId, { tool: "t".repeat(PROMPT_LIMIT.NAME_LENGTH + 1) }));
    const calls = findReports(sessionId)[0]?.calls.map((call) => [call.tool.length, call.target, call.isWithheld]);
    assert.deepEqual(calls, [["AskUserQuestion".length, null, true], [PROMPT_LIMIT.NAME_LENGTH, null, false]]);
  });

  test("a credential reaches no reply, log line, held report or audit row, whether the report is taken or refused", async () => {
    const sessionId = createSessionId();
    const taken = await post(OPENED, buildOpened(sessionId, { tool: "AskUserQuestion", target: `curl -H "Authorization: Bearer ${CREDENTIAL}" https://example.com` }));
    await findAuditRows(sessionId, 1);
    const ended = await post(ENDED, { sessionId, agentId: null });
    await findAuditRows(sessionId, 2);
    const held = await post(OPENED, buildOpened(sessionId, { target: CREDENTIAL }));
    const audited = await findAuditRows(sessionId, 3);
    const earlierRefusals = await findAuditRows("-", 0);
    const refused = [
      await post(OPENED, buildOpened(sessionId, { [CREDENTIAL]: 1 })),
      await post(OPENED, buildOpened(CREDENTIAL)),
      await post(OPENED, buildOpened(sessionId, { target: [CREDENTIAL] })),
      await post(ENDED, { sessionId, agentId: null, [CREDENTIAL]: 1 }),
      await app.inject({ method: "POST", url: OPENED, headers: { host: HOST, "content-type": "application/json" }, payload: `{"target":"${CREDENTIAL}"` }),
    ];
    const refusals = await findAuditRows("-", earlierRefusals.length + refused.length);
    assert.deepEqual([taken, ended, held, ...refused].map((response) => response.statusCode), [200, 200, 200, 400, 400, 400, 400, 400]);
    assert.deepEqual(audited, [
      { actionKind: `${AUDITED_RESOURCE}.permission-prompts`, resultCode: "success", payload: { method: "POST", route: OPENED, status_code: 200, change: { sessionId, reportId: taken.json().reportId } } },
      { actionKind: `${AUDITED_RESOURCE}.end`, resultCode: "success", payload: { method: "POST", route: ENDED, status_code: 200, change: { sessionId, reportId: ended.json().reportId } } },
      { actionKind: `${AUDITED_RESOURCE}.permission-prompts`, resultCode: "success", payload: { method: "POST", route: OPENED, status_code: 200, change: { sessionId, reportId: held.json().reportId } } },
    ]);
    assert.ok(refusals.length >= earlierRefusals.length + refused.length && logged.includes(OPENED), "the refusals were audited and the requests logged");
    const kept = [taken, ended, held, ...refused].map((response) => response.body).concat(logged, JSON.stringify(findReports(sessionId)), JSON.stringify([audited, refusals]));
    assert.deepEqual(kept.filter((text) => text.includes(TOKEN.tail)), []);
  });
});
