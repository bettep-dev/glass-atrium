// Agent models card on the Models screen (screens/model-config.jsx): the selection, the model and effort apply body,
// each per-file result and refusal, and the words every row and bar state reads. Real ui.jsx atoms render the markup.
//
// Runner: npx tsx --test test/model-config.agents.client.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { EFFORT_LEVELS, RELEASE_EFFORT_VALUE } from "../src/server/model-config-consts.js";
import { collectText, findNodes, getHtml, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI = (await loadScreenModule(resolve(HERE, "../public/src/ui.jsx"))).UI as Record<string, unknown>;
const screen = await loadScreenModule(resolve(HERE, "../public/src/screens/model-config.jsx"), { window: { UI } });

type Fn = (...args: unknown[]) => unknown;
const fn = (name: string): Fn => {
  assert.strictEqual(typeof screen[name], "function", `${name} reachable`);
  return screen[name] as Fn;
};
const h = (screen.React as { createElement: Fn }).createElement;
const render = (component: string, props: Record<string, unknown>): RenderedNode => renderScreen(h(fn(component), props)) as RenderedNode;
const sameRealm = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const KNOWN = [OPUS, SONNET];

const AGENTS = [
  { name: "glass-atrium-dev-android", file: "glass-atrium-dev-android.md", role: "Android apps in Kotlin and Compose", pin: OPUS, effort: { level: "xhigh", release_level: "high", source: "own" }, registered: true },
  { name: "glass-atrium-dev-shell", file: "glass-atrium-dev-shell.md", role: "Shell scripts and bats suites", pin: "claude-opus-4-1", effort: { level: "low", release_level: null, source: "own" }, registered: true },
  { name: "glass-atrium-intel-researcher", file: "glass-atrium-intel-researcher.md", role: "Web and codebase research with cited sources", pin: null, effort: { level: "high", release_level: "high", source: "release" }, registered: true },
  { name: "glass-atrium-sec-guard", file: "glass-atrium-sec-guard.md", role: null, pin: SONNET, effort: { level: "unknown", release_level: "low", source: "own" }, registered: true },
  { name: "my-new-agent", file: "my-new-agent.md", role: "Drafts release notes", pin: null, effort: { level: null, release_level: null, source: "unset" }, registered: false },
];
const UNREADABLE = [{ file: "glass-atrium-broken.md", reason: "No frontmatter block" }];

describe("Apply sends only what was chosen, each ticked agent with the value the page last showed for exactly that", () => {
  const [android, , researcher, guard, own] = AGENTS;
  const rows = [
    {
      name: "a model alone, over pinned and unpinned agents",
      choice: { model: SONNET, effort: "" },
      ticked: [researcher, android],
      body: { model: SONNET, agents: [{ name: android.name, expected_pin: OPUS }, { name: researcher.name, expected_pin: null }] },
    },
    { name: "the no-pin choice alone", choice: { model: "inherit", effort: "" }, ticked: [guard], body: { model: "inherit", agents: [{ name: guard.name, expected_pin: SONNET }] } },
    {
      name: "a level alone, over an own, an unknown and an unset level",
      choice: { model: "", effort: "max" },
      ticked: [android, guard, own],
      body: { effort: "max", agents: [{ name: android.name, expected_effort: "xhigh" }, { name: guard.name, expected_effort: "unknown" }, { name: own.name, expected_effort: null }] },
    },
    {
      name: "a model and a level together",
      choice: { model: SONNET, effort: "low" },
      ticked: [researcher],
      body: { model: SONNET, effort: "low", agents: [{ name: researcher.name, expected_pin: null, expected_effort: "high" }] },
    },
  ];
  for (const row of rows) {
    test(row.name, () => assert.deepStrictEqual(sameRealm(fn("getAgentApplyBodyMC")(row.choice, AGENTS, new Set(row.ticked.map((agent) => agent.name)))), row.body));
  }
});

describe("a 200 answer becomes a toast when every ticked file took what was chosen, else one warn alarm with the failed rows kept ticked", () => {
  const ok = (name: string, status = "applied") => ({ name, status });
  const same = (...names: string[]) => names.map((name) => ok(name, "unchanged"));
  const rows = [
    { name: "all applied", model: SONNET, results: [ok("a"), ok("b"), ok("c", "unchanged")], toast: "Sonnet 5.5 set on 3 agents" },
    { name: "one agent applied", model: SONNET, results: [ok("a")], toast: "Sonnet 5.5 set on 1 agent" },
    { name: "the pin removed", model: "inherit", results: [ok("a"), ok("b", "unchanged")], toast: "Pin removed from 2 agents" },
    { name: "nothing to write", model: SONNET, results: same("a", "b", "c"), toast: "3 agents were already on Sonnet 5.5" },
    { name: "a level applied", effort: "high", results: [ok("a"), ok("b")], toast: "Effort high set on 2 agents" },
    { name: "a level every file already held", effort: "high", results: same("a"), toast: "1 agent was already at effort high" },
    { name: "back to the release", effort: "release", results: [ok("a"), ok("b")], toast: "Effort follows the release on 2 agents" },
    { name: "already the release's", effort: "release", results: same("a", "b"), toast: "2 agents already followed the release's effort" },
    { name: "a model and a level", model: SONNET, effort: "low", results: [ok("a")], toast: "Sonnet 5.5 set on 1 agent · effort low" },
    { name: "the pin removed and back to the release", model: "inherit", effort: "release", results: [ok("a")], toast: "Pin removed from 1 agent · effort follows the release" },
  ];
  for (const { name, results, toast, model = "", effort = "" } of rows) {
    test(name, () => {
      const outcome = sameRealm(fn("getAgentApplyOutcomeMC")(results, { model, effort })) as Record<string, unknown>;
      assert.deepStrictEqual(outcome, { toast, alarm: null, retry: [], reasons: {} });
    });
  }

  // one line: the count agrees in number, a row's own reason line names the cause, a gone file has no row so the line names it
  const failures = [
    {
      name: "one refused of three → one line, singular",
      results: [ok("glass-atrium-dev-android"), { name: "glass-atrium-dev-react", status: "refused", reason: "File is outside the agents folder", code: "outside_folder" }, ok("glass-atrium-intel-researcher", "unchanged")],
      title: "1 of 3 agents not changed — reason on its row",
      retry: ["glass-atrium-dev-react"],
    },
    {
      name: "two to retry and one gone of five → one line, plural, the gone file named",
      results: [
        ok("glass-atrium-dev-android"),
        { name: "glass-atrium-dev-shell", status: "changed_since_load" },
        { name: "glass-atrium-sec-guard", status: "refused", reason: "File is outside the agents folder", code: "outside_folder" },
        ok("glass-atrium-intel-researcher", "unchanged"),
        { name: "glass-atrium-old-agent", status: "gone" },
      ],
      title: "3 of 5 agents not changed — reasons on their rows · old-agent — its file is no longer in the folder",
      retry: ["glass-atrium-dev-shell", "glass-atrium-sec-guard"],
    },
  ];
  for (const row of failures) {
    test(`a partial failure is one warn line and keeps only the files that can be retried: ${row.name}`, () => {
      const outcome = sameRealm(fn("getAgentApplyOutcomeMC")(row.results, { model: SONNET, effort: "" })) as { toast: unknown; alarm: unknown; retry: unknown; reasons: Record<string, string> };
      assert.strictEqual(outcome.toast, null);
      assert.deepStrictEqual(outcome.alarm, { tone: "warn", title: row.title });
      assert.deepStrictEqual(outcome.retry, row.retry);
      const words = row.results.filter((result) => row.retry.includes(result.name)).map((result) => [result.name, fn("getAgentReasonMC")(result)]);
      assert.deepStrictEqual(outcome.reasons, Object.fromEntries(words));
    });
  }
});

describe("each per-file failure reads as the spec's words on its row", () => {
  const rows = [
    { name: "a file that could not be written", result: { status: "refused", reason: "x", code: "write_failed" }, words: "Not changed — the file could not be written" },
    { name: "a write that would touch another line", result: { status: "refused", reason: "x", code: "read_back" }, words: "Not changed — only the lines you chose may change, and more would have" },
    {
      name: "a way back to a release whose copy cannot be verified",
      result: { status: "refused", reason: "x", code: "release_unverified" },
      words: "Not changed — the level it ships with could not be verified. Run glass-atrium update, then apply again",
    },
    { name: "a value moved since the page loaded", result: { status: "changed_since_load" }, words: "Not changed — the file changed after this page loaded" },
    { name: "a refusal the screen has no words for keeps the server's reason", result: { status: "refused", reason: "More than one model line" }, words: "Not changed — more than one model line" },
    { name: "the screen's own words follow the code, whatever the reason text", result: { status: "refused", reason: "Reworded by the server", code: "outside_folder" }, words: "Not changed — the file is outside the agents folder" },
    { name: "a reason text with no code is never matched to the screen's words", result: { status: "refused", reason: "File is outside the agents folder" }, words: "Not changed — file is outside the agents folder" },
    { name: "a code the screen does not know keeps the server's reason", result: { status: "refused", reason: "Some new refusal", code: "toString" }, words: "Not changed — some new refusal" },
  ];
  for (const row of rows) {
    test(row.name, () => assert.strictEqual(fn("getAgentReasonMC")({ name: "x", ...row.result }), row.words));
  }
});

describe("an answer that wrote nothing is one crit alarm whose detail names the next step", () => {
  const rows = [
    { name: "400 → the server's validation message", answer: { status: 400, data: { error: "invalid_body", field: "model", reason: "must be a known model id" } }, detail: "must be a known model id" },
    { name: "409 → another apply", answer: { status: 409, data: { error: "apply_in_progress", reason: "x" } }, detail: "Another process is writing agent files. Apply again when it finishes." },
    { name: "409 → the daemon's own apply", answer: { status: 409, data: { error: "daemon_apply_in_progress", reason: "x" } }, detail: "Another process is writing agent files. Apply again when it finishes." },
    { name: "no answer → the monitor did not answer", answer: { status: null, data: null }, detail: "The monitor did not answer. Apply again." },
    {
      name: "an unreadable model list → effort alone still goes through",
      answer: { status: 503, data: { error: "model_roster_unavailable", reason: "x" } },
      detail: "The model list could not be read, so no model can be set. An effort can still be applied on its own.",
    },
    { name: "an unreadable agents folder", answer: { status: 503, data: { error: "agent_list_unavailable", reason: "x" } }, detail: "The agents folder could not be read. Refresh, then apply again." },
    { name: "too many applies", answer: { status: 429, data: { error: "too_many_requests" } }, detail: "Too many applies in a short time. Wait a minute, then apply again." },
    { name: "a page whose session could not be renewed", answer: { status: 403, data: { error: "owner_session" } }, detail: "This page's session with the monitor has ended. Reload the page, then apply again." },
    {
      name: "a device removed while its page was open",
      answer: { status: 401, data: { error: "not_registered" } },
      detail: "This device is no longer registered. Register it again from Remote access on the Mac.",
    },
    { name: "a page the monitor does not trust", answer: { status: 403, data: { error: "not_page_origin" } }, detail: "The monitor takes this change only from its own page. Reload the page, then apply again." },
    { name: "a refusal the screen has no words for keeps the server's reason", answer: { status: 503, data: { error: "toString", reason: "some new refusal" } }, detail: "some new refusal" },
    { name: "an answer with neither code nor reason", answer: { status: 500, data: null }, detail: "The monitor answered HTTP 500. Apply again." },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.deepStrictEqual(sameRealm(fn("getAgentApplyFailureMC")(row.answer)), { tone: "crit", title: "No agent was changed", detail: row.detail });
    });
  }
});

