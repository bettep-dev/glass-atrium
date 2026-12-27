// Saves and deletes of one document sent at the same time: the row and its body file always agree.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.save-race.test.ts

import test, { after, before, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { resetDocsRootCache, sha256Hex, slugifyTitle } from "../src/server/clauded-docs/storage.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const HTML_ROOT_PREFIX = "clauded-docs-save-race-html-";
const SUITE_MARKER = `save-race-${randomUUID()}`;
const SAVES_AT_ONCE = 8;
const FOLDER_MODE = { open: 0o700, noWrite: 0o500, noAccess: 0o000 };

type BuildBody = (salt: string) => Record<string, string>;

const html: BuildBody = (salt) => ({
  html_body:
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><p>body ${salt}</p></main></body>` +
    "</html>",
});
const markdown: BuildBody = (salt) => ({ md_body: `# ${salt}\n\nbody ${salt}\n` });

interface StoredDoc {
  id: number;
  content_hash: string;
  html_path: string;
}

let htmlSuiteRoot: string;
let app: FastifyInstance;

before(async () => {
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), HTML_ROOT_PREFIX));
  process.env.CLAUDED_DOCS_HTML_ROOT = htmlSuiteRoot;
  resetDocsRootCache();
  app = Fastify({ logger: false });
  await registerClaudedDocsRoutes(app);
  await app.ready();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  try {
    await getPrisma().$executeRaw`
      DELETE FROM monitor.documents WHERE title LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    console.error("[save-race cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  deleteTempDirectory(htmlSuiteRoot, HTML_ROOT_PREFIX);
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  resetDocsRootCache();
});

async function createDoc(title: string, body: Record<string, string>): Promise<StoredDoc> {
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload: { title, author: "tester", ...body },
  });
  assert.strictEqual(res.statusCode, 201, `create succeeds: ${res.body}`);
  return res.json() as StoredDoc;
}

async function putBody(doc: StoredDoc, body: Record<string, string>) {
  return app.inject({
    method: "PUT",
    url: `/api/clauded-docs/${doc.id}`,
    payload: { expected_hash: doc.content_hash, ...body },
  });
}

/** Paths of the body files on disk that belong to the document with this title. */
async function findBodyFiles(title: string): Promise<string[]> {
  const names = await readdir(htmlSuiteRoot);
  return names.filter((name) => name.includes(slugifyTitle(title))).map((name) => join(htmlSuiteRoot, name));
}

describe("PUT /api/clauded-docs/:id: of saves sent at once one wins and its body is the one on disk", () => {
  const rows: { name: string; formats: BuildBody[] }[] = [
    { name: "an HTML document", formats: [html] },
    { name: "a Markdown document", formats: [markdown] },
    { name: "an HTML document saved as HTML and as Markdown", formats: [html, markdown] },
  ];
  for (const [rowIndex, row] of rows.entries()) {
    test(row.name, async () => {
      const title = `${SUITE_MARKER}-${rowIndex}`;
      const buildBody = (index: number, salt: string) => row.formats[index % row.formats.length]!(salt);
      const doc = await createDoc(title, buildBody(0, `${title}-first`));

      const replies = await Promise.all(
        Array.from({ length: SAVES_AT_ONCE }, (_, index) => putBody(doc, buildBody(index, `${title}-save-${index}`))),
      );

      const winners = replies.flatMap((reply, index) => (reply.statusCode === 200 ? [index] : []));
      assert.strictEqual(winners.length, 1, `one save wins: ${replies.map((reply) => reply.statusCode).join(" ")}`);
      const winner = replies[winners[0]!]!.json() as StoredDoc;
      for (const reply of replies.filter((candidate) => candidate.statusCode !== 200)) {
        assert.deepStrictEqual(
          [reply.statusCode, reply.json()],
          [409, { error: "hash_conflict", expected: doc.content_hash, actual: winner.content_hash }],
          "every other save is told which body won",
        );
      }
      assert.deepStrictEqual(await findBodyFiles(title), [winner.html_path], "the row's body file is the only one");
      const onDisk = await readFile(winner.html_path, "utf8");
      assert.ok(onDisk.includes(`${title}-save-${winners[0]}`), "the file holds the winner's body");
      assert.strictEqual(sha256Hex(onDisk), winner.content_hash, "the file matches the hash its row records");
    });
  }
});

describe("PUT /api/clauded-docs/:id: a save that fails on the way is answered 503 and the next save of the document goes through", () => {
  const dropConnection = () => Promise.reject(new Error("Connection terminated unexpectedly"));
  const rows: { name: string; arrange: (t: TestContext) => void; error: string }[] = [
    { name: "its row cannot be read", arrange: (t) => t.mock.method(pg.Pool.prototype, "query", dropConnection, { times: 1 }), error: "database_unavailable" },
    { name: "no free name can be looked up for its new body file", arrange: () => chmodSync(htmlSuiteRoot, FOLDER_MODE.noAccess), error: "filesystem_unavailable" },
    { name: "its new body file cannot be written", arrange: () => chmodSync(htmlSuiteRoot, FOLDER_MODE.noWrite), error: "filesystem_unavailable" },
  ];
  for (const [rowIndex, row] of rows.entries()) {
    // a save left without an answer never settles → the limit is what fails the test
    test(row.name, { timeout: 10_000 }, async (t) => {
      const title = `${SUITE_MARKER}-failed-${rowIndex}`;
      const doc = await createDoc(title, html(`${title}-first`));
      t.after(() => chmodSync(htmlSuiteRoot, FOLDER_MODE.open));

      row.arrange(t);
      const failed = await putBody(doc, markdown(`${title}-failed`));
      chmodSync(htmlSuiteRoot, FOLDER_MODE.open);
      const next = await putBody(doc, markdown(`${title}-next`));

      assert.deepStrictEqual([failed.statusCode, failed.json().error], [503, row.error], failed.body);
      assert.strictEqual(next.statusCode, 200, next.body);
    });
  }
});

test("DELETE /api/clauded-docs/:id sent while a save is writing leaves neither the row nor a body file", async () => {
  const title = `${SUITE_MARKER}-delete`;
  const doc = await createDoc(title, html(`${title}-first`));
  const url = `/api/clauded-docs/${doc.id}`;
  const firstBody = await readFile(doc.html_path, "utf8");

  let isSaving = true;
  const saving = putBody(doc, html(`${title}-save`)).finally(() => {
    isSaving = false;
  });
  // new bytes on disk → the save stands between its file write and its row update
  while (isSaving && (await readFile(doc.html_path, "utf8")) === firstBody);
  const [saved, deleted] = await Promise.all([saving, app.inject({ method: "DELETE", url })]);

  assert.deepStrictEqual(await findBodyFiles(title), [], "the save does not put the body file back");
  assert.strictEqual((await app.inject({ method: "GET", url })).statusCode, 404, "the row is gone");
  assert.deepStrictEqual([saved.statusCode, deleted.statusCode], [200, 200], `${saved.body} ${deleted.body}`);
});
