// Integration tests for supersedes_id + archived/superseded default-exclusion
// semantics on /api/clauded-docs/*.
//
// Runner: node:test (built-in) via tsx — MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.supersedes.test.ts
//
// Coverage:
//   - POST with supersedes_id → predecessor doc_status auto-transitions to 'done'
//     via single-statement CTE (transactional, atomic)
//   - the X-Deprecation-Notice header invariant on the GET /api/clauded-docs default response
//     (include_archived unspecified → attached · =true → absent) — the header is kept as the obsolescence
//     notice for the ?include_archived alias itself
//   - PUT body containing supersedes_id is rejected 400 (immutable after POST)
//   - POST supersedes_id type validation (negative / non-existent id → 400)
//   - POST supersedes_id whose predecessor row cannot be read → 503
//   - a supersede that lands while the predecessor is being saved keeps its close
//
// Isolation contract:
//   - DB: real Postgres on /tmp socket (DATABASE_URL from .env) — every row this
//     suite creates is tagged with `superse-test-${uuid}-…` in the title so the
//     after() hook can scrub leaks regardless of mid-test crashes.
//   - FS: per-suite TWO tempdirs (dual root: HTML primary + vault MD companion)
//     — both rmSync'd in after().
//   - App: stripped Fastify instance with only clauded-docs routes; app.inject()
//     means no real port binding.
//   - Each test: try/finally cleanup of every seed doc via DELETE handler so
//     row+file go together. after() is a safety net for mid-test crashes.
//
// Out of scope (covered elsewhere):
//   - General CRUD happy-path / hash-conflict / structure validator
//     (clauded-docs.route.test.ts)
//   - search SQL builder (clauded-docs.search-sql.test.ts)
//   - HTML validator / sanitize policy (clauded-docs.html-validator.test.ts /
//     clauded-docs.sanitize.test.ts)
//
// All seed titles share a per-suite UUID marker (SUITE_MARKER) so no collision
// with existing rows. Cleanup uses LIKE on the marker.