test("a fresh read keeps the ticks of every agent still listed and drops the rest", () => {
  const ticks = fn("getTicksAfterReadMC")(new Set(["glass-atrium-dev-android", "glass-atrium-gone"]), AGENTS) as Set<string>;
  assert.deepStrictEqual([...ticks], ["glass-atrium-dev-android"]);
});

test("agents and unreadable files share one list ordered by file name", () => {
  const list = sameRealm(fn("getAgentListMC")(AGENTS, UNREADABLE)) as Array<{ file: string }>;
  assert.deepStrictEqual(list.map((item) => item.file), [...AGENTS.map((a) => a.file), ...UNREADABLE.map((u) => u.file)].sort());
});

function rowHtml(item: unknown, extra: Record<string, unknown> = {}): string {
  const view = { isStacked: false, columnCount: 5 };
  return getHtml(render("AgentRowMC", { view, item, isTicked: false, knownModels: KNOWN, focusProps: {}, onToggle: () => {}, ...extra }));
}
const agentItem = (name: string) => ({ file: `${name}.md`, agent: AGENTS.find((a) => a.name === name) });
const textOf = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("each row's cells read as the spec words", () => {
  test("a roster pin shows its display name, the id in its title", () => {
    const html = rowHtml(agentItem("glass-atrium-dev-android"));
    assert.match(textOf(html), /Opus 5\.5/);
    assert.match(html, new RegExp(`title="${OPUS}"`));
  });
  test("a pin outside the roster shows the id and the fallback-rate note", () => {
    const text = textOf(rowHtml(agentItem("glass-atrium-dev-shell")));
    assert.match(text, /claude-opus-4-1/);
    assert.match(text, /No price listed — billed at the conservative fallback rate/);
  });
  test("no model line reads as no pin, never as a model", () => {
    assert.match(textOf(rowHtml(agentItem("glass-atrium-intel-researcher"))), /No pin — session model/);
  });
  test("a file the registry lacks says so under its name, and its role shows whole", () => {
    const html = rowHtml(agentItem("my-new-agent"));
    assert.match(textOf(html), /Not registered/);
    assert.match(html, /title="No entry in agent-registry\.json — the lifecycle CLI does not track this file"/);
    assert.match(textOf(html), /Drafts release notes/);
  });
  test("a missing role reads None, never a dash", () => {
    assert.match(textOf(rowHtml(agentItem("glass-atrium-sec-guard"))), /None/);
  });
  test("an unreadable file shows its name, the reason and Not loaded for its model and its effort, with no checkbox", () => {
    const html = rowHtml({ file: UNREADABLE[0].file, unreadable: UNREADABLE[0] });
    assert.match(textOf(html), /glass-atrium-broken\.md No frontmatter block Not loaded Not loaded$/);
    assert.doesNotMatch(html, /type="checkbox"/);
  });
  test("a ticked row takes the sunken fill and a checked box; while applying the box is disabled", () => {
    const html = rowHtml(agentItem("glass-atrium-dev-android"), { isTicked: true, isApplying: true });
    assert.match(html, /<tr[^>]*style="background: rgb\(var\(--sunken\)\)"/);
    assert.match(html, /<input[^>]*type="checkbox"[^>]*checked="true"[^>]*disabled="true"|<input[^>]*disabled="true"[^>]*checked="true"/);
  });
  test("a failure reason is a detail line under its row, after the tick and agent columns", () => {
    const html = rowHtml(agentItem("glass-atrium-dev-shell"), { reason: "Not changed — the file changed after this page loaded" });
    assert.match(html, /<tr class="[^"]*\bis-grouped\b[^"]*"/);
    assert.match(html, /<td colSpan="3"[^>]*>.*Not changed — the file changed after this page loaded/);
  });
});

