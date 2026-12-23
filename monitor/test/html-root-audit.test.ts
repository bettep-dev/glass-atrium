// html-root-audit boot audit test (pins a regression).
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/html-root-audit.test.ts
//
// Pinned invariant: html_path rows pointing outside root are tallied as mismatched +
// exposed in the newest-first sample · the trailing-separator guard keeps sibling-prefix (/a/b vs /a/bc)
// from being mistaken for a match. To avoid contamination from other rows in the real DB, only inclusion/exclusion of this suite's rows is asserted.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { auditHtmlRootPrefixes } from "../src/server/maintenance/html-root-audit.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { resetDocsRootCache } from "../src/server/clauded-docs/storage.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const HTML_ROOT_AUDIT_DIR_PREFIX = "html-root-audit-";

const SUITE_MARKER = `root-audit-test-${randomUUID().slice(0, 8)}`;

let htmlSuiteRoot: string;
let app: FastifyInstance;
let docId: number;

function makeHtmlBody(salt: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><p>본문 ${salt}</p></main></body>` +
    "</html>"
  );
}

before(async () => {
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), HTML_ROOT_AUDIT_DIR_PREFIX));
  process.env.CLAUDED_DOCS_HTML_ROOT = htmlSuiteRoot;
  resetDocsRootCache();

  app = Fastify({ logger: false });
  await registerClaudedDocsRoutes(app);
  await app.ready();

  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload: {
      title: `${SUITE_MARKER}-doc`,
      author: "tester",
      html_body: makeHtmlBody(SUITE_MARKER),
    },
  });
  assert.strictEqual(res.statusCode, 201, "seed doc created");
  docId = (res.json() as { id: number }).id;
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM monitor.documents WHERE title LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    console.error("[html-root-audit cleanup] DB scrub failed:", error);
  }
  deleteTempDirectory(htmlSuiteRoot, HTML_ROOT_AUDIT_DIR_PREFIX);
  await disconnectPrisma();
});

test("rows inside root are not in the mismatch sample", async () => {
  const result = await auditHtmlRootPrefixes(htmlSuiteRoot);
  assert.ok(result.total >= 1, "total counts rows");
  assert.ok(!result.sampleIds.includes(docId), "normal rows are not in the sample");
});

test("a sibling-prefix path (root + '-x/...') is detected as mismatched (separator guard)", async () => {
  // Shares the string prefix but lies outside the directory boundary — a case a plain starts_with(root) comparison
  // would mistake for a match. The UPDATE modifies only this suite's rows.
  const prisma = getPrisma();
  const siblingPath = `${htmlSuiteRoot}-sibling/${SUITE_MARKER}.html`;
  await prisma.$executeRaw`
    UPDATE monitor.documents SET html_path = ${siblingPath} WHERE id = ${BigInt(docId)}
  `;

  const result = await auditHtmlRootPrefixes(htmlSuiteRoot);
  assert.ok(result.mismatched >= 1, "mismatched counts the tampered row");
  assert.ok(
    result.sampleIds.includes(docId),
    `tampered id ${docId} surfaces in newest-first samples ${JSON.stringify(result.sampleIds)}`,
  );
});