import test, { after, before, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { resetDocsRootCache } from "../src/server/clauded-docs/storage.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const CLAUDED_DOCS_SUPERSE_HTML_DIR_PREFIX = "clauded-docs-superse-html-";

// ----- shared fixtures ------------------------------------------------------

// Per-suite marker — DB cleanup uses LIKE on this so other test suites + prod
// rows are never touched even if try/finally aborts mid-test.
const SUITE_MARKER = `superse-test-${randomUUID()}`;

let htmlSuiteRoot: string;
let app: FastifyInstance;

// Title generator — keeps the SUITE_MARKER prefix; per-test label discriminates
// concurrent test bodies.
function makeTitle(label: string): string {
  return `${SUITE_MARKER}-${label}-${randomUUID()}`;
}

// Minimal valid HTML body — varies per call so content_hash differs. Includes
// every element the structure validator requires: doctype, charset meta,
// head/title, body, <main> landmark, and an <h1> heading.
function makeHtmlBody(salt: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><p>본문 ${salt}</p></main></body>` +
    "</html>"
  );
}

// Convenience POST helper — returns {status, body} where body is the parsed JSON.
async function postCreate(
  appInst: FastifyInstance,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: unknown; headers: Record<string, unknown> }> {
  const res = await appInst.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload,
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

// Delete one row by id — best-effort, swallows any non-200 because cleanup must
// not throw inside try/finally (we still want subsequent cleanup to run).
async function deleteDoc(appInst: FastifyInstance, id: number): Promise<void> {
  try {
    await appInst.inject({ method: "DELETE", url: `/api/clauded-docs/${id}` });
  } catch {
    // best-effort cleanup — leaks caught by after() DB scrub.
  }
}

before(async () => {
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), CLAUDED_DOCS_SUPERSE_HTML_DIR_PREFIX));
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
    // Best-effort — app may already be closed.
  }
  try {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      DELETE FROM monitor.documents WHERE title LIKE ${`%${SUITE_MARKER}%`}
    `;
  } catch (error) {
    console.error("[supersedes-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  deleteTempDirectory(htmlSuiteRoot, CLAUDED_DOCS_SUPERSE_HTML_DIR_PREFIX);
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  resetDocsRootCache();
});

// ----- POST supersedes_id → predecessor auto-transition ----------------

test("POST supersedes_id → predecessor doc_status auto-transitions to 'done' (CTE atomic)", async () => {
  // Seed predecessor — POST's retired alias 'progress' is normalized to the first stage 'doc_review' when stored.
  // Verifies the doc_status='doc_review' → 'done' transition is applied as a single CTE statement.
  const predTitle = makeTitle("ac1-pred");
  const predHtml = makeHtmlBody(`${predTitle}-progress-body`);
  const predRes = await postCreate(app, {
    title: predTitle,
    doc_status: "progress",
    author: "tester",
    html_body: predHtml,
  });
  assert.strictEqual(predRes.status, 201, "predecessor POST 201");
  const pred = predRes.body as { id: number; doc_status: string; supersedes_id: number | null };
  assert.strictEqual(pred.doc_status, "doc_review", "POSTed alias normalises — predecessor starts at doc_status=doc_review");
  assert.strictEqual(pred.supersedes_id, null, "predecessor is chain root (supersedes_id=null)");

  let succId: number | null = null;
  try {
    // Seed successor pointing to predecessor — single-statement CTE transitions
    // predecessor in the same SQL execution.
    const succTitle = makeTitle("ac1-succ");
    const succHtml = makeHtmlBody(`${succTitle}-body`);
    const succRes = await postCreate(app, {
      title: succTitle,
      doc_status: "doc_review",
      author: "tester",
      html_body: succHtml,
      supersedes_id: pred.id,
    });
    assert.strictEqual(succRes.status, 201, "successor POST 201");
    const succ = succRes.body as { id: number; supersedes_id: number | null; doc_status: string };
    succId = succ.id;
    // Successor row stores the predecessor id verbatim.
    assert.strictEqual(succ.supersedes_id, pred.id, "successor.supersedes_id = pred.id");
    assert.strictEqual(succ.doc_status, "doc_review", "successor's own doc_status unaffected by CTE");

    // Re-fetch predecessor — its doc_status MUST now be 'done'.
    const refetched = await app.inject({
      method: "GET",
      url: `/api/clauded-docs/${pred.id}?format=html`,
    });
    assert.strictEqual(refetched.statusCode, 200, "predecessor re-fetch 200");
    const refetchedBody = refetched.json() as { id: number; doc_status: string };
    assert.strictEqual(
      refetchedBody.doc_status,
      "done",
      "predecessor doc_status auto-transitioned to 'done' via CTE",
    );
  } finally {
    // Cleanup order: successor first (FK ON DELETE SET NULL on predecessor,
    // so deleting either order is technically safe — but successor-first keeps
    // the chain visually clean).
    if (succId !== null) await deleteDoc(app, succId);
    await deleteDoc(app, pred.id);
  }
});

test("POST supersedes_id → the predecessor's close is credited to the superseding caller's model", async () => {
  const predRes = await postCreate(app, {
    title: makeTitle("actor-pred"),
    doc_status: "doc_review",
    author: "tester",
    html_body: makeHtmlBody(`actor-pred-${randomUUID()}`),
    last_status_model: "model-previous",
  });
  assert.strictEqual(predRes.status, 201, "predecessor POST 201");
  const predId = (predRes.body as { id: number }).id;

  let succId: number | null = null;
  try {
    const succRes = await postCreate(app, {
      title: makeTitle("actor-succ"),
      doc_status: "doc_review",
      author: "tester",
      html_body: makeHtmlBody(`actor-succ-${randomUUID()}`),
      supersedes_id: predId,
      last_status_model: "model-superseding",
    });
    assert.strictEqual(succRes.status, 201, "successor POST 201");
    succId = (succRes.body as { id: number }).id;

    const refetched = await app.inject({ method: "GET", url: `/api/clauded-docs/${predId}?format=html` });
    const pred = refetched.json() as { doc_status: string; last_status_model: string | null };
    assert.strictEqual(pred.doc_status, "done", "predecessor closed by the supersede");
    assert.strictEqual(pred.last_status_model, "model-superseding", "close credited to the superseding caller");
  } finally {
    if (succId !== null) await deleteDoc(app, succId);
    await deleteDoc(app, predId);
  }
});

/** Runs `act` once, when the next row update of monitor.documents is about to reach the database. */
function runBeforeRowUpdate(t: TestContext, act: () => Promise<void>): void {
  const { query } = pg.Pool.prototype;
  let hasRun = false;
  t.mock.method(pg.Pool.prototype, "query", async function (this: pg.Pool, ...args: unknown[]) {
    // the pool's only caller here is Prisma's pg adapter, which sends every query as a config object
    const { text } = args[0] as pg.QueryConfig;
    if (!hasRun && text.includes("UPDATE monitor.documents")) {
      hasRun = true;
      await act();
    }
    return Reflect.apply(query, this, args);
  });
}

describe("PUT /api/clauded-docs/:id: a supersede that lands between the save's row read and its row write keeps its close", () => {
  const rows = [
    { name: "the save names no status", named: {} },
    { name: "the save names the status it read", named: { doc_status: "doc_review", last_status_model: "model-saving" } },
  ];
  for (const row of rows) {
    test(row.name, async (t) => {
      const predRes = await postCreate(app, {
        title: makeTitle("race-pred"),
        doc_status: "doc_review",
        author: "tester",
        html_body: makeHtmlBody(`race-pred-${randomUUID()}`),
        last_status_model: "model-previous",
      });
      assert.strictEqual(predRes.status, 201, "predecessor POST 201");
      const pred = predRes.body as { id: number; content_hash: string };

      let succId: number | null = null;
      try {
        runBeforeRowUpdate(t, async () => {
          const succRes = await postCreate(app, {
            title: makeTitle("race-succ"),
            author: "tester",
            html_body: makeHtmlBody(`race-succ-${randomUUID()}`),
            supersedes_id: pred.id,
            last_status_model: "model-superseding",
          });
          assert.strictEqual(succRes.status, 201, "successor POST 201");
          succId = (succRes.body as { id: number }).id;
        });
        const saved = await app.inject({
          method: "PUT",
          url: `/api/clauded-docs/${pred.id}`,
          payload: { expected_hash: pred.content_hash, html_body: makeHtmlBody(`race-saved-${randomUUID()}`), ...row.named },
        });

        assert.strictEqual(saved.statusCode, 200, saved.body);
        assert.notStrictEqual(succId, null, "the supersede landed during the save");
        const refetched = await app.inject({ method: "GET", url: `/api/clauded-docs/${pred.id}?format=html` });
        const stored = refetched.json() as { content_hash: string; doc_status: string; last_status_model: string | null };
        const reply = saved.json() as typeof stored;
        assert.notStrictEqual(stored.content_hash, pred.content_hash, "the save's body is stored");
        assert.deepStrictEqual([stored.doc_status, stored.last_status_model], ["done", "model-superseding"]);
        assert.deepStrictEqual([reply.doc_status, reply.last_status_model], ["done", "model-superseding"], "the save's own answer says so");
      } finally {
        if (succId !== null) await deleteDoc(app, succId);
        await deleteDoc(app, pred.id);
      }
    });
  }
});

// ----- X-Deprecation-Notice header invariant -----

test("X-Deprecation-Notice header invariant on the GET /api/clauded-docs default response", async () => {
  // No row classification (no archived/superseded column) → seed-level exclusion is meaningless.
  // The include_archived toggle = backward-compat plumbing only (0 effect on the handleList response).
  // X-Deprecation-Notice header = kept as the obsolescence notice for the alias itself
  //   (attached on unspecified calls → absent on ?include_archived=true calls).
  // Verifies only the header invariant.
  const ac2Marker = `ac2-${randomUUID().slice(0, 8)}`;
  const seedTitle = makeTitle(`${ac2Marker}-seed`);

  const seedRes = await postCreate(app, {
    title: seedTitle,
    doc_status: "doc_review",
    author: "tester",
    html_body: makeHtmlBody(`${seedTitle}-body`),
  });
  assert.strictEqual(seedRes.status, 201, "seed POST 201");
  const seedId = (seedRes.body as { id: number }).id;

  try {
    // (a) Default call — no include_archived param. MUST attach X-Deprecation-Notice
    // header (alias obsolescence notice) + the seed is included in the response.
    // High limit so the LIMIT cap does not truncate the suite seed in a busy DB.
    const defaultRes = await app.inject({
      method: "GET",
      url: `/api/clauded-docs?limit=${200}`,
    });
    assert.strictEqual(defaultRes.statusCode, 200, "default GET 200");
    const defaultHeader = defaultRes.headers["x-deprecation-notice"];
    assert.strictEqual(
      typeof defaultHeader,
      "string",
      "X-Deprecation-Notice header attached on a response without include_archived",
    );
    assert.ok(
      typeof defaultHeader === "string" && defaultHeader.includes("include_archived=true"),
      `header text mentions include_archived=true (got: ${String(defaultHeader)})`,
    );
    const defaultBody = defaultRes.json() as { rows: Array<{ id: number; doc_status: string }> };
    const defaultIds = new Set(defaultBody.rows.map((r) => r.id));
    assert.ok(
      defaultIds.has(seedId),
      "the default response includes the seed (row classification exclusion is meaningless)",
    );

    // (b) Opt-in include_archived=true — NO deprecation header + the seed is included too.
    const inclRes = await app.inject({
      method: "GET",
      url: `/api/clauded-docs?limit=${200}&include_archived=true`,
    });
    assert.strictEqual(inclRes.statusCode, 200, "include_archived=true GET 200");
    assert.strictEqual(
      inclRes.headers["x-deprecation-notice"],
      undefined,
      "no X-Deprecation-Notice header when include_archived=true is explicit",
    );
    const inclBody = inclRes.json() as { rows: Array<{ id: number; doc_status: string }> };
    const inclIds = new Set(inclBody.rows.map((r) => r.id));
    assert.ok(inclIds.has(seedId), "the include_archived=true response includes the seed");
  } finally {
    await deleteDoc(app, seedId);
  }
});

// ----- PUT supersedes_id → 400 immutable -------------------------------

test("PUT body containing supersedes_id → 400 (immutable after POST)", async () => {
  // Setup chain: predecessor + successor (successor points to pred). Then try
  // to PUT a new supersedes_id onto the successor — must reject with 400 +
  // explicit immutability reason.
  const predTitle = makeTitle("ac6-pred");
  const predRes = await postCreate(app, {
    title: predTitle,
    author: "tester",
    html_body: makeHtmlBody(`${predTitle}-body`),
  });
  assert.strictEqual(predRes.status, 201, "predecessor POST 201");
  const pred = predRes.body as { id: number };

  let succId: number | null = null;
  try {
    const succTitle = makeTitle("ac6-succ");
    const succHtml = makeHtmlBody(`${succTitle}-body`);
    const succRes = await postCreate(app, {
      title: succTitle,
      author: "tester",
      html_body: succHtml,
      supersedes_id: pred.id,
    });
    assert.strictEqual(succRes.status, 201, "successor POST 201");
    const succ = succRes.body as { id: number; content_hash: string };
    succId = succ.id;

    // PUT attempt — include supersedes_id in body (value irrelevant — key
    // presence alone MUST trigger 400).
    const putRes = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${succ.id}`,
      payload: {
        html_body: makeHtmlBody(`${succTitle}-body-v2`),
        expected_hash: succ.content_hash,
        supersedes_id: pred.id, // even unchanged value triggers immutability
      },
    });
    assert.strictEqual(putRes.statusCode, 400, "PUT supersedes_id → 400");
    const putBody = putRes.json() as { error: string; reason: string };
    assert.strictEqual(putBody.error, "invalid_body", "error code = invalid_body");
    assert.match(
      putBody.reason,
      /supersedes_id is immutable after POST/,
      "reason explicitly cites immutability",
    );
    assert.match(
      putBody.reason,
      /Phase 2 AC6/,
      "reason cites the Phase 2 AC6 tag for grep-back traceability",
    );
  } finally {
    if (succId !== null) await deleteDoc(app, succId);
    await deleteDoc(app, pred.id);
  }
});

// ----- POST supersedes_id type validation (negative / non-existent) -----

test("POST supersedes_id=-1 → 400 'must be a positive integer'", async () => {
  // No cleanup needed — POST never reaches DB insert (rejected at parseCreateBody).
  const res = await postCreate(app, {
    title: makeTitle("ac7-neg"),
    author: "tester",
    html_body: makeHtmlBody("ac7-neg-body"),
    supersedes_id: -1,
  });
  assert.strictEqual(res.status, 400, "supersedes_id=-1 rejected");
  const body = res.body as { error: string; reason: string };
  assert.strictEqual(body.error, "invalid_body", "error code = invalid_body");
  assert.match(
    body.reason,
    /must be a positive integer/,
    "reason explicitly says 'must be a positive integer'",
  );
});

test("POST supersedes_id=99999999 (non-existent id) → 400 'does not reference an existing document'", async () => {
  // The exact id MUST be guaranteed non-existent. 99999999 is far above any
  // realistic row id. The probe SELECT returns zero
  // rows → handleCreate emits 400 invalid_body with FK reason.
  //
  // No cleanup needed — fetchAndValidatePredecessor halts before insert.
  const nonExistentId = 99999999;
  const res = await postCreate(app, {
    title: makeTitle("ac7-fk"),
    author: "tester",
    html_body: makeHtmlBody("ac7-fk-body"),
    supersedes_id: nonExistentId,
  });
  assert.strictEqual(res.status, 400, "non-existent supersedes_id rejected");
  const body = res.body as { error: string; reason: string };
  assert.strictEqual(body.error, "invalid_body", "error code = invalid_body");
  assert.match(
    body.reason,
    /does not reference an existing document/,
    "reason explicitly says 'does not reference an existing document'",
  );
  assert.ok(
    body.reason.includes(String(nonExistentId)),
    `reason echoes the bad id (${nonExistentId}) for diagnostic visibility`,
  );
});

// a create left without an answer never settles → the limit is what fails the test
test("POST supersedes_id whose predecessor row cannot be read → 503 database_unavailable", { timeout: 10_000 }, async (t) => {
  t.mock.method(pg.Pool.prototype, "query", () => Promise.reject(new Error("Connection terminated unexpectedly")));

  const res = await postCreate(app, {
    title: makeTitle("unread-pred"),
    author: "tester",
    html_body: makeHtmlBody("unread-pred-body"),
    supersedes_id: 1,
  });

  assert.deepStrictEqual([res.status, res.body], [503, { error: "database_unavailable" }]);
});

// ----- GET /:id successor lookup + groups chain/total fields (F34/F40) -------

test("GET /:id superseded_by_id + groups representative_supersedes_id/doc-totals", async () => {
  const predTitle = makeTitle("ac8-pred");
  const predRes = await postCreate(app, {
    title: predTitle,
    doc_status: "doc_review",
    author: "tester",
    html_body: makeHtmlBody(`${predTitle}-body`),
  });
  assert.strictEqual(predRes.status, 201, "predecessor POST 201");
  const pred = predRes.body as { id: number; superseded_by_id: number | null };
  // A POST response structurally has no successor → pinned to null.
  assert.strictEqual(pred.superseded_by_id, null, "POST response superseded_by_id=null");

  let succId: number | null = null;
  try {
    const succTitle = makeTitle("ac8-succ");
    const succRes = await postCreate(app, {
      title: succTitle,
      doc_status: "doc_review",
      author: "tester",
      html_body: makeHtmlBody(`${succTitle}-body`),
      supersedes_id: pred.id,
    });
    assert.strictEqual(succRes.status, 201, "successor POST 201");
    const succ = succRes.body as { id: number };
    succId = succ.id;

    const predGet = await app.inject({ method: "GET", url: `/api/clauded-docs/${pred.id}` });
    assert.strictEqual(predGet.statusCode, 200, "pred GET 200");
    const predBody = predGet.json() as { superseded_by_id: number | null };
    assert.strictEqual(predBody.superseded_by_id, succ.id, "pred.superseded_by_id = succ.id");

    const succGet = await app.inject({ method: "GET", url: `/api/clauded-docs/${succ.id}` });
    assert.strictEqual(succGet.statusCode, 200, "succ GET 200");
    const succBody = succGet.json() as {
      superseded_by_id: number | null;
      supersedes_id: number | null;
    };
    assert.strictEqual(succBody.superseded_by_id, null, "chain head superseded_by_id=null");
    assert.strictEqual(succBody.supersedes_id, pred.id, "chain head supersedes_id=pred.id");

    const groupsRes = await app.inject({
      method: "GET",
      url: "/api/clauded-docs/groups?limit=200",
    });
    assert.strictEqual(groupsRes.statusCode, 200, "groups GET 200");
    const groupsBody = groupsRes.json() as {
      total: number;
      doc_total: number;
      hidden_doc_total: number;
      groups: Array<{ representative_id: number; representative_supersedes_id: number | null }>;
    };
    // doc_total = per-document count → must be at least the per-group total (≥1 document per group).
    assert.ok(
      Number.isInteger(groupsBody.doc_total) && groupsBody.doc_total >= groupsBody.total,
      `doc_total (${groupsBody.doc_total}) is an integer >= group total (${groupsBody.total})`,
    );
    assert.ok(
      Number.isInteger(groupsBody.hidden_doc_total) &&
        groupsBody.hidden_doc_total >= 0 &&
        groupsBody.hidden_doc_total <= groupsBody.doc_total,
      `hidden_doc_total (${groupsBody.hidden_doc_total}) within [0, doc_total]`,
    );
    // An ungrouped row is its own 1-member group representative — checks the chain glyph source.
    const succGroup = groupsBody.groups.find((g) => g.representative_id === succ.id);
    assert.ok(succGroup !== undefined, "successor appears as its own group representative");
    assert.strictEqual(
      succGroup.representative_supersedes_id,
      pred.id,
      "representative_supersedes_id = pred.id",
    );
  } finally {
    if (succId !== null) await deleteDoc(app, succId);
    await deleteDoc(app, pred.id);
  }
});

test("every search hit names its revision chain's root, so revisions of one document can collapse into one row", async () => {
  // letters-only token → one lexeme under the 'simple' parser, unique to this run
  const word = randomUUID().replace(/-/g, "").replace(/\d/g, (d) => "ghijklmnop"[Number(d)]);
  const created: number[] = [];
  try {
    let supersedesId: number | undefined;
    for (const label of ["root", "rev1", "rev2"]) {
      const title = `${makeTitle(label)} ${word}`;
      const res = await postCreate(app, {
        title,
        doc_status: "doc_review",
        author: "tester",
        html_body: makeHtmlBody(`${title}-body`),
        ...(supersedesId === undefined ? {} : { supersedes_id: supersedesId }),
      });
      assert.strictEqual(res.status, 201, `${label} POST 201`);
      supersedesId = (res.body as { id: number }).id;
      created.push(supersedesId);
    }
    const loneTitle = `${makeTitle("lone")} ${word}`;
    const lone = await postCreate(app, {
      title: loneTitle,
      doc_status: "doc_review",
      author: "tester",
      html_body: makeHtmlBody(`${loneTitle}-body`),
    });
    assert.strictEqual(lone.status, 201, "lone POST 201");
    const loneId = (lone.body as { id: number }).id;
    created.push(loneId);

    const res = await app.inject({ method: "GET", url: `/api/clauded-docs/search?q=${word}&limit=50` });
    assert.strictEqual(res.statusCode, 200);
    const hits = (res.json() as { rows: Array<{ id: number; chain_root_id: number; supersedes_id: number | null }> }).rows;
    const byId = new Map(hits.map((h) => [h.id, h]));
    const [rootId, rev1Id, rev2Id] = created;

    assert.deepEqual(
      [rootId, rev1Id, rev2Id, loneId].map((id) => byId.get(id)?.chain_root_id),
      [rootId, rootId, rootId, loneId],
      "each revision points at the chain root; a document with no predecessor is its own root",
    );
    assert.deepEqual(
      [rootId, rev1Id, rev2Id].map((id) => byId.get(id)?.supersedes_id),
      [null, rootId, rev1Id],
    );
  } finally {
    for (const id of created.reverse()) await deleteDoc(app, id);
  }
});
