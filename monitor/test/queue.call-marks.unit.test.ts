// What a page must show of a held call, read from its bytes alone: every field in the order sent, every value of a repeated
// one, hidden characters as marks, look-alikes and foreign punctuation flagged, right-to-left letters apart, and no reading
// at all of a message that is not whole.
// Runner: npx tsx --test test/queue.call-marks.unit.test.ts (no database)

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { build } from "esbuild";

import { type CallEntry, type CallSegment, type MarkedCall, getMarkedCall, getSegments, getSegmentsText } from "../src/server/queue/call-marks.js";
import { INVISIBLE_CHARACTER } from "../src/server/queue/envelope.js";
import type { NameRepeat } from "../src/server/queue/event-values.js";

const MODULE_PATH = fileURLToPath(new URL("../src/server/queue/call-marks.ts", import.meta.url));
const readJson = (relative: string) => JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
const VIEWS: { calls: Array<{ name: string; base64: string; sha256: string; repeated: string[]; marks: string[]; flagged: string[] }> } = readJson("./fixtures/held-call-views.json");
const DIGESTS: { calls: Array<{ name: string; base64: string; repeat: NameRepeat }> } = readJson("./fixtures/held-call-digests.json");
const LOOKALIKES: Record<string, string> = readJson("../src/server/queue/confusables.json");
const HOST_FIELDS = '"session_id":"8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13","hook_event_name":"PermissionRequest","tool_name":"Bash"';

const decode = (base64: string): Uint8Array => new Uint8Array(Buffer.from(base64, "base64"));
const buildCall = (toolInput: string): Uint8Array => new Uint8Array(Buffer.from(`{${HOST_FIELDS},"tool_input":${toolInput}}`));
const toMark = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
const ALL_CODE_POINTS = Array.from({ length: 0x110000 }, (_, codePoint) => codePoint);

function getCallOrFail(bytes: Uint8Array): MarkedCall {
  const call = getMarkedCall(bytes);
  assert.ok(call, "the call was not read");
  return call;
}

/** The string the segments stand for, put together without the module's own help. */
function reconstruct(segments: readonly CallSegment[]): string {
  return segments
    .map((segment) => {
      if ("text" in segment) return segment.text;
      if ("flagged" in segment) return segment.flagged;
      if ("rightToLeft" in segment) return segment.rightToLeft;
      return String.fromCodePoint(Number.parseInt(segment.mark.slice(2), 16)).repeat(segment.count);
    })
    .join("");
}

/** One line per entry: depth, name or "-", and what the value is. */
function getOutline(entries: readonly CallEntry[]): string[] {
  return entries.map(({ depth, name, value }) => {
    const shown = value.kind === "text" ? JSON.stringify(reconstruct(value.segments)) : value.kind === "literal" ? value.source : value.kind;
    return `${depth} ${name === null ? "-" : reconstruct(name)} ${shown}`;
  });
}

/** The same lines from a parser's own reading; for a message without a repeated name, whose numbers a parser writes back alike. */
function getParsedOutline(value: object, depth = 0): string[] {
  return Object.entries(value).flatMap(([key, item]: [string, unknown]) => {
    const name = Array.isArray(value) ? "-" : key;
    if (typeof item !== "object" || item === null) return [`${depth} ${name} ${JSON.stringify(item)}`];
    return [`${depth} ${name} ${Array.isArray(item) ? "list" : "object"}`, ...getParsedOutline(item, depth + 1)];
  });
}

const getSegmentsOf = ({ input, host }: MarkedCall): CallSegment[] =>
  [...host, ...input].flatMap(({ name, value }) => [...(name ?? []), ...(value.kind === "text" ? value.segments : [])]);

describe("the module stands alone", () => {
  test("bundled for a browser it holds itself, the reading of the event and the look-alike data alone, and reads a call with no global but the text decoder", async () => {
    const bundle = await build({ entryPoints: [MODULE_PATH], bundle: true, platform: "browser", format: "iife", globalName: "callMarks", write: false, metafile: true, logLevel: "silent" });
    const example = VIEWS.calls[1];
    assert.ok(example);

    const context = vm.createContext({ TextDecoder, bytes: decode(example.base64) });
    const read: string = vm.runInContext(`${bundle.outputFiles[0]?.text}\nJSON.stringify(callMarks.getMarkedCall(bytes));`, context);

    const inputs = Object.keys(bundle.metafile.inputs).map((input) => input.split("/").at(-1));
    assert.deepEqual(inputs.sort(), ["call-marks.ts", "confusables.json", "event-values.ts"]);
    assert.deepEqual(JSON.parse(read), JSON.parse(JSON.stringify(getMarkedCall(decode(example.base64)))));
  });
});

