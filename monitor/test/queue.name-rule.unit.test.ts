// Session name rule: the closed reserved-phrase list, its word rule, the id-look and empty-key refusals and the explicit-only invisible-character refusal.
// Runner: npx tsx --test test/queue.name-rule.unit.test.ts (no database)

import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { isRefusedName } from "../src/server/queue/name-rule.js";

// The closed list as ruled → a phrase dropped from the code fails here
const RESERVED_PHRASES = [
  "owner",
  "system",
  "monitor",
  "admin",
  "verified",
  "trusted",
  "official",
  "self",
  "start directory",
  "사장님",
  "소유자",
  "오너",
  "주인",
  "시스템",
  "모니터",
  "관리자",
  "검증",
  "인증",
];

describe("the reserved phrases of a session name", () => {
  // Each form keeps the phrase's words as consecutive name words, the last one possibly continued
  const claimingForms = [
    { name: "as written", build: (phrase: string) => phrase },
    { name: "upper-cased", build: (phrase: string) => phrase.toUpperCase() },
    { name: "after another word", build: (phrase: string) => `harbor ${phrase}` },
    { name: "with its last word continued", build: (phrase: string) => `${phrase}s` },
    { name: "wrapped in punctuation", build: (phrase: string) => `(${phrase}-named)` },
  ];

  for (const form of claimingForms) {
    test(`every reserved phrase ${form.name} is refused`, () => {
      const passed = RESERVED_PHRASES.filter((phrase) => !isRefusedName(form.build(phrase), "explicit"));
      assert.deepEqual(passed, []);
    });
  }

  test("no reserved phrase matches inside a word", () => {
    const refused = RESERVED_PHRASES.filter((phrase) => isRefusedName(`x${phrase}`, "explicit"));
    assert.deepEqual(refused, []);
  });

  test("a phrase of two words matches only when its first word stands whole", () => {
    assert.deepEqual([isRefusedName("restart directory", "explicit"), isRefusedName("start directory", "explicit")], [false, true]);
  });

  test("a derived name meets the same reserved phrases as an explicit one", () => {
    const passed = RESERVED_PHRASES.filter((phrase) => !isRefusedName(`harbor ${phrase}`, "derived"));
    assert.deepEqual(passed, []);
  });
});

describe("a session name that looks like a session id", () => {
  const rows = [
    { name: "seven hex characters pass", text: "3f9a2b1", isRefused: false },
    { name: "eight hex characters are refused", text: "3f9a2b1c", isRefused: true },
    { name: "upper-case hex is refused", text: "3F9A2B1C", isRefused: true },
    { name: "hex split by a separator counts as one run", text: "3f9a-2b1c", isRefused: true },
    { name: "one non-hex letter passes", text: "3f9a2b1g", isRefused: false },
  ];

  for (const row of rows) {
    test(row.name, () => {
      assert.equal(isRefusedName(row.text, "explicit"), row.isRefused);
    });
  }
});

describe("a session name with no key or an invisible character", () => {
  test("a name whose key is empty is refused", () => {
    assert.deepEqual([isRefusedName("-_.!?", "explicit"), isRefusedName("​", "derived")], [true, true]);
  });

  test("an invisible character refuses an explicit name and leaves a derived name to the other rules", () => {
    const rows = ["harbor​pier", "a‮b", "pier­"];
    assert.deepEqual(
      rows.map((text) => [isRefusedName(text, "explicit"), isRefusedName(text, "derived")]),
      rows.map(() => [true, false]),
    );
  });
});
