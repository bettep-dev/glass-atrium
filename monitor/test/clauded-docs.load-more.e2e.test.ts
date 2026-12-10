// E2E Playwright test — Load More pagination + stage chip + folder grouping + cascade + column width floor on screens/clauded-docs.jsx.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/clauded-docs.load-more.e2e.test.ts
//
// DB: real Postgres — every seeded row tagged `load-more-test-${uuid}` 마커, after() 가 LIKE 일괄 cleanup.
// App: stripped Fastify (fastify-static + clauded-docs routes) on ephemeral port (production 16145 미간섭) · Browser: Playwright chromium headless, NO mocking.
// Chromium 미설치 시 loud-fail — `npx playwright install chromium` 선행 필요 (in-test guard 없음).

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
import { getBelowFloorText } from "./lib/painted-text.js";
import { openPage } from "./lib/page-open.js";

// shared fixtures.

const SUITE_MARKER = `load-more-test-${randomUUID()}`;

// HERE = test 디렉터리 — public/ 은 상위 (repo root) 의 형제 폴더.
const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");

let htmlSuiteRoot: string;
let app: FastifyInstance;
let serverUrl: string;
let browser: Browser;

function makeTitle(label: string, idx: number): string {
  // idx → zero-pad 3-자리 (정렬 시 created_at desc 와 무관하게 식별 가능)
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
  htmlSuiteRoot = mkdtempSync(join(tmpdir(), "clauded-docs-load-more-html-"));
  process.env.CLAUDED_DOCS_HTML_ROOT = htmlSuiteRoot;
  resetDocsRootCache();

  app = Fastify({ logger: false });
  await app.register(fastifyStatic, {
    root: PUBLIC_ROOT,
    prefix: "/",
    index: ["index.html"],
  });
  await registerClaudedDocsRoutes(app);
  await app.ready();
  // listen on ephemeral port — production 16145 미간섭.
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  // address 는 "http://127.0.0.1:PORT" 형식 — 그대로 사용 가능.
  serverUrl = address;
  // address 가 ip:port 만 반환하는 fastify 버전 호환 — server.address() fallback.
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
  rmSync(htmlSuiteRoot, { recursive: true, force: true });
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

// helper — React 상태 변경이 트리거하는 /api/clauded-docs 응답 1건 대기 + 후행 동작 실행.
//   · screens/clauded-docs.jsx 의 fetch effect 는 React 다음 tick 에 실행되므로 networkidle 만으로는
//     동기화가 race-prone 함 (Playwright 가 click 직후 idle 윈도우를 잡아 fetch 시작 전 반환).
//   · waitForResponse 를 action 직전에 등록 → Promise.all 로 click + 응답 동시 대기 → 결정적 동기화.
//   · matcher predicate 는 production base path (`/api/clauded-docs`) 매칭 + 호출자 predicate 로 부수 경로 제외.
async function clickAndWaitForListResponse(
  page: Page,
  action: () => Promise<void>,
  predicate: (url: string) => boolean,
): Promise<void> {
  const respPromise = page.waitForResponse(
    (res) => {
      const url = res.url();
      // managed list/search endpoint 만 매칭 — /:id, /search, /legacy 제외 또는 별도 매칭.
      if (!url.includes("/api/clauded-docs")) return false;
      return predicate(url);
    },
    { timeout: 10_000 },
  );
  await Promise.all([respPromise, action()]);
}

// Show filter pick helper.
//   · Show trigger → menu → menuitemradio ('Open' / 'Done' / 'All') → /api/clauded-docs/groups 호출 + ?doc_status= 송신.
//   · 변경 → currentOffset=0 리셋 → offset 파라미터 미포함 응답이 reset 완료 시그널.
//   · 응답 path: managedData.groups[] 정규화 후 setLoadedRows.
async function pickDocStatus(page: Page, label: string): Promise<void> {
  await clickAndWaitForListResponse(
    page,
    async () => {
      await filterTrigger(page, "Show").click();
      // 항목 접근명은 라벨 + 그룹 단위 건수 → 라벨로 시작하는 이름으로 잡는다 (exact 는 건수 때문에 미스).
      await page.getByRole("menu", { name: "Show" }).getByRole("menuitemradio", { name: new RegExp(`^✓?${label}\\b`) }).click();
    },
    (url) => !url.includes("offset="),
  );
}

// the page's own filter bar → its triggers, never the Load More "Show N more" button
function filterTrigger(page: Page, axis: "Show" | "Audience") {
  return page.getByRole("group", { name: "Document filters" }).locator(".filter-trigger", { hasText: axis });
}

// helper — Load More 버튼 locator. aria-label `Show ${N} more` (N = formatIntCD 콤마 포함) —
// 로딩 중 라벨 'Loading more' 와 구분 위해 ^Show 정규식 매칭.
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

// helper — 'doc-row' 가시 행 수 카운트.
async function countVisibleRows(page: Page): Promise<number> {
  return await page.locator("tr.doc-row").count();
}

// helper — DOM 의 doc-row 수가 minCount 에 도달할 때까지 대기 (React re-render flush).
//   · waitForResponse 후에도 React batching → setLoadedRows 반영까지 한 tick 더 소요.
//   · waitForFunction 으로 polling — 결정적 + timeout 명시 (race-free).
async function waitForRowCountAtLeast(page: Page, minCount: number): Promise<void> {
  await page.waitForFunction(
    (n) => document.querySelectorAll("tr.doc-row").length >= n,
    minCount,
    { timeout: 10_000 },
  );
}

// helper — DOM 의 doc-row 수가 maxCount 이하로 떨어질 때까지 대기 (filter reset → page 축소 검증).
//   · '전체' 칩 클릭 후 누적 행이 정리되어 ≤ maxCount 가 되는 순간 잡기 위해 사용.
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
      // 화면 진입 — hash router screen id 'clauded-docs' (app.jsx NAV 항목 id 와 동일 · '#clauded-docs' 패턴).
      // app.jsx parseHashScreen 가 raw hash 를 그대로 NAV.id 와 비교 — '#screen-clauded-docs' 같은 prefix 사용 시 fallback=dashboard.
      // default 'Open' filter — 60 open seeds guarantee a full page 1 plus a Load More, whoever owns its rows.
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });

      // 최초 fetch — limit=50 → 50 행 가시 (총 group ≥ 60 → first page 50).
      await waitForRowCountAtLeast(page, 50);
      const initialRowCount = await countVisibleRows(page);
      assert.strictEqual(initialRowCount, 50, `initial render shows 50 rows (got ${initialRowCount})`);

      // Load More 버튼 노출 확인 — aria-label `Show ${N} more`.
      const loadMoreBtn = loadMoreButton(page);
      await loadMoreBtn.waitFor({ state: "visible" });

      // 클릭 → offset=50 fetch → 추가 row append. Promise.all 로 click + 응답 동시 대기.
      await clickAndWaitForListResponse(
        page,
        async () => { await loadMoreBtn.click(); },
        (url) => url.includes("offset=50"),
      );
      // React batching → setLoadedRows 반영까지 polling.
      await waitForRowCountAtLeast(page, 60);
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// filter-reset: Load More 후 doc_status filter 변경 → offset=0 리셋.