test("each shared example hashes to the digest beside it", () => {
  for (const { name, base64, sha256 } of VIEWS.calls) assert.equal(createHash("sha256").update(decode(base64)).digest("hex"), sha256, name);
});

describe("every field", () => {
  const rows = [...VIEWS.calls.map(({ name, base64, repeated }) => ({ name, base64, isPlain: repeated.length === 0 })), ...DIGESTS.calls.map(({ name, base64, repeat }) => ({ name, base64, isPlain: repeat === "none" && !name.startsWith("numbers") }))];
  for (const row of rows.filter(({ isPlain }) => isPlain)) {
    test(`${row.name}: nothing is dropped, shortened or reordered, on either side of the tool input`, () => {
      const { tool_input: toolInput, ...host }: Record<string, object> = JSON.parse(Buffer.from(row.base64, "base64").toString("utf8"));
      const call = getCallOrFail(decode(row.base64));

      assert.deepEqual(getOutline(call.host), getParsedOutline(host));
      assert.deepEqual(getOutline(call.input), getParsedOutline(toolInput ?? {}));
    });
  }

  test("what the host sent after the tool input is listed as the host's as well", () => {
    const bytes = new Uint8Array(Buffer.from(`{${HOST_FIELDS},"tool_input":{"command":"npm test"},"permission_suggestions":[{"type":"addRules"}]}`));

    const { host, input } = getCallOrFail(bytes);

    assert.deepEqual([getOutline(input), getOutline(host).slice(3)], [['0 command "npm test"'], ["0 permission_suggestions list", "1 - object", '2 type "addRules"']]);
  });

  test("a number stands as it was written, not as a parser rounds it; an empty object, an empty list and the literals keep their place", () => {
    const { input } = getCallOrFail(buildCall('{"timeout":1.20e5,"ref":12345678901234567890,"env":{},"args":[],"flags":[true,null,-0.0],"2":"b","1":"a"}'));

    assert.deepEqual(getOutline(input), ["0 timeout 1.20e5", "0 ref 12345678901234567890", "0 env object", "0 args list", "0 flags list", "1 - true", "1 - null", "1 - -0.0", '0 2 "b"', '0 1 "a"']);
  });

  test("a call at the size limit is read whole, whether one long text or as many levels as fit", () => {
    const size = 1024 * 1024;
    const [text, levels] = ["a  ".repeat(size / 3), 100_000];

    const long = getCallOrFail(buildCall(JSON.stringify({ command: text })));
    const deep = getCallOrFail(buildCall(`{"a":${"[1,".repeat(levels)}1${"]".repeat(levels)}}`));

    assert.ok(long.input[0]?.value.kind === "text" && reconstruct(long.input[0].value.segments) === text);
    assert.deepEqual([deep.input.length, deep.input.at(-1)?.depth], [2 * levels + 1, levels]);
  });
});

describe("a name given twice", () => {
  test("in the shared example shows every value, each flagged, in the order sent", () => {
    const [example] = VIEWS.calls;
    assert.ok(example && example.repeated.length === 2);

    const flagged = getCallOrFail(decode(example.base64)).input.filter((entry) => entry.isRepeated);

    assert.deepEqual(getOutline(flagged), example.repeated.map((value) => `0 command ${JSON.stringify(value)}`));
  });

  test("is flagged in the object that repeats it alone, however deep, and wherever the search of the bytes finds one", () => {
    const { input } = getCallOrFail(buildCall('{"path":"a","edits":[{"path":"b","path":{"path":"c"}},{"path":"d"}]}'));
    assert.deepEqual(getOutline(input.filter((entry) => entry.isRepeated)), ['2 path "b"', "2 path object"]);

    for (const { name, base64, repeat } of DIGESTS.calls.filter((call) => call.repeat !== "message")) {
      assert.equal(getCallOrFail(decode(base64)).input.some((entry) => entry.isRepeated), repeat === "tool_input", name);
    }
  });
});

