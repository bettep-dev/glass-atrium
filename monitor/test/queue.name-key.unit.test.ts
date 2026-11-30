// Session name key: the one comparison form of a session name, and the vendored confusables data its skeleton step reads.
// Runner: npx tsx --test test/queue.name-key.unit.test.ts (no database)

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { canReachSkeleton, getNameKey } from "../src/server/queue/name-key.js";

const DATA_URL = new URL("../src/server/queue/confusables.json", import.meta.url);
const PROVENANCE_URL = new URL("../src/server/queue/confusables.provenance.json", import.meta.url);

interface ConfusablesProvenance {
  source: { unicodeVersion: string; url: string; sha256: string; license: string; licenseNotice: string };
  data: { file: string; sha256: string; bytes: number; entries: number };
}

describe("a session name key", () => {
  // Each variant differs from the plain name by one class the key folds away
  const lookAlikes = [
    { name: "an upper-case first letter", text: "Harbor" },
    { name: "a trailing space", text: "harbor " },
    { name: "full-width letters", text: "ＨＡＲＢＯＲ" },
    { name: "a zero-width space inside", text: "har\u200Bbor" },
    { name: "a Cyrillic o in place of the Latin o", text: "harb\u043Er" },
    { name: "a trailing hyphen", text: "harbor-" },
    { name: "a trailing underscore", text: "harbor_" },
  ];

  for (const row of lookAlikes) {
    test(`a name with ${row.name} has the plain name's key`, () => {
      assert.equal(getNameKey(row.text), getNameKey("harbor"));
    });
  }

  test("names that differ by a letter or digit have different keys", () => {
    assert.notEqual(getNameKey("atrium"), getNameKey("atrium2"));
  });

  test("a name of punctuation only has an empty key", () => {
    assert.equal(getNameKey("-_.!?"), "");
  });
});

describe("the vendored confusables data", () => {
  test("the data file is the byte sequence its provenance pins", async () => {
    const provenance: ConfusablesProvenance = JSON.parse(await readFile(PROVENANCE_URL, "utf8"));
    const data = await readFile(DATA_URL);
    assert.equal(createHash("sha256").update(data).digest("hex"), provenance.data.sha256);
    assert.equal(data.byteLength, provenance.data.bytes);
  });

  test("every entry maps one character the skeleton step can receive", async () => {
    const prototypes: Record<string, string> = JSON.parse(await readFile(DATA_URL, "utf8"));
    const unreachable = Object.keys(prototypes).filter((char) => Array.from(char).length !== 1 || !canReachSkeleton(char));
    assert.deepEqual(unreachable, []);
  });
});