test("filter-reset: Load More 누적 후 doc_status chip 변경 → 페이지 reset (offset=0) + 첫 page 만 표시", async () => {
  const ids = await seedManyDocs(60, "ac3reset");
  try {
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });

      // default 'Open' filter — 60 open seeds guarantee a full page 1 plus a Load More, whoever owns its rows.
      await waitForRowCountAtLeast(page, 50);

      // Load More click → 누적 ≥60. Promise.all 로 click + offset=50 응답 동기화.
      const loadMoreBtn = loadMoreButton(page);
      await loadMoreBtn.waitFor({ state: "visible" });
      await clickAndWaitForListResponse(
        page,
        async () => { await loadMoreBtn.click(); },
        (url) => url.includes("offset=50"),
      );
      await waitForRowCountAtLeast(page, 60);

      // 'All' chip 으로 filter 변경 → offset 리셋 + 새 첫 50 fetch.
      // 누적된 60+ 행이 사라지고 최대 50 행만 표시되어야 (리셋 증거).
      // pickDocStatus 는 offset 미포함 응답 대기 → reset 완료 시그널.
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

// superseded-drawer: predecessor 가진 doc 선택 → version-history 섹션 표시.
// T-DOC-3 — predecessor 패널을 collapsed-by-default <details> "Version history" 로 전환(progressive disclosure).
//   collapsed 상태: <details> 는 DOM 에 존재하나 children 은 미가시 → expand 후 predecessor 노출 확인.

test("superseded-drawer: supersedes_id 가진 doc 선택 → meta sidebar 'Version history' 섹션 (collapsed-default) expand 시 이전 revision 노출", async () => {
  // chain: predecessor (final) + successor (draft + supersedes_id=pred.id) — CTE
  // 가 predecessor 를 superseded 로 transition.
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

      // successor 행 클릭 → fullscreen viewer 진입 → meta sidebar 노출.
      const succRow = await revealRowByTitle(page, succTitle);
      await succRow.click();

      // (a) viewer meta sidebar — DocMetaPanelCD → PredecessorPanelCD 의 'Version history' <details> 섹션 PRESENT.
      const versionHistory = page.locator("details.doc-version-history");
      await versionHistory.waitFor({ state: "attached" });
      await versionHistory.getByText("Version history", { exact: false }).waitFor({ state: "visible" });

      // (b) collapsed-by-default 확인 (T-DOC-3 progressive disclosure) — open 속성 미존재 → predecessor 미가시.
      assert.strictEqual(
        await versionHistory.evaluate((el) => (el as HTMLDetailsElement).open),
        false,
        "Version history <details> 는 default collapsed (open=false)",
      );
      await assert.rejects(
        page.getByText(predTitle, { exact: false }).waitFor({ state: "visible", timeout: 1000 }),
        "collapsed 상태에서는 predecessor title 미가시",
      );

      // (c) expand (summary 클릭) → predecessor revision 내용 노출 — fetch + 표시 검증(커버리지 유지).
      //   'Previous' 라벨은 .doc-revision-predecessor span — exact 매칭으로 'View previous →' 버튼과 분리.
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

// cascade-doc-status: PUT doc_status → folder cascade → list reload 후 sibling docs 일괄 'done'.

test("cascade-doc-status: folder group cascade — PUT doc_status=done on B → server cascade → sibling C 도 done 으로 일괄 갱신", async () => {
  // server PUT 은 expected_hash + body 필드 필수 (parseUpdateBody @ routes/clauded-docs.ts).
  // 따라서 cascade trigger 는 실제 edit (body 재전송 + hash 검증) 흐름으로 수행.
  // 절차:
  //   1) root anchor A (folder_id=NULL) 생성 — A.id 가 folder_id 의 root 값.
  //   2) sibling B/C 생성 — folder_id=A.id (POST body folder_id 지원 · server INSERT 시 FK 검증).
  //   3) GET B → B 의 expected_hash + body 확보.
  //   4) PUT B { html_body=원본, expected_hash, doc_status=done } → server cascade SQL:
  //      WHERE id=B OR folder_id=(SELECT folder_id FROM target WHERE folder_id IS NOT NULL)
  //      → 같은 folder_id=A.id 의 B + C 일괄 갱신 (A 는 folder_id=NULL 이라 cascade 미포함).
  //   5) UI refresh + stage chip='종료' → B + C 가시, A 는 미가시 (doc_review 유지) 확인.
  // PUT folder_id mutation 자체는 본 cycle scope 외 — server parseUpdateBody 가 folder_id 무시 (silent ignore).

  const aTitle = makeTitle("acc-anchor-A", 0);
  const bTitle = makeTitle("acc-sibling-B", 0);
  const cTitle = makeTitle("acc-sibling-C", 0);

  // raw body 캐시 — server 가 storage 시 doctype + charset 을 strip (DOMPurify whitelist 누락).
  // GET response 의 body 는 sanitize 후 형태 → PUT 시 재전송하면 html_structure_invalid 400 발생.
  // 따라서 POST 시점 raw 본문을 그대로 보관 + PUT 시 재사용 (baseline 보존).
  const bRawBody = makeHtmlBody(bTitle);
  // PUT 시 body 일부 변경 의무 — server handleUpdateHtmlBody no-op short-circuit
  // (hash 동일 + audience 동일 시 cascadeAfterRowUpdate skip) 회피. 의미 동일 + hash 만 다르도록 trailing <p> 추가.
  const bRawBodyForPut = bRawBody.replace("</main>", "<p data-rev=\"2\">cascade trigger</p></main>");

  // 1) anchor A — folder_id 미명시 → NULL · A.id 가 sibling group 의 root value 역할.
  const aRes = await postCreate({
    title: aTitle,    author: "cascade-tester", html_body: makeHtmlBody(aTitle),
  });

  // 2) sibling B/C — folder_id=aRes.id (POST body folder_id 지원).
  const bRes = await postCreate({
    title: bTitle,    author: "cascade-tester", html_body: bRawBody,
    folder_id: aRes.id,
  });
  const cRes = await postCreate({
    title: cTitle,    author: "cascade-tester", html_body: makeHtmlBody(cTitle),
    folder_id: aRes.id,
  });

  try {
    // 3) GET B → content_hash 확보 (PUT expected_hash 검증용 — body 자체는 sanitized 라 재사용 불가).
    const getBRes = await app.inject({ method: "GET", url: `/api/clauded-docs/${bRes.id}` });
    assert.strictEqual(getBRes.statusCode, 200, `GET B succeeded (got ${getBRes.statusCode})`);
    const bDoc = getBRes.json() as { content_hash: string; folder_id: number | null };
    assert.strictEqual(bDoc.folder_id, aRes.id, "B 의 folder_id 가 A.id 와 매칭");

    // 4) PUT B doc_status=done — POST 변형 body (baseline 보존 + hash 차이 → no-op skip 회피) + doc_status → cascade 트리거.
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

    // 5) 서버 측 cascade 적용 확인 — GET C 의 doc_status 가 done 인지 직접 검증 (UI 진입 전 server contract 보장).
    const getCRes = await app.inject({ method: "GET", url: `/api/clauded-docs/${cRes.id}` });
    assert.strictEqual(getCRes.statusCode, 200, `GET C succeeded`);
    const cDoc = getCRes.json() as { doc_status: string };
    assert.strictEqual(cDoc.doc_status, "done",
      "C (sibling) cascade 적용 — server SQL 이 folder_id=A.id 의 sibling 도 일괄 갱신");

    // 6) UI 측 가시화 검증 — '종료' chip 필터 적용 후 B + C 노출, A 는 doc_review 유지로 미가시.
    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });

      // default 'Open' filter — wait for the initial list before switching chips.
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // '종료' chip → /groups?doc_status=done 호출 → done 상태 그룹만 가시화.
      await pickDocStatus(page, "Done");

      // B + C 가 done 필터에서 가시 — server cascade 의 UI 가시화 확인.
      // 단, B/C 는 folder_id 가 동일하므로 group 1개 (representative_id=B 또는 C — created_at DESC 기준) → 1 row 가시.
      // 따라서 '둘 중 하나' 의 row 만 보여도 group representative 정합.
      const bRow = page.locator("tr.doc-row", { hasText: bTitle });
      const cRow = page.locator("tr.doc-row", { hasText: cTitle });
      // 둘 중 하나는 group representative 로 노출 (DISTINCT ON folder_id · created_at DESC) — C 가 더 최근 생성 → C 가 representative.
      await revealRowByTitle(page, cTitle);
      const bVisible = await bRow.count();
      const cVisible = await cRow.count();
      assert.ok(cVisible > 0,
        `C (cascade target sibling) row 가시 — group representative (created_at DESC) — got cVisible=${cVisible}`);
      assert.strictEqual(bVisible, 0,
        `B 는 group representative 가 아님 — 같은 folder 의 sibling 1개 representative 만 surface (DISTINCT ON folder_id)`);

      // A 는 folder_id=NULL · cascade 미적용 → doc_review 유지 → done 필터에서 미가시.
      const aRow = page.locator("tr.doc-row", { hasText: aTitle });
      const aVisibleCount = await aRow.count();
      assert.strictEqual(aVisibleCount, 0,
        `A (folder_id=NULL · cascade 미포함) 는 done 필터에서 미가시 — doc_review 유지`);
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(cRes.id);
    await deleteDoc(bRes.id);
    await deleteDoc(aRes.id);
  }
});

// Group lifecycle e2e — POST /group · POST /ungroup · PATCH /:id/move-group + auto-ungroup trigger + UI cascade/toast 회귀.
// 격리 seed + try/finally cleanup — production mutation 0 · SUITE_MARKER UUID 가 after() scrub LIKE 매칭 spine.

// helper — row checkbox 토글 (multi-select 추가). row title 매칭.
//   · GroupActionBarCD 의 selectionSize ≥ 2 → "Group" 활성 트리거.
//   · checkbox click 은 stopPropagation 으로 row select 와 분리됨.
async function checkRowByTitle(page: Page, title: string): Promise<void> {
  // group 펼침 시 representative 는 root + member 행 양쪽에 렌더 → .first() (DOM 순서 = root) 로
  // strict-mode 단일화 — selection 은 doc id 기준이라 어느 행의 checkbox 든 동일.
  const row = await revealRowByTitle(page, title);
  // row 내 checkbox — aria-label=`Select ${title}`.
  await row.getByRole("checkbox", { name: `Select ${title}`, exact: true }).check();
}

// helper — group action bar 의 "Group" 버튼 클릭 + POST /group 응답 대기.
//   · GroupActionBarCD — 'role="toolbar" aria-label="Bulk group actions"' scope.
//   · 응답 후 triggerRefresh → /groups GET → list reload 까지 대기.
async function clickGroupCreateButton(page: Page): Promise<void> {
  const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
  const btn = toolbar.getByRole("button", { name: "Group", exact: true });
  await btn.waitFor({ state: "visible" });
  // POST /group 응답 대기 + 후행 list refresh 응답 대기 — Promise.all chain.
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

// helper — group action bar 의 "Ungroup" 버튼 클릭 + POST /ungroup 응답 대기.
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

// helper — group root row 의 toggle 클릭 (member rows expand) + member list fetch 대기.
//   · expand 시 GroupMembersRowsCD 가 /api/clauded-docs?folder_id=X 호출.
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

// helper — direct POST /api/clauded-docs/group (서버 contract 우회용 pre-seed).
//   · UI 진입 전 격리 group 구성 시 사용 — 별도 시나리오 의 setup cost 회피.
async function postGroup(memberIds: number[]): Promise<{ folder_id: number; member_count: number }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/clauded-docs/group",
    payload: { member_ids: memberIds },
  });
  if (res.statusCode !== 200) {
    throw new Error(`POST /group failed: ${res.statusCode} ${res.payload}`);
  }
  return res.json() as { folder_id: number; member_count: number };
}