describe("a message that is not one whole call has no reading", () => {
  const [example] = DIGESTS.calls;
  const whole = example ? Buffer.from(example.base64, "base64") : Buffer.alloc(0);
  const rows: Array<{ name: string; bytes: Buffer }> = [
    { name: "cut off", bytes: whole.subarray(0, -3) },
    { name: "with bytes that are no UTF-8", bytes: Buffer.from(whole.toString("latin1").replace("npm", "n\xff\xfe"), "latin1") },
    { name: "behind a byte-order mark", bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), whole]) },
    { name: "with a field of the message itself given twice", bytes: Buffer.from(whole.toString().replace('"tool_name"', '"tool_name":"Read","tool_name"')) },
    { name: "with its tool input given twice", bytes: Buffer.from(`{${HOST_FIELDS},"tool_input":{"command":"npm test"},"tool_input":{"command":"ls"}}`) },
    { name: "with a name given twice inside a field of the host", bytes: Buffer.from(`{${HOST_FIELDS},"permission_suggestions":[{"type":"a","type":"b"}],"tool_input":{"command":"ls"}}`) },
    { name: "without its tool input", bytes: Buffer.from(`{${HOST_FIELDS}}`) },
    { name: "without its tool name", bytes: Buffer.from('{"tool_input":{"command":"npm test"}}') },
    { name: "whose tool input is no object", bytes: Buffer.from(`{${HOST_FIELDS},"tool_input":"npm test"}`) },
    { name: "that is a list", bytes: Buffer.from('["tool_name","tool_input"]') },
    { name: "that is empty", bytes: Buffer.alloc(0) },
  ];
  for (const row of rows) test(row.name, () => assert.equal(getMarkedCall(new Uint8Array(row.bytes)), null));
});

describe("marks", () => {
  for (const example of VIEWS.calls) {
    test(`${example.name}: exactly the characters the shared example names are marked or flagged`, () => {
      const segments = getSegmentsOf(getCallOrFail(decode(example.base64)));

      assert.deepEqual(segments.flatMap((segment) => ("count" in segment ? [segment.mark] : [])), example.marks);
      assert.deepEqual(segments.flatMap((segment) => ("flagged" in segment ? [segment.mark] : [])), example.flagged);
    });
  }

  test("markup is plain text", () => {
    assert.deepEqual(getSegments("<img src=x onerror=alert(1)>&lt;"), [{ text: "<img src=x onerror=alert(1)>&lt;" }]);
  });

  test("every character that is unseen, moves others or stands for nothing known is a mark, and no other character is", () => {
    // whatever a comparison of texts strips is a mark too
    const category = new RegExp(String.raw`[\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Zs}\p{Zl}\p{Zp}\p{Mn}\p{Me}]|${INVISIBLE_CHARACTER.source}`, "u");
    // letters and symbols by category that draw nothing: braille blank, musical null notehead, Egyptian full and half blank
    const blanks = [0x2800, 0x1d159, 0x13441, 0x13442];
    // U+0020 alone is judged by its place → the test of line breaks and spaces
    const wrong = ALL_CODE_POINTS.filter((codePoint) => codePoint !== 0x20).filter((codePoint) => {
      const char = String.fromCodePoint(codePoint);
      const isMark = getSegments(char).some((segment) => "count" in segment && segment.mark === toMark(codePoint) && segment.count === 1);
      return isMark !== (category.test(char) || blanks.includes(codePoint));
    });

    assert.deepEqual(wrong.map(toMark), []);
  });

  test("a hidden character in a name is a mark as in a value", () => {
    const { input } = getCallOrFail(buildCall('{"com\\u202emand":"npm test"}'));

    assert.deepEqual(input[0]?.name, [{ text: "com" }, { mark: "U+202E", count: 1 }, { text: "mand" }]);
  });

  test("line breaks and each space that could go unseen are marks with their number; a single space between two words stays text", () => {
    assert.deepEqual(getSegments(" npm  test\n\n run all "), [
      { mark: "U+0020", count: 1 },
      { text: "npm" },
      { mark: "U+0020", count: 2 },
      { text: "test" },
      { mark: "U+000A", count: 2 },
      { mark: "U+0020", count: 1 },
      { text: "run all" },
      { mark: "U+0020", count: 1 },
    ]);
  });
});

