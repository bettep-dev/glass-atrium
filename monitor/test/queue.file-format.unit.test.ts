// A session file's kind from its label and the bytes each kind takes: the extension allowlist, the text rule, the PDF signature.
// Runner: npx tsx --test test/queue.file-format.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";

import { getFileKind, getFileText, getLabelExtension, isPdf } from "../src/server/queue/file-format.js";

test("the kind comes from the label's last extension, any letter case; markup, binaries and a missing extension name none", () => {
  const rows: Array<[string, string | null]> = [
    ["notes.txt", "text"],
    ["README.MD", "text"],
    ["data.json", "text"],
    ["rows.csv", "text"],
    ["app.log", "text"],
    ["main.tsx", "text"],
    ["deploy.yaml", "text"],
    ["plan.PDF", "pdf"],
    ["archive.tar.gz", null],
    ["page.html", null],
    ["page.htm", null],
    ["logo.svg", null],
    ["feed.xml", null],
    ["tool.exe", null],
    ["Makefile", null],
    [".env", null],
    ["notes.txt.", null],
  ];
  assert.deepEqual(
    rows.map(([label]) => [label, getFileKind(label)]),
    rows,
  );
  assert.equal(getLabelExtension("Report.Final.Md"), "md");
});

test("text is well-formed Unicode bytes holding no control character but tab, line feed, form feed and carriage return; a byte-order mark is dropped", () => {
  const rows = [
    { name: "plain lines with tab, CR LF and form feed", bytes: Buffer.from("a\tb\r\nc\fd\n"), text: "a\tb\r\nc\fd\n" },
    { name: "Korean text", bytes: Buffer.from("빌드 통과\n"), text: "빌드 통과\n" },
    { name: "a leading byte-order mark", bytes: Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]), text: "hi" },
    { name: "a NUL byte", bytes: Buffer.from("a\u0000b"), text: null },
    { name: "an escape character", bytes: Buffer.from("a\u001bb"), text: null },
    { name: "a DEL character", bytes: Buffer.from("a\u007fb"), text: null },
    { name: "a vertical tab", bytes: Buffer.from("a\u000bb"), text: null },
    { name: "an invalid UTF-8 byte", bytes: Buffer.from([0x61, 0xff]), text: null },
    { name: "a truncated UTF-8 sequence", bytes: Buffer.from([0x61, 0xe2, 0x82]), text: null },
  ];
  for (const row of rows) assert.equal(getFileText(row.bytes), row.text, row.name);
});

test("a PDF opens with its signature and holds more than the signature", () => {
  assert.equal(isPdf(Buffer.from("%PDF-1.7\n%%EOF\n")), true);
  assert.equal(isPdf(Buffer.from("%PDF-")), false);
  assert.equal(isPdf(Buffer.from(" %PDF-1.7\n")), false);
  assert.equal(isPdf(Buffer.from("plain text\n")), false);
});
