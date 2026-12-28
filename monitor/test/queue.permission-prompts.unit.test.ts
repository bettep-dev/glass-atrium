// Permission-prompt report store: one report per waiting agent, its bounds, its ends, and what it keeps of a call's target.
// The permission hook's own list of tools whose field it names is held to this server's.
// Runner: npx tsx --test test/queue.permission-prompts.unit.test.ts (no database; the repository's own secret scanner and the
// system's jq run)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";

import { logger } from "../src/server/logger.js";
import { QueueRequestError } from "../src/server/queue/errors.js";
import { storedCallsSchema } from "../src/server/queue/owner-views.js";
import { PROMPT_LIMIT, PermissionPromptRepository, type PromptReportInput, UNHELD_REASONS } from "../src/server/queue/permission-prompts.js";
import { TARGET_LIMIT, getShownProgram, hasShownTarget } from "../src/server/queue/prompt-target.js";
import { promptEndedBodySchema, promptOpenedBodySchema } from "../src/server/queue/schemas.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const SESSION = { first: "8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13", second: "1b7d9e02-3c64-4f18-9d25-6a8e0c4f7b31" };
const TURN = { first: "4c73730f-0c1e-4e55-8f0a-2d9b6c1e7a44", second: "8ca67aaf-91d2-4b3c-a7e6-5f0d3b8c2e19" };
const SUBAGENT = { id: "a0bb1d717c379c9b5", type: "general-purpose" };
const TEAMMATE = { id: "aprobe-mate-d50d755b7e5b94a9", type: "probe-mate" };
const HOME = "/Users/dev";
const DEPS = { scannerPath: REPO_SECRET_SCANNER_PATH, homeDir: HOME };
const HOUR_MS = 60 * 60_000;
const LISTED_AT = new Date("2026-12-22T04:49:14.352Z");
const TOKEN = { lead: ["gh", "p_"].join(""), tail: "a1".repeat(18) };
const CREDENTIAL = `${TOKEN.lead}${TOKEN.tail}`;
// opaque: no vendor shape, so the scanner alone passes it
const PW = "q7Lm2xWd9f";

function createStore() {
  const clock = { at: LISTED_AT };
  const store = new PermissionPromptRepository(() => clock.at);
  const advance = (ms: number) => {
    clock.at = new Date(clock.at.getTime() + ms);
  };
  return { store, advance };
}

function buildInput(overrides: Partial<PromptReportInput> = {}): PromptReportInput {
  return { sessionId: SESSION.first, agent: null, promptId: TURN.first, tool: "Bash", target: "npm", ...overrides };
}

function getOnlyCall(store: PermissionPromptRepository) {
  const reports = store.findAll();
  assert.equal(reports.length, 1);
  const [call] = reports[0]?.calls ?? [];
  assert.ok(call !== undefined, "the report holds no call");
  return call;
}

function getRefusal(code: string): (error: unknown) => boolean {
  return (error) => error instanceof QueueRequestError && error.code === code;
}

describe("one report per waiting agent", () => {
  test("the main session, a subagent and a teammate of one session each hold their own report under the parent's session id", async () => {
    const { store } = createStore();
    for (const agent of [null, SUBAGENT, TEAMMATE]) await store.open(buildInput({ agent }), DEPS);
    assert.deepEqual(store.findAll().map((report) => [report.sessionId, report.agent]), [[SESSION.first, null], [SESSION.first, SUBAGENT], [SESSION.first, TEAMMATE]]);
  });

  test("a second call of one agent in one turn joins its report: the id and the start of the wait stay", async () => {
    const { store, advance } = createStore();
    const first = await store.open(buildInput({ agent: SUBAGENT }), DEPS);
    const [opened] = store.findAll();
    advance(4_000);
    const second = await store.open(buildInput({ agent: SUBAGENT, tool: "WebFetch", target: "https://example.com/docs" }), DEPS);
    const [report] = store.findAll();
    assert.deepEqual(second, { id: first.id, replacedId: null });
    assert.deepEqual(report?.openedAt, opened?.openedAt);
    assert.deepEqual(report?.calls.map((call) => [call.tool, call.target]), [["Bash", "npm"], ["WebFetch", "https://example.com/docs"]]);
    assert.equal(new Set(report?.calls.map((call) => call.id)).size, 2, "each call carries its own id");
  });

  test("a call in the agent's next turn replaces its report and names the replaced one", async () => {
    const { store, advance } = createStore();
    const first = await store.open(buildInput(), DEPS);
    advance(20_000);
    const second = await store.open(buildInput({ promptId: TURN.second, target: "make" }), DEPS);
    assert.equal(second.replacedId, first.id);
    assert.deepEqual(store.findAll().map((report) => [report.id, report.calls.length]), [[second.id, 1]]);
  });

  test("a caller changing what it read changes nothing in the store", async () => {
    const { store } = createStore();
    await store.open(buildInput(), DEPS);
    const call = getOnlyCall(store);
    Object.assign(call, { target: "changed" });
    assert.equal(getOnlyCall(store).target, "npm");
  });
});

