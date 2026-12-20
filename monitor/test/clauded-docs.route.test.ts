// Integration tests for the /api/clauded-docs/* route handlers.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.route.test.ts
// Isolated by SUITE_MARKER-tagged titles → per-test try/finally + after() DB-scrub/FS-removal safety net.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { BIGM_PROBE_SQL } from "../src/server/clauded-docs/search-sql.js";
import { resetDocsRootCache } from "../src/server/clauded-docs/storage.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const CLAUDED_DOCS_ROUTE_HTML_DIR_PREFIX = "clauded-docs-route-html-";

const PAGE_HEADERS = { "sec-fetch-site": "same-origin" } as const;

// Common marker for rows this suite creates — cleanup LIKE-deletes by this marker title ·
// after() hook scrubs even when try/finally is interrupted.
const SUITE_MARKER = `route-test-${randomUUID()}`;

// per-suite tempdir → CLAUDED_DOCS_HTML_ROOT (writeFileAtomic mkdirs on demand → no need to create it first).
let htmlSuiteRoot: string;
let app: FastifyInstance;

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

// Title generation — SUITE_MARKER prefix (cleanup) + per-test discriminator (avoids concurrent collisions).
function makeTitle(label: string): string {
  return `${SUITE_MARKER}-${label}-${randomUUID()}`;
}

// Minimal valid HTML body — content_hash varies per call · includes the structure validator's required elements
// (doctype, charset meta, head/title, body, <main>, <h1>).
function makeHtmlBody(salt: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><p>본문 ${salt}</p></main></body>` +
    "</html>"
  );
}

// Minimal valid HTML body carrying a diagram block — shipped in the same node form the validator scans (pre.mermaid).
// sanitize keeps class, so the same node remains on the route path too.
function makeHtmlBodyWithDiagram(salt: string, source: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><pre class="mermaid">${source}</pre></main></body>` +
    "</html>"
  );
}

// Excluded-type (diagram-types.json) fixtures and an adopted-type control.
const GANTT_SOURCE = "gantt\n  title Delivery\n  section Wave\n  T21 :a1, 2026-01-01, 3d";
const FLOWCHART_SOURCE = "flowchart LR\n  A[Start] --> B[End]";

// storage-root invariant: HTML primary lives under the monitor-internal root · md_copy_path is always null.
function assertStorageRoots(response: { html_path: string; md_copy_path: string | null }): void {
  assert.ok(
    response.html_path.startsWith(htmlSuiteRoot),
    `html_path under html root: ${response.html_path}`,
  );
  assert.strictEqual(response.md_copy_path, null, "md_copy_path is null");
}

// POST helper — returns {status, body} (body is parsed JSON).
async function postCreate(
  appInst: FastifyInstance,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const res = await appInst.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload,
  });
  return { status: res.statusCode, body: res.json() };
}

// Single delete by id — best-effort · cleanup swallows non-200 so it never throws inside try/finally.
async function deleteDoc(appInst: FastifyInstance, id: number): Promise<void> {
  try {
    await appInst.inject({ method: "DELETE", url: `/api/clauded-docs/${id}` });
  } catch {
    // best-effort cleanup — leaks caught by after() DB scrub safety net.
  }
}

before(async () => {
  // The tempdir must be set before route registration — the storage module resolves the new root on its first getHtmlBodyRoot.
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), CLAUDED_DOCS_ROUTE_HTML_DIR_PREFIX));
  process.env.CLAUDED_DOCS_HTML_ROOT = htmlSuiteRoot;
  resetDocsRootCache();

  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  await registerClaudedDocsRoutes(app);
  await app.ready();
});

after(async () => {
  // Cleanup order: app first (cancels in-flight handlers) → DB scrub → disconnect → FS removal.
  try {
    await app.close();
  } catch {
    // best-effort — may already be closed because an earlier test failed.
  }
  // DB scrub — delete only this suite's rows via SUITE_MARKER LIKE (other suites/prod rows untouched).
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM monitor.documents WHERE title LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    // Surface it but don't throw — FS cleanup keeps running.
    console.error("[route-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  deleteTempDirectory(htmlSuiteRoot, CLAUDED_DOCS_ROUTE_HTML_DIR_PREFIX);
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  resetDocsRootCache();
});

// POST /api/clauded-docs

test("POST /api/clauded-docs: happy path — 201 + content_hash + HTML file + sha256 match", async () => {
  const title = makeTitle("post-happy");
  const html = makeHtmlBody(title);
  const { status, body } = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });

  assert.strictEqual(status, 201);
  // body is unknown — narrowed with checked field-shape assertions.
  assert.ok(body !== null && typeof body === "object", "body is object");
  const detail = body as {
    id: number;
    content_hash: string;
    html_path: string;
    md_copy_path: string | null;
    title: string;
  };
  try {
    assert.strictEqual(detail.title, title);

    // content_hash is the sha256 of the sanitized HTML — DOMPurify normalization may make it differ from sha256(input),
    // but it must match the sha256 of the bytes re-read from disk (the server stores exactly the bytes it hashed).
    assert.match(detail.content_hash, /^[a-f0-9]{64}$/);
    assert.ok(detail.html_path.length > 0, "html_path is set");
    // md_copy_path in a new POST response is always null (HTML-only).
    assert.strictEqual(
      detail.md_copy_path,
      null,
      "md_copy_path is null for new POST (HTML-only)",
    );
    assertStorageRoots({ html_path: detail.html_path, md_copy_path: detail.md_copy_path });

    // The HTML file must exist + sha256 of the stored bytes == content_hash.
    const htmlOnDisk = await readFile(detail.html_path, "utf8");
    assert.strictEqual(
      sha256(htmlOnDisk),
      detail.content_hash,
      "stored HTML sha256 matches DB content_hash",
    );
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("POST /api/clauded-docs: duplicate_content — second identical body returns 409", async () => {
  const title = makeTitle("post-dupe");
  const html = makeHtmlBody(`${title}-fixed-content`);
  const payload = {
    title,
    author: "tester",
    html_body: html,
  };
  const first = await postCreate(app, payload);
  assert.strictEqual(first.status, 201);
  const firstBody = first.body as { id: number };

  try {
    const second = await postCreate(app, payload);
    assert.strictEqual(second.status, 409);
    assert.deepStrictEqual(
      (second.body as { error: string }).error,
      "duplicate_content",
    );
    // existing_id must point to the first row's id.
    const secondBody = second.body as { error: string; existing_id: number };
    assert.strictEqual(secondBody.existing_id, firstBody.id);
  } finally {
    await deleteDoc(app, firstBody.id);
  }
});

test("POST /api/clauded-docs: validation error — empty html_body returns 400 invalid_body", async () => {
  const title = makeTitle("post-validation");
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload: {
      title,
      author: "tester",
      html_body: "",
    },
  });
  assert.strictEqual(res.statusCode, 400);
  const body = res.json() as { error: string; reason: string };
  assert.strictEqual(body.error, "invalid_body");
  assert.match(body.reason, /html_body/);
});

// PUT /api/clauded-docs/:id

