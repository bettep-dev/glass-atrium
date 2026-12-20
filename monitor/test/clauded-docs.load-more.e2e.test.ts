// E2E Playwright test — Load More pagination + stage chip + folder grouping + cascade + column width floor on screens/clauded-docs.jsx.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.load-more.e2e.test.ts
//
// DB: real Postgres — every seeded row tagged with the `load-more-test-${uuid}` marker; after() cleans up in bulk via LIKE.
// App: stripped Fastify (fastify-static + clauded-docs routes) on ephemeral port (no interference with production 16145) · Browser: Playwright chromium headless, NO mocking.
// Loud-fail when Chromium isn't installed — run `npx playwright install chromium` first (no in-test guard).

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, BrowserContext, Locator, Page } from "playwright";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { resetDocsRootCache } from "../src/server/clauded-docs/storage.js";
import { createBrowser } from "./lib/house-face.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";
import { getBelowFloorText } from "./lib/painted-text.js";
import { openPage } from "./lib/page-open.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const CLAUDED_DOCS_LOAD_MORE_HTML_DIR_PREFIX = "clauded-docs-load-more-html-";

// shared fixtures.

const SUITE_MARKER = `load-more-test-${randomUUID()}`;
// The page-origin hook gates the group routes: the monitor page sends same-origin fetch metadata, so the direct calls here do too.
const PAGE_HEADERS = { "sec-fetch-site": "same-origin" } as const;

// HERE = test directory — public/ is a sibling folder under the parent (repo root).
const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");

let htmlSuiteRoot: string;
let app: FastifyInstance;
let serverUrl: string;
let browser: Browser;

function makeTitle(label: string, idx: number): string {
  // idx → zero-padded to 3 digits (identifiable regardless of created_at desc when sorted)
  const padded = String(idx).padStart(3, "0");
  return `${SUITE_MARKER}-${label}-${padded}-${randomUUID().slice(0, 8)}`;
}

function makeHtmlBody(salt: string): string {
  return (
    "<!doctype html>" +
    '<html lang="ko">' +
    '<head><meta charset="utf-8"><title>x</title></head>' +
    `<body><main><h1>${salt}</h1><p>본문 ${salt}</p></main></body>` +
    "</html>"
  );
}

async function postCreate(payload: Record<string, unknown>): Promise<{ id: number; supersedes_id: number | null }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs",
    payload,
  });
  if (res.statusCode !== 201) {
    throw new Error(`POST failed: ${res.statusCode} ${res.payload}`);
  }
  const body = res.json() as { id: number; supersedes_id: number | null };
  return body;
}

async function deleteDoc(id: number): Promise<void> {
  try {
    await app.inject({ method: "DELETE", url: `/api/clauded-docs/${id}` });
  } catch {
    // best-effort cleanup
  }
}

before(async () => {
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), CLAUDED_DOCS_LOAD_MORE_HTML_DIR_PREFIX));
  process.env.CLAUDED_DOCS_HTML_ROOT = htmlSuiteRoot;
  resetDocsRootCache();

  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  await app.register(fastifyStatic, {
    root: PUBLIC_ROOT,
    prefix: "/",
    index: ["index.html"],
  });
  await registerClaudedDocsRoutes(app);
  await app.ready();
  // listen on ephemeral port — no interference with production 16145.
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  // address is in the "http://127.0.0.1:PORT" form — usable as is.
  serverUrl = address;
  // Compat with fastify versions whose address returns only ip:port — server.address() fallback.
  if (!/^https?:/.test(serverUrl)) {
    const sockAddr = app.server.address() as AddressInfo;
    serverUrl = `http://127.0.0.1:${sockAddr.port}`;
  }

  browser = await createBrowser();
});

after(async () => {
  try {
    if (browser) await browser.close();
  } catch {
    // best-effort
  }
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
    console.error("[load-more-test cleanup] DB scrub failed:", error);
  }
  await disconnectPrisma();
  deleteTempDirectory(htmlSuiteRoot, CLAUDED_DOCS_LOAD_MORE_HTML_DIR_PREFIX);
  delete process.env.CLAUDED_DOCS_HTML_ROOT;
  resetDocsRootCache();
});

// seeds isolated by SUITE_MARKER title — parallel suites' newer docs can push them past page 1 → find own rows via revealRowByTitle.
async function seedManyDocs(count: number, label: string): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const title = makeTitle(label, i);
    const body = makeHtmlBody(`${title}-body`);
    const res = await postCreate({
      title,
      author: "load-more-tester",
      html_body: body,
    });
    ids.push(res.id);
  }
  return ids;
}

// helper — wait for one /api/clauded-docs response triggered by a React state change + run the follow-up action.
//   · The fetch effect in screens/clauded-docs.jsx runs on React's next tick, so networkidle alone makes
//     synchronization race-prone (Playwright catches an idle window right after the click and returns before the fetch starts).
//   · Register waitForResponse right before the action → wait for click + response together via Promise.all → deterministic sync.
//   · The matcher predicate matches the production base path (`/api/clauded-docs`) + the caller predicate excludes side paths.
async function clickAndWaitForListResponse(
  page: Page,
  action: () => Promise<void>,
  predicate: (url: string) => boolean,
): Promise<void> {
  const respPromise = page.waitForResponse(
    (res) => {
      const url = res.url();
      // Match only the managed list/search endpoints — /:id, /search, /legacy excluded or matched separately.
      if (!url.includes("/api/clauded-docs")) return false;
      return predicate(url);
    },
    { timeout: 10_000 },
  );
  await Promise.all([respPromise, action()]);
}

// Show filter pick helper.
//   · Show trigger → menu → menuitemradio ('Open' / 'Done' / 'All') → calls /api/clauded-docs/groups + sends ?doc_status=.
//   · A change → currentOffset=0 reset → a response without the offset parameter is the reset-complete signal.
//   · Response path: managedData.groups[] normalized, then setLoadedRows.
async function pickDocStatus(page: Page, label: string): Promise<void> {
  await clickAndWaitForListResponse(
    page,
    async () => {
      await filterTrigger(page, "Show").click();
      // The item's accessible name is the label + per-group count → match a name starting with the label (exact misses because of the count).
      await page.getByRole("menu", { name: "Show" }).getByRole("menuitemradio", { name: new RegExp(`^✓?${label}\\b`) }).click();
    },
    (url) => !url.includes("offset="),
  );
}

// the page's own filter bar → its triggers, never the Load More "Show N more" button
function filterTrigger(page: Page, axis: "Show" | "Audience") {
  return page.getByRole("group", { name: "Document filters" }).locator(".filter-trigger", { hasText: axis });
}

// helper — Load More button locator. aria-label `Show ${N} more` (N = formatIntCD with commas) —
// matched with a ^Show regex to distinguish it from the loading label 'Loading more'.
function loadMoreButton(page: Page) {
  return page.getByRole("button", { name: /^Show [\d,]+ more$/ });
}

// helper — a test's own row by its unique seed title, paging with Load More until it renders.
//   · other test files share this DB and insert newer docs concurrently → an own row can sit past page 1.
async function revealRowByTitle(page: Page, title: string, rowSelector = "tr.doc-row"): Promise<Locator> {
  const row = page.locator(rowSelector, { hasText: title }).first();
  const loadMore = loadMoreButton(page);
  while ((await row.count()) === 0 && (await loadMore.isVisible())) {
    await clickAndWaitForListResponse(
      page,
      async () => { await loadMore.click(); },
      (url) => url.includes("/groups") && url.includes("offset="),
    );
    await page.getByRole("button", { name: "Loading more" }).waitFor({ state: "hidden" });
  }
  await row.waitFor({ state: "visible" });
  return row;
}

// helper — count visible 'doc-row' rows.
async function countVisibleRows(page: Page): Promise<number> {
  return await page.locator("tr.doc-row").count();
}

// helper — wait until the DOM's doc-row count reaches minCount (React re-render flush).
//   · Even after waitForResponse, React batching takes one more tick until setLoadedRows lands.
//   · Polling via waitForFunction — deterministic + explicit timeout (race-free).
async function waitForRowCountAtLeast(page: Page, minCount: number): Promise<void> {
  await page.waitForFunction(
    (n) => document.querySelectorAll("tr.doc-row").length >= n,
    minCount,
    { timeout: 10_000 },
  );
}

