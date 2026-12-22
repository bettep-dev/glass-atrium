// Search for repeated names: where in the host's event a name stands twice, at any depth and in any spelling.
// Runner: npx tsx --test test/queue.repeated-names.unit.test.ts (no database)

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { getEventReading } from "../src/server/queue/call-marks.js";
import { type NameRepeat, getNameRepeat } from "../src/server/queue/repeated-names.js";

const EXAMPLES: { calls: Array<{ name: string; base64: string; repeat: NameRepeat }> } = JSON.parse(
  readFileSync(new URL("./fixtures/held-call-digests.json", import.meta.url), "utf8"),
);
const DEPTH = 100_000;

const getRepeatOf = (event: Uint8Array | string): NameRepeat => getNameRepeat(getEventReading(Buffer.from(event)));

describe("a shared example", () => {
  for (const example of EXAMPLES.calls) {
    test(`${example.name}: ${example.repeat}`, () => {
      assert.equal(getRepeatOf(Buffer.from(example.base64, "base64")), example.repeat);
    });
  }
});

describe("a repeat inside the tool input alone", () => {
  const rows = [
    { name: "in lists of lists", text: String.raw`{"tool_input":[[1,[{"a":1,"b":[],"a":2}]]]}` },
    { name: "under a tool input whose own name is escaped", text: String.raw`{"tool\u005finput":{"a":1,"a":2}}` },
    { name: "after a value that ends in a backslash", text: String.raw`{"tool_input":{"a":"C:\\","a":"D:\\"}}` },
    { name: "between values that are one escaped quote", text: String.raw`{"tool_input":{"a":"\"","a":2,"b":"\""}}` },
    { name: "with an object between the two", text: String.raw`{"tool_input":{"a":{"b":1},"a":2}}` },
    { name: "of a name every object inherits", text: String.raw`{"tool_input":{"__proto__":1,"__proto__":2}}` },
    { name: "of an empty name", text: String.raw`{"tool_input":{"":1,"":2}}` },
    { name: "with spaces and line ends around the names", text: '{ "tool_input" :\r\n\t{ "a" : 1 ,\r\n\t"a" : 2 } }' },
    { name: "below more levels than a call stack holds", text: `{"tool_input":${"[".repeat(DEPTH)}{"a":1,"a":2}${"]".repeat(DEPTH)}}` },
  ];
  for (const row of rows) {
    test(row.name, () => assert.equal(getRepeatOf(row.text), "tool_input"));
  }
});

describe("a repeat elsewhere in the message", () => {
  const rows = [
    ...["session_id", "agent_id", "cwd", "hook_event_name", "tool_name", "tool_input"].map((field) => ({
      name: `of ${field}`,
      text: `{"${field}":{"command":"npm test"},"tool_use_id":"toolu_01","${field}":{"command":"npm test"}}`,
    })),
    { name: "of a field in an escaped spelling", text: String.raw`{"agent_id":"a7c3","agent\u005Fid":"b8d4"}` },
    { name: "inside another field", text: String.raw`{"tool_input":{"a":1},"permission_suggestions":[{"a":1,"a":2}]}` },
    { name: "inside another field's own tool_input", text: String.raw`{"note":{"tool_input":{"a":1,"a":2}}}` },
    { name: "beside an earlier one inside the tool input", text: String.raw`{"tool_input":{"a":1,"a":2},"cwd":"/srv","cwd":"/tmp"}` },
    { name: "beside a later one inside the tool input", text: String.raw`{"cwd":"/srv","cwd":"/tmp","tool_input":{"a":1,"a":2}}` },
    { name: "in a message that is a list", text: String.raw`[{"tool_input":1},{"a":1,"a":2}]` },
  ];
  for (const row of rows) {
    test(row.name, () => assert.equal(getRepeatOf(row.text), "message"));
  }
});

describe("no repeat", () => {
  const rows = [
    { name: "one name in objects beside and inside each other", text: String.raw`{"a":{"a":{"a":1}},"tool_input":[{"a":1},{"a":2}]}` },
    { name: "a name that is also a value", text: String.raw`{"tool_input":{"a":"b","b":"a","c":["b","a","a"]}}` },
    { name: "a value whose text reads like a repeat", text: String.raw`{"tool_input":{"a":"{\"a\":1,\"a\":2}"}}` },
    { name: "names a parser keeps apart: case, composed and decomposed", text: '{"tool_input":{"caf\u00E9":1,"cafe\u0301":2,"CAF\u00C9":3}}' },
  ];
  for (const row of rows) {
    test(row.name, () => assert.equal(getRepeatOf(row.text), "none"));
  }
});

describe("a search that fails says the message is ambiguous", () => {
  const event = Buffer.from('{"tool_input":{"command":"npm test"}}');
  const rows = [
    { name: "nothing", bytes: Buffer.alloc(0) },
    { name: "a cut-off message", bytes: event.subarray(0, -1) },
    { name: "bytes that are no UTF-8", bytes: Buffer.concat([event.subarray(0, -3), Buffer.from([0xff]), event.subarray(-3)]) },
    { name: "a leading byte-order mark", bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), event]) },
  ];
  for (const row of rows) {
    test(row.name, () => assert.equal(getRepeatOf(row.bytes), "message"));
  }
});