test("PUT /api/clauded-docs/:id: hash_conflict — stale expected_hash returns 409", async () => {
  const title = makeTitle("put-conflict");
  const html = makeHtmlBody(title);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as {
    id: number;
    content_hash: string;
    html_path: string;
  };

  try {
    // Pre-PUT state snapshot — disk bytes + DB content_hash.
    const preBytes = await readFile(detail.html_path, "utf8");

    // PUT with an intentionally stale hash (anything ≠ the current value).
    const staleHash = "0".repeat(64);
    const res = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${detail.id}`,
      payload: {
        html_body: makeHtmlBody(`${title}-new`),
        expected_hash: staleHash,
      },
    });
    assert.strictEqual(res.statusCode, 409);
    const body = res.json() as {
      error: string;
      expected: string;
      actual: string;
    };
    assert.strictEqual(body.error, "hash_conflict");
    assert.strictEqual(body.expected, staleHash);
    assert.strictEqual(body.actual, detail.content_hash);

    // FS bytes MUST NOT have changed.
    const postBytes = await readFile(detail.html_path, "utf8");
    assert.strictEqual(postBytes, preBytes, "html_path bytes unchanged after 409");
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("PUT /api/clauded-docs/:id: success — content_hash updates + HTML rewritten + sha256 match", async () => {
  // Setup: create a doc with content A.
  const title = makeTitle("put-success");
  const htmlA = makeHtmlBody(`${title}-A`);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: htmlA,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as {
    id: number;
    content_hash: string;
    html_path: string;
    md_copy_path: string | null;
  };

  try {
    // PUT to content B.
    const htmlB = makeHtmlBody(`${title}-B-${randomUUID()}`);
    const res = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${detail.id}`,
      payload: {
        html_body: htmlB,
        expected_hash: detail.content_hash,
      },
    });
    assert.strictEqual(res.statusCode, 200);
    const updated = res.json() as {
      id: number;
      content_hash: string;
      html_path: string;
      md_copy_path: string | null;
      body: string;
    };
    assert.strictEqual(updated.id, detail.id);
    assert.notStrictEqual(
      updated.content_hash,
      detail.content_hash,
      "content_hash advanced",
    );

    // Stored HTML bytes match new content_hash.
    const htmlBytesPost = await readFile(updated.html_path, "utf8");
    assert.strictEqual(
      sha256(htmlBytesPost),
      updated.content_hash,
      "stored HTML sha256 matches updated content_hash",
    );

    // md_copy_path remains null across PUT responses (HTML-only).
    assert.strictEqual(
      updated.md_copy_path,
      null,
      "md_copy_path stays null after PUT (HTML-only)",
    );
    assertStorageRoots(updated);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

// PUT plain-format mismatch — updating a .md row with a different plain body kind
// (yaml_body) must 400 (DF-26): a silent path-swap across incompatible plain
// formats would orphan the old file + drift row identity. html↔plain stays a swap.
test("PUT /api/clauded-docs/:id: plain-format mismatch (md row ← yaml_body) → 400 invalid_body", async () => {
  const title = makeTitle("put-format-mismatch");
  const created = await postCreate(app, {
    title,
    author: "reporter",
    md_body: makeMdBody(title, null),
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as { id: number; content_hash: string; format: string };
  assert.strictEqual(detail.format, "md", "created row is a .md primary");

  try {
    const res = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${detail.id}`,
      payload: {
        yaml_body: "key: value\n",
        expected_hash: detail.content_hash,
      },
    });
    assert.strictEqual(res.statusCode, 400);
    const body = res.json() as { error: string; reason: string };
    assert.strictEqual(body.error, "invalid_body");
    assert.match(body.reason, /format mismatch/);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

// POST doc_status contract — a supplied value is stored as is, and 'doc_review' is a default applied only when unspecified.
// The html/plain primary kinds each call insert, so both are checked — checking only one would pass even if the other path
// ignored the specified value.
test("POST /api/clauded-docs: doc_status is stored as specified · doc_review is the default only when unspecified (both html and md)", async () => {
  const createdIds: number[] = [];

  // POST varying only whether doc_status is present → response returns doc_status. The response is built from the
  // INSERT ... RETURNING row, so it is the stored value, not an echo of the request.
  async function postDocStatus(
    label: string,
    bodyKind: "html_body" | "md_body",
    docStatus: string | undefined,
  ): Promise<string> {
    const title = makeTitle(label);
    const body = bodyKind === "html_body" ? makeHtmlBody(title) : makeMdBody(title, null);
    const payload: Record<string, unknown> = { title, author: "tester", [bodyKind]: body };
    if (docStatus !== undefined) payload.doc_status = docStatus;
    const res = await postCreate(app, payload);
    assert.strictEqual(res.status, 201, `POST 201 (${label}): ${JSON.stringify(res.body)}`);
    const detail = res.body as { id: number; doc_status: string };
    createdIds.push(detail.id);
    return detail.doc_status;
  }

  try {
    assert.strictEqual(
      await postDocStatus("post-status-html-done", "html_body", "done"),
      "done",
      "html primary: the specified doc_status=done must be stored — if the default overrode it, a document the client made done would be created as doc_review",
    );
    assert.strictEqual(
      await postDocStatus("post-status-md-done", "md_body", "done"),
      "done",
      "plain primary: the specified doc_status=done must be stored — a separate insert call from the html path, so it can break independently",
    );
    assert.strictEqual(
      await postDocStatus("post-status-html-default", "html_body", undefined),
      "doc_review",
      "html primary: doc_review is the default used only when doc_status is unspecified",
    );
    assert.strictEqual(
      await postDocStatus("post-status-md-default", "md_body", undefined),
      "doc_review",
      "plain primary: doc_review is the default used only when doc_status is unspecified",
    );
  } finally {
    for (const id of createdIds) await deleteDoc(app, id);
  }
});

// PUT doc_status toggle.
// Standalone rows (folder_id IS NULL) also enter the cascade-only path → the cascadeUpdateDocStatus CTE degrades to a self-only set (single-row update). 4 scenarios:
//   (1) standalone doc_review→done toggle → 200 + done persisted
//   (2) standalone done→doc_review reverse toggle — consistent in both directions
//   (3) grouped (folder_id present) cascade preserved — regression guard
//   (4) standalone PUT emits the cascade_only log + cascade_count=1 + folder_id=null

test("PUT /api/clauded-docs/:id: standalone (folder_id=NULL) doc_status doc_review→done — 200 + persisted", async () => {
  const title = makeTitle("put-status-standalone-done");
  const html = makeHtmlBody(title);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as {
    id: number;
    content_hash: string;
    folder_id: number | null;
    doc_status: string;
  };
  assert.strictEqual(detail.folder_id, null, "a new standalone row's folder_id is null");
  assert.strictEqual(detail.doc_status, "doc_review", "the POST default doc_status is doc_review");

  try {
    // PUT — same body (no-op short-circuit path) + doc_status=done →
    // replyCascadeOnlyUpdate responds with doc_status="done" (cascade self-only).
    const res = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${detail.id}`,
      payload: {
        html_body: html,
        expected_hash: detail.content_hash,
        doc_status: "done",
      },
    });
    assert.strictEqual(res.statusCode, 200, `PUT 200 (got ${res.statusCode}: ${res.payload})`);
    const updated = res.json() as { id: number; doc_status: string; folder_id: number | null };
    assert.strictEqual(updated.id, detail.id);
    assert.strictEqual(
      updated.doc_status,
      "done",
      "response doc_status is done (cascade self-only path)",
    );
    assert.strictEqual(updated.folder_id, null, "a standalone row's folder_id doesn't change");

    // Confirm persistence via GET — verify the DB row's doc_status is really done.
    const getRes = await app.inject({ method: "GET", url: `/api/clauded-docs/${detail.id}` });
    assert.strictEqual(getRes.statusCode, 200);
    const getBody = getRes.json() as { doc_status: string };
    assert.strictEqual(
      getBody.doc_status,
      "done",
      "a follow-up GET also shows done persisted",
    );
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("PUT /api/clauded-docs/:id: grouped (folder_id present) cascade regression — siblings updated together", async () => {
  // Regression guard — confirms a predicate change doesn't break the cascade meaning for grouped rows.
  // anchor A (folder_id=NULL) + siblings B/C (folder_id=A.id) → toggle B → C also done.
  const aTitle = makeTitle("put-status-grouped-A");
  const bTitle = makeTitle("put-status-grouped-B");
  const cTitle = makeTitle("put-status-grouped-C");
  const aBody = makeHtmlBody(aTitle);
  const bBody = makeHtmlBody(bTitle);
  const cBody = makeHtmlBody(cTitle);

  const aRes = await postCreate(app, {
    title: aTitle,
    author: "tester", html_body: aBody,
  });
  assert.strictEqual(aRes.status, 201);
  const aDetail = aRes.body as { id: number };

  const bRes = await postCreate(app, {
    title: bTitle,
    author: "tester", html_body: bBody, folder_id: aDetail.id,
  });
  assert.strictEqual(bRes.status, 201);
  const bDetail = bRes.body as { id: number; content_hash: string; folder_id: number | null };
  assert.strictEqual(bDetail.folder_id, aDetail.id, "B's folder_id matches A.id");

  const cRes = await postCreate(app, {
    title: cTitle,
    author: "tester", html_body: cBody, folder_id: aDetail.id,
  });
  assert.strictEqual(cRes.status, 201);
  const cDetail = cRes.body as { id: number };

  try {
    // PUT B — same body (no-op path) + doc_status=done → cascade self+siblings.
    const putRes = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${bDetail.id}`,
      payload: {
        html_body: bBody,
        expected_hash: bDetail.content_hash,
        doc_status: "done",
      },
    });
    assert.strictEqual(putRes.statusCode, 200);
    const putBody = putRes.json() as { doc_status: string; folder_id: number | null };
    assert.strictEqual(putBody.doc_status, "done");
    assert.strictEqual(putBody.folder_id, aDetail.id, "B's folder_id preserved");

    // GET C — verify the sibling was switched to done by the cascade too (regression guard).
    const getCRes = await app.inject({ method: "GET", url: `/api/clauded-docs/${cDetail.id}` });
    assert.strictEqual(getCRes.statusCode, 200);
    const cBody2 = getCRes.json() as { doc_status: string };
    assert.strictEqual(
      cBody2.doc_status,
      "done",
      "sibling C switched to done by the cascade (grouped meaning preserved)",
    );

    // anchor A — folder_id=NULL, so outside the cascade scope → stays doc_review.
    const getARes = await app.inject({ method: "GET", url: `/api/clauded-docs/${aDetail.id}` });
    assert.strictEqual(getARes.statusCode, 200);
    const aBody2 = getARes.json() as { doc_status: string };
    assert.strictEqual(
      aBody2.doc_status,
      "doc_review",
      "anchor A (folder_id=NULL) is outside the B/C group's cascade scope → stays doc_review",
    );
  } finally {
    await deleteDoc(app, cDetail.id);
    await deleteDoc(app, bDetail.id);
    await deleteDoc(app, aDetail.id);
  }
});

// DELETE /api/clauded-docs/:id

test("DELETE /api/clauded-docs/:id: happy path — row deleted + HTML removed", async () => {
  const title = makeTitle("delete-happy");
  const html = makeHtmlBody(title);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as {
    id: number;
    html_path: string;
    md_copy_path: string | null;
  };

  // Only the HTML primary is expected to exist; md_copy_path is null.
  assert.strictEqual(detail.md_copy_path, null, "no MD companion for new POST");
  // Pre-delete sanity — HTML file exists.
  await assert.doesNotReject(stat(detail.html_path), "html exists pre-delete");

  const res = await app.inject({
    method: "DELETE",
    url: `/api/clauded-docs/${detail.id}`,
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { id: number; deleted: true };
  assert.strictEqual(body.id, detail.id);
  assert.strictEqual(body.deleted, true);

  // DB row MUST be gone — second DELETE returns 404.
  const second = await app.inject({
    method: "DELETE",
    url: `/api/clauded-docs/${detail.id}`,
  });
  assert.strictEqual(second.statusCode, 404);

  // HTML file MUST be removed.
  await assert.rejects(
    stat(detail.html_path),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    "html unlinked",
  );
});

// GET /api/clauded-docs/:id

test("GET /api/clauded-docs/:id?format=md: new row (no MD companion) → 404 not_found", async () => {
  // New POST rows have md_copy_path=null; GET ?format=md returns 404 for
  // managed rows without an MD companion (legacy rows preserve their
  // md_copy_path and would still serve, but those aren't exercised here).
  const title = makeTitle("get-md");
  const html = makeHtmlBody(title);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as { id: number; md_copy_path: string | null };

  try {
    assert.strictEqual(detail.md_copy_path, null, "new POST has null md_copy_path");

    const res = await app.inject({
      method: "GET",
      url: `/api/clauded-docs/${detail.id}?format=md`,
    });
    assert.strictEqual(res.statusCode, 404);
    const body = res.json() as { error: string; id: number };
    assert.strictEqual(body.error, "not_found");
    assert.strictEqual(body.id, detail.id);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("GET /api/clauded-docs/:id?format=html: returns HTML body + CSP header", async () => {
  const title = makeTitle("get-html-csp");
  const html = makeHtmlBody(title);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as { id: number; content_hash: string };

  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/clauded-docs/${detail.id}?format=html`,
    });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as { format: string; body: string; content_hash: string };
    assert.strictEqual(body.format, "html");
    assert.strictEqual(body.content_hash, detail.content_hash);

    // CSP header MUST be present on HTML responses.
    const csp = res.headers["content-security-policy"];
    assert.strictEqual(
      csp,
      "sandbox; frame-ancestors 'self'",
      "CSP header matches HTML_BODY_CSP constant",
    );
  } finally {
    await deleteDoc(app, detail.id);
  }
});

// Control-char JSON regression: a body carrying raw C0 controls (form-feed
// \x0c, vertical-tab \x0b) must NOT produce invalid JSON on GET and must not
// be persisted with those bytes. Asserts on res.payload (the raw wire string),
// NOT res.json() — res.json() would mask the bug by re-parsing Fastify's output.
test("GET /api/clauded-docs/:id: control chars in html_body → write strips them, GET payload is valid JSON", async () => {
  const title = makeTitle("get-ctrlchar");
  // Embed raw \x0c (form-feed) + \x0b (vertical-tab) between elements; these
  // survive DOMPurify in the wild and break `curl | jq -r '.body'`.
  const dirtyHtml =
    "<!doctype html>\x0c" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${title}</h1>\x0b<p>본문 ${title}</p></main></body>` +
    "</html>";
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: dirtyHtml,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as { id: number; html_path: string };

  try {
    // Write-side: stored bytes on disk must be free of illegal control chars.
    const storedBytes = await readFile(detail.html_path);
    const illegalOnDisk = storedBytes.filter(
      (b) => b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d,
    );
    assert.strictEqual(
      illegalOnDisk.length,
      0,
      "write-side strip removed illegal control chars before persist",
    );

    // Read-side: the GET response wire payload must be valid strict JSON.
    const res = await app.inject({
      method: "GET",
      url: `/api/clauded-docs/${detail.id}`,
    });
    assert.strictEqual(res.statusCode, 200);
    const raw = res.payload;
    const illegalInPayload = Buffer.from(raw, "utf8").filter(
      (b) => b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d,
    );
    assert.strictEqual(
      illegalInPayload.length,
      0,
      "GET payload carries no raw illegal control bytes",
    );
    // JSON.parse MUST succeed (the orchestrator `curl | jq` consumer contract).
    const parsed = JSON.parse(raw) as { body: string };
    assert.ok(
      !parsed.body.includes("\x0c") && !parsed.body.includes("\x0b"),
      "round-tripped body contains no form-feed / vertical-tab",
    );
  } finally {
    await deleteDoc(app, detail.id);
  }
});

// GET /api/clauded-docs/search

test("GET /api/clauded-docs/search: Korean keyword finds matching document", async () => {
  // Use a distinctive Korean compound word that the simple tokenizer keeps as
  // a single bigram-free token (verified via DB probe — `검색테스트유니크` does
  // not collide with stopword corpus).
  const korean = `검색테스트유니크${randomUUID().slice(0, 8).replace(/-/g, "")}`;
  const title = makeTitle("search-ko");
  // Full structure required by the validator: doctype + charset + head/title +
  // body + <main> landmark + <h1> heading.
  const html =
    "<!doctype html>" +
    '<html lang="ko">' +
    `<head><meta charset="utf-8"><title>${title}</title></head>` +
    `<body><main><h1>${title}</h1><p>${korean} 본문 매칭 대상</p></main></body>` +
    "</html>";
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: html,
  });
  assert.strictEqual(created.status, 201);
  const createdId = (created.body as { id: number }).id;

  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/clauded-docs/search?q=${encodeURIComponent(korean)}`,
    });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as {
      rows: Array<{ id: number }>;
      total: number;
    };
    // Expect at least 1 hit including the doc we just created.
    assert.ok(body.total >= 1, `total ≥ 1, got ${body.total}`);
    const matched = body.rows.find((r) => r.id === createdId);
    assert.ok(matched !== undefined, "created doc appears in search results");
  } finally {
    await deleteDoc(app, createdId);
  }
});