// helper — wait until the DOM's doc-row count drops to maxCount or below (verifies page shrink on filter reset).
//   · Used to catch the moment the accumulated rows are cleared to ≤ maxCount after clicking the 'All' chip.
async function waitForRowCountAtMost(page: Page, maxCount: number): Promise<void> {
  await page.waitForFunction(
    (n) => document.querySelectorAll("tr.doc-row").length <= n,
    maxCount,
    { timeout: 10_000 },
  );
}

// helper — titles of the rendered ledger rows carrying a label (a repeated group renders its title twice)
async function getRowTitles(page: Page, label: string): Promise<string[]> {
  return await page.evaluate(
    (fragment) =>
      Array.from(document.querySelectorAll("tr.doc-row .doc-title-text"), (el) => el.textContent ?? "")
        .filter((text) => text.includes(fragment)),
    label,
  );
}

// load-more: 60 seeds → initial 50 + Load More click → 60.

test("load-more: 60 seeds → initial 50 visible + Load More button → click → 60 visible", async () => {
  const ids = await seedManyDocs(60, "ac3lm");
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      // Enter the screen — hash router screen id 'clauded-docs' (same as the app.jsx NAV item id · '#clauded-docs' pattern).
      // app.jsx parseHashScreen compares the raw hash with NAV.id as is — a prefix like '#screen-clauded-docs' falls back to dashboard.
      // default 'Open' filter — 60 open seeds guarantee a full page 1 plus a Load More, whoever owns its rows.
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });

      // First fetch — limit=50 → 50 rows visible (total groups ≥ 60 → first page 50).
      await waitForRowCountAtLeast(page, 50);
      const initialRowCount = await countVisibleRows(page);
      assert.strictEqual(initialRowCount, 50, `initial render shows 50 rows (got ${initialRowCount})`);

      // Check the Load More button shows — aria-label `Show ${N} more`.
      const loadMoreBtn = loadMoreButton(page);
      await loadMoreBtn.waitFor({ state: "visible" });

      // Click → offset=50 fetch → extra rows appended. Wait for click + response together via Promise.all.
      await clickAndWaitForListResponse(
        page,
        async () => { await loadMoreBtn.click(); },
        (url) => url.includes("offset=50"),
      );
      // Poll until React batching lands setLoadedRows.
      await waitForRowCountAtLeast(page, 60);
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// filter-reset: changing the doc_status filter after Load More → offset=0 reset.

test("filter-reset: changing the doc_status chip after Load More accumulates → page reset (offset=0) + only the first page shown", async () => {
  const ids = await seedManyDocs(60, "ac3reset");
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });

      // default 'Open' filter — 60 open seeds guarantee a full page 1 plus a Load More, whoever owns its rows.
      await waitForRowCountAtLeast(page, 50);

      // Load More click → accumulated ≥60. Sync click + offset=50 response via Promise.all.
      const loadMoreBtn = loadMoreButton(page);
      await loadMoreBtn.waitFor({ state: "visible" });
      await clickAndWaitForListResponse(
        page,
        async () => { await loadMoreBtn.click(); },
        (url) => url.includes("offset=50"),
      );
      await waitForRowCountAtLeast(page, 60);

      // Change the filter with the 'All' chip → offset reset + new first-50 fetch.
      // The accumulated 60+ rows must disappear and at most 50 rows show (evidence of the reset).
      // pickDocStatus waits for a response without offset → reset-complete signal.
      // a reset that lands one render late still fires a stale offset=50 request first, which the row count alone cannot see
      const offsetRequests: string[] = [];
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname.endsWith("/api/clauded-docs/groups") && url.searchParams.has("offset")) {
          offsetRequests.push(url.search);
        }
      });
      await pickDocStatus(page, "All");
      await waitForRowCountAtMost(page, 50);
      assert.deepStrictEqual(offsetRequests, [], "the chip change requests only the first page");
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// load-more under a concurrent writer: offset paging shifts by one → page 2 repeats page 1's last group
test("load-more: a doc created between page 1 and Load More still renders every group once with no duplicate React keys", async () => {
  const ids = await seedManyDocs(60, "ac3shift");
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    const keyWarnings: string[] = [];
    page.on("console", (msg) => {
      if (msg.text().includes("same key")) keyWarnings.push(msg.text());
    });
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await waitForRowCountAtLeast(page, 50);

      const interleavedDoc = await postCreate({
        title: makeTitle("ac3shift-interleaved", 0),
        author: "load-more-tester",
        html_body: makeHtmlBody("ac3shift-interleaved"),
      });
      ids.push(interleavedDoc.id);

      const loadMoreBtn = loadMoreButton(page);
      await loadMoreBtn.waitFor({ state: "visible" });
      await clickAndWaitForListResponse(
        page,
        async () => { await loadMoreBtn.click(); },
        (url) => url.includes("offset=50"),
      );
      await waitForRowCountAtLeast(page, 60);

      const seededTitles = await getRowTitles(page, "ac3shift");
      assert.strictEqual(
        new Set(seededTitles).size,
        seededTitles.length,
        `a group repeated across the shifted page renders once (${seededTitles.length} rows, ${new Set(seededTitles).size} unique)`,
      );
      assert.deepStrictEqual(keyWarnings, [], "no duplicate React keys after Load More");
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// superseded-drawer: selecting a doc with a predecessor → version-history section shown.
// T-DOC-3 — the predecessor panel switched to a collapsed-by-default <details> "Version history" (progressive disclosure).
//   Collapsed: <details> exists in the DOM but its children aren't visible → check the predecessor shows after expanding.

test("superseded-drawer: selecting a doc with supersedes_id → expanding the collapsed-by-default 'Version history' section in the meta sidebar shows the previous revision", async () => {
  // chain: predecessor (final) + successor (draft + supersedes_id=pred.id) — CTE
  // transitions the predecessor to superseded.
  const predTitle = makeTitle("ac3-pred", 0);
  const succTitle = makeTitle("ac3-succ", 0);
  const predRes = await postCreate({
    title: predTitle,
    author: "load-more-tester",
    html_body: makeHtmlBody(predTitle),
  });
  const succRes = await postCreate({
    title: succTitle,
    author: "load-more-tester",
    html_body: makeHtmlBody(succTitle),
    supersedes_id: predRes.id,
  });
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      // default 'Open' filter — the successor can sit past page 1 → revealRowByTitle below.
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // Click the successor row → enter the fullscreen viewer → meta sidebar shown.
      const succRow = await revealRowByTitle(page, succTitle);
      await succRow.click();

      // (a) viewer meta sidebar — the 'Version history' <details> section of DocMetaPanelCD → PredecessorPanelCD is PRESENT.
      const versionHistory = page.locator("details.doc-version-history");
      await versionHistory.waitFor({ state: "attached" });
      await versionHistory.getByText("Version history", { exact: false }).waitFor({ state: "visible" });

      // (b) check collapsed-by-default (T-DOC-3 progressive disclosure) — no open attribute → predecessor not visible.
      assert.strictEqual(
        await versionHistory.evaluate((el) => (el as HTMLDetailsElement).open),
        false,
        "Version history <details> is collapsed by default (open=false)",
      );
      await assert.rejects(
        page.getByText(predTitle, { exact: false }).waitFor({ state: "visible", timeout: 1000 }),
        "the predecessor title is not visible while collapsed",
      );

      // (c) expand (click summary) → predecessor revision content shown — verifies fetch + display (keeps coverage).
      //   The 'Previous' label is the .doc-revision-predecessor span — exact match separates it from the 'View previous →' button.
      await versionHistory.locator("summary").click();
      await versionHistory.getByText("Previous", { exact: true }).waitFor({ state: "visible" });
      await page.getByText(predTitle, { exact: false }).waitFor({ state: "visible" });
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(succRes.id);
    await deleteDoc(predRes.id);
  }
});

// cascade-doc-status: PUT doc_status → folder cascade → after list reload, sibling docs all 'done'.

test("cascade-doc-status: folder group cascade — PUT doc_status=done on B → server cascade → sibling C also updated to done", async () => {
  // A server PUT requires expected_hash + body fields (parseUpdateBody @ routes/clauded-docs.ts).
  // So the cascade trigger is performed through a real edit flow (body resend + hash check).
  // Steps:
  //   1) create root anchor A (folder_id=NULL) — A.id is the folder_id root value.
  //   2) create siblings B/C — folder_id=A.id (POST body folder_id supported · FK checked on server INSERT).
  //   3) GET B → obtain B's expected_hash + body.
  //   4) PUT B { html_body=original, expected_hash, doc_status=done } → server cascade SQL:
  //      WHERE id=B OR folder_id=(SELECT folder_id FROM target WHERE folder_id IS NOT NULL)
  //      → B + C with the same folder_id=A.id updated together (A has folder_id=NULL, so not in the cascade).
  //   5) UI refresh + stage chip='Done' → check B + C visible, A not visible (stays doc_review).
  // Mutating folder_id via PUT is out of this cycle's scope — server parseUpdateBody ignores folder_id (silent ignore).

  const aTitle = makeTitle("acc-anchor-A", 0);
  const bTitle = makeTitle("acc-sibling-B", 0);
  const cTitle = makeTitle("acc-sibling-C", 0);

  // raw body cache — the server strips doctype + charset on storage (missing from the DOMPurify whitelist).
  // The GET response body is the sanitized form → resending it on PUT yields 400 html_structure_invalid.
  // So keep the raw body from POST time as is + reuse it on PUT (baseline preserved).
  const bRawBody = makeHtmlBody(bTitle);
  // The PUT body must change a little — avoids the server handleUpdateHtmlBody no-op short-circuit
  // (cascadeAfterRowUpdate is skipped when hash and audience are unchanged). A trailing <p> keeps the meaning and changes only the hash.
  const bRawBodyForPut = bRawBody.replace("</main>", "<p data-rev=\"2\">cascade trigger</p></main>");

  // 1) anchor A — folder_id unspecified → NULL · A.id acts as the root value of the sibling group.
  const aRes = await postCreate({
    title: aTitle,    author: "cascade-tester", html_body: makeHtmlBody(aTitle),
  });

  // 2) siblings B/C — folder_id=aRes.id (POST body folder_id supported).
  const bRes = await postCreate({
    title: bTitle,    author: "cascade-tester", html_body: bRawBody,
    folder_id: aRes.id,
  });
  const cRes = await postCreate({
    title: cTitle,    author: "cascade-tester", html_body: makeHtmlBody(cTitle),
    folder_id: aRes.id,
  });

  try {
    // 3) GET B → obtain content_hash (for the PUT expected_hash check — the body itself is sanitized and can't be reused).
    const getBRes = await app.inject({ method: "GET", url: `/api/clauded-docs/${bRes.id}` });
    assert.strictEqual(getBRes.statusCode, 200, `GET B succeeded (got ${getBRes.statusCode})`);
    const bDoc = getBRes.json() as { content_hash: string; folder_id: number | null };
    assert.strictEqual(bDoc.folder_id, aRes.id, "B's folder_id matches A.id");

    // 4) PUT B doc_status=done — modified POST body (baseline preserved + hash differs → avoids the no-op skip) + doc_status → triggers the cascade.
    const cascadeRes = await app.inject({
      method: "PUT",
      url: `/api/clauded-docs/${bRes.id}`,
      payload: {
        html_body: bRawBodyForPut,
        expected_hash: bDoc.content_hash,
        doc_status: "done",
      },
    });
    assert.strictEqual(cascadeRes.statusCode, 200,
      `PUT cascade succeeded (got ${cascadeRes.statusCode}: ${cascadeRes.payload})`);

    // 5) Confirm the server-side cascade — directly check that GET C's doc_status is done (server contract guaranteed before entering the UI).
    const getCRes = await app.inject({ method: "GET", url: `/api/clauded-docs/${cRes.id}` });
    assert.strictEqual(getCRes.statusCode, 200, `GET C succeeded`);
    const cDoc = getCRes.json() as { doc_status: string };
    assert.strictEqual(cDoc.doc_status, "done",
      "C (sibling) cascaded — the server SQL also updates siblings with folder_id=A.id");

    // 6) Verify UI visibility — with the 'Done' chip filter, B + C shown; A stays doc_review and is not visible.
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });

      // default 'Open' filter — wait for the initial list before switching chips.
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // 'Done' chip → calls /groups?doc_status=done → only groups in the done state are visible.
      await pickDocStatus(page, "Done");

      // B + C visible under the done filter — confirms the server cascade shows in the UI.
      // But B/C share the same folder_id, so it is 1 group (representative_id=B or C — by created_at DESC) → 1 row visible.
      // So seeing the row of just 'one of the two' is consistent with the group representative.
      const bRow = page.locator("tr.doc-row", { hasText: bTitle });
      const cRow = page.locator("tr.doc-row", { hasText: cTitle });
      // One of the two is shown as the group representative (DISTINCT ON folder_id · created_at DESC) — C was created more recently → C is the representative.
      await revealRowByTitle(page, cTitle);
      const bVisible = await bRow.count();
      const cVisible = await cRow.count();
      assert.ok(cVisible > 0,
        `C (cascade target sibling) row visible — group representative (created_at DESC) — got cVisible=${cVisible}`);
      assert.strictEqual(bVisible, 0,
        `B is not the group representative — only 1 sibling representative of the same folder surfaces (DISTINCT ON folder_id)`);

      // A has folder_id=NULL · not cascaded → stays doc_review → not visible under the done filter.
      const aRow = page.locator("tr.doc-row", { hasText: aTitle });
      const aVisibleCount = await aRow.count();
      assert.strictEqual(aVisibleCount, 0,
        `A (folder_id=NULL · not in the cascade) is not visible under the done filter — stays doc_review`);
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(cRes.id);
    await deleteDoc(bRes.id);
    await deleteDoc(aRes.id);
  }
});