test("the owner's deny is kept in the pressed agent's report alone, with what its own call was, and so is its collect", async () => {
  const { store } = createStore();
  for (const agent of [null, SUBAGENT]) for (const target of ["npm", "make"]) await store.open(buildInput({ agent, target }), DEPS);
  const card = { tool: "Bash", program: "git", since: "2026-12-22T04:49:15.000Z" };
  const getPresses = () => store.findAll().map((report) => report.calls.map(({ press }) => press ?? null));

  store.putPressSent({ sessionId: SESSION.first, agentId: null }, { callId: "call-1", card });
  store.putPressSent({ sessionId: SESSION.second, agentId: null }, { callId: "call-2", card });
  store.putPressTaken("call-2");
  const sent = getPresses();
  store.putPressTaken("call-1");

  assert.deepEqual(sent, [[null, { callId: "call-1", card, state: "sent" }], [null, null]]);
  assert.deepEqual(getPresses(), [[null, { callId: "call-1", card, state: "taken" }], [null, null]]);
});

describe("why the hook holds no call", () => {
  const FREE_TEXT = "another program answers first";
  const rows: Array<{ name: string; sent: object; kept: string | undefined }> = [
    { name: "a listed word", sent: { unheldReason: UNHELD_REASONS[0] }, kept: UNHELD_REASONS[0] },
    { name: "the word for settings nobody can vouch for", sent: { unheldReason: "settings_unproven" }, kept: "settings_unproven" },
    { name: "no reason", sent: {}, kept: undefined },
    { name: "free text", sent: { unheldReason: FREE_TEXT }, kept: undefined },
    { name: "a listed word with more behind it", sent: { unheldReason: `${UNHELD_REASONS[0]}: ${FREE_TEXT}` }, kept: undefined },
    { name: "a value that is no text", sent: { unheldReason: { word: FREE_TEXT } }, kept: undefined },
  ];
  for (const row of rows) {
    test(`a report with ${row.name} stands, and its call keeps a listed word alone`, async () => {
      const { store } = createStore();
      await store.open(promptOpenedBodySchema.parse({ ...buildInput(), ...row.sent }), DEPS);
      const call = getOnlyCall(store);
      assert.deepEqual([call.target, call.unheldReason], ["npm", row.kept]);
      assert.ok(!inspect(store, { depth: null, showHidden: true }).includes(FREE_TEXT));
    });
  }

  test("the permission hook sends listed words alone, all but the two it has no case for", () => {
    const hookSource = readFileSync(new URL("../../hooks/queue-permission-prompt.sh", import.meta.url), "utf8");
    // a check's own word, the filter's, the one without a check, the one behind the monitor's look
    const forms = [/printf '([a-z_]+)\\n'/g, /(?:then|else) "([a-z_]+)"/g, /\bverdict=([a-z_]+)\b/g, /\bsend_owed ([a-z_]+)\b/g];
    const sent = new Set(forms.flatMap((form) => [...hookSource.matchAll(form)].map(([, word]) => word)));
    assert.ok(sent.delete("hold"), "the hook's one word for a call it may hold");
    const listed = new Set<string | undefined>(UNHELD_REASONS);
    assert.deepEqual([...sent].filter((word) => !listed.has(word)), []);
    assert.deepEqual(UNHELD_REASONS.filter((word) => !sent.has(word)), ["untrusted_program", "held_calls_full"]);
  });

  test("each call of a turn keeps its own", async () => {
    const { store } = createStore();
    const reasons = ["foreign_hook", undefined, "too_large"] as const;
    for (const unheldReason of reasons) await store.open(buildInput({ unheldReason }), DEPS);
    assert.deepEqual(store.findAll()[0]?.calls.map((call) => call.unheldReason), reasons);
  });

  test("a stored call with a word this server does not list reads as one without a reason", () => {
    const stored = { tool: "Bash", target: "npm", isWithheld: false, reportedAt: LISTED_AT.toISOString() };
    const calls = storedCallsSchema.parse([{ ...stored, unheldReason: "foreign_hook" }, { ...stored, unheldReason: "a_later_word" }, stored]);
    assert.deepEqual(calls.map((call) => [call.tool, call.unheldReason]), [["Bash", "foreign_hook"], ["Bash", undefined], ["Bash", undefined]]);
  });
});