test("GET /api/clauded-docs/search: bigm_enabled reflects pg_bigm extension presence", async () => {
  // Response flag = result of the one-time startup detection → invariant: matches a live probe on the same DB (same BIGM_PROBE_SQL).
  // A 0-hit query is enough — the flag is always emitted regardless of results (FE degradation notice contract).
  const prisma = getPrisma();
  const probeRows = await prisma.$queryRaw<Array<{ present: number }>>(BIGM_PROBE_SQL);
  const expected = probeRows.length > 0;

  const res = await app.inject({
    method: "GET",
    url: "/api/clauded-docs/search?q=bigm-flag-probe-no-hit",
  });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json() as { bigm_enabled: boolean };
  assert.strictEqual(typeof body.bigm_enabled, "boolean", "bigm_enabled present as boolean");
  assert.strictEqual(body.bigm_enabled, expected, "flag matches live extension probe");
});

// GET /api/clauded-docs/legacy/raw + GET /api/clauded-docs/legacy are unregistered →
// automatic 404. The DELETE compat branch that auto-unlinks legacy md_copy_path is kept as a separate test.

// path traversal defense.

test("POST /api/clauded-docs: title containing `../` is safely slug-normalized + writes stay in root", async () => {
  // The slug normalizer strips disallowed chars (including `.` and `/`) to
  // single hyphens; the resulting slug cannot escape the root regardless of
  // user input. Only the HTML primary path is exercised — md_copy_path is
  // always null for new POSTs.
  const evilTitle = `${SUITE_MARKER}-../../../../etc/evil-${randomUUID()}`;
  const res = await postCreate(app, {
    title: evilTitle,
    author: "tester",
    html_body: makeHtmlBody(evilTitle),
  });
  assert.strictEqual(res.status, 201);
  const detail = res.body as { id: number; html_path: string; md_copy_path: string | null };

  try {
    // html_path lives under the monitor-internal root.
    assert.ok(
      detail.html_path.startsWith(htmlSuiteRoot),
      `html_path inside html root: ${detail.html_path}`,
    );
    // md_copy_path is null for new POSTs.
    assert.strictEqual(detail.md_copy_path, null, "md_copy_path null for new POST");
    // No `..` segment survives slugification.
    assert.ok(!detail.html_path.includes("/.."), "no .. in html_path");
  } finally {
    await deleteDoc(app, detail.id);
  }
});