// Group lifecycle e2e — POST /group · POST /ungroup · PATCH /:id/move-group + auto-ungroup trigger + UI cascade/toast regressions.
// Isolated seed + try/finally cleanup — 0 production mutations · the SUITE_MARKER UUID is the spine of the after() scrub LIKE match.

// helper — toggle a row checkbox (adds to multi-select). Matched by row title.
//   · GroupActionBarCD's selectionSize ≥ 2 → triggers "Group" enabled.
//   · The checkbox click is separated from row select via stopPropagation.
async function checkRowByTitle(page: Page, title: string): Promise<void> {
  // When a group is expanded the representative renders in both the root and member rows → narrowed to one for strict mode
  // with .first() (DOM order = root) — selection is by doc id, so either row's checkbox is the same.
  const row = await revealRowByTitle(page, title);
  // Checkbox inside the row — aria-label=`Select ${title}`.
  await row.getByRole("checkbox", { name: `Select ${title}`, exact: true }).check();
}

// helper — click the group action bar's "Group" button + wait for the POST /group response.
//   · GroupActionBarCD — 'role="toolbar" aria-label="Bulk group actions"' scope.
//   · After the response, wait through triggerRefresh → /groups GET → list reload.
async function clickGroupCreateButton(page: Page): Promise<void> {
  const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
  const btn = toolbar.getByRole("button", { name: "Group", exact: true });
  await btn.waitFor({ state: "visible" });
  // Wait for the POST /group response + the following list refresh response — Promise.all chain.
  await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes("/api/clauded-docs/group") &&
              !res.url().includes("/groups") &&
              res.request().method() === "POST",
      { timeout: 10_000 },
    ),
    btn.click(),
  ]);
}

// helper — click the group action bar's "Ungroup" button + wait for the POST /ungroup response.
async function clickUngroupButton(page: Page): Promise<void> {
  const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
  const btn = toolbar.getByRole("button", { name: "Ungroup", exact: true });
  await btn.waitFor({ state: "visible" });
  await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes("/api/clauded-docs/ungroup") &&
              res.request().method() === "POST",
      { timeout: 10_000 },
    ),
    btn.click(),
  ]);
}

// helper — click the group root row's toggle (expand member rows) + wait for the member list fetch.
//   · On expand, GroupMembersRowsCD calls /api/clauded-docs?folder_id=X.
async function expandGroup(page: Page, rootTitle: string): Promise<void> {
  const rootRow = await revealRowByTitle(page, rootTitle, "tr.doc-row.is-group-root");
  const toggleBtn = rootRow.locator("button.doc-group-toggle").first();
  await toggleBtn.waitFor({ state: "visible" });
  await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes("/api/clauded-docs") &&
              res.url().includes("folder_id=") &&
              res.request().method() === "GET",
      { timeout: 10_000 },
    ),
    toggleBtn.click(),
  ]);
}

// helper — direct POST /api/clauded-docs/group (pre-seed skipping the server contract).
//   · Used to set up an isolated group before entering the UI — avoids the setup cost of a separate scenario.
async function postGroup(memberIds: number[]): Promise<{ folder_id: number; member_count: number }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs/group",
    headers: PAGE_HEADERS,
    payload: { member_ids: memberIds },
  });
  if (res.statusCode !== 200) {
    throw new Error(`POST /group failed: ${res.statusCode} ${res.payload}`);
  }
  return res.json() as { folder_id: number; member_count: number };
}