describe("a prompt only the host's listing shows", () => {
  test("is held with no agent, turn or call, apart from the main session's own report, whose end leaves it", async () => {
    const { store } = createStore();
    store.openListed(SESSION.first, LISTED_AT);
    const main = await store.open(buildInput(), DEPS);
    const held = store.findAll().map((report) => [report.agent, report.promptId, report.calls.length, report.openedAt]);
    const endedIds = [store.deleteAgent(SESSION.first, null), store.deleteAgent(SESSION.first, null)];
    assert.deepEqual([held[0], held.length, main.replacedId], [[null, null, 0, LISTED_AT], 2, null]);
    assert.deepEqual([endedIds, store.findAll().map((report) => report.calls.length)], [[main.id, null], [0]]);
  });

  test("keeps the session cap and the age limit, counted from the listing", async () => {
    const { store, advance } = createStore();
    store.openListed(SESSION.first, LISTED_AT);
    for (let i = 0; i < PROMPT_LIMIT.SESSION_AGENTS; i += 1) await store.open(buildInput({ sessionId: SESSION.second, agent: { id: `a${i}`, type: "" }, tool: "Skill", target: undefined }), DEPS);
    assert.throws(() => store.openListed(SESSION.second, LISTED_AT), getRefusal("prompt_report_cap"));
    advance(PROMPT_LIMIT.KEPT_MS);
    assert.deepEqual(store.findAll(), []);
  });
});

describe("ends", () => {
  test("an agent's end clears that agent's report alone", async () => {
    const { store } = createStore();
    const ids = new Map<string | null, string>();
    for (const agent of [null, SUBAGENT, TEAMMATE]) ids.set(agent?.id ?? null, (await store.open(buildInput({ agent }), DEPS)).id);
    assert.equal(store.deleteAgent(SESSION.first, SUBAGENT.id), ids.get(SUBAGENT.id));
    assert.deepEqual(store.findAll().map((report) => report.agent?.id ?? null), [null, TEAMMATE.id]);
  });

  test("an end naming an agent that reported nothing clears nothing", async () => {
    const { store } = createStore();
    await store.open(buildInput({ agent: SUBAGENT }), DEPS);
    assert.equal(store.deleteAgent(SESSION.first, "a079e5489b56f7488"), null);
    assert.equal(store.deleteAgent(SESSION.second, SUBAGENT.id), null);
    assert.equal(store.findAll().length, 1);
  });

  test("a session's end clears every report of that session and none of another", async () => {
    const { store } = createStore();
    for (const agent of [null, SUBAGENT]) await store.open(buildInput({ agent }), DEPS);
    const kept = await store.open(buildInput({ sessionId: SESSION.second }), DEPS);
    store.deleteSession(SESSION.first);
    assert.deepEqual(store.findAll().map((report) => report.id), [kept.id]);
  });

  test("a report ended while its target is scanned stays gone", async () => {
    const { store } = createStore();
    const opening = store.open(buildInput(), DEPS);
    assert.equal(store.findAll().length, 1, "the report stands before the scan ends");
    store.deleteAgent(SESSION.first, null);
    await opening;
    assert.deepEqual(store.findAll(), []);
  });
});