// HTML-only regression.

// structure validation (route integration).

test("POST /api/clauded-docs: structure-invalid HTML returns 400 html_structure_invalid", async () => {
  // Bare fragment lacks doctype, head/title, body, semantic landmark, charset,
  // and a heading. The validator must trip before storage runs.
  const { status, body } = await postCreate(app, {
    title: makeTitle("structure-invalid"),
    author: "tester",
    html_body: "<p>no doctype no title</p>",
  });
  assert.strictEqual(status, 400);
  assert.ok(body !== null && typeof body === "object", "body is object");
  const envelope = body as { error?: { code?: string; details?: { missing?: string[] } } };
  assert.strictEqual(envelope.error?.code, "html_structure_invalid");
  // `missing` MUST be a non-empty array containing the obvious gaps — assert
  // membership rather than exact equality to stay resilient to parser-side
  // synthesis behavior (some parsers fabricate <html>/<body> from a fragment).
  const missing = envelope.error?.details?.missing ?? [];
  assert.ok(Array.isArray(missing) && missing.length > 0, "missing list non-empty");
  for (const required of ["doctype", "head_title", "semantic_landmark", "heading", "charset"]) {
    assert.ok(missing.includes(required), `expected '${required}' in missing — got ${JSON.stringify(missing)}`);
  }
});

// comparison-table column cap enforcement (route integration).

test("POST /api/clauded-docs: 7-column comparison table returns 400 d8_p2_violation", async () => {
  // 7-column `<table>` with `<th>` (comparison intent). Route must reject with
  // a `d8_p2_violation` envelope carrying `details.tableIndex` +
  // `details.columnCount` + `details.maxAllowed` so the author can locate the
  // offending DOM position.
  const ths = Array.from({ length: 7 }, (_, i) => `<th>H${i + 1}</th>`).join("");
  const tds = Array.from({ length: 7 }, (_, i) => `<td>v${i + 1}</td>`).join("");
  const body =
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>비교표</title></head>' +
    "<body><main><h1>비교표</h1>" +
    `<table><thead><tr>${ths}</tr></thead><tbody><tr>${tds}</tr></tbody></table>` +
    "</main></body></html>";
  const { status, body: replyBody } = await postCreate(app, {
    title: makeTitle("d8-p2-violation"),
    author: "tester",
    html_body: body,
  });
  assert.strictEqual(status, 400);
  const envelope = replyBody as {
    error?: {
      code?: string;
      details?: { tableIndex?: number; columnCount?: number; maxAllowed?: number };
    };
  };
  assert.strictEqual(envelope.error?.code, "d8_p2_violation");
  assert.strictEqual(envelope.error?.details?.tableIndex, 1);
  assert.strictEqual(envelope.error?.details?.columnCount, 7);
  assert.strictEqual(envelope.error?.details?.maxAllowed, 5);
});

// Response channel for T21 report-only findings (route integration).
// Findings aren't 4xx, so the only places an author can see them are the write response envelope's notices array and
// the structured log — if the envelope drops findings, report-only checks reach nobody.

