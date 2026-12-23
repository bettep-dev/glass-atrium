// Stored body integrity audit test (pins a regression).
// Runner: npx tsx --test test/document-body-integrity.test.ts
//
// No DB needed — injects rows into the pure seam (auditBodyRows) and reads real temp files.
// Pinned invariants: hashes the stored bytes as is · no sanitizer re-application · classifies tampered/missing/unreadable
// as distinct conditions and never throws in any case.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify from "fastify";

import { sanitizeHtmlBody } from "../src/server/clauded-docs/sanitize.js";
import {
  MAX_DOC_INTEGRITY_LIMIT,
  registerHealthDetailRoutes,
  resolveDocIntegrityLimit,
} from "../src/server/routes/health-detail.js";
import { sha256Hex } from "../src/server/clauded-docs/storage.js";
import {
  auditBodyRows,
  type DocumentBodyRow,
} from "../src/server/maintenance/document-body-integrity.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const DOC_BODY_INTEGRITY_DIR_PREFIX = "doc-body-integrity-";

let suiteRoot: string;

before(() => {
  suiteRoot = mkdtempSync(join(tmpdir(), DOC_BODY_INTEGRITY_DIR_PREFIX));
});

after(() => {
  deleteTempDirectory(suiteRoot, DOC_BODY_INTEGRITY_DIR_PREFIX);
});

function seedRow(id: number, body: string): DocumentBodyRow {
  const path = join(suiteRoot, `doc-${id}.html`);
  writeFileSync(path, body, "utf8");
  return { id, path, contentHash: sha256Hex(body) };
}

function seedIntactRows(startId: number, count: number): DocumentBodyRow[] {
  return Array.from({ length: count }, (_, offset) =>
    seedRow(startId + offset, `<main><p>본문 ${startId + offset}</p></main>`),
  );
}

test("an intact store reports 0", async () => {
  const rows = seedIntactRows(100, 5);

  const result = await auditBodyRows(rows);

  assert.strictEqual(result.checked, 5);
  assert.strictEqual(result.intact, 5);
  assert.deepStrictEqual(result.issues, []);
  assert.strictEqual(result.truncated, false);
});

test("reports exactly the one external modification (0 false positives)", async () => {
  const rows = seedIntactRows(200, 5);
  const tampered = rows[2];
  assert.ok(tampered !== undefined);
  writeFileSync(tampered.path, "<main><p>out-of-band edit</p></main>", "utf8");

  const result = await auditBodyRows(rows);

  assert.strictEqual(result.mismatch, 1);
  assert.strictEqual(result.missing, 0);
  assert.strictEqual(result.unreadable, 0);
  assert.deepStrictEqual(result.issues, [
    { id: tampered.id, path: tampered.path, condition: "mismatch" },
  ]);
  assert.strictEqual(result.intact, 4);
});

test("a missing body file is classified as missing", async () => {
  const rows = seedIntactRows(300, 2);
  // Same shape as rows left after a root move — the path is alive but the file isn't there.
  const absent: DocumentBodyRow = {
    id: 399,
    path: join(suiteRoot, "gone", "doc-399.html"),
    contentHash: sha256Hex("사라진 본문"),
  };

  const result = await auditBodyRows([...rows, absent]);

  assert.strictEqual(result.missing, 1);
  assert.strictEqual(result.mismatch, 0);
  assert.strictEqual(result.unreadable, 0);
  assert.deepStrictEqual(result.issues, [
    { id: absent.id, path: absent.path, condition: "missing" },
  ]);
});

test("an unreadable path is classified as unreadable", async () => {
  const dirPath = join(suiteRoot, "doc-400.html");
  mkdirSync(dirPath, { recursive: true });
  const row: DocumentBodyRow = { id: 400, path: dirPath, contentHash: sha256Hex("x") };

  const result = await auditBodyRows([row]);

  assert.strictEqual(result.unreadable, 1);
  assert.strictEqual(result.missing, 0);
  assert.strictEqual(result.mismatch, 0);
  assert.strictEqual(result.issues[0]?.condition, "unreadable");
});

test("a body that would change under re-sanitize is still intact by stored bytes", async () => {
  const body = '<main><p onclick="steal()">재적용하면 달라지는 본문</p></main>';
  // First pin that the fixture really discriminates — re-sanitize changes this body.
  assert.notStrictEqual(sanitizeHtmlBody(body), body);
  const row = seedRow(500, body);

  const result = await auditBodyRows([row]);

  assert.strictEqual(result.checked, 1);
  assert.strictEqual(result.intact, 1);
  assert.deepStrictEqual(result.issues, []);
});

test("a corpus exceeding the concurrent read cap is still tallied completely and exactly", async () => {
  const rows = seedIntactRows(600, 40);
  const tampered = rows[37];
  assert.ok(tampered !== undefined);
  writeFileSync(tampered.path, "tampered", "utf8");

  const result = await auditBodyRows(rows);

  assert.strictEqual(result.checked, 40);
  assert.strictEqual(result.intact, 39);
  assert.deepStrictEqual(result.issues.map((issue) => issue.id), [tampered.id]);
});

test("issue samples are cut at the cap while counts stay complete · newest ids first", async () => {
  const rows: DocumentBodyRow[] = Array.from({ length: 60 }, (_, offset) => ({
    id: 1000 + offset,
    path: join(suiteRoot, "gone", `doc-${1000 + offset}.html`),
    contentHash: sha256Hex("사라진 본문"),
  }));

  const result = await auditBodyRows(rows);

  assert.strictEqual(result.missing, 60);
  assert.strictEqual(result.issues.length, 50);
  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.issues[0]?.id, 1059);
});

test("route: an out-of-range limit is 400 invalid_param before any DB access", async () => {
  const app = Fastify({ logger: false });
  await registerHealthDetailRoutes(app);
  await app.ready();

  const res = await app.inject({ method: "GET", url: "/api/health/document-integrity?limit=0" });

  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual(res.json(), { error: "invalid_param", param: "limit" });
  await app.close();
});

// Pins the inverted limit default — prevents a regression where the unlimited full sweep becomes the default again.
test("route: unspecified/empty limit is capped to newest-N (not a full sweep)", () => {
  assert.strictEqual(resolveDocIntegrityLimit(undefined), MAX_DOC_INTEGRITY_LIMIT);
  assert.strictEqual(resolveDocIntegrityLimit(""), MAX_DOC_INTEGRITY_LIMIT);
});

test("route: the full sweep (null) is opt-in only via limit=all", () => {
  assert.strictEqual(resolveDocIntegrityLimit("all"), null);
});

test("route: an explicit numeric limit keeps the existing clamp behaviour", () => {
  assert.strictEqual(resolveDocIntegrityLimit("25"), 25);
  assert.strictEqual(resolveDocIntegrityLimit(String(MAX_DOC_INTEGRITY_LIMIT)), MAX_DOC_INTEGRITY_LIMIT);
  assert.strictEqual(resolveDocIntegrityLimit(String(MAX_DOC_INTEGRITY_LIMIT + 1)), "invalid");
  assert.strictEqual(resolveDocIntegrityLimit("0"), "invalid");
  assert.strictEqual(resolveDocIntegrityLimit("abc"), "invalid");
});