describe("the Effort cell reads the level in use and whose it is", () => {
  const rows = [
    { name: "an own level beside the release's", effort: { level: "xhigh", release_level: "high", source: "own" }, words: "xhigh — own, release: high" },
    { name: "an own level of an agent the release ships none for", effort: { level: "low", release_level: null, source: "own" }, words: "low — own" },
    { name: "the release's level", effort: { level: "high", release_level: "high", source: "release" }, words: "high — from the release" },
    { name: "no effort line", effort: { level: null, release_level: null, source: "unset" }, words: "No setting — by model" },
    { name: "no effort line where the release ships one", effort: { level: null, release_level: "high", source: "unset" }, words: "No setting — by model, release: high" },
    { name: "a level whose release copy cannot be verified", effort: { level: "max", release_level: null, source: "unverified" }, words: "max — release not verified" },
    { name: "no effort line and no release copy to verify it by", effort: { level: null, release_level: null, source: "unverified" }, words: "No setting — by model, release not verified" },
    { name: "a value outside the five levels is marked and says what repairs it", effort: { level: "unknown", release_level: "low", source: "own" }, words: "Unknown level — own, release: low⚠ Not one of the five levels — choose a level to replace it" },
  ];
  // a reading spans several inline tags → its text as drawn, no space added at a tag
  const drawnText = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  for (const row of rows) {
    test(row.name, () => assert.strictEqual(drawnText(getHtml(render("AgentEffortCellMC", { effort: row.effort }))), row.words));
  }

  test("an agent whose level is unknown keeps its box and its model", () => {
    const html = rowHtml(agentItem("glass-atrium-sec-guard"));
    assert.match(html, /<input[^>]*type="checkbox"/);
    assert.match(textOf(html), /Sonnet 5\.5 Unknown level/);
  });

  test("stacked, a screen reader hears the effort named after the role, once", () => {
    const html = rowHtml(agentItem("glass-atrium-dev-android"), { view: { isStacked: true, columnCount: 5 } });
    const heard = drawnText(html.replace(/<span[^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g, ""));
    assert.match(heard, /Android apps in Kotlin and Compose ?Effort: xhigh — own, release: high$/);
  });
});

function barText(props: Record<string, unknown>): { html: string; text: string } {
  const html = getHtml(render("AgentBarMC", { count: 0, choice: { model: "", effort: "" }, knownModels: KNOWN, isChoiceMissing: false, isApplying: false, onChoose: () => {}, onApply: () => {}, onClear: () => {}, ...props }));
  return { html, text: textOf(html) };
}

describe("the selection bar reads its state in words", () => {
  test("nothing ticked → the invitation only, no controls", () => {
    const { html, text } = barText({});
    assert.strictEqual(text, "Select agents to set their model or effort");
    assert.doesNotMatch(html, /<select|<button/);
  });
  test("ticked → the count, both choices starting at leave as is, Apply naming the count and the Clear selection glyph button", () => {
    const { html, text } = barText({ count: 3 });
    assert.match(text, /^3 selected .*Apply to 3 agents$/);
    const [clear] = [...html.matchAll(/<button[^>]*aria-label="Clear selection"[^>]*>/g)].map((m) => m[0]);
    assert.match(clear ?? "", /class="btn ghost icon"/);
    assert.match(clear ?? "", /title="Clear selection"/);
    const selects = [...html.matchAll(/<select[^>]*>.*?<\/select>/gs)].map(([select]) => [...select.matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]));
    assert.deepStrictEqual(selects, [
      [["", "Model as is"], [OPUS, "Opus 5.5"], [SONNET, "Sonnet 5.5"], ["inherit", "No pin — session model"]],
      [["", "Effort as is"], ...EFFORT_LEVELS.map((level) => [level, level]), [RELEASE_EFFORT_VALUE, "Release level"]],
    ]);
  });
  test("one ticked → the singular", () => assert.match(barText({ count: 1 }).text, /Apply to 1 agent$/));
  test("Apply with neither chosen → the alert and the crit edge on both choices", () => {
    const { html } = barText({ count: 3, isChoiceMissing: true });
    assert.match(html, /role="alert"[^>]*>(?:<[^>]+>)*✕/);
    assert.match(textOf(html), /Choose a model or an effort/);
    assert.strictEqual((html.match(/<select[^>]*class="field field-select is-error"/g) ?? []).length, 2);
  });
  test("applying → Applying… and every bar control disabled", () => {
    const { html, text } = barText({ count: 3, choice: { model: SONNET, effort: "" }, isApplying: true });
    assert.match(text, /Applying…/);
    assert.strictEqual((html.match(/disabled="true"/g) ?? []).length, 4);
  });
});