test("POST /api/clauded-docs: excluded diagram type → 201 + notices names the type", async () => {
  const title = makeTitle("diagram-notice-post");
  const { status, body } = await postCreate(app, {
    title,
    author: "tester",
    html_body: makeHtmlBodyWithDiagram(title, GANTT_SOURCE),
  });

  assert.strictEqual(status, 201);
  const detail = body as { id: number; notices?: unknown };
  try {
    assert.deepStrictEqual(detail.notices, [
      { code: "diagram_type_excluded", type: "gantt", blockIndex: 1 },
    ]);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("POST /api/clauded-docs: adopted diagram type → 201 + notices is an empty array", async () => {
  const title = makeTitle("diagram-notice-clean");
  const { status, body } = await postCreate(app, {
    title,
    author: "tester",
    html_body: makeHtmlBodyWithDiagram(title, FLOWCHART_SOURCE),
  });

  assert.strictEqual(status, 201);
  const detail = body as { id: number; notices?: unknown };
  try {
    // An empty array and an absent field differ — consumers must be able to decide by length alone.
    assert.deepStrictEqual(detail.notices, []);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("PUT /api/clauded-docs/:id: excluded diagram type → 200 + notices names the type", async () => {
  const title = makeTitle("diagram-notice-put");
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: makeHtmlBodyWithDiagram(title, FLOWCHART_SOURCE),
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as { id: number; content_hash: string; notices?: unknown };

  try {
    const res = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${detail.id}`,
      payload: {
        html_body: makeHtmlBodyWithDiagram(`${title}-B`, GANTT_SOURCE),
        expected_hash: detail.content_hash,
      },
    });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual((res.json() as { notices?: unknown }).notices, [
      { code: "diagram_type_excluded", type: "gantt", blockIndex: 1 },
    ]);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

// MD body flow — when md_body is supplied, format=md primary + exposure (audience) bit branch.
// format is decided by body kind (md_body→md) · exposure is a 2-value bit (exposed/hidden), set only via the top-level JSON `audience` field (frontmatter not parsed).
// md_body default = hidden (plain primary = agent-only exposure policy).

// MD body helper — frontmatter label text (optional) + compressed MD body.
// `fmLabel` goes only into the frontmatter text and doesn't affect the response audience (audience is decided only by the top-level field).
function makeMdBody(title: string, fmLabel: "ops" | "agent-only" | "public" | null): string {
  const fm = fmLabel === null
    ? ""
    : `---\naudience: ${fmLabel}\nagent: reporter\ntokens_estimate: 120\n---\n`;
  return `${fm}# ${title}\n\n- key1: value1\n- key2: value2\n\n결론: 1줄 (Pyramid).\n`;
}

test("POST /api/clauded-docs (MD body): md_body flow — 201 + format=md + .md path + hidden default", async () => {
  const title = makeTitle("md-default");
  const { status, body } = await postCreate(app, {
    title,
    author: "reporter",
    md_body: makeMdBody(title, "public"),
  });
  assert.strictEqual(status, 201);
  const detail = body as {
    id: number;
    audience: string | null;
    html_path: string;
    md_copy_path: string | null;
    format: string;
    content_hash: string;
  };
  try {
    // md_body default exposure bit = hidden (plain primary = agent-only exposure policy).
    // The frontmatter `audience: public` label doesn't affect the response (frontmatter not parsed).
    assert.strictEqual(detail.audience, "hidden", "md_body default exposure bit = hidden");
    assert.strictEqual(detail.format, "md", "format=md for md_body response");
    assert.ok(detail.html_path.endsWith(".md"), `bodyPath ends with .md, got: ${detail.html_path}`);
    // Consistent with the monitor-internal root — outside the vault.
    assert.ok(detail.html_path.startsWith(htmlSuiteRoot), "bodyPath under html (monitor-internal) root");
    assert.strictEqual(detail.md_copy_path, null, "md_copy_path null for new POST");
    assert.match(detail.content_hash, /^[a-f0-9]{64}$/);
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("POST /api/clauded-docs (MD body): explicit audience=exposed — 201 + exposed", async () => {
  const title = makeTitle("md-exposed");
  const { status, body } = await postCreate(app, {
    title,
    author: "reporter",
    audience: "exposed",
    md_body: makeMdBody(title, "ops"),
  });
  assert.strictEqual(status, 201);
  const detail = body as { id: number; audience: string };
  try {
    assert.strictEqual(detail.audience, "exposed");
  } finally {
    await deleteDoc(app, detail.id);
  }
});

test("POST /api/clauded-docs (MD body): invalid audience → 400 invalid_body (no silent fallback)", async () => {
  // The exposure bit is decided only by the top-level `audience` field (frontmatter not parsed).
  // A disallowed value (developer) → 400. Anything other than exposed/hidden is rejected.
  const title = makeTitle("md-invalid-audience");
  const { status, body } = await postCreate(app, {
    title,
    author: "reporter",
    audience: "developer",
    md_body: makeMdBody(title, null),
  });
  assert.strictEqual(status, 400);
  const env = body as { error: string; reason: string };
  assert.strictEqual(env.error, "invalid_body");
  assert.match(env.reason, /audience/);
});

test("POST /api/clauded-docs (MD body): md_body + html_body supplied together → 400 mutually exclusive", async () => {
  const title = makeTitle("md-mutually-exclusive");
  const { status, body } = await postCreate(app, {
    title,
    author: "reporter",
    md_body: makeMdBody(title, "public"),
    html_body: makeHtmlBody(title),
  });
  assert.strictEqual(status, 400);
  const env = body as { error: string; reason: string };
  assert.strictEqual(env.error, "invalid_body");
  assert.match(env.reason, /mutually exclusive/);
});

test("POST /api/clauded-docs (HTML body): html_body flow — default audience='exposed' · an explicit 'hidden' wins over the default", async () => {
  // html_body supplied → format=html primary → exposure bit default 'exposed' (shown in the UI).
  const title = makeTitle("html-default-exposed");
  const { status, body } = await postCreate(app, {
    title,
    author: "tester",
    html_body: makeHtmlBody(title),
  });
  assert.strictEqual(status, 201);
  const detail = body as { id: number; audience: string | null; format: string };
  try {
    assert.strictEqual(detail.audience, "exposed", "HTML primary row → 'exposed' default");
    assert.strictEqual(detail.format, "html");
  } finally {
    await deleteDoc(app, detail.id);
  }

  // Only the html path separates the format default ('exposed') from an explicit 'hidden'.
  // The md path's default is already hidden, which masks an ignored-explicit-value regression — it shows up only here.
  const hiddenTitle = makeTitle("html-explicit-hidden");
  const explicit = await postCreate(app, {
    title: hiddenTitle,
    author: "tester",
    audience: "hidden",
    html_body: makeHtmlBody(hiddenTitle),
  });
  assert.strictEqual(
    explicit.status,
    201,
    "an explicit audience='hidden' is in the allowed set, so an html_body POST must accept it with 201 — a 400 means the allowed audience check narrowed to the single value 'exposed'",
  );
  const hiddenDetail = explicit.body as { id: number; audience: string | null; format: string };
  try {
    assert.strictEqual(
      hiddenDetail.audience,
      "hidden",
      "an explicit audience wins over the format default (html→'exposed') — getting 'exposed' is a regression that dropped the request's explicit value for the default, publishing the document in the UI against the exposure intent",
    );
    assert.strictEqual(
      hiddenDetail.format,
      "html",
      "format is decided only by body kind (html_body) — an explicit audience must not sway the format verdict",
    );
  } finally {
    await deleteDoc(app, hiddenDetail.id);
  }
});

test("GET /api/clauded-docs/:id (MD body): audience field included in the response", async () => {
  const title = makeTitle("md-get-audience");
  const created = await postCreate(app, {
    title,
    author: "reporter",
    md_body: makeMdBody(title, "ops"),
  });
  assert.strictEqual(created.status, 201);
  const id = (created.body as { id: number }).id;

  try {
    const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}?format=md` });
    assert.strictEqual(res.statusCode, 200);
    const detail = res.json() as { audience: string; format: string; body: string };
    assert.strictEqual(detail.audience, "hidden", "md_body default exposure bit = hidden");
    assert.strictEqual(detail.format, "md");
    assert.match(detail.body, /audience: ops/, "MD body returned with original frontmatter text");
  } finally {
    await deleteDoc(app, id);
  }
});

test("GET /api/clauded-docs (list): audience field included (MD row response check)", async () => {
  const title = makeTitle("md-list-audience");
  const created = await postCreate(app, {
    title,
    author: "reporter",
    md_body: makeMdBody(title, "agent-only"),
  });
  assert.strictEqual(created.status, 201);
  const id = (created.body as { id: number }).id;

  try {
    const res = await app.inject({ method: "GET", url: "/api/clauded-docs?limit=200" });
    assert.strictEqual(res.statusCode, 200);
    const list = res.json() as { rows: Array<{ id: number; audience: string | null }> };
    const found = list.rows.find((r) => r.id === id);
    assert.ok(found !== undefined, "row appears in list");
    assert.strictEqual(found?.audience, "hidden");
  } finally {
    await deleteDoc(app, id);
  }
});

// Read-side exposure (audience) bit consistency — computeResponseAudience.
// Response audience is format-driven (NOT prefix) · a NULL DB column is filled with exposureForFormat(format) (html→exposed · plain→hidden); explicit exposed/hidden is preserved.
//   - same derivation for GET detail / GET list
//   - HTML primary (DB audience=NULL) → 'exposed' surface
//   - plain primary (md, audience explicit) → explicit value preserved as is

test("audience: GET /api/clauded-docs/:id (HTML body, DB NULL) → audience='exposed' surface", async () => {
  const title = makeTitle("aud-html-detail");
  const created = await postCreate(app, {
    title,
    author: "planner",
    html_body: makeHtmlBody(title),
  });
  assert.strictEqual(created.status, 201);
  const id = (created.body as { id: number }).id;

  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}` });
  assert.strictEqual(res.statusCode, 200);
  const detail = res.json() as { audience: string | null; format: string };
  assert.strictEqual(detail.format, "html");
  assert.strictEqual(detail.audience, "exposed", "HTML primary + DB audience=NULL → 'exposed' (format-driven)");
});

test("audience: GET /api/clauded-docs (list, HTML body) — row.audience='exposed' (no NULL surface)", async () => {
  const title = makeTitle("aud-html-list");
  const created = await postCreate(app, {
    title,
    author: "planner",
    html_body: makeHtmlBody(title),
  });
  assert.strictEqual(created.status, 201);
  const id = (created.body as { id: number }).id;

  const res = await app.inject({ method: "GET", url: "/api/clauded-docs?limit=200" });
  assert.strictEqual(res.statusCode, 200);
  const list = res.json() as { rows: Array<{ id: number; audience: string | null }> };
  const found = list.rows.find((r) => r.id === id);
  assert.ok(found !== undefined, "row appears in list");
  assert.strictEqual(found?.audience, "exposed", "list mapper applies same format-driven derivation");
});

// PUT RETURNING audience preservation regression.
// If the RETURNING clause omits audience, rowToDetailResponse reverts undefined to the format-driven default and the DB's explicit audience is lost from the response.
// Raw-SQL patch an HTML row to the non-default 'hidden' → PUT (audience unspecified) → 'hidden' preserved proves RETURNING includes it; an 'exposed' regression reproduces the omission.
test("PUT /api/clauded-docs/:id: RETURNING preserves audience (reflects the DB row value as is)", async () => {
  const title = makeTitle("put-returning-audience");
  const htmlA = makeHtmlBody(`${title}-A`);
  const created = await postCreate(app, {
    title,
    author: "tester",
    html_body: htmlA,
  });
  assert.strictEqual(created.status, 201);
  const detail = created.body as { id: number; content_hash: string; audience: string | null };
  // HTML body POST → exposure bit default 'exposed' (format-driven). The raw UPDATE below
  // patches the DB column to the non-default 'hidden' so RETURNING preservation can be told apart.
  assert.strictEqual(detail.audience, "exposed", "POST HTML primary → default 'exposed' state (format-driven)");

  // Direct DB patch — set the HTML row's audience column to 'hidden', different from the format-driven default.
  // If the RETURNING clause omitted audience, the response would revert to the format-driven 'exposed',
  // so whether 'hidden' is preserved deterministically proves RETURNING includes it.
  const prisma = getPrisma();
  await prisma.$executeRaw`
    UPDATE monitor.documents
    SET audience = ${'hidden'}
    WHERE id = ${BigInt(detail.id)}
  `;

  // Change the title via PUT — the body is new HTML, so content_hash updates.
  const htmlB = makeHtmlBody(`${title}-B-${randomUUID()}`);
  const res = await app.inject({
    method: "PUT",
    url: `/api/clauded-docs/${detail.id}`,
    payload: {
      html_body: htmlB,
      expected_hash: detail.content_hash,
      title: `${title}-renamed`,
    },
  });
  assert.strictEqual(res.statusCode, 200);
  const updated = res.json() as { id: number; audience: string | null; content_hash: string };

  // Core assertion — the PUT response audience is the DB row value ('hidden') as is (no format-driven regression).
  assert.strictEqual(
    updated.audience,
    "hidden",
    "PUT response audience preserves the DB value — verifies the RETURNING clause includes the audience column",
  );
  assert.notStrictEqual(updated.content_hash, detail.content_hash, "content_hash advanced");
});

// PATCH /api/clauded-docs/group/:rootId/reorder — group display ordering.
// id-ownership check (extra/missing → 400) + 0-based reassignment persisted + within-group GET order reflected (?folder_id=rootId).

// Form N docs into 1 group via the real /group endpoint → root = MAX(created_at) id,
// every member's folder_id = root id. Returns: { rootId, memberIds (creation order) }.
async function makeGroup(
  appInst: FastifyInstance,
  count: number,
  label: string,
): Promise<{ rootId: number; memberIds: number[] }> {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const title = makeTitle(`${label}-m${i}`);
    const res = await postCreate(appInst, {
      title, author: "tester", html_body: makeHtmlBody(title),
    });
    assert.strictEqual(res.status, 201, `member ${i} POST 201`);
    ids.push((res.body as { id: number }).id);
  }
  const groupRes = await appInst.inject({
    method: "POST",
    url: "/api/clauded-docs/group",
    headers: PAGE_HEADERS,
    payload: { member_ids: ids },
  });
  assert.strictEqual(groupRes.statusCode, 200, "group POST 200");
  const rootId = (groupRes.json() as { folder_id: number }).folder_id;
  return { rootId, memberIds: ids };
}

// Return within-group member ids in display order (?folder_id=rootId path — handleList).
async function fetchGroupOrder(appInst: FastifyInstance, rootId: number): Promise<number[]> {
  const res = await appInst.inject({
    method: "GET",
    url: `/api/clauded-docs?folder_id=${rootId}`,
  });
  assert.strictEqual(res.statusCode, 200, "group member list 200");
  const rows = (res.json() as { rows: Array<{ id: number; display_order: number | null }> }).rows;
  return rows.map((r) => r.id);
}

test("PATCH .../group/:rootId/reorder: 0-based reassignment + within-group GET order reflected", async () => {
  const { rootId, memberIds } = await makeGroup(app, 4, "reorder-happy");
  try {
    // Shuffle — request a reorder in reverse.
    const shuffled = [...memberIds].reverse();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/group/${rootId}/reorder`,
      headers: PAGE_HEADERS,
      payload: { ordered_ids: shuffled },
    });
    assert.strictEqual(res.statusCode, 200, "reorder 200");
    const body = res.json() as {
      folder_id: number;
      member_count: number;
      ordering: Array<{ id: number; display_order: number }>;
    };
    assert.strictEqual(body.folder_id, rootId, "response folder_id == rootId");
    assert.strictEqual(body.member_count, 4, "member_count == 4");
    // ordering is 0-based in request order.
    assert.deepStrictEqual(
      body.ordering,
      shuffled.map((id, idx) => ({ id, display_order: idx })),
      "ordering — 0-based display_order assigned in request order",
    );

    // within-group GET — display_order ASC sorting reflects the requested shuffle.
    const persisted = await fetchGroupOrder(app, rootId);
    assert.deepStrictEqual(persisted, shuffled, "GET ?folder_id reflects the new order persisted");
  } finally {
    for (const id of memberIds) await deleteDoc(app, id);
  }
});

test("PATCH .../group/:rootId/reorder: ordered_ids containing an outside id → 400 invalid_body", async () => {
  const { rootId, memberIds } = await makeGroup(app, 2, "reorder-extra");
  try {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/group/${rootId}/reorder`,
      headers: PAGE_HEADERS,
      // Mix in an id not in the group (999999999) — violates set equality.
      payload: { ordered_ids: [...memberIds, 999999999] },
    });
    assert.strictEqual(res.statusCode, 400, "outside id → 400");
    assert.strictEqual((res.json() as { error: string }).error, "invalid_body");
  } finally {
    for (const id of memberIds) await deleteDoc(app, id);
  }
});

test("PATCH .../group/:rootId/reorder: some members missing → 400 invalid_body (must list all)", async () => {
  const { rootId, memberIds } = await makeGroup(app, 3, "reorder-missing");
  try {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/group/${rootId}/reorder`,
      headers: PAGE_HEADERS,
      // List only 2 of the 3 members — partial ordering blocked.
      payload: { ordered_ids: [memberIds[0], memberIds[1]] },
    });
    assert.strictEqual(res.statusCode, 400, "missing member → 400");
    assert.strictEqual((res.json() as { error: string }).error, "invalid_body");
  } finally {
    for (const id of memberIds) await deleteDoc(app, id);
  }
});

test("PATCH .../group/:rootId/reorder: duplicate id → 400 invalid_body", async () => {
  const { rootId, memberIds } = await makeGroup(app, 2, "reorder-dupe");
  try {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/group/${rootId}/reorder`,
      headers: PAGE_HEADERS,
      payload: { ordered_ids: [memberIds[0], memberIds[0]] },
    });
    assert.strictEqual(res.statusCode, 400, "duplicate id → 400");
    assert.strictEqual((res.json() as { error: string }).error, "invalid_body");
  } finally {
    for (const id of memberIds) await deleteDoc(app, id);
  }
});

test("PATCH .../group/:rootId/reorder: nonexistent/empty group rootId → 404 not_found", async () => {
  const res = await app.inject({
    method: "PATCH",
    url: `/api/clauded-docs/group/999999999/reorder`,
    headers: PAGE_HEADERS,
    payload: { ordered_ids: [1] },
  });
  assert.strictEqual(res.statusCode, 404, "empty group → 404");
  assert.strictEqual((res.json() as { error: string }).error, "not_found");
});

// ── Numeric parameter hardening (M1/M3) — unsafe integers are 400 at the parser stage ─────────────
// 2^53..2^63 would read a different row via parseInt float rounding (wrong-row), >2^63 would hit pg bigint
// overflow (22003, which is the caller's bad input and never a 503) — all blocked by the parser.

const BIGINT_OVERFLOW_ID = "9223372036854775808"; // 2^63 (bigint max + 1)
const FLOAT_ROUNDED_ID = "9007199254740993"; // 2^53 + 1 — parseInt → ...992

test("GET /api/clauded-docs/:id — an unsafe-integer id is 400, not 503", async () => {
  for (const raw of [BIGINT_OVERFLOW_ID, FLOAT_ROUNDED_ID, "99999999999999999999999999"]) {
    const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${raw}` });
    assert.strictEqual(res.statusCode, 400, `id=${raw} → 400`);
    assert.deepStrictEqual(res.json(), { error: "invalid_param", param: "id" });
  }
});

test("GET /api/clauded-docs/:id — the MAX_SAFE_INTEGER boundary value reaches the DB (404 not_found)", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/api/clauded-docs/${Number.MAX_SAFE_INTEGER}`,
  });
  assert.strictEqual(res.statusCode, 404, "the boundary id isn't rejected and is looked up normally → 404");
});

test("GET /api/clauded-docs?folder_id=<overflow> — 400, not 503", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/api/clauded-docs?folder_id=${BIGINT_OVERFLOW_ID}`,
  });
  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual(res.json(), { error: "invalid_param", param: "folder_id" });
});

test("GET /api/clauded-docs/search?offset=<overflow> — 400, not 503", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/api/clauded-docs/search?q=x&offset=${BIGINT_OVERFLOW_ID}`,
  });
  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual(res.json(), { error: "invalid_param", param: "offset" });
});

