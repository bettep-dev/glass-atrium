// Concurrent creates that pick the same slug must never share one body file.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.slug-race.test.ts
//
// Two layers:
//   1. writeFileAtomic(overwrite:false) — the existence check and the write are
//      one atomic step, so of N concurrent create-only writes to ONE path exactly
//      one wins and the rest fail with TargetExistsError (the old check-then-rename
//      let all N "succeed" and the last rename win).
//   2. POST /api/clauded-docs — N concurrent creates with the same title and
//      different bodies all land, each on its own file holding its own bytes.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import {
  isTargetExistsError,
  resetDocsRootCache,
  writeFileAtomic,
} from "../src/server/clauded-docs/storage.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const CLAUDED_DOCS_SLUG_RACE_HTML_DIR_PREFIX = "clauded-docs-slug-race-html-";
const CLAUDED_DOCS_SLUG_RACE_FS_DIR_PREFIX = "clauded-docs-slug-race-fs-";

const SUITE_MARKER = `slug-race-${randomUUID()}`;
const CONCURRENCY = 8;

let htmlSuiteRoot: string;
let scratchRoot: string;
let app: FastifyInstance;

function makeHtmlBody(salt: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><p>body ${salt}</p></main></body>` +
    "</html>"
  );
}

before(async () => {
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), CLAUDED_DOCS_SLUG_RACE_HTML_DIR_PREFIX));
  scratchRoot = mkdtempSync(join(tmpdir(), CLAUDED_DOCS_SLUG_RACE_FS_DIR_PREFIX));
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
    console.error("[slug-race cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  deleteTempDirectory(htmlSuiteRoot, CLAUDED_DOCS_SLUG_RACE_HTML_DIR_PREFIX);
  deleteTempDirectory(scratchRoot, CLAUDED_DOCS_SLUG_RACE_FS_DIR_PREFIX);
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  resetDocsRootCache();
});

test("writeFileAtomic overwrite:false: of concurrent writes to one path exactly one wins", async () => {
  const target = join(scratchRoot, "race.html");
  const results = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, (_, i) =>
      writeFileAtomic(target, `body-${i}`, { overwrite: false })),
  );
  const winners = results.flatMap((r, i) => (r.status === "fulfilled" ? [i] : []));
  assert.strictEqual(winners.length, 1, "exactly one create-only write succeeds");
  for (const r of results) {
    if (r.status === "rejected") {
      assert.ok(isTargetExistsError(r.reason), `losers fail with TargetExistsError: ${String(r.reason)}`);
    }
  }
  assert.strictEqual(await readFile(target, "utf8"), `body-${winners[0]}`, "the winner's bytes are on disk");
  const leftovers = (await readdir(scratchRoot)).filter((name) => name.includes(".tmp."));
  assert.deepStrictEqual(leftovers, [], "no temp files are left behind");
});

test("writeFileAtomic overwrite:false refuses an existing file and leaves it untouched", async () => {
  const target = join(scratchRoot, "existing.html");
  await writeFileAtomic(target, "original", { overwrite: true });
  await assert.rejects(
    writeFileAtomic(target, "replacement", { overwrite: false }),
    (error: unknown) => isTargetExistsError(error),
  );
  assert.strictEqual(await readFile(target, "utf8"), "original");
});

test("POST /api/clauded-docs: concurrent same-title creates each get their own body file", async () => {
  const title = `${SUITE_MARKER}-same-title`;
  const responses = await Promise.all(
    Array.from({ length: CONCURRENCY }, (_, i) =>
      app.inject({
        method: "POST",
        url: "/api/clauded-docs",
        payload: { title, author: "tester", html_body: makeHtmlBody(`${SUITE_MARKER}-${i}`) },
      })),
  );
  const created = responses.map((res) => {
    assert.strictEqual(res.statusCode, 201, `create succeeds: ${res.body}`);
    return res.json() as { id: number; html_path: string; content_hash: string };
  });
  const paths = new Set(created.map((d) => d.html_path));
  assert.strictEqual(paths.size, CONCURRENCY, "every row points at a distinct file");
  for (const [i, doc] of created.entries()) {
    const onDisk = await readFile(doc.html_path, "utf8");
    assert.ok(onDisk.includes(`${SUITE_MARKER}-${i}</h1>`), `row ${i} reads its own bytes from ${doc.html_path}`);
  }
});