describe("the card states", () => {
  const section = (props: Record<string, unknown>) =>
    render("AgentModelsSectionMC", { state: "ready", agents: AGENTS, unreadable: [], knownModels: KNOWN, onAgentsRead: () => {}, showToast: () => {}, ...props });
  test("no agent files → the first-use words, no bar, no foot", () => {
    const tree = section({ agents: [], unreadable: [] });
    const text = collectText(tree);
    assert.match(text, /No agent files in\s*~\/\.glass-atrium\/agents/);
    assert.doesNotMatch(text, /An agent appears here/, "the how-to sits behind the ⓘ, not on the face");
    assert.deepEqual(findNodes(tree, (n) => n.type === "button" && n.props["aria-label"] === "More information").map((n) => n.props.title),
      ["An agent appears here once its file is in that folder — then press Refresh."]);
    assert.doesNotMatch(text, /Select agents to set/);
    assert.doesNotMatch(text, /Fable and Opus/);
  });
  test("a failed read says the agent list could not be read", () => {
    assert.match(collectText(section({ state: "unavailable", agents: undefined })), /Not available — the agent list could not be read\./);
  });
  test("a listed card carries the timing sub and the head mark for unreadable files, and no foot line", () => {
    const tree = section({ unreadable: UNREADABLE });
    const text = collectText(tree);
    assert.match(text, /Agent models/);
    assert.match(text, /Applies after a session restart/);
    assert.match(text, /1 file not readable/);
    assert.doesNotMatch(text, /deepest, costliest/, "how the model families differ is not a line on the card");
    assert.strictEqual(findNodes(tree, (n) => String(n.props.className ?? "").split(/\s+/).includes("card-foot")).length, 0);
  });
  // a sentence that only explains the model choice sits behind the card's ⓘ, beside the timing caveat and the spawn order
  test("the card's ⓘ says when a change takes effect and how the model families differ", () => {
    const text = collectText(render("AgentInfoMC", {})).replace(/\s+/g, " ");
    assert.match(text, /a session already running is sure to use it only after a restart/);
    assert.match(text, /deepest, costliest\. .*fastest, cheapest\./);
    assert.match(text, /How a spawn picks its model/);
    assert.match(text, /Where a pin lives/);
  });
  test("the card's ⓘ orders what decides a spawn's effort: the host's variable, the spawn's own, the agent's level, the subagent or skill that starts it, the subagents' variable, then its model — the session's level on the session's own model alone", () => {
    const info = render("AgentInfoMC", {});
    const section = findNodes(info, (n) => n.type === "section" && n.props["aria-label"] === "How a spawn picks its effort");
    assert.strictEqual(section.length, 1, "the effort order has a section of its own");
    const [text] = section.map((n) => collectText(n).replace(/\s+/g, " "));
    const order = [/CLAUDE_CODE_EFFORT_LEVEL/, /The spawn's own effort/, /script/, /The agent's level/, /subagent or skill that starts it/, /CLAUDE_CODE_SUBAGENT_EFFORT/, /No setting .*session's own model.*another model.*saved level.*default/].map((word) => text.search(word));
    assert.ok(order.every((at) => at >= 0), `each rank is named: ${text}`);
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), `ranks in order: ${text}`);
  });
  // design.md §5.3 → a column's definition opens from the card's ⓘ, never from a hover-only title on its head
  test("the Model column's definition is a term in the card's ⓘ, worded as it was, and no title on the card carries it", () => {
    const sentence = "Read from each agent file's model line";
    const info = render("AgentInfoMC", {});
    const terms = findNodes(info, (n) => n.type === "dt").map((n) => collectText(n).trim());
    assert.ok(terms.includes("Model"), `the ⓘ lists Model among its terms: ${terms.join(" | ")}`);
    assert.match(getHtml(info), new RegExp(`<dt[^>]*>Model</dt>\\s*<dd[^>]*>${sentence}</dd>`), "Model reads its sentence unchanged");

    const card = section({});
    const heads = findNodes(card, (n) => n.type === "th").map((n) => collectText(n).trim());
    assert.ok(heads.includes("Model"), `the table still heads the column Model: ${heads.join(" | ")}`);
    assert.strictEqual(findNodes(card, (n) => String(n.props.title ?? "").includes("model line")).length, 0, "no hover title holds the definition");
    assert.ok(!getHtml(card).includes(sentence), "the sentence sits behind the ⓘ, not on the card face");
  });
  test("the table heads Effort right after Model, and the card's ⓘ defines the column and each word a row can show", () => {
    const heads = findNodes(section({}), (n) => n.type === "th").map((n) => collectText(n).trim());
    assert.deepStrictEqual(heads, ["", "Agent", "Role", "Model", "Effort"]);
    const info = render("AgentInfoMC", {});
    const terms = findNodes(info, (n) => n.type === "dt").map((n) => collectText(n).trim());
    for (const term of ["Effort", "Own", "From the release", "Release not verified", "Unknown level"]) assert.ok(terms.includes(term), `the ⓘ defines ${term}: ${terms.join(" | ")}`);
    assert.match(getHtml(info), /<dt[^>]*>Own<\/dt>\s*<dd[^>]*>[^<]*Updates keep it\.[^<]*<\/dd>/, "an update keeps an own level");
    assert.match(getHtml(info), /<dt[^>]*>From the release<\/dt>\s*<dd[^>]*>[^<]*follows later releases[^<]*choosing that same level[^<]*<\/dd>/i, "the shipped level follows later releases, chosen or not");
  });
  test("loading holds twelve skeleton rows, each as wide as the header", () => {
    const tree = section({ state: "loading", agents: undefined });
    const skeleton = findNodes(tree, (node) => node.type === "tr" && node.props["aria-hidden"] === "true");
    assert.strictEqual(skeleton.length, 12);
    const headCount = findNodes(tree, (node) => node.type === "th").length;
    for (const row of skeleton) assert.strictEqual(findNodes(row, (node) => node.type === "td").length, headCount);
  });
});