// ── DB-failure taxonomy (M2) — an FK violation (23503) is an input error → 400 invalid_input ─────
test("POST /api/clauded-docs — a nonexistent folder_id (FK 23503) is 400 invalid_input, not 503", async () => {
  // A nonexistent id within the safe-int range — passes type validation, rejected by the INSERT FK constraint.
  const prisma = getPrisma();
  const maxRows = await prisma.$queryRaw<Array<{ next_free: bigint }>>`
    SELECT COALESCE(MAX(id), 0) + 100000 AS next_free FROM monitor.documents
  `;
  const missingFolderId = Number(maxRows[0]?.next_free ?? 100000n);

  const { status, body } = await postCreate(app, {
    title: makeTitle("fk-taxonomy"),
    author: "tester",
    html_body: makeHtmlBody("fk-taxonomy"),
    folder_id: missingFolderId,
  });
  assert.strictEqual(status, 400, "FK violation → 400: bad input, not a 503");
  const errorBody = body as { error: string; reason?: string };
  assert.strictEqual(errorBody.error, "invalid_input");
  assert.ok(
    typeof errorBody.reason === "string" && errorBody.reason.length > 0,
    "the pg message is passed in reason",
  );
});

// shared author → every query also ANDs the author filter · 'progress' row = retired alias
const STATUS_FIXTURE = {
  AUTHOR: `${SUITE_MARKER}-st`,
  STAGES: ["progress", "implementing", "impl_review", "impl_done", "done"],
} as const;