// helper — GET 단건 → folder_id 확인 (auto-ungroup 검증용).
async function getDocFolderId(id: number): Promise<number | null> {
  const res = await app.inject({ method: "GET", url: `/api/clauded-docs/${id}` });
  if (res.statusCode !== 200) {
    throw new Error(`GET ${id} failed: ${res.statusCode}`);
  }
  const body = res.json() as { folder_id: number | null };
  return body.folder_id;
}

// group-create: 3 docs multi-select → POST /group → root + member_count badge.

test("group-create: 격리 3 doc multi-select → 'Group' 클릭 → POST /group → folder_id 결성 + member_count badge 가시", async () => {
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

      // 3 doc multi-select — checkbox 토글 (selection_count = 3 → canGroup 활성).
      for (const t of titles) await checkRowByTitle(page, t);

      // selection_count 표시 확인 — "3 selected".
      const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
      await toolbar.getByText("3 selected", { exact: true }).waitFor({ state: "visible" });

      // list reload 는 POST 응답의 뒤를 이어 브라우저가 스스로 냄(performGroupCreate → triggerRefresh).
      // 그래서 이 대기를 누르기 '뒤' 에 걸면 이미 도착한 응답을 놓침 — Playwright 는 리스너가 붙기
      // 전에 지나간 이벤트를 되돌려주지 않으므로, 그 창을 지면 제품이 멀쩡한데도 10초를 기다리다
      // 붉어짐. 되풀이로는 못 고침: POST /group 은 상태를 바꾸는 호출이라 다시 누르면 두 번 묶음.
      // 먼저 걸고 · 누르고 · 그 뒤에 기다림 — architecture 쪽 refreshMap 이 쓰는 순서와 같음.
      const listReloaded = page.waitForResponse(
        (res) => res.url().includes("/api/clauded-docs/groups") &&
                res.request().method() === "GET" &&
                !res.url().includes("offset="),
        { timeout: 10_000 },
      );

      // POST /group 트리거.
      await clickGroupCreateButton(page);

      // 응답 후 list refresh — /groups endpoint 재호출 + group representative row 갱신.
      // member_count_badge 가시 — root row (server: created_at DESC 기준 최신 = C) 에 "+2" 표시 (3-1=2 members 추가).
      await listReloaded;

      // C (created_at DESC 기준 최신) 가 group representative — member_count_badge 노출 확인.
      const cRow = await revealRowByTitle(page, titles[2], "tr.doc-row.is-group-root");
      // 멤버수 배지 = shared Badge(role="count") → [data-doc-member-count] wrapper 안 .pill--count.
      //   group-root row 로 scope → 페이지 내 다른 count pill 과 미충돌.
      const badge = cRow.locator("[data-doc-member-count] .pill--count");
      await badge.waitFor({ state: "visible" });
      const badgeText = await badge.textContent();
      assert.strictEqual(badgeText, "+2",
        `member_count badge "+2" 표시 — 3 doc group 의 root + 2 추가 멤버 (got "${badgeText}")`);

      // 토스트 "Grouped 3" surface — TOAST_DURATION_MS_CD=3200 ms 윈도우 안에서 검증.
      const toast = page.locator(".doc-toast.ok", { hasText: "Grouped 3" });
      await toast.waitFor({ state: "visible", timeout: 3000 });

      // server-side 검증 — 3 doc 모두 folder_id 동일 (최신 = C.id 가 root).
      const folderC = await getDocFolderId(ids[2]);
      assert.strictEqual(folderC, ids[2], `C 가 root (folder_id == 자신 id)`);
      const folderA = await getDocFolderId(ids[0]);
      const folderB = await getDocFolderId(ids[1]);
      assert.strictEqual(folderA, ids[2], `A 의 folder_id = C.id`);
      assert.strictEqual(folderB, ids[2], `B 의 folder_id = C.id`);
    } finally {
      await context.close();
    }
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// ungroup: pre-seed 2-doc group → multi-select → POST /ungroup → folder_id NULL.

test("ungroup: 2-doc grouped pre-seed → multi-select → 'Ungroup' 클릭 → POST /ungroup → folder_id NULL 검증", async () => {
  const aTitle = makeTitle("acg-ungrp-A", 0);
  const bTitle = makeTitle("acg-ungrp-B", 0);
  const aRes = await postCreate({
    title: aTitle,    author: "ungroup-tester", html_body: makeHtmlBody(aTitle),
  });
  const bRes = await postCreate({
    title: bTitle,    author: "ungroup-tester", html_body: makeHtmlBody(bTitle),
  });
  // pre-seed group — UI 진입 전 server contract 직접 호출 (setup cost 회피).
  await postGroup([aRes.id, bRes.id]);
  try {
    // sanity — group 결성 직후 양쪽 folder_id 동일.
    const beforeA = await getDocFolderId(aRes.id);
    const beforeB = await getDocFolderId(bRes.id);
    assert.ok(beforeA !== null && beforeA === beforeB,
      `pre-seed group sanity — A.folder_id (${beforeA}) === B.folder_id (${beforeB}) !== NULL`);

    const context: BrowserContext = await browser.newContext();
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await page.locator("tr.doc-row").first().waitFor({ state: "visible" });

      // group root row (B = 최신) expand → A member 가시화 (multi-select 가능 상태).
      // 단, root row 의 checkbox 만 토글해도 server 가 row 단위 ungroup 처리.
      // → 양쪽 모두 ungroup 시키려면 expand → A 도 select 필요.
      // 간소화 — root row 만 selection 해도 server 가 그 row 의 folder_id 만 NULL 처리 →
      // 잔여 1 member 인 A 가 auto-ungroup trigger 발화 → A 도 자동 NULL.
      // 본 시나리오는 명시적 multi-select ungroup 검증이 목적이므로 expand 후 양쪽 모두 check.
      await expandGroup(page, bTitle);

      // 양쪽 모두 multi-select.
      await checkRowByTitle(page, bTitle);
      await checkRowByTitle(page, aTitle);

      // "2 selected" 확인.
      const toolbar = page.getByRole("toolbar", { name: "Bulk group actions" });
      await toolbar.getByText("2 selected", { exact: true }).waitFor({ state: "visible" });

      // POST /ungroup 트리거.
      await clickUngroupButton(page);

      // 토스트 "Ungrouped 2" — auto_ungrouped_ids 가 0 건이라 추가 note 없음.
      const toast = page.locator(".doc-toast.ok", { hasText: "Ungrouped 2" });
      await toast.waitFor({ state: "visible", timeout: 3000 });

      // server-side 검증 — 양쪽 folder_id 모두 NULL.
      const afterA = await getDocFolderId(aRes.id);
      const afterB = await getDocFolderId(bRes.id);
      assert.strictEqual(afterA, null, `A.folder_id NULL 처리됨`);
      assert.strictEqual(afterB, null, `B.folder_id NULL 처리됨`);
    } finally {
      await context.close();
    }
  } finally {
    await deleteDoc(bRes.id);
    await deleteDoc(aRes.id);
  }
});