describe("bounds", () => {
  test("past the call cap the oldest call leaves the list", async () => {
    const { store } = createStore();
    const targets = Array.from({ length: PROMPT_LIMIT.AGENT_CALLS + 2 }, (_, i) => `step-${i}`);
    for (const target of targets) await store.open(buildInput({ target }), DEPS);
    assert.deepEqual(store.findAll()[0]?.calls.map((call) => call.target), targets.slice(2));
  });

  test("a session at its agent cap is refused a new agent, while its own agents and another session still report", async () => {
    const { store } = createStore();
    for (let i = 0; i < PROMPT_LIMIT.SESSION_AGENTS; i += 1) await store.open(buildInput({ agent: { id: `a${i}`, type: "" }, tool: "Skill", target: undefined }), DEPS);
    await assert.rejects(store.open(buildInput({ agent: SUBAGENT }), DEPS), getRefusal("prompt_report_cap"));
    await store.open(buildInput({ agent: { id: "a0", type: "" } }), DEPS);
    await store.open(buildInput({ sessionId: SESSION.second }), DEPS);
    assert.equal(store.findAll().length, PROMPT_LIMIT.SESSION_AGENTS + 1);
  });

  test("the machine at its agent cap is refused a new session's report", async () => {
    const { store } = createStore();
    for (let i = 0; i < PROMPT_LIMIT.MACHINE_AGENTS; i += 1) {
      const sessionId = `session-${Math.floor(i / PROMPT_LIMIT.SESSION_AGENTS)}`;
      await store.open(buildInput({ sessionId, agent: { id: `a${i}`, type: "" }, tool: "Skill", target: undefined }), DEPS);
    }
    await assert.rejects(store.open(buildInput(), DEPS), getRefusal("prompt_report_cap"));
    assert.equal(store.findAll().length, PROMPT_LIMIT.MACHINE_AGENTS);
  });

  test("a report leaves the store at its age limit, counted from its newest call", async () => {
    const { store, advance } = createStore();
    await store.open(buildInput(), DEPS);
    advance(HOUR_MS);
    await store.open(buildInput({ target: "make" }), DEPS);
    advance(PROMPT_LIMIT.KEPT_MS - 1);
    assert.equal(store.findAll().length, 1);
    advance(1);
    assert.deepEqual(store.findAll(), []);
  });

  const overlong = "a".repeat(PROMPT_LIMIT.NAME_LENGTH + 1);
  const refused: Array<{ name: string; input: Partial<PromptReportInput> }> = [
    { name: "a session id past the length cap", input: { sessionId: overlong } },
    { name: "a prompt id past the length cap", input: { promptId: overlong } },
    { name: "an agent id past the length cap", input: { agent: { id: overlong, type: "" } } },
    { name: "an empty agent id", input: { agent: { id: "", type: "" } } },
  ];
  for (const row of refused) {
    test(`${row.name} is refused`, async () => {
      const { store } = createStore();
      await assert.rejects(store.open(buildInput(row.input), DEPS), getRefusal("prompt_report_identity"));
      assert.deepEqual(store.findAll(), []);
    });
  }

  test("a tool name and an agent type past the length cap are shortened, not refused", async () => {
    const { store } = createStore();
    await store.open(buildInput({ agent: { id: SUBAGENT.id, type: overlong }, tool: overlong }), DEPS);
    const [report] = store.findAll();
    assert.deepEqual([report?.agent?.type.length, report?.calls[0]?.tool.length], [PROMPT_LIMIT.NAME_LENGTH, PROMPT_LIMIT.NAME_LENGTH]);
  });
});