interface StatusFixtureRow {
  id: number;
  stage: string;
}

interface StatusListBody {
  total: number;
  rows: Array<{ id: number; doc_status: string }>;
  filter: { doc_status: string[] | null };
}

// token ↔ read stage relation the filter must honour: open = not terminal, alias = first stage.
function isStageMatched(token: string, stage: string): boolean {
  if (token === "open") return stage !== "done";
  if (token === "progress") return stage === "doc_review";
  return token === stage;
}

async function createStatusFixture(): Promise<StatusFixtureRow[]> {
  const created: StatusFixtureRow[] = [];
  for (const stored of STATUS_FIXTURE.STAGES) {
    const title = makeTitle(`status-filter-${stored}`);
    const res = await postCreate(app, { title, author: STATUS_FIXTURE.AUTHOR, html_body: makeHtmlBody(title) });
    assert.strictEqual(res.status, 201, `fixture POST: ${JSON.stringify(res.body)}`);
    const id = (res.body as { id: number }).id;
    // raw write — the API normalises the alias on write, and legacy rows predate that.
    await getPrisma().$executeRaw`
      UPDATE monitor.documents SET doc_status = ${stored}::monitor."DocStatus" WHERE id = ${BigInt(id)}
    `;
    created.push({ id, stage: stored === "progress" ? "doc_review" : stored });
  }
  return created;
}

