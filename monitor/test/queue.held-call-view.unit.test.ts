// The whole-call view of one held call: what it says beside the marked fields, when it leaves the deny alone, and that a call
// which is not whole gets no answers at all. The marks: queue.call-marks.unit.test.ts; the route: queue.held-calls.route.test.ts.
// Runner: npx tsx --test test/queue.held-call-view.unit.test.ts (no database)

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { getMarkedCall, getSegmentsText } from "../src/server/queue/call-marks.js";
import { type HeldCall, HeldCallRepository } from "../src/server/queue/held-calls.js";
import { buildOpenCallView } from "../src/server/queue/owner-views.js";
import type { TextFinding } from "../src/server/queue/prompt-target.js";

const EXAMPLES: { calls: Array<{ name: string; base64: string; sha256: string; repeated: string[] }> } = JSON.parse(readFileSync(new URL("./fixtures/held-call-views.json", import.meta.url), "utf8"));
const SESSION_ID = "8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The call as the real store holds it. */
function holdCall(bytes: Uint8Array): HeldCall {
  const store = new HeldCallRepository(() => undefined);
  const call = store.find(store.open(bytes, sha256(bytes)).id);
  assert.ok(call);
  return call;
}

function buildEvent(fields: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ session_id: SESSION_ID, cwd: "/srv/shop", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm test" }, ...fields }));
}

const getView = (call: HeldCall, finding: TextFinding = "clean") => buildOpenCallView(call, { scan: async () => finding, closeCounts: {} });

describe("a call that is whole", () => {
  for (const { name, base64, sha256: digest } of EXAMPLES.calls) {
    test(`${name}: names the call by id and digest and shows every field of its bytes`, async () => {
      const bytes = Buffer.from(base64, "base64");
      const call = holdCall(bytes);

      const view = await getView(call);

      assert.ok(view.state === "held");
      assert.deepEqual([view.id, view.digest, view.openedAt], [call.id, digest, call.openedAt.toISOString()]);
      assert.deepEqual(view.call, getMarkedCall(new Uint8Array(bytes)));
      assert.deepEqual(view.session, { id: SESSION_ID, isProven: false });
    });
  }

  test("a field given twice leaves the deny alone, says so and shows each of its values", async () => {
    const [example] = EXAMPLES.calls;
    assert.ok(example);

    const view = await getView(holdCall(Buffer.from(example.base64, "base64")));

    assert.ok(view.state === "held");
    assert.deepEqual([view.answers, view.denyOnly], [["deny"], ["repeated_name"]]);
    const shown = view.call.input.filter((entry) => entry.isRepeated).map(({ value }) => (value.kind === "text" ? getSegmentsText(value.segments) : null));
    assert.deepEqual(shown, example.repeated);
  });

  const rows: Array<{ name: string; fields?: Record<string, unknown>; finding?: TextFinding; denyOnly: string[] }> = [
    { name: "a plain shell call of the main session", denyOnly: [] },
    { name: "a text too long to scan", finding: "too_long", denyOnly: ["too_long"] },
    { name: "a secret's shape", finding: "secret_shape", denyOnly: ["secret_shape"] },
    { name: "a scan that could not run", finding: "scan_unavailable", denyOnly: ["scan_unavailable"] },
    { name: "a call inside an agent", fields: { agent_id: "a0bb1d717c379c9b5" }, denyOnly: ["agent"] },
    { name: "a notebook edit", fields: { tool_name: "NotebookEdit", tool_input: { notebook_path: "/srv/shop/a.ipynb", new_source: "1" } }, denyOnly: ["notebook_edit"] },
    { name: "several at once", fields: { agent_id: "a0bb1d717c379c9b5", tool_name: "NotebookEdit" }, finding: "secret_shape", denyOnly: ["secret_shape", "agent", "notebook_edit"] },
  ];
  for (const row of rows) {
    test(`${row.name}: ${row.denyOnly.length === 0 ? "keeps both answers the store's record leaves possible" : "leaves the deny alone and says why"}`, async () => {
      const view = await getView(holdCall(buildEvent(row.fields)), row.finding);

      assert.ok(view.state === "held");
      assert.deepEqual([view.answers, view.denyOnly], [row.denyOnly.length === 0 ? ["deny", "allow"] : ["deny"], row.denyOnly]);
    });
  }

  test("the view never adds an answer the store's record does not hold", async () => {
    const view = await getView({ ...holdCall(buildEvent()), answers: [] });

    assert.ok(view.state === "held");
    assert.deepEqual(view.answers, []);
  });

  test("the agent is named by the end of its id, a hidden character in it replaced", async () => {
    const view = await getView(holdCall(buildEvent({ agent_id: "reviewer@shop\u202e1" })));

    assert.equal(view.agentIdTail, "r@shop\uFFFD1");
  });
});

describe("a call that is not whole has no answers and no text", () => {
  const whole = buildEvent();
  const rows: Array<{ name: string; bytes: Buffer; digest?: string }> = [
    { name: "cut off", bytes: whole.subarray(0, -3) },
    { name: "undecodable", bytes: Buffer.from(whole.toString("latin1").replace("npm", "n\xff\xfe"), "latin1") },
    { name: "a field of the message given twice", bytes: Buffer.from(whole.toString().replace('"tool_name"', '"tool_name":"Read","tool_name"')) },
    { name: "bytes that are not the digested ones", bytes: whole, digest: sha256(Buffer.from("npm test")) },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const call = { ...holdCall(whole), bytes: new Uint8Array(row.bytes), digest: row.digest ?? sha256(row.bytes) };

      const view = await getView(call);

      assert.deepEqual(view, { state: "unreadable", id: call.id, session: { id: SESSION_ID, isProven: false }, agentIdTail: null, closeCounts: {} });
    });
  }
});