describe("what a call shows of its target", () => {
  const shown: Array<{ name: string; tool: string; target: string; expected: string }> = [
    { name: "a command's program name", tool: "Bash", target: "git", expected: "git" },
    { name: "a program name with a version and a hyphen", tool: "Bash", target: "clang-format-18.1", expected: "clang-format-18.1" },
    { name: "a question's lines", tool: "AskUserQuestion", target: "Which port?\n8080 or 9090", expected: "Which port?\n8080 or 9090" },
    { name: "an address", tool: "WebFetch", target: "https://example.com/guide/start?lang=en", expected: "https://example.com/guide/start?lang=en" },
    { name: "a file outside the home directory, whole", tool: "Write", target: "/srv/app/config/server.ts", expected: "/srv/app/config/server.ts" },
    { name: "a file under the home directory, its last two parts", tool: "Edit", target: `${HOME}/projects/shop/src/cart.ts`, expected: "~/…/src/cart.ts" },
    { name: "a file under the home directory with a space in its path", tool: "Read", target: `${HOME}/My Projects/shop app/cart.ts`, expected: "~/…/shop app/cart.ts" },
    { name: "a file directly in the home directory, without the account name", tool: "Read", target: `${HOME}/notes.txt`, expected: "~/notes.txt" },
    { name: "home paths inside a question", tool: "AskUserQuestion", target: `Copy ${HOME}/a/b/c.txt to "${HOME}/d/e/f.txt" or to ${HOME}?`, expected: 'Copy ~/…/b/c.txt to "~/…/e/f.txt" or to ~?' },
    { name: "a tilde path inside a question", tool: "AskUserQuestion", target: "Overwrite ~/a/b/c.txt now?", expected: "Overwrite ~/…/b/c.txt now?" },
    { name: "two home paths joined by a colon", tool: "AskUserQuestion", target: `Search ${HOME}/a/b/bin:${HOME}/x first?`, expected: "Search ~/…/b/bin:~/x first?" },
    { name: "another account whose name starts alike, whole", tool: "Read", target: `${HOME}ops/a/b/c.txt`, expected: `${HOME}ops/a/b/c.txt` },
    { name: "a folder option that shares a password option's letter", tool: "AskUserQuestion", target: "mkdir -p build/out && ssh -p 2222 build.example.com", expected: "mkdir -p build/out && ssh -p 2222 build.example.com" },
    { name: "a database command with a port and a password asked for at the terminal", tool: "AskUserQuestion", target: "mysql -h db.example.com -P3306 -p shop", expected: "mysql -h db.example.com -P3306 -p shop" },
    { name: "an option that shares the user option's letter", tool: "AskUserQuestion", target: "git push -u origin HEAD:main", expected: "git push -u origin HEAD:main" },
    { name: "a time format after the option for universal time", tool: "AskUserQuestion", target: "date -u +%H:%M:%S", expected: "date -u +%H:%M:%S" },
    { name: "a login that reads its password from a pipe", tool: "AskUserQuestion", target: "docker login --username dev --password-stdin", expected: "docker login --username dev --password-stdin" },
    { name: "a repository address with the fixed ssh account", tool: "AskUserQuestion", target: "git clone ssh://git@code.example.com/shop.git", expected: "git clone ssh://git@code.example.com/shop.git" },
    { name: "an address with a port and an at sign in its path", tool: "WebFetch", target: "http://localhost:5173/@shop/cart@1.2.js", expected: "http://localhost:5173/@shop/cart@1.2.js" },
    { name: "a line end and a tab in a file's path, each as a mark", tool: "Read", target: "/srv/app/cart\n.ts\tx\u2028y", expected: "/srv/app/cart\uFFFD.ts\uFFFDx\uFFFDy" },
    { name: "a line end in an address, as a mark", tool: "WebFetch", target: "https://example.com/a\nb", expected: "https://example.com/a\uFFFDb" },
    { name: "a character that reorders the line, as a mark", tool: "AskUserQuestion", target: "echo \u202Eabc\u0000", expected: "echo \uFFFDabc\uFFFD" },
  ];
  for (const row of shown) {
    test(`shows ${row.name}`, async () => {
      const { store } = createStore();
      await store.open(buildInput({ tool: row.tool, target: row.target }), DEPS);
      const call = getOnlyCall(store);
      assert.deepEqual([call.target, call.isWithheld], [row.expected, false]);
    });
  }

  test("a tool name and an agent type show on one line, a control or reordering character in them as a mark", async () => {
    const { store } = createStore();
    await store.open(buildInput({ agent: { id: SUBAGENT.id, type: "general\npurpose\u202E" }, tool: "Skill\tx\u0007" }), DEPS);
    const [report] = store.findAll();
    assert.deepEqual([report?.agent?.type, report?.calls[0]?.tool], ["general\uFFFDpurpose\uFFFD", "Skill\uFFFDx\uFFFD"]);
  });

  test("a long target is cut to its shown length after the whole of it was scanned", async () => {
    const { store } = createStore();
    await store.open(buildInput({ tool: "AskUserQuestion", target: "😀".repeat(TARGET_LIMIT.SHOWN_LENGTH + 1) }), DEPS);
    assert.equal(getOnlyCall(store).target, `${"😀".repeat(TARGET_LIMIT.SHOWN_LENGTH - 1)}…`);
  });

  // a report whose hook sent more than the program's name shows nothing of it
  const notProgramName = [
    { name: "arguments", target: "git push origin main" },
    { name: "a leading setting", target: "NODE_ENV=production" },
    { name: "a wrapper before the program", target: "sudo systemctl" },
    { name: "a quoted path", target: '"/opt/My Tools/build"' },
    { name: "a path", target: `${HOME}/bin/deploy` },
    { name: "a compound command", target: "make;ls" },
    { name: "a second line", target: "make\nls" },
    { name: "a line end", target: "make\n" },
    { name: "an option alone", target: "--force" },
    { name: "a look-alike letter", target: "g\u0456t" },
    { name: "an invisible character", target: "gi\u200bt" },
    { name: "no character", target: "" },
    { name: "more characters than a program name has", target: "g".repeat(65) },
  ];
  for (const row of notProgramName) {
    test(`a shell call reported with ${row.name} is withheld whole`, async () => {
      const { store } = createStore();
      await store.open(buildInput({ target: row.target }), DEPS);
      const call = getOnlyCall(store);
      assert.deepEqual([call.tool, call.target, call.isWithheld], ["Bash", null, true]);
    });
  }

  const nameOnly = [
    { name: "a tool outside the target table", tool: "mcp__tracker__createIssue" },
    { name: "plan approval", tool: "ExitPlanMode" },
    { name: "a tool named like an object member", tool: "constructor" },
  ];
  for (const row of nameOnly) {
    test(`${row.name} shows its name alone, whatever target it reports`, async () => {
      const { store } = createStore();
      await store.open(buildInput({ tool: row.tool, target: "the plan's own words" }), DEPS);
      const call = getOnlyCall(store);
      assert.deepEqual([call.tool, call.target, call.isWithheld], [row.tool, null, false]);
      assert.ok(!inspect(store, { depth: null, showHidden: true }).includes("own words"));
    });
  }

  // "가" is three bytes of UTF-8 → the limit counts bytes, not characters
  const longest = `${"가".repeat(Math.floor(TARGET_LIMIT.SCANNED_BYTES / 3))}${"x".repeat(TARGET_LIMIT.SCANNED_BYTES % 3)}`;
  const withheld = [
    { name: "a question reported without its text", target: undefined, isWithheld: true },
    { name: "a harmless question one byte too long to scan", target: `${longest}x`, isWithheld: true },
    { name: "a harmless question at the longest that is scanned", target: longest, isWithheld: false },
  ];
  for (const row of withheld) {
    test(`${row.name} is ${row.isWithheld ? "withheld" : "shown"}`, async () => {
      const { store } = createStore();
      await store.open(buildInput({ tool: "AskUserQuestion", target: row.target }), DEPS);
      const call = getOnlyCall(store);
      assert.deepEqual([call.target === null, call.isWithheld], [row.isWithheld, row.isWithheld]);
    });
  }
});