// helper — single GET → check folder_id (for auto-ungroup verification).
async function getDocFolderId(id: number): Promise<number | null> {
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}` });
  if (res.statusCode !== 200) {
    throw new Error(`GET ${id} failed: ${res.statusCode}`);
  }
  const body = res.json() as { folder_id: number | null };
  return body.folder_id;
}

// group-create: 3 docs multi-select → POST /group → root + member_count badge.

test("group-create: multi-select 3 isolated docs → click 'Group' → POST /group → folder_id formed + member_count badge visible", async () => {
  // 3 isolated seeds — SUITE_MARKER title for the after() scrub; checkRowByTitle pages to each.
  const titles = [
    makeTitle("acg-grp-A", 0),
    makeTitle("acg-grp-B", 0),
    makeTitle("acg-grp-C", 0),
  ];
  const ids: number[] = [];
  for (const t of titles) {
    const r = await postCreate({
      title: t,      author: "group-tester", html_body: makeHtmlBody(t),
    });
    ids.push(r.id);
  }
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // Multi-select 3 docs — toggle checkboxes (selection_count = 3 → canGroup enabled).
      for (const t of titles) await checkRowByTitle(page, t);

      // Check the selection_count display — "3 selected".
      const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
      await toolbar.getByText("3 selected", { exact: true }).waitFor({ state: "visible" });

      // The browser issues the list reload by itself right after the POST response (performGroupCreate → triggerRefresh).
      // So hanging this wait 'after' the press misses an already arrived response — Playwright doesn't replay events
      // that passed before the listener attached, so losing that window turns red after waiting 10 seconds even though the product
      // is fine. Retrying can't fix it: POST /group changes state, so pressing again groups twice.
      // Attach first · press · wait afterwards — the same order refreshMap uses on the architecture side.
      const listReloaded = page.waitForResponse(
        (res) => res.url().includes("/api/clauded-docs/groups") &&
                res.request().method() === "GET" &&
                !res.url().includes("offset="),
        { timeout: 10_000 },
      );

      // Trigger POST /group.
      await clickGroupCreateButton(page);

      // After the response, list refresh — /groups endpoint called again + group representative row updated.
      // member_count_badge visible — the root row (server: latest by created_at DESC = C) shows "+2" (3-1=2 additional members).
      await listReloaded;

      // C (latest by created_at DESC) is the group representative — check the member_count_badge shows.
      const cRow = await revealRowByTitle(page, titles[2], "tr.doc-row.is-group-root");
      // member count badge = shared Badge(role="count") → .pill--count inside the [data-doc-member-count] wrapper.
      //   Scoped to the group-root row → no collision with other count pills on the page.
      const badge = cRow.locator("[data-doc-member-count] .pill--count");
      await badge.waitFor({ state: "visible" });
      const badgeText = await badge.textContent();
      assert.strictEqual(badgeText, "+2",
        `member_count badge "+2" shown — root + 2 additional members of the 3-doc group (got "${badgeText}")`);

      // Toast "Grouped 3" surfaces — verified within the TOAST_DURATION_MS_CD=3200 ms window.
      const toast = page.locator(".doc-toast.ok", { hasText: "Grouped 3" });
      await toast.waitFor({ state: "visible", timeout: 3000 });

      // Server-side check — all 3 docs share the same folder_id (latest = C.id is the root).
      const folderC = await getDocFolderId(ids[2]);
      assert.strictEqual(folderC, ids[2], `C is the root (folder_id == its own id)`);
      const folderA = await getDocFolderId(ids[0]);
      const folderB = await getDocFolderId(ids[1]);
      assert.strictEqual(folderA, ids[2], `A's folder_id = C.id`);
      assert.strictEqual(folderB, ids[2], `B's folder_id = C.id`);
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// ungroup: pre-seed 2-doc group → multi-select → POST /ungroup → folder_id NULL.

test("ungroup: 2-doc grouped pre-seed → multi-select → click 'Ungroup' → POST /ungroup → folder_id NULL verified", async () => {
  const aTitle = makeTitle("acg-ungrp-A", 0);
  const bTitle = makeTitle("acg-ungrp-B", 0);
  const aRes = await postCreate({
    title: aTitle,    author: "ungroup-tester", html_body: makeHtmlBody(aTitle),
  });
  const bRes = await postCreate({
    title: bTitle,    author: "ungroup-tester", html_body: makeHtmlBody(bTitle),
  });
  // Pre-seed the group — call the server contract directly before entering the UI (avoids setup cost).
  await postGroup([aRes.id, bRes.id]);
  try {
    // sanity — right after the group forms, both folder_ids match.
    const beforeA = await getDocFolderId(aRes.id);
    const beforeB = await getDocFolderId(bRes.id);
    assert.ok(beforeA !== null && beforeA === beforeB,
      `pre-seed group sanity — A.folder_id (${beforeA}) === B.folder_id (${beforeB}) !== NULL`);

    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // Expand the group root row (B = latest) → A member visible (multi-select possible).
      // Toggling only the root row's checkbox also makes the server ungroup per row.
      // → to ungroup both, expand → A must be selected too.
      // Simplification — selecting only the root row makes the server NULL just that row's folder_id →
      // A, the remaining 1 member, fires the auto-ungroup trigger → A also becomes NULL automatically.
      // This scenario aims to verify an explicit multi-select ungroup, so expand and check both.
      await expandGroup(page, bTitle);

      // Multi-select both.
      await checkRowByTitle(page, bTitle);
      await checkRowByTitle(page, aTitle);

      // Check "2 selected".
      const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
      await toolbar.getByText("2 selected", { exact: true }).waitFor({ state: "visible" });

      // Trigger POST /ungroup.
      await clickUngroupButton(page);

      // Toast "Ungrouped 2" — auto_ungrouped_ids is empty, so no extra note.
      const toast = page.locator(".doc-toast.ok", { hasText: "Ungrouped 2" });
      await toast.waitFor({ state: "visible", timeout: 3000 });

      // Server-side check — both folder_ids NULL.
      const afterA = await getDocFolderId(aRes.id);
      const afterB = await getDocFolderId(bRes.id);
      assert.strictEqual(afterA, null, `A.folder_id set to NULL`);
      assert.strictEqual(afterB, null, `B.folder_id set to NULL`);
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(bRes.id);
    await deleteDoc(aRes.id);
  }
});

// move-group: 2 groups → PATCH /:id/move-group → folder_id moved + auto-ungroup.
//   · Server-only surface (no screen entry point) → verified directly via app.inject — same approach as the auto-ungroup scenario.