async function getStatusList(query: string): Promise<{ statusCode: number; body: StatusListBody }> {
  const res = await app.inject({
    method: "GET",
    url: `/api/clauded-docs?author=${encodeURIComponent(STATUS_FIXTURE.AUTHOR)}&${query}`,
  });
  return { statusCode: res.statusCode, body: res.json() as StatusListBody };
}

test("GET /api/clauded-docs?doc_status: rows and total are exactly the union of every token's stage match", async () => {
  const fixture = await createStatusFixture();
  const cases: Array<{ query: string; tokens: string[] }> = [
    { query: "doc_status=implementing", tokens: ["implementing"] },
    { query: "doc_status=implementing&doc_status=impl_review", tokens: ["implementing", "impl_review"] },
    { query: "doc_status=implementing,impl_review,impl_done", tokens: ["implementing", "impl_review", "impl_done"] },
    { query: "doc_status=implementing,%20impl_review&doc_status=impl_done", tokens: ["implementing", "impl_review", "impl_done"] },
    { query: "doc_status=doc_review", tokens: ["doc_review"] },
    { query: "doc_status=progress", tokens: ["progress"] },
    { query: "doc_status=open,done", tokens: ["open", "done"] },
    { query: "doc_status=done,done&doc_status=done", tokens: ["done"] },
  ];

  try {
    for (const { query, tokens } of cases) {
      const { statusCode, body } = await getStatusList(query);
      assert.strictEqual(statusCode, 200, `${query}: ${JSON.stringify(body)}`);

      const expected = fixture.filter((row) => tokens.some((token) => isStageMatched(token, row.stage)));
      assert.deepStrictEqual(
        body.rows.map((row) => row.id).sort(), expected.map((row) => row.id).sort(),
        `${query}: rows = union of token matches`,
      );
      assert.strictEqual(body.total, expected.length, `${query}: total is the filtered count`);
      assert.deepStrictEqual(body.filter.doc_status, tokens, `${query}: echo = de-duplicated tokens as sent`);
    }
  } finally {
    for (const row of fixture) await deleteDoc(app, row.id);
  }
});

test("GET /api/clauded-docs?doc_status: absent or empty-only means no filter", async () => {
  const fixture = await createStatusFixture();
  try {
    for (const query of ["", "doc_status=", "doc_status=,", "doc_status=&doc_status=%20"]) {
      const { statusCode, body } = await getStatusList(query);
      assert.strictEqual(statusCode, 200, `'${query}': ${JSON.stringify(body)}`);
      assert.strictEqual(body.total, fixture.length, `'${query}': every fixture row counted`);
      assert.strictEqual(body.filter.doc_status, null, `'${query}': echo null`);
    }
  } finally {
    for (const row of fixture) await deleteDoc(app, row.id);
  }
});

test("GET /api/clauded-docs?doc_status: pages partition the filtered set while total stays the filtered count", async () => {
  const fixture = await createStatusFixture();
  const inFlight = fixture.filter((row) => ["implementing", "impl_review", "impl_done"].includes(row.stage));
  const statusQuery = "doc_status=implementing,impl_review,impl_done&limit=2";

  try {
    const first = await getStatusList(`${statusQuery}&offset=0`);
    const second = await getStatusList(`${statusQuery}&offset=2`);
    assert.strictEqual(first.statusCode, 200);
    assert.strictEqual(second.statusCode, 200);

    assert.strictEqual(first.body.rows.length, 2, "first page honours limit");
    assert.strictEqual(first.body.total, inFlight.length);
    assert.strictEqual(second.body.total, inFlight.length);
    assert.deepStrictEqual(
      [...first.body.rows, ...second.body.rows].map((row) => row.id).sort(),
      inFlight.map((row) => row.id).sort(),
      "the two pages cover the filtered set with no overlap",
    );
  } finally {
    for (const row of fixture) await deleteDoc(app, row.id);
  }
});

test("GET /api/clauded-docs?doc_status: any unknown token rejects the whole request, ahead of limit/offset", async () => {
  const expected = {
    error: "invalid_param",
    param: "doc_status",
    allowed: ["doc_review", "implementing", "impl_review", "impl_done", "done", "progress", "open"],
  };
  for (const query of [
    "doc_status=bogus",
    "doc_status=implementing,bogus",
    "doc_status=implementing&doc_status=bogus",
    "doc_status=bogus&limit=abc&offset=-1",
  ]) {
    const res = await app.inject({ method: "GET", url: `/api/clauded-docs?${query}` });
    assert.strictEqual(res.statusCode, 400, query);
    const body = res.json() as typeof expected;
    assert.deepStrictEqual(
      { ...body, allowed: [...body.allowed].sort() }, { ...expected, allowed: [...expected.allowed].sort() }, query,
    );
  }
});

// expected_hash compare-and-set before any body work + group create order

async function createDocOrFail(label: string, extra: Record<string, unknown> = {}): Promise<{ id: number; content_hash: string }> {
  const title = makeTitle(label);
  const created = await postCreate(app, { title, author: "tester", html_body: makeHtmlBody(title), ...extra });
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  return created.body as { id: number; content_hash: string };
}

async function getFolderId(id: number): Promise<number | null> {
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}` });
  assert.strictEqual(res.statusCode, 200, res.body);
  return (res.json() as { folder_id: number | null }).folder_id;
}

test("PUT /api/clauded-docs/:id: a stale expected_hash answers 409 hash_conflict before the body is validated", async () => {
  const doc = await createDocOrFail("put-stale-invalid");
  const res = await app.inject({
    method: "PUT",
    url: `/api/clauded-docs/${doc.id}`,
    payload: { html_body: "<p>no doctype no title</p>", expected_hash: "0".repeat(64) },
  });
  assert.deepStrictEqual([res.statusCode, (res.json() as { error: unknown }).error], [409, "hash_conflict"]);
});

test("POST /api/clauded-docs/group: a request naming a missing id answers 404 and regroups none of the ids that exist", async () => {
  const [first, second] = [await createDocOrFail("group-missing-a"), await createDocOrFail("group-missing-b")];
  const missingId = 2_000_000_000;
  const res = await app.inject({ method: "POST", url: "/api/clauded-docs/group", headers: PAGE_HEADERS, payload: { member_ids: [first.id, second.id, missingId] } });
  assert.deepStrictEqual(
    [res.statusCode, res.json(), await getFolderId(first.id), await getFolderId(second.id)],
    [404, { error: "members_not_found", missing_ids: [missingId] }, null, null],
  );
});

test("POST /api/clauded-docs/group: a member pulled out of a two-member group leaves the other one ungrouped", async () => {
  const [pulled, left, outsider] = [await createDocOrFail("group-pull-a"), await createDocOrFail("group-pull-b"), await createDocOrFail("group-pull-c")];
  const first = await app.inject({ method: "POST", url: "/api/clauded-docs/group", headers: PAGE_HEADERS, payload: { member_ids: [pulled.id, left.id] } });
  assert.strictEqual(first.statusCode, 200, first.body);
  const res = await app.inject({ method: "POST", url: "/api/clauded-docs/group", headers: PAGE_HEADERS, payload: { member_ids: [pulled.id, outsider.id] } });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.deepStrictEqual(
    [await getFolderId(left.id), await getFolderId(pulled.id), await getFolderId(outsider.id)],
    [null, outsider.id, outsider.id],
  );
});