describe("a credential in a call's target", () => {
  const padding = "x".repeat(TARGET_LIMIT.SHOWN_LENGTH);
  // no tool named → a question, whose text is shown: only the credential check can withhold it
  const rows: Array<{ name: string; tool?: string; target: string; deps?: Partial<typeof DEPS> }> = [
    { name: "as a shell call's program name", tool: "Bash", target: CREDENTIAL },
    { name: "in a whole command sent for a program name", tool: "Bash", target: `curl -u admin:${PW} https://example.com` },
    { name: "in a command", target: `curl -H "Authorization: Bearer ${CREDENTIAL}" https://example.com` },
    { name: "past the shown length", target: `echo ${padding} ${CREDENTIAL}` },
    { name: "split by an invisible character", target: `echo ${TOKEN.lead}\u200b${TOKEN.tail}` },
    { name: "split by a backslash at a line's end", target: `echo ${TOKEN.lead}\\\n${TOKEN.tail}` },
    { name: "split by a backslash at a line's end with a carriage return", target: `echo ${TOKEN.lead}\\\r\n${TOKEN.tail}` },
    { name: "in an address", tool: "WebFetch", target: `https://example.com/?key=${CREDENTIAL}` },
    { name: "in a question's own words", target: `Is ${CREDENTIAL} the right one?` },
    { name: "in a file path", tool: "Write", target: `/srv/${CREDENTIAL}/server.ts` },
    { name: "with no scanner to run", target: `echo ${CREDENTIAL}`, deps: { scannerPath: "/opt/atrium-test/no-such-scanner.sh" } },
    { name: "in an authorization header, bearer", target: `curl -H "Authorization: Bearer ${PW}" https://example.com` },
    { name: "in an authorization header, basic", target: `curl -H 'authorization: Basic ${PW}' https://example.com` },
    { name: "in an authorization header set by code", target: `python3 -c "get(url, headers={\\"Authorization\\": \\"${PW}\\"})"` },
    { name: "after a bearer option", target: `curl --oauth2-bearer ${PW} https://example.com` },
    { name: "in a cookie header", target: `curl -H "Cookie: sid=${PW}" https://example.com` },
    { name: "as an address's password", tool: "WebFetch", target: `https://user:${PW}@host.example.com/` },
    { name: "as an address's password that holds a slash", target: `git clone https://user:a/${PW}@host.example.com/shop.git` },
    { name: "as an address's user", target: `git clone https://${PW}@host.example.com/shop.git` },
    { name: "before a host without a scheme", target: `curl admin:${PW}@host.example.com` },
    { name: "after a user option", target: `curl -u admin:${PW} https://example.com` },
    { name: "joined to a user option among others", target: `curl -sSuadmin:${PW} https://example.com` },
    { name: "after a user option, quoted", target: `curl --user "shop admin:${PW}" https://example.com` },
    { name: "after a user option on the next line", target: `curl -u \\\n  admin:${PW} https://example.com` },
    { name: "after a password option", target: `tool login --password ${PW}` },
    { name: "after a token option", target: `tool deploy --auth-token '${PW}'` },
    { name: "after a key option", target: `tool deploy --api-key ${PW}` },
    { name: "joined to a database command's password option", target: `mysqldump -uroot -p${PW} shop` },
    { name: "after the password option of sshpass", target: `sshpass -p ${PW} ssh dev@host.example.com` },
    { name: "after a login's short password option", target: `docker login -u dev -p ${PW} registry.example.com` },
    { name: "after an archive's password option", target: `unzip -P ${PW} backup.zip` },
    { name: "after a key-value store's password option", target: `redis-cli -h host.example.com -a ${PW} ping` },
    { name: "after a directory query's password option", target: `ldapsearch -D cn=admin -w ${PW}` },
    { name: "in a database password variable", target: `MYSQL_PWD=${PW} mysql shop` },
    { name: "in a statement that sets a password", target: `psql -c "ALTER USER shop PASSWORD '${PW}'"` },
    { name: "in an address's signature", tool: "WebFetch", target: `https://files.example.com/a.zip?X-Amz-Date=20261222&X-Amz-Signature=${PW}` },
    { name: "after a registry setting's name", target: `npm config set //registry.example.com/:_authToken ${PW}` },
    { name: "of a tool that shows no target", tool: "mcp__tracker__createIssue", target: CREDENTIAL },
  ];
  for (const row of rows) {
    test(`${row.name}: neither the store, before and after the scan, nor a log line holds it`, async (t) => {
      const logged = (["debug", "info", "warn", "error"] as const).map((level) => t.mock.method(logger, level, () => undefined));
      const { store } = createStore();
      const opening = store.open(buildInput({ tool: row.tool ?? "AskUserQuestion", target: row.target }), { ...DEPS, ...row.deps });
      const held = [inspect(store, { depth: null, showHidden: true })];
      await opening;
      held.push(inspect(store, { depth: null, showHidden: true }), inspect(logged.flatMap((mock) => mock.mock.calls.map((call) => call.arguments)), { depth: null }));
      assert.equal(store.findAll().length, 1, "the prompt itself is still reported");
      assert.equal(getOnlyCall(store).target, null);
      for (const text of held) assert.ok(!text.includes(TOKEN.tail) && !text.includes(PW), "the credential was kept");
    });
  }
});