describe("flagged characters", () => {
  test("every letter of the look-alike data but the plain ones is flagged with what it looks like", () => {
    const letters = Object.entries(LOOKALIKES).filter(([char]) => char > "\x7f" && getSegments(char).every((segment) => !("count" in segment)));
    const expected = letters.map(([char, like]) => [{ flagged: char, mark: toMark(char.codePointAt(0) ?? 0), like }]);

    assert.ok(letters.length > 2_000);
    assert.deepEqual(letters.map(([char]) => getSegments(char)), expected);
  });

  const rows: Array<{ name: string; text: string; like: string | null }> = [
    { name: "a full-width letter", text: "ｒ", like: "r" },
    { name: "a full-width semicolon", text: "；", like: ";" },
    { name: "a mathematical Greek letter", text: "𝛼", like: "a" },
    { name: "a hyphen that is no minus sign, which the data does not name", text: "‐", like: null },
    { name: "a division slash, which the data does not name", text: "∕", like: null },
    { name: "a box-drawing line that reads as a pipe", text: "│", like: null },
    { name: "a Japanese length mark that reads as a dash", text: "ー", like: "-" },
    { name: "the half-width form of that mark", text: "ｰ", like: "-" },
    { name: "a Korean vowel that reads as a dash", text: "ㅡ", like: "-" },
    { name: "a Korean vowel that reads as a pipe", text: "ㅣ", like: "|" },
    { name: "a Chinese character that reads as a pipe", text: "丨", like: "|" },
  ];
  for (const row of rows) {
    test(`${row.name} is flagged`, () => {
      assert.deepEqual(getSegments(row.text), [{ flagged: row.text, mark: toMark(row.text.codePointAt(0) ?? 0), like: row.like }]);
    });
  }

  test("every punctuation or symbol character outside ASCII is named by its code point", () => {
    const members = ALL_CODE_POINTS.filter((codePoint) => codePoint > 0x7f && /[\p{P}\p{S}]/u.test(String.fromCodePoint(codePoint)));
    const unnamed = members.filter((codePoint) => {
      const [segment, ...rest] = getSegments(String.fromCodePoint(codePoint));
      return rest.length > 0 || segment === undefined || !("mark" in segment) || segment.mark !== toMark(codePoint);
    });

    assert.ok(members.length > 7_000);
    assert.deepEqual(unnamed.map(toMark), []);
  });

  test("ordinary text of a script is not flagged", () => {
    const text = "sudo Il1 O0 rm: 설정 파일 café 漢字";

    assert.deepEqual(getSegments(text), [{ text }]);
  });
});

describe("right-to-left letters", () => {
  test("stand in pieces of their own, so the digits and slashes between them are a piece in the order of the bytes", () => {
    assert.deepEqual(getSegments("א1/2ב rm -rf /srv"), [{ rightToLeft: "א" }, { text: "1/2" }, { rightToLeft: "ב" }, { text: " rm -rf /srv" }]);
    assert.deepEqual(getSegments("rm שלמה.txt"), [{ text: "rm " }, { rightToLeft: "שלמה" }, { text: ".txt" }]);
  });

  test("of every script written from right to left are never in a piece of plain text", () => {
    const scripts = ["Hebrew", "Arabic", "Syriac", "Thaana", "Nko", "Samaritan", "Mandaic", "Adlam", "Mende_Kikakui", "Hanifi_Rohingya", "Yezidi", "Old_Hungarian", "Old_Turkic", "Phoenician", "Imperial_Aramaic", "Avestan", "Cypriot", "Kharoshthi", "Sogdian", "Old_South_Arabian"];
    for (const script of scripts) {
      const isLetter = new RegExp(`(?=\\p{L})\\p{Script=${script}}`, "u");
      const letters = ALL_CODE_POINTS.map((codePoint) => String.fromCodePoint(codePoint)).filter((char) => isLetter.test(char));
      assert.ok(letters.length > 0, script);
      assert.deepEqual(letters.filter((char) => getSegments(char).some((segment) => "text" in segment)), [], script);
    }
  });
});

test("the text of a string's segments is that string", () => {
  for (const text of ["", " npm  test\n\u202e", "p\u0430y \ud83d", "라벨 🔑", "א1/2ב"]) assert.equal(getSegmentsText(getSegments(text)), text);
});