test("move-group: 2 groups (2 docs each) → PATCH /move-group → member moved + auto-ungroup source trigger + self-move 400", async () => {
  // group A: a1 + a2 (a2 is latest = root) · group B: b1 + b2 (b2 is latest = root).
  const a1Title = makeTitle("acg-mv-A1", 0);
  const a2Title = makeTitle("acg-mv-A2", 0);
  const b1Title = makeTitle("acg-mv-B1", 0);
  const b2Title = makeTitle("acg-mv-B2", 0);
  const a1Res = await postCreate({
    title: a1Title,    author: "move-tester", html_body: makeHtmlBody(a1Title),
  });
  const a2Res = await postCreate({
    title: a2Title,    author: "move-tester", html_body: makeHtmlBody(a2Title),
  });
  const b1Res = await postCreate({
    title: b1Title,    author: "move-tester", html_body: makeHtmlBody(b1Title),
  });
  const b2Res = await postCreate({
    title: b2Title,    author: "move-tester", html_body: makeHtmlBody(b2Title),
  });
  await postGroup([a1Res.id, a2Res.id]);
  await postGroup([b1Res.id, b2Res.id]);
  try {
    // sanity — A's root = a2.id, B's root = b2.id (most recent created_at).
    const a1Folder = await getDocFolderId(a1Res.id);
    assert.strictEqual(a1Folder, a2Res.id, `a1.folder_id = a2.id (a2 is the root)`);

    // PATCH a1 → group B (target root = b2.id).
    const moveRes = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/${a1Res.id}/move-group`,
      payload: { target_group_root_id: b2Res.id },
    });
    assert.strictEqual(moveRes.statusCode, 200,
      `PATCH /move-group succeeded (got ${moveRes.statusCode}: ${moveRes.payload})`);
    const moveBody = moveRes.json() as {
      moved_id: number;
      from_folder_id: number | null;
      to_folder_id: number;
      auto_ungrouped_id: number | null;
    };
    assert.strictEqual(moveBody.moved_id, a1Res.id, `moved_id = a1`);
    assert.strictEqual(moveBody.from_folder_id, a2Res.id, `from_folder_id = source root (a2)`);
    assert.strictEqual(moveBody.to_folder_id, b2Res.id, `to_folder_id = target root (b2)`);
    // Source group A has 1 remaining member (a2) — the 1-member auto-ungroup trigger fires.
    assert.strictEqual(moveBody.auto_ungrouped_id, a2Res.id,
      `auto_ungrouped_id = the source's remaining 1 member (a2)`);

    // Server-side check — a1.folder_id = b2.id (moved), a2.folder_id = NULL (auto-ungroup).
    const a1After = await getDocFolderId(a1Res.id);
    const a2After = await getDocFolderId(a2Res.id);
    assert.strictEqual(a1After, b2Res.id, `a1's folder_id moved = b2.id`);
    assert.strictEqual(a2After, null, `a2 (the source's 1 remaining) auto-ungrouped → NULL`);

    // Group B kept + a1 joins — b1, b2 folder_ids unchanged.
    const b1After = await getDocFolderId(b1Res.id);
    const b2After = await getDocFolderId(b2Res.id);
    assert.strictEqual(b1After, b2Res.id, `b1's folder_id unchanged = b2.id`);
    assert.strictEqual(b2After, b2Res.id, `b2 is still the root (itself)`);

    // self-move rejected — target_group_root_id == :id → 400 invalid_body.
    const selfRes = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/${b2Res.id}/move-group`,
      payload: { target_group_root_id: b2Res.id },
    });
    assert.strictEqual(selfRes.statusCode, 400,
      `self-move 400 invalid_body (got ${selfRes.statusCode})`);
  } finally {
    await deleteDoc(a1Res.id);
    await deleteDoc(a2Res.id);
    await deleteDoc(b1Res.id);
    await deleteDoc(b2Res.id);
  }
});

// auto-ungroup: 3-doc group → ungroup 2 → the remaining 1 doc automatically gets folder_id NULL.

test("auto-ungroup: 3-doc group → POST /ungroup on 2 members → remaining 1 member automatically gets folder_id NULL (trigger)", async () => {
  // Verify the server contract directly — only checks the trigger fires, without entering the UI.
  // Separate from the UI scenario (ACG-ungroup) — auto-ungroup is pure server-side behaviour.
  const titles = [
    makeTitle("acg-auto-A", 0),
    makeTitle("acg-auto-B", 0),
    makeTitle("acg-auto-C", 0),
  ];
  const ids: number[] = [];
  for (const t of titles) {
    const r = await postCreate({
      title: t,      author: "auto-ungroup-tester", html_body: makeHtmlBody(t),
    });
    ids.push(r.id);
  }
  const grpRes = await postGroup(ids);
  try {
    // sanity — all 3 docs have folder_id = grpRes.folder_id (= latest = C.id).
    assert.strictEqual(grpRes.folder_id, ids[2], `group root = C (latest)`);
    const aFolder = await getDocFolderId(ids[0]);
    const bFolder = await getDocFolderId(ids[1]);
    const cFolder = await getDocFolderId(ids[2]);
    assert.strictEqual(aFolder, ids[2], `A.folder_id = C.id`);
    assert.strictEqual(bFolder, ids[2], `B.folder_id = C.id`);
    assert.strictEqual(cFolder, ids[2], `C.folder_id = C.id (self-root)`);

    // Ungroup 2 members (A + B) → the remaining 1 member (C) meets the 1-member auto-ungroup trigger condition.
    const ungrpRes = await app.inject({
      method: "POST",
      url: "/api/clauded-docs/ungroup",
      headers: PAGE_HEADERS,
      payload: { member_ids: [ids[0], ids[1]] },
    });
    assert.strictEqual(ungrpRes.statusCode, 200,
      `POST /ungroup succeeded (got ${ungrpRes.statusCode}: ${ungrpRes.payload})`);
    const ungrpBody = ungrpRes.json() as {
      ungrouped_count: number;
      auto_ungrouped_ids: number[];
    };

    assert.strictEqual(ungrpBody.ungrouped_count, 2,
      `2 explicit ungroups surfaced`);
    // auto_ungrouped_ids includes the remaining C's id — the core of the 1-member trigger check.
    assert.deepStrictEqual(ungrpBody.auto_ungrouped_ids, [ids[2]],
      `1-member auto-ungroup trigger fired — remaining 1 member (C) released automatically`);

    // Final server state — all 3 docs folder_id NULL.
    const finalA = await getDocFolderId(ids[0]);
    const finalB = await getDocFolderId(ids[1]);
    const finalC = await getDocFolderId(ids[2]);
    assert.strictEqual(finalA, null, `A.folder_id set to NULL (explicit)`);
    assert.strictEqual(finalB, null, `B.folder_id set to NULL (explicit)`);
    assert.strictEqual(finalC, null,
      `C.folder_id set to NULL (auto-ungroup trigger — the remaining 1 released automatically)`);
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// cascade-toast: group creation → toast notification dismissible (3 seconds).

test("cascade-toast: 3-doc group created → 'Grouped 3' toast visible + auto-dismissed after TOAST_DURATION_MS_CD (3.2s)", async () => {
  // Isolated seed of 3 docs.
  const titles = [
    makeTitle("acg-tst-A", 0),
    makeTitle("acg-tst-B", 0),
    makeTitle("acg-tst-C", 0),
  ];
  const ids: number[] = [];
  for (const t of titles) {
    const r = await postCreate({
      title: t,      author: "toast-tester", html_body: makeHtmlBody(t),
    });
    ids.push(r.id);
  }
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    // toast lifetime runs on the page clock, not wall time → deterministic under full-suite load.
    await page.clock.install();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // select 3 docs + group — with the clock paused, toast timers advance only via runFor.
      for (const t of titles) await checkRowByTitle(page, t);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await clickGroupCreateButton(page);

      // Toast visible — matches '.doc-toast.ok' + 'role="status" aria-live="polite"'.
      // Verifying the ARIA live region confirms a11y screen reader announcements.
      const toast = page.locator(".doc-toast.ok", { hasText: "Grouped 3" });
      await toast.waitFor({ state: "visible", timeout: 3000 });

      // Verify role + aria-live attributes — prevents accessibility regressions.
      const role = await toast.getAttribute("role");
      const ariaLive = await toast.getAttribute("aria-live");
      assert.strictEqual(role, "status", `toast role=status (WCAG 4.1.3 status messages)`);
      assert.strictEqual(ariaLive, "polite", `toast aria-live=polite (not assertive)`);

      // toast stays until TOAST_DURATION_MS_CD elapses, then detaches (`toast && (...)`).
      const toastDurationMs = 3200;
      await page.clock.runFor(toastDurationMs - 1);
      assert.strictEqual(await toast.count(), 1, "the toast stays until its full duration elapses");
      await page.clock.runFor(1);
      await toast.waitFor({ state: "detached", timeout: 2000 });
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// helper — title body box width (px) of the row with the given title · card body client width.
//   ponytail: measures only the width floor — clamp (-webkit-line-clamp:1) fixes the height to 1 line, so height can't catch wrapping.
//   Effective path — compare scrollHeight with lineHeight.
async function measureTitleBox(
  page: Page,
  titleFragment: string,
): Promise<{ width: number; cardClient: number }> {
  return await page.evaluate((fragment) => {
    const row = Array.from(document.querySelectorAll("tr.doc-row")).find((r) =>
      (r.textContent ?? "").includes(fragment),
    );
    if (!row) throw new Error(`doc-row not found for fragment: ${fragment}`);
    const titleEl = row.querySelector(".doc-title-text") as HTMLElement | null;
    if (!titleEl) throw new Error("`.doc-title-text` missing in matched row");
    const cardBody = document.querySelector(".card-body") as HTMLElement | null;
    if (!cardBody) throw new Error("`.card-body` missing");
    const box = titleEl.getBoundingClientRect();
    return {
      width: Number(box.width.toFixed(1)),
      cardClient: cardBody.clientWidth,
    };
  }, titleFragment);
}

// column-width: pins the lower bound of the title body box at the card width floor.
//   · In list mode the column sum fills the card body width of 1010px with zero slack.

test("column-width: at the 1010px card floor the title body box is ≥340px in both list and search modes", async () => {
  // 'widthpin' = a search token for this test only — delimited by spaces, it is caught as a single tsvector word.
  const wideTitle = `${SUITE_MARKER} widthpin ${"W".repeat(78)}`;
  const wide = await postCreate({
    title: wideTitle,
    author: "load-more-tester",
    html_body: makeHtmlBody(wideTitle),
  });
  try {
    // At viewports of 1280px or less the card hits the shell min-width floor — that floor is the measurement reference.
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await revealRowByTitle(page, wideTitle);

      const listBox = await measureTitleBox(page, "widthpin");
      assert.strictEqual(
        listBox.cardClient,
        1010,
        `card body width floor 1010px — if the reference changes, the lower bounds below must be re-measured (got ${listBox.cardClient})`,
      );
      assert.ok(listBox.width >= 340, `list mode title body box ≥340px (got ${listBox.width})`);

      // Search mode — since the relevance column was dropped the columns match list mode, but the title floor is measured separately.
      // The stage section heads disappearing = the mode switch-complete signal (sections are only for the list mode open/all filters).
      await page.locator("input.bar-search-field").fill("widthpin");
      await page.waitForFunction(
        () => document.querySelectorAll("tr.doc-stage-section").length === 0,
        undefined,
        { timeout: 10_000 },
      );
      await page.locator("tr.doc-row", { hasText: "widthpin" }).first().waitFor({ state: "visible" });

      const searchBox = await measureTitleBox(page, "widthpin");
      assert.ok(searchBox.width >= 340, `search mode title body box ≥340px (got ${searchBox.width})`);
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(wide.id);
  }
});

test("search mode: the snippet line and the Title header label start at the title text's x", async () => {
  const title = `${SUITE_MARKER} alignpin row`;
  const doc = await postCreate({ title, author: "load-more-tester", html_body: makeHtmlBody("alignpin snippet words") });
  try {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await page.locator("input.bar-search-field").fill("alignpin");
      const row = page.locator("tr.doc-row", { hasText: "alignpin" }).first();
      await row.locator(".doc-snippet").waitFor({ state: "visible" });

      const titleBox = await row.locator(".doc-title-text").boundingBox();
      const snippet = await row.locator(".doc-snippet").boundingBox();
      const header = await page.locator(".doc-ledger thead th").getByText("Title", { exact: true }).boundingBox();
      assert.ok(titleBox && snippet && header, "title, snippet and header label all render");
      assert.ok(Math.abs(snippet.x - titleBox.x) < 0.5, `snippet x ${snippet.x} = title x ${titleBox.x}`);
      assert.ok(Math.abs(header.x - titleBox.x) < 0.5, `header label x ${header.x} = title x ${titleBox.x}`);
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(doc.id);
  }
});

test("search mode: entering and leaving it moves neither the focused search field nor the Show and Audience triggers", async () => {
  // a search response carries no group counts → this pins that the Show trigger keeps its width, and the note lands after the triggers
  // one open document → list mode has a count to print
  const title = makeTitle("modepin-listed", 0);
  const doc = await postCreate({ title, author: "load-more-tester", html_body: makeHtmlBody(title) });
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page: Page = await context.newPage();
  try {
    await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
    const search = page.locator("input.bar-search-field");
    const show = filterTrigger(page, "Show");
    const audience = filterTrigger(page, "Audience");
    const count = page.locator(".doc-list-count");
    await count.filter({ hasText: /documents/ }).waitFor();
    const readBoxes = async () => ({
      search: await search.boundingBox(),
      show: await show.boundingBox(),
      audience: await audience.boundingBox(),
    });
    const listed = await readBoxes();

    // a query no document matches → 0 matched, which the caption never prints
    await clickAndWaitForListResponse(page, () => search.fill(`modepin${randomUUID().slice(0, 8)}`), (url) => url.includes("/search?"));
    await count.waitFor({ state: "detached" });
    const searching = await readBoxes();

    await clickAndWaitForListResponse(page, () => search.fill(""), (url) => url.includes("/groups?"));
    await count.filter({ hasText: /documents/ }).waitFor();
    const relisted = await readBoxes();

    for (const [phase, boxes] of [["while searching", searching], ["after the query clears", relisted]] as const) {
      for (const name of ["search", "show", "audience"] as const) {
        for (const key of ["x", "y", "width", "height"] as const) {
          const [before, now] = [listed[name]![key], boxes[name]![key]];
          assert.ok(Math.abs(now - before) <= 0.5, `${phase}: ${name} ${key} ${now} vs ${before} in list mode`);
        }
      }
    }
  } finally {
    await context.close();
    await deleteDoc(doc.id);
  }
});

// lineage and stage actor ride the title line and the cell tooltip → every list row is one --row-h line
test("list rows: a row with a lineage, a stage actor or both is one row-height line like a plain row", async () => {
  const seeded: number[] = [];
  const widestActor = "gpt_4o_mini_2024_07_18_preview";
  const create = async (label: string, extra: Record<string, unknown>) => {
    const title = makeTitle(`rowh-${label}`, 0);
    const doc = await postCreate({ title, author: "load-more-tester", html_body: makeHtmlBody(title), ...extra });
    seeded.push(doc.id);
    return { label, title, id: doc.id };
  };
  try {
    // a superseded document leaves the list → each revision gets a predecessor of its own
    const predecessors = [await create("predecessor-a", {}), await create("predecessor-b", {})];
    const rows = [
      await create("plain", {}),
      await create("lineage", { supersedes_id: predecessors[0].id }),
      await create("actor", { doc_status: "implementing", last_status_model: widestActor }),
      await create("both", { supersedes_id: predecessors[1].id, doc_status: "implementing", last_status_model: widestActor }),
    ];
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      const rowHeightPx = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")));
      for (const row of rows) {
        const tr = await revealRowByTitle(page, row.title);
        const height = (await tr.boundingBox())?.height ?? 0;
        assert.ok(Math.abs(height - rowHeightPx) <= 1, `${row.label} row is ${height}px against the ${rowHeightPx}px row height`);
      }
    } finally {
      await context.close();
    }
  } finally {
    for (const id of seeded) await deleteDoc(id);
  }
});

// the last-opened row stays marked once the viewer closes → "where was I" survives the full-screen viewer
test("list rows: the row last opened keeps its viewer fill, 600 title and aria-current after the viewer closes, until another row opens", async () => {
  const ids = await seedManyDocs(2, "opened");
  try {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      const first = await revealRowByTitle(page, `${SUITE_MARKER}-opened-000`);
      const second = await revealRowByTitle(page, `${SUITE_MARKER}-opened-001`);
      // the hover fill fades out → read once the row's transitions settle
      const readMark = (row: Locator) => row.evaluate(async (tr) => {
        await Promise.all(tr.getAnimations().map((animation) => animation.finished));
        const title = tr.querySelector(".doc-title-text");
        return {
          current: tr.getAttribute("aria-current"),
          fill: getComputedStyle(tr).backgroundColor,
          weight: title ? getComputedStyle(title).fontWeight : "",
        };
      });
      const viewerFill = await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.background = "var(--tint-row-1)";
        document.body.append(probe);
        const fill = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return fill;
      });

      await first.locator(".doc-title-text").click();
      await page.getByRole("button", { name: "Close viewer" }).click();
      await page.getByRole("button", { name: "Close viewer" }).waitFor({ state: "detached" });
      await page.mouse.move(0, 0);
      assert.deepEqual(await readMark(first), { current: "true", fill: viewerFill, weight: "600" }, "closed: the opened row keeps its mark");

      await second.locator(".doc-title-text").click();
      // the surface's Escape listener attaches once it mounts → a key pressed sooner closes nothing
      await page.getByRole("button", { name: "Close viewer" }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Close viewer" }).waitFor({ state: "detached" });
      await page.mouse.move(0, 0);
      assert.equal((await readMark(first)).current, null, "another row opening moves the mark off the first row");
      assert.equal((await readMark(second)).current, "true", "the row opened next carries the mark");
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// the list card keeps tabindex=-1 after a Retry handoff → :focus-visible alone draws its ring
test("list card: a mouse click never rings the card, a keyboard-driven handoff rings it inside the clipped edge", async () => {
  const ids = await seedManyDocs(3, "ring");
  try {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      const card = page.locator("#docs-list");
      await card.waitFor({ state: "visible" });
      const ring = () => card.evaluate((el) => {
        const style = getComputedStyle(el);
        return { focused: document.activeElement === el, style: style.outlineStyle, offset: parseFloat(style.outlineOffset) };
      });

      await card.evaluate((el) => el.setAttribute("tabindex", "-1"));
      // inside the bar inset, below the rounded corner → lands on the card, never on a control
      await card.click({ position: { x: 4, y: 24 } });
      const clicked = await ring();
      assert.ok(clicked.focused, "the click focuses the card itself");
      assert.equal(clicked.style, "none", "a plain mouse focus draws no ring");

      // a stand-in Retry as the card's first tabbable → Tab + Enter hands focus back the way Retry does
      await card.evaluate((el) => {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => { retry.remove(); (el as HTMLElement).focus(); });
        el.prepend(retry);
      });
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      const handed = await ring();
      assert.ok(handed.focused, "Enter on Retry hands focus to the card");
      assert.notEqual(handed.style, "none", "the keyboard-driven handoff draws the ring");
      assert.ok(handed.offset < 0, `the ring sits inside the clipped card (offset ${handed.offset})`);
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// mirrors LEDGER_CD.FLOOR in screens/clauded-docs.jsx (browser JSX, outside the test import graph) → a floor change there moves every boundary row below
const LEDGER_FLOOR = { sum: 966, title: 434, tags: 148, titleNarrow: 240 };
const WIDTH = {
  // app shell beside the card: viewport − shell = the ledger container width (asserted per row)
  SHELL: {
    SIDEBAR: 270,
    // < 1200px viewport → the sidebar collapses to its icon rail (base.css `.shell-sidebar`)
    ICON_RAIL: 106,
  },
};
// first viewport width at which each container threshold holds
const THRESHOLD_VIEWPORT = {
  tagsShown: WIDTH.SHELL.SIDEBAR + LEDGER_FLOOR.sum + LEDGER_FLOOR.tags,
  titleFloor: WIDTH.SHELL.SIDEBAR + LEDGER_FLOOR.sum,
  stacked: WIDTH.SHELL.ICON_RAIL + LEDGER_FLOOR.sum - LEDGER_FLOOR.title + LEDGER_FLOOR.titleNarrow,
};

// the ledger keeps its column floors at every width → never a sideways scroll
describe("ledger columns: Tags and the title floor follow the ledger's width", () => {
  const seedIds: number[] = [];
  const mixedFormatTitle = makeTitle("ledger-md", 0);
  // formatActorCD passes an unknown id through raw → the longest stage actor a real row carries, in its Status cell tooltip
  const widestActor = "gpt_4o_mini_2024_07_18_preview";
  // the longest agent name the ledger shows (prefix stripped → "qa-code-reviewer")
  const longAuthor = "glass-atrium-qa-code-reviewer";
  const longAuthorTitle = makeTitle("ledger-author", 0);

  before(async () => {
    seedIds.push(...(await seedManyDocs(29, "ledger")));
    const longAuthorDoc = await postCreate({ title: longAuthorTitle, author: longAuthor, html_body: makeHtmlBody(`${longAuthorTitle}-body`) });
    seedIds.push(longAuthorDoc.id);
    // newest row in a format other than the page majority → the Tags column is on, as with real mixed data
    const mixedFormatDoc = await postCreate({
      title: mixedFormatTitle,
      author: "load-more-tester",
      md_body: "# ledger-md\n\nmixed-format row",
      doc_status: "implementing",
      last_status_model: widestActor,
    });
    seedIds.push(mixedFormatDoc.id);
  });

  after(async () => {
    for (const id of seedIds) await deleteDoc(id);
  });

  async function openLedger(width: number, font?: string): Promise<{ context: BrowserContext; page: Page }> {
    const context: BrowserContext = await browser.newContext({ viewport: { width, height: 900 } });
    const page: Page = await context.newPage();
    await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
    if (font) await page.addStyleTag({ content: `.doc-ledger, .doc-ledger * { font-family: ${font} !important; }` });
    await page.locator("table.tbl").waitFor({ state: "visible" });
    return { context, page };
  }

  const rows = [
    { name: "one px below room for Tags the ledger drops the column", width: THRESHOLD_VIEWPORT.tagsShown - 1, isTagsShown: false, isTitleFloorHeld: true },
    { name: "at room for Tags the ledger shows the column", width: THRESHOLD_VIEWPORT.tagsShown, isTagsShown: true, isTitleFloorHeld: true },
    { name: "at the column floors the ledger keeps the title floor", width: THRESHOLD_VIEWPORT.titleFloor, isTagsShown: false, isTitleFloorHeld: true },
    // a font wider than the macOS default (Linux CI falls back to one) → the floors still bound every column
    { name: "at the column floors a ledger set in a wider font still keeps every floor", width: THRESHOLD_VIEWPORT.titleFloor, isTagsShown: false, isTitleFloorHeld: true, font: "Verdana, 'DejaVu Sans', sans-serif" },
    { name: "one px below the column floors the ledger drops the title floor", width: THRESHOLD_VIEWPORT.titleFloor - 1, isTagsShown: false, isTitleFloorHeld: false },
    { name: "at 1200px, the first width beside the full sidebar, a ledger narrower than its column floors drops the title floor", width: 1200, isTagsShown: false, isTitleFloorHeld: false },
    { name: "at 1280px the ledger keeps the title floor without Tags", width: 1280, isTagsShown: false, isTitleFloorHeld: true },
    { name: "at 1440px the ledger shows Tags", width: 1440, isTagsShown: true, isTitleFloorHeld: true },
  ] as const;

  for (const row of rows) {
    test(`${row.name}, and the ledger fits without a sideways scroll`, async () => {
      const { context, page } = await openLedger(row.width, "font" in row ? row.font : undefined);
      try {
        const mixedFormatRow = await revealRowByTitle(page, mixedFormatTitle);
        await page.locator("table.tbl thead th", { hasText: "Tags" }).waitFor({ state: "attached" });
        await mixedFormatRow.locator(`td[title="Set by ${widestActor}"]`).waitFor({ state: "visible" });

        const layout = await page.evaluate(() => {
          const scroller = document.querySelector("table.tbl")?.parentElement;
          const headers = [...document.querySelectorAll("table.tbl thead th")];
          // inline finds, no named helper → tsx's keepNames `__name` wrapper never reaches the page
          const titleBox = headers.find((th) => th.textContent?.trim() === "Title")?.getBoundingClientRect();
          if (!scroller || !titleBox) throw new Error("ledger scroller or title header missing");
          const ledgerBox = scroller.getBoundingClientRect();
          const columns = [...document.querySelectorAll("table.tbl thead th")]
            .map((th) => `${th.textContent?.trim() || "select"}=${Math.round(th.getBoundingClientRect().width)}`)
            .join(" ");
          const isTagsShown = (headers.find((th) => th.textContent?.trim() === "Tags")?.getBoundingClientRect().width ?? 0) > 0;
          return {
            ledgerWidth: Math.round(ledgerBox.width),
            scrollWidth: scroller.scrollWidth,
            clientWidth: scroller.clientWidth,
            titleWidth: titleBox.width,
            columns,
            isTagsShown,
          };
        });
        assert.equal(layout.ledgerWidth, row.width - WIDTH.SHELL.SIDEBAR, `ledger width at ${row.width}px — the shell width the boundary rows derive from`);
        assert.ok(
          layout.scrollWidth <= layout.clientWidth,
          `ledger overflows its column (${layout.scrollWidth} > ${layout.clientWidth}; ${layout.columns}) → last header clipped`,
        );
        assert.equal(layout.isTagsShown, row.isTagsShown, `Tags column shown at ${row.width}px (${layout.columns})`);
        assert.equal(layout.titleWidth >= LEDGER_FLOOR.title - 0.5, row.isTitleFloorHeld, `title column ≥ its ${LEDGER_FLOOR.title}px floor at ${row.width}px (${layout.columns})`);
      } finally {
        await context.close();
      }
    });
  }

  const authorRows = [
    { name: "at the column floors", width: THRESHOLD_VIEWPORT.titleFloor },
    { name: "at room for Tags", width: THRESHOLD_VIEWPORT.tagsShown },
  ] as const;
  for (const row of authorRows) {
    test(`${row.name} the Author column shows the longest agent name on one whole line`, async () => {
      const { context, page } = await openLedger(row.width);
      try {
        const authorRow = await revealRowByTitle(page, longAuthorTitle);
        const name = authorRow.locator(`.doc-cell-clamp[title="${longAuthor}"] [aria-hidden="true"]`);
        await name.waitFor({ state: "visible" });
        // a clamped name wraps onto a hidden second line box → one client rect = the whole name drawn
        const lineCount = await name.evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getClientRects().length;
        });
        assert.equal(lineCount, 1, `"qa-code-reviewer" line boxes in the Author cell at ${row.width}px`);
      } finally {
        await context.close();
      }
    });
  }

  const modeRows = [
    { name: "at the narrowest wide layout the ledger keeps its columns", width: THRESHOLD_VIEWPORT.stacked, mode: "wide" },
    { name: "one px below the narrowest wide layout the ledger stacks its rows", width: THRESHOLD_VIEWPORT.stacked - 1, mode: "stacked" },
  ] as const;
  for (const row of modeRows) {
    test(`${row.name}, and never scrolls sideways`, async () => {
      const { context, page } = await openLedger(row.width);
      try {
        await revealRowByTitle(page, mixedFormatTitle);
        const layout = await page.evaluate(() => {
          const wrap = document.querySelector("table.tbl")?.parentElement;
          if (!wrap) throw new Error("ledger wrapper missing");
          return { mode: wrap.getAttribute("data-table-mode"), width: Math.round(wrap.getBoundingClientRect().width), scrollWidth: wrap.scrollWidth, clientWidth: wrap.clientWidth };
        });
        assert.equal(layout.width, row.width - WIDTH.SHELL.ICON_RAIL, `ledger width at ${row.width}px beside the icon rail`);
        assert.equal(layout.mode, row.mode, `table mode at ${layout.width}px`);
        assert.ok(layout.scrollWidth <= layout.clientWidth, `ledger overflows (${layout.scrollWidth} > ${layout.clientWidth})`);
      } finally {
        await context.close();
      }
    });
  }

  // two boxes → a padding on one would move a floor step off the stacked threshold it must precede
  test("the column floors and the stacked switch read one box, the Table's measured wrapper", async () => {
    const { context, page } = await openLedger(1440);
    try {
      const host = await page.evaluate(() => {
        const wrap = document.querySelector("table.tbl")?.parentElement;
        if (!wrap) throw new Error("ledger wrapper missing");
        const style = getComputedStyle(wrap);
        return { mode: wrap.getAttribute("data-table-mode"), name: style.containerName, type: style.containerType };
      });
      assert.equal(host.mode, "wide", "the ledger table's parent is the wrapper Table measures");
      assert.deepEqual({ name: host.name, type: host.type }, { name: "doc-ledger", type: "inline-size" }, "the floor-step queries resolve on that wrapper");
    } finally {
      await context.close();
    }
  });
});

// The 13px meta floor covers every drawn text node on the Documents screen: the ledger with its bulk action bar, and the full-screen viewer with its metadata side, version history and stage menu open.
describe("Type floor on the Documents screen, its viewer, version history and stage menu included", () => {
  const title = { predecessor: makeTitle("floor-pred", 0), successor: makeTitle("floor-succ", 0) };
  const seedIds: number[] = [];

  before(async () => {
    const predecessor = await postCreate({ title: title.predecessor, author: "load-more-tester", html_body: makeHtmlBody(title.predecessor) });
    seedIds.push(predecessor.id);
    const successor = await postCreate({
      title: title.successor,
      author: "load-more-tester",
      html_body: makeHtmlBody(title.successor),
      supersedes_id: predecessor.id,
    });
    seedIds.push(successor.id);
  });

  after(async () => {
    for (const id of seedIds) await deleteDoc(id);
  });

  async function openLedgerWithSelection(page: Page): Promise<void> {
    await page.locator("table.tbl").waitFor({ state: "visible" });
    await checkRowByTitle(page, title.successor);
    await page.getByRole("toolbar", { name: "Bulk group actions" }).waitFor({ state: "visible" });
  }

  async function openViewerPanels(page: Page): Promise<void> {
    await (await revealRowByTitle(page, title.successor)).click();
    const metaSide = page.locator("aside.doc-fs-meta-side");
    const versionHistory = metaSide.locator("details.doc-version-history");
    await versionHistory.locator("summary").click();
    await versionHistory.getByText(title.predecessor, { exact: false }).waitFor({ state: "visible" });
    await metaSide.getByRole("button", { name: /^Change stage of / }).first().click();
    await page.getByRole("menu", { name: /^Change stage of / }).waitFor({ state: "visible" });
  }

  // every drawn text under the scope root against its composited background; the rendered document is out of scope.
  // A source string, not a function: the test transform names inner arrows with a helper the page does not have.
  const getContrastMissesScript = (scopeSelector: string): string => `(() => {
    const parse = (value) => (value.match(/[\\d.]+/g) || []).map(Number);
    const lum = ([r, g, b]) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const backgroundOf = (start) => {
      const layers = [];
      for (let el = start; el; el = el.parentElement) {
        const [r, g, b, a = 1] = parse(getComputedStyle(el).backgroundColor);
        if (a > 0) layers.push([r, g, b, a]);
        if (a >= 1) break;
      }
      return layers.reverse().reduce((under, [r, g, b, a]) => [r, g, b].map((v, i) => v * a + under[i] * (1 - a)), [255, 255, 255]);
    };
    const misses = [];
    const container = document.querySelector(${JSON.stringify(scopeSelector)});
    for (const el of Array.from(container ? container.querySelectorAll("*") : [])) {
      if (el.closest(".doc-body-isolation") || el.closest(".sr-only")) continue;
      const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join("");
      if (!text || el.getBoundingClientRect().width < 1) continue;
      const [hi, lo] = [lum(parse(getComputedStyle(el).color)), lum(backgroundOf(el))].sort((a, b) => b - a);
      const ratio = (hi + 0.05) / (lo + 0.05);
      if (ratio < 4.5) misses.push(ratio.toFixed(2) + " " + el.tagName.toLowerCase() + "." + String(el.className) + ": " + text.slice(0, 40));
    }
    return misses;
  })()`;

  test("every drawn text in the viewer chrome of an old revision clears 4.5:1", async () => {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page: Page = await context.newPage();
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await revealRowByTitle(page, title.successor);
      await openViewerPanels(page);
      await page.keyboard.press("Escape");
      await page.locator("aside.doc-fs-meta-side").getByRole("button", { name: /View previous revision/ }).click();
      await page.getByRole("button", { name: /View latest revision/ }).waitFor({ state: "visible" });
      assert.deepEqual(await page.evaluate(getContrastMissesScript(".doc-fs-container")), []);
    } finally {
      await context.close();
    }
  });

  test("every item of the open stage menu clears 4.5:1, its first item hovered", async () => {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page: Page = await context.newPage();
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      const row = await revealRowByTitle(page, title.successor);
      await row.getByRole("button", { name: /^Change stage of / }).click();
      const menu = page.getByRole("menu", { name: /^Change stage of / });
      await menu.waitFor({ state: "visible" });
      await menu.getByRole("menuitem").first().hover();
      assert.deepEqual(await page.evaluate(getContrastMissesScript('[role="menu"]')), []);
      assert.equal(await menu.getByRole("menuitem").count(), 4, "every stage but the current one is a move");
    } finally {
      await context.close();
    }
  });

  test("a press on the open row menu's padding, between its items, never opens that row in the viewer", async () => {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page: Page = await context.newPage();
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      const row = await revealRowByTitle(page, title.successor);
      await row.getByRole("button", { name: /^Change stage of / }).click();
      const menu = row.getByRole("menu", { name: /^Change stage of / });
      await menu.waitFor({ state: "visible" });
      const padding = await menu.evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
      assert.ok(padding >= 4, `the menu has padding to press (${padding}px)`);
      await menu.click({ position: { x: padding / 2, y: padding / 2 } });
      // a discrete click commits synchronously → two frames later a row selection would show
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await row.getAttribute("aria-current"), null, "the row stays unselected");
      await row.locator(".doc-title-text").first().click();
      await page.locator('tr.doc-row[aria-current="true"]', { hasText: title.successor }).waitFor({ state: "attached" });
    } finally {
      await context.close();
    }
  });

  const rows = [
    { name: "the ledger with its bulk action bar", open: openLedgerWithSelection, width: 1024 },
    { name: "the ledger with its bulk action bar", open: openLedgerWithSelection, width: 1440 },
    { name: "the viewer with version history and the stage menu open", open: openViewerPanels, width: 1024 },
    { name: "the viewer with version history and the stage menu open", open: openViewerPanels, width: 1440 },
  ];

  for (const row of rows) {
    test(`no drawn text in ${row.name} sits below the 13px meta floor at ${row.width}`, async () => {
      const context: BrowserContext = await browser.newContext({ viewport: { width: row.width, height: 900 } });
      try {
        const page: Page = await context.newPage();
        await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
        await row.open(page);
        assert.deepEqual(await getBelowFloorText(page), []);
      } finally {
        await context.close();
      }
    });
  }
});