describe("the permission hook's report, as its own jq program builds it", () => {
  const hookSource = readFileSync(new URL("../../hooks/queue-permission-prompt.sh", import.meta.url), "utf8");
  // a shell word in single quotes holds no single quote
  const program = /^readonly EVENT_JQ='([^']+)'$/m.exec(hookSource)?.[1] ?? assert.fail("the hook holds no EVENT_JQ");
  const getBody = (event: Record<string, unknown>): unknown => {
    const input = JSON.stringify({ session_id: SESSION.first, prompt_id: TURN.first, ...event });
    return JSON.parse(execFileSync("/usr/bin/jq", ["-sre", program], { input, encoding: "utf8" }).split("\n")[1] ?? "");
  };
  const getOpened = (tool: string, input: Record<string, unknown>) =>
    promptOpenedBodySchema.parse(getBody({ hook_event_name: "PermissionRequest", tool_name: tool, tool_input: input }));

  test("names a field for the tools this server shows one of, and for no other", () => {
    const input = { command: "ls", url: "https://example.com/a", file_path: "/a", notebook_path: "/a", questions: [{ question: "a" }] };
    const tools = ["Bash", "AskUserQuestion", "WebFetch", "Read", "Write", "Edit", "NotebookEdit", "ExitPlanMode", "Skill", "Glob", "WebSearch"];
    assert.deepEqual(tools.filter((tool) => "target" in getOpened(tool, input)), tools.filter(hasShownTarget));
  });

  test("names a shell call's program where this server shows one, and leaves it out where it shows none", async () => {
    const commands = ["git status", "\tmake\t-j4", "g++ a.cc", "./run", "a=b c", "ls; id", "ls | wc", "cat <(id)", "echo `id`", "-x", "x>y", "ls\r", "1".repeat(64), "1".repeat(65), ""];
    const shown = await Promise.all(commands.map((command) => getShownProgram("Bash", { command }, DEPS)));
    assert.deepEqual(commands.map((command) => getOpened("Bash", { command }).target ?? null), shown);
    assert.ok(shown.includes("git") && shown.includes(null), "the commands show both sides of the rule");
  });

  test("is taken by the end route for the main session and for an agent alike", () => {
    for (const agentId of [null, SUBAGENT.id, TEAMMATE.id]) {
      const event = { hook_event_name: "PostToolBatch", ...(agentId === null ? {} : { agent_id: agentId, agent_type: "" }) };
      assert.deepEqual(promptEndedBodySchema.parse(getBody(event)), { sessionId: SESSION.first, agentId });
    }
  });
});