// move-group: 2 group → PATCH /:id/move-group → folder_id 이동 + auto-ungroup.
//   · server-only surface (화면 진입점 없음) → app.inject 직접 검증 — auto-ungroup 시나리오와 동일 방식.

test("move-group: 2 group (각 2 doc) → PATCH /move-group → 멤버 이동 + auto-ungroup source trigger + self-move 400", async () => {
  // group A: a1 + a2 (a2 가 최신 = root) · group B: b1 + b2 (b2 가 최신 = root).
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
    // sanity — A 의 root = a2.id, B 의 root = b2.id (가장 최근 created_at).
    const a1Folder = await getDocFolderId(a1Res.id);
    assert.strictEqual(a1Folder, a2Res.id, `a1.folder_id = a2.id (a2 가 root)`);

    // PATCH a1 → group B (target root = b2.id).
    const moveRes = await app.inject({
      method: "PATCH",
      url: `/api/clauded-docs/${a1Res.id}/move-group`,
      payload: { target_group_root_id: b2Res.id },
    });
    assert.strictEqual(moveRes.statusCode, 200,
      `PATCH /move-group 성공 (got ${moveRes.statusCode}: ${moveRes.payload})`);
    const moveBody = moveRes.json() as {
      moved_id: number;
      from_folder_id: number | null;
      to_folder_id: number;
      auto_ungrouped_id: number | null;
    };
    assert.strictEqual(moveBody.moved_id, a1Res.id, `moved_id = a1`);
    assert.strictEqual(moveBody.from_folder_id, a2Res.id, `from_folder_id = 소스 root (a2)`);
    assert.strictEqual(moveBody.to_folder_id, b2Res.id, `to_folder_id = 대상 root (b2)`);
    // 소스 group A 잔여 1 member (a2) — 1-member auto-ungroup trigger 발화.
    assert.strictEqual(moveBody.auto_ungrouped_id, a2Res.id,
      `auto_ungrouped_id = 소스 잔여 1 member (a2)`);

    // server-side 검증 — a1.folder_id = b2.id (이동됨), a2.folder_id = NULL (auto-ungroup).
    const a1After = await getDocFolderId(a1Res.id);
    const a2After = await getDocFolderId(a2Res.id);
    assert.strictEqual(a1After, b2Res.id, `a1 의 folder_id 이동됨 = b2.id`);
    assert.strictEqual(a2After, null, `a2 (소스 잔여 1건) auto-ungroup → NULL`);

    // group B 유지 + a1 합류 — b1, b2 의 folder_id 변화 없음.
    const b1After = await getDocFolderId(b1Res.id);
    const b2After = await getDocFolderId(b2Res.id);
    assert.strictEqual(b1After, b2Res.id, `b1 의 folder_id 변화 없음 = b2.id`);
    assert.strictEqual(b2After, b2Res.id, `b2 가 여전히 root (자기 자신)`);

    // self-move 거부 — target_group_root_id == :id → 400 invalid_body.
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

// auto-ungroup: 3-doc group → ungroup 2 → 남은 1 doc 자동 folder_id NULL.

test("auto-ungroup: 3-doc group → 2 member POST /ungroup → 잔여 1 member 자동 folder_id NULL trigger", async () => {
  // server contract 직접 검증 — UI 진입 없이 trigger 발화만 확인.
  // UI 시나리오 (ACG-ungroup) 와 분리 — auto-ungroup 은 순수 server-side 동작.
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
    // sanity — 3 doc 모두 folder_id = grpRes.folder_id (= 최신 = C.id).
    assert.strictEqual(grpRes.folder_id, ids[2], `group root = C (latest)`);
    const aFolder = await getDocFolderId(ids[0]);
    const bFolder = await getDocFolderId(ids[1]);
    const cFolder = await getDocFolderId(ids[2]);
    assert.strictEqual(aFolder, ids[2], `A.folder_id = C.id`);
    assert.strictEqual(bFolder, ids[2], `B.folder_id = C.id`);
    assert.strictEqual(cFolder, ids[2], `C.folder_id = C.id (self-root)`);

    // ungroup 2 members (A + B) → 잔여 1 member (C) 가 1-member auto-ungroup trigger 발화 조건.
    const ungrpRes = await app.inject({
      method: "POST",
      url: "/api/clauded-docs/ungroup",
      payload: { member_ids: [ids[0], ids[1]] },
    });
    assert.strictEqual(ungrpRes.statusCode, 200,
      `POST /ungroup 성공 (got ${ungrpRes.statusCode}: ${ungrpRes.payload})`);
    const ungrpBody = ungrpRes.json() as {
      ungrouped_count: number;
      auto_ungrouped_ids: number[];
    };

    assert.strictEqual(ungrpBody.ungrouped_count, 2,
      `명시적 ungroup 2건 surface`);
    // auto_ungrouped_ids 가 잔여 C 의 id 포함 — 1-member trigger 검증의 핵심.
    assert.deepStrictEqual(ungrpBody.auto_ungrouped_ids, [ids[2]],
      `1-member auto-ungroup trigger 발화 — 잔여 1 member (C) 자동 해제됨`);

    // 최종 server 상태 — 3 doc 모두 folder_id NULL.
    const finalA = await getDocFolderId(ids[0]);
    const finalB = await getDocFolderId(ids[1]);
    const finalC = await getDocFolderId(ids[2]);
    assert.strictEqual(finalA, null, `A.folder_id NULL 처리됨 (명시적)`);
    assert.strictEqual(finalB, null, `B.folder_id NULL 처리됨 (명시적)`);
    assert.strictEqual(finalC, null,
      `C.folder_id NULL 처리됨 (auto-ungroup trigger — 잔여 1건 자동 해제)`);
  } finally {
    for (const id of ids) await deleteDoc(id);
  }
});

// cascade-toast: group 생성 → toast notification dismissible (3초).

test("cascade-toast: 3-doc group 생성 → 'Grouped 3' toast 가시 + TOAST_DURATION_MS_CD (3.2초) 후 자동 dismiss", async () => {
  // 격리 seed 3 doc.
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

      // 토스트 가시 — '.doc-toast.ok' 매칭 + 'role="status" aria-live="polite"'.
      // ARIA live region 검증으로 a11y screen reader announce 정합 확인.
      const toast = page.locator(".doc-toast.ok", { hasText: "Grouped 3" });
      await toast.waitFor({ state: "visible", timeout: 3000 });

      // role + aria-live 속성 검증 — accessibility 회귀 방지.
      const role = await toast.getAttribute("role");
      const ariaLive = await toast.getAttribute("aria-live");
      assert.strictEqual(role, "status", `토스트 role=status (WCAG 4.1.3 status messages)`);
      assert.strictEqual(ariaLive, "polite", `토스트 aria-live=polite (assertive 아님)`);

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

// helper — 지정 제목 행의 제목 본문 상자 폭(px) · 카드 본문 client 폭.
//   ponytail: 폭 하한만 잰다 — clamp(-webkit-line-clamp:1) 가 높이를 1줄로 고정해 높이로는 접힘을 못 잡는다.
//   실효화 경로 — scrollHeight 를 lineHeight 와 비교.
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

// column-width: 카드 폭 바닥에서 제목 본문 상자의 하한 고정.
//   · 목록 모드 컬럼 합이 카드 본문 폭 1010px 를 여유 0 으로 채운다.

test("column-width: 1010px 카드 바닥에서 제목 본문 상자가 목록·검색 모드 모두 ≥340px", async () => {
  // 'widthpin' = 이 테스트 전용 검색 토큰 — 앞뒤 공백으로 끊겨 tsvector 단어 하나로 잡힌다.
  const wideTitle = `${SUITE_MARKER} widthpin ${"W".repeat(78)}`;
  const wide = await postCreate({
    title: wideTitle,
    author: "load-more-tester",
    html_body: makeHtmlBody(wideTitle),
  });
  try {
    // 1280px 이하 뷰포트에서 카드가 셸 min-width 바닥에 닿는다 — 그 바닥이 측정 기준점.
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page: Page = await context.newPage();
    try {
      await openPage(page, `${serverUrl}/#clauded-docs`, { waitUntil: "networkidle" });
      await revealRowByTitle(page, wideTitle);

      const listBox = await measureTitleBox(page, "widthpin");
      assert.strictEqual(
        listBox.cardClient,
        1010,
        `카드 본문 폭 바닥 1010px — 기준점이 바뀌면 아래 하한도 다시 실측해야 한다 (got ${listBox.cardClient})`,
      );
      assert.ok(listBox.width >= 340, `목록 모드 제목 본문 상자 ≥340px (got ${listBox.width})`);

      // 검색 모드 — relevance 컬럼이 빠진 뒤로 컬럼 구성은 목록 모드와 같으나, 제목 하한은 따로 잰다.
      // stage 섹션 머리 소멸 = 모드 전환 완료 신호 (섹션은 목록 모드 열림/전체 필터 전용).
      await page.locator("input.bar-search-field").fill("widthpin");
      await page.waitForFunction(
        () => document.querySelectorAll("tr.doc-stage-section").length === 0,
        undefined,
        { timeout: 10_000 },
      );
      await page.locator("tr.doc-row", { hasText: "widthpin" }).first().waitFor({ state: "visible" });

      const searchBox = await measureTitleBox(page, "widthpin");
      assert.ok(searchBox.width >= 340, `검색 모드 제목 본문 상자 ≥340px (got ${searchBox.width})`);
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
