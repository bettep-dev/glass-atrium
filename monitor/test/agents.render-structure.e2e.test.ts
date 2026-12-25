// E2E chromium harness for the agents screen (screens/agents.jsx): painted facts a node render
// cannot hold — focus rings inside clipping scrollers, the review-flag chart's height, the
// task-type matrix fitting its card at 1440, and the ring after a keyboard Retry.
//
// Runner: npx tsx --test test/agents.render-structure.e2e.test.ts
// Prereqs (unmet → RED, no skip guard): `npm run build:jsx`, installed chromium. No network: the shell's scripts and fonts are repository copies.
// App: stripped Fastify serving the row payloads below; every other /api read answers empty.

import test, { after, afterEach, before, describe } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");
const AGENT_NAMES = ["dev-react", "dev-shell", "dev-db"];
const TASK_TYPES = ["bug-fix", "feature", "refactor", "research", "plan", "review", "diagnosis", "doc", "cleanup"];
const MATRIX_SELECTOR = "#agents-success-rates .tbl-wrap";
// More lifecycle agents than the S slot holds → the no-record card has a remainder to roll up.
const LIFECYCLE_AGENTS = ["dev-react", "dev-shell", "dev-db", "dev-node", "dev-python", "dev-front", "dev-swift", "dev-rag"];
const PAIRED_CARD_IDS = ["agents-failing-pairs", "agents-lifecycle"];
// One list row: more empty body than this under a card's last row is a half-empty card.
const ROW_PX = 40;
// The type scale's floor: no chart label renders below it.
const META_FLOOR_PX = 13;

const ROW_TABLES = [
  { name: "ledger", selector: "#agents-summary tr[data-roving-row]" },
  { name: "lifecycle", selector: "#agents-lifecycle tr[data-roving-row]" },
];

interface RenderContext {
  app: FastifyInstance;
  browser: Browser;
  page: Page;
}

interface RingEdges {
  left: boolean;
  right: boolean;
}

// summary answers 500 while set — the cold-error page a Retry recovers from
const summaryOutage = { isOn: false };

// every pair filled, one agent at a low sample → the widest cell text in every column
function getSuccessRateRows() {
  return AGENT_NAMES.flatMap((name, index) => TASK_TYPES.map((task_type) => {
    const total = index === 0 ? 3 : 140;
    const failure = index === 2 ? 70 : 1;
    return {
      agent: `glass-atrium-${name}`, task_type, event_date: "2026-09-24", total_count: total,
      success_count: total - failure, failure_count: failure, reconstructed_count: 0, success_rate: (total - failure) / total,
    };
  }));
}

// 30 days → enough labels to crowd the x-axis at 1024
function getReviewFlagRows() {
  const lastDay = Date.UTC(2026, 8, 24);
  return Array.from({ length: 30 }, (_, index) => {
    const event_date = new Date(lastDay - (29 - index) * 86_400_000).toISOString().slice(0, 10);
    const flagged = (index % 5) + 1;
    return {
      event_date, total_count: 20, review_flagged_count: flagged, empty_metric_count: flagged - 1, polar_mismatch_count: 1,
      review_flag_ratio: flagged / 20, empty_metric_ratio: (flagged - 1) / 20,
    };
  });
}

async function openRenderContext(width = 1024): Promise<RenderContext> {
  const app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });

  app.get("/api/agents/summary", async (_request, reply) => {
    if (summaryOutage.isOn) return reply.code(500).send({ error: "summary read failed" });
    return {
      agents: AGENT_NAMES.map((name) => ({
        agent_id: `glass-atrium-${name}`, agent_name: name, status: "active", success_pct: 92, runs: 40, needs_context_count: 2,
      })),
      meta: { total_agents: AGENT_NAMES.length },
    };
  });
  app.get("/api/agents/success-rate", async () => ({ rows: getSuccessRateRows() }));
  app.get("/api/agents/review-flag-timeseries", async () => ({ rows: getReviewFlagRows() }));
  app.get("/api/agents/lifecycle-stats", async () => ({
    rows: LIFECYCLE_AGENTS.map((agent_type) => ({ agent_type, start_count: 4, stop_count: 4, completed_count: 3, p95_duration_sec: 60 })),
  }));
  app.get("/api/*", async () => ({ rows: [] }));

  await app.ready();
  const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await openPage(page, `${serverUrl}/#agents`);
  for (const table of ROW_TABLES) {
    await page.waitForSelector(table.selector, { timeout: 30_000 });
  }
  return { app, browser, page };
}

async function closeRenderContext(ctx: RenderContext | undefined): Promise<void> {
  await ctx?.browser?.close();
  await ctx?.app?.close();
}

// Keyboard modality first, so the row matches :focus-visible exactly as a Tab user sees it.
async function focusRowByKeyboard(page: Page, selector: string): Promise<void> {
  const row = page.locator(selector).first();
  await row.scrollIntoViewIfNeeded();
  await page.keyboard.press("Shift");
  await row.focus();
}

// Paint check: the 2px strips just inside the scroller's left and right clip edges, at the
// row's vertical middle, compared against the resolved focus-ring token colour.
async function getRingEdges(page: Page, selector: string): Promise<RingEdges> {
  const box = await page.locator(selector).first().evaluate((row) => {
    let scroller = row.parentElement;
    while (scroller && !/(auto|hidden|scroll)/.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement;
    const rowRect = row.getBoundingClientRect();
    const clipRect = (scroller ?? row).getBoundingClientRect();
    const left = Math.max(rowRect.left, clipRect.left);
    const right = Math.min(rowRect.right, clipRect.right);
    return { x: Math.ceil(left), y: Math.round(rowRect.top + rowRect.height / 2), width: Math.floor(right - Math.ceil(left)) };
  });
  const hits = await getRingHits(page, box);

  return { left: hits.slice(0, 3).some(Boolean), right: hits.slice(-3).some(Boolean) };
}

// One screen row of pixels → which of them carry the resolved focus-ring token colour.
async function getRingHits(page: Page, box: { x: number; y: number; width: number }): Promise<boolean[]> {
  const png = await page.screenshot({ clip: { x: box.x, y: box.y, width: box.width, height: 1 } });

  return page.evaluate(async (b64) => {
    const probe = document.createElement("span");
    probe.style.color = "rgb(var(--focus-ring))";
    document.body.append(probe);
    const ring = getComputedStyle(probe).color.match(/\d+/g)!.map(Number);
    probe.remove();

    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
    return Array.from({ length: img.width }, (_, x) => {
      const [r, g, b] = ctx.getImageData(x, 0, 1, 1).data;
      return Math.abs(r - ring[0]) + Math.abs(g - ring[1]) + Math.abs(b - ring[2]) < 24;
    });
  }, png.toString("base64"));
}

// The row through the focused element's middle, spanning its left outline band → ring painted there or not.
async function getFocusedRingBox(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    const y = Math.round(Math.min(Math.max(rect.top + rect.height / 2, 1), window.innerHeight - 2));
    return {
      name: `${el.tagName.toLowerCase()}#${el.id}`,
      box: { x: Math.max(0, Math.floor(rect.left - reach - 1)), y, width: Math.ceil(reach) + 3 },
    };
  });
}

// An unmeasured matrix is wide too → a wide one counts as measured only once a narrower page has stacked it.
async function openTaskTypeFold(page: Page, mode: "stacked" | "wide"): Promise<void> {
  const toggle = page.getByRole("button", { name: /By task type/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const fullMatrix = page.getByRole("button", { name: /Full matrix/ });
  if ((await fullMatrix.getAttribute("aria-expanded")) !== "true") await fullMatrix.click();
  if (mode === "wide") {
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.waitForSelector(`${MATRIX_SELECTOR}[data-table-mode="stacked"]`, { timeout: 30_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await page.waitForSelector(`${MATRIX_SELECTOR}[data-table-mode="${mode}"]`, { timeout: 30_000 });
}

describe("agents screen at 1024px", () => {
  let ctx: RenderContext;

  before(async () => {
    ctx = await openRenderContext();
  });

  after(() => closeRenderContext(ctx));

  for (const table of ROW_TABLES) {
    test(`a keyboard-focused ${table.name} row paints its focus ring on both sides inside its scroller`, async () => {
      await focusRowByKeyboard(ctx.page, table.selector);

      assert.deepEqual(await getRingEdges(ctx.page, table.selector), { left: true, right: true });
    });
  }
});

describe("agents screen at 1024px, charts and Retry", () => {
  let ctx: RenderContext;

  before(async () => {
    ctx = await openRenderContext();
  });

  after(async () => {
    summaryOutage.isOn = false;
    await closeRenderContext(ctx);
  });

  test("the review-flag chart draws at a readable height inside its open fold", async () => {
    const chart = ctx.page.locator("#agents-review-flags [role=img]").first();
    await chart.scrollIntoViewIfNeeded();

    assert.ok(((await chart.boundingBox())?.height ?? 0) >= 160);
  });

  test("the review-flag x-axis keeps the first and last day, the minimum label gap, and every label over the plot", async () => {
    await ctx.page.locator("#agents-review-flags .recharts-xAxis").first().scrollIntoViewIfNeeded();
    const axis = await ctx.page.evaluate(() => {
      const minGap = (window as never as { UI: { CHART_TICK_MIN_GAP_PX: number } }).UI.CHART_TICK_MIN_GAP_PX;
      const root = document.querySelector("#agents-review-flags .recharts-xAxis")!;
      const plot = root.querySelector(".recharts-cartesian-axis-line")!.getBoundingClientRect();
      const boxes = Array.from(root.querySelectorAll(".recharts-cartesian-axis-tick text"))
        .map((t) => ({ label: (t.textContent || "").trim(), box: t.getBoundingClientRect() }))
        .filter((t) => t.box.width > 0)
        .sort((l, r) => l.box.left - r.box.left);
      const crowded = boxes.slice(1).flatMap((t, i) => {
        const gap = t.box.left - boxes[i]!.box.right;
        return gap < minGap ? [`${boxes[i]!.label}→${t.label} ${gap.toFixed(1)}px`] : [];
      });
      // 0.5px: subpixel text metrics at the plot edge
      const spilled = boxes.flatMap((t) => (t.box.left < plot.left - 0.5 || t.box.right > plot.right + 0.5 ? [`${t.label} past the plot`] : []));
      return { ends: [boxes[0]?.label, boxes.at(-1)?.label], faults: [...crowded, ...spilled] };
    });

    assert.deepStrictEqual(axis.ends, ["08-26", "09-24"], "first and last day stay labelled");
    assert.deepStrictEqual(axis.faults, [], `x-axis label faults: ${axis.faults.slice(0, 4).join(" · ")}`);
  });

  test("a keyboard Retry that recovers the page leaves a painted focus ring on the element it focuses", async () => {
    summaryOutage.isOn = true;
    await ctx.page.reload({ waitUntil: "load" });
    const retry = ctx.page.getByRole("button", { name: "Retry" }).first();
    await retry.waitFor({ timeout: 30_000 });
    summaryOutage.isOn = false;

    await ctx.page.keyboard.press("Shift");
    await retry.focus();
    await ctx.page.keyboard.press("Enter");
    await ctx.page.waitForSelector(ROW_TABLES[0].selector, { timeout: 30_000 });
    const { name, box } = await getFocusedRingBox(ctx.page);

    assert.ok((await getRingHits(ctx.page, box)).some(Boolean), `no ring painted beside ${name}`);
  });
});

// Agents the owner made, busiest first, as the summary route orders them.
function getCrew(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const name = `crew-${String(index + 1).padStart(3, "0")}`;
    return { agent_id: name, agent_name: name, origin: "user", status: "active", success_pct: 92, runs: 200 - index, needs_context_count: 0 };
  });
}

describe("what the owner reads and can do on the agents screen", () => {
  let ctx: RenderContext;

  before(async () => {
    ctx = await openRenderContext();
  });

  afterEach(() => ctx.page.unrouteAll({ behavior: "ignoreErrors" }));

  after(() => closeRenderContext(ctx));

  async function openCrew(count: number): Promise<void> {
    const crew = getCrew(count);
    await ctx.page.route("**/api/agents/summary?*", (route) => {
      const limit = Number(new URL(route.request().url()).searchParams.get("limit"));
      return route.fulfill({ json: { agents: crew.slice(0, limit), meta: { total_agents: count } } });
    });
    // the address keeps the last test's period → each test opens the page at its defaults
    await ctx.page.evaluate(() => history.replaceState(null, "", "#agents"));
    await ctx.page.reload({ waitUntil: "load" });
    await ctx.page.getByText("crew-001").first().waitFor({ timeout: 30_000 });
  }

  // Does the act that starts a read (the summary's by default) and holds its answer back → the page as painted while it reads.
  async function startHeldRead(act: () => Promise<void>, read = "**/api/agents/summary?*"): Promise<void> {
    const { page } = ctx;
    await page.route(read, () => new Promise(() => {}));
    const nextRead = page.waitForRequest(read);
    await act();
    await nextRead;
    // two frames → the render the act started is painted
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  }

  // one summary read answers at most 50 agents, the ones with the most runs, and counts all of them
  const crewSizes = [
    { name: "more agents than one read answers", count: 73, inList: /\b50 of 73 agents by runs\b/, inDrawer: /\b1 of 50 listed agents\b/ },
    { name: "exactly as many agents as one read answers", count: 50, inList: /(?<!of )\b50 agents\b/, inDrawer: /\b1 of 50 agents\b/ },
  ];
  for (const row of crewSizes) {
    test(`${row.name}: the list and the drawer say how many of them are listed`, async () => {
      await openCrew(row.count);
      const pageText = await ctx.page.locator("body").innerText();

      assert.equal(new Set(pageText.match(/crew-\d{3}/g)).size, 50, "agents on the page");
      assert.match(pageText, row.inList);

      await ctx.page.getByText("crew-001").first().click();
      assert.match(await ctx.page.getByRole("dialog").innerText(), row.inDrawer);
    });
  }

  const readActs = [
    { name: "a refresh keeps the listed agents on screen while it reads", button: "Refresh agent data", isListed: true },
    { name: "a newly chosen period never stands over the last period's agents while it reads", button: "Last 7d", isListed: false },
  ];
  for (const row of readActs) {
    test(row.name, async () => {
      const { page } = ctx;
      await openCrew(1);

      await startHeldRead(() => page.getByRole("button", { name: row.button }).click());

      assert.equal((await page.getByText("crew-001").count()) > 0, row.isListed);
    });
  }

  const actsAfterFailure = [
    { name: "a Retry of a list that never loaded keeps the failure on screen while it reads", button: "Retry", isTold: true },
    { name: "a newly chosen period never stands under the last period's failure while it reads", button: "Last 7d", isTold: false },
  ];
  for (const row of actsAfterFailure) {
    test(row.name, async () => {
      const { page } = ctx;
      const failure = page.locator("#agents-summary").getByText("Couldn't load");
      await page.route("**/api/agents/summary?*", (route) => route.fulfill({ status: 500, json: { error: "summary read failed" } }));
      await page.evaluate(() => history.replaceState(null, "", "#agents"));
      await page.reload({ waitUntil: "load" });
      await failure.first().waitFor({ timeout: 30_000 });

      await startHeldRead(() => page.getByRole("button", { name: row.button }).first().click());

      assert.equal((await failure.count()) > 0, row.isTold);
    });
  }

  test("a step to the next agent never shows the last agent's failed read while the next one's is out", async () => {
    const { page } = ctx;
    const drawer = page.getByRole("dialog");
    const failure = drawer.getByText("Couldn't load recent activity");
    await openCrew(2);
    await page.route("**/api/outcomes/search?agent=crew-001&*", (route) => route.fulfill({ status: 500, json: { error: "outcome read failed" } }));
    await page.getByText("crew-001").first().click();
    await failure.first().waitFor({ timeout: 5_000 });

    await startHeldRead(() => page.keyboard.press("ArrowDown"), "**/api/outcomes/search?agent=crew-002&*");

    assert.equal(await drawer.getByRole("button", { name: "Delete crew-002" }).count(), 1, "the drawer is on the next agent");
    assert.equal(await failure.count(), 0, "no failure is told for an agent whose read is still out");
  });

  const closeActs = [
    { name: "Escape", close: (page: Page) => page.keyboard.press("Escape") },
    { name: "the close button in the head", close: (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Close details" }).click({ force: true }) },
    { name: "a press beside the drawer", close: (page: Page) => page.mouse.click(8, 8) },
  ];
  for (const { name, close } of closeActs) {
    test(`${name} closes the agent drawer only while no delete runs, so a refused delete is told in it`, async () => {
      const { page } = ctx;
      const refusal = "crew-001 is still named in the routing table";
      let refuse = () => {};
      const isRefused = new Promise<void>((done) => { refuse = done; });
      await openCrew(1);
      await page.route("**/api/agents/crew-001", async (route) => {
        await isRefused;
        await route.fulfill({ json: { result: "refused", name: "crew-001", reasons: [refusal] } });
      });
      const drawer = page.getByRole("dialog");
      const countCloses = async () => ({
        live: await drawer.getByRole("button", { name: "Close details", disabled: false }).count(),
        off: await drawer.getByRole("button", { name: "Close details", disabled: true }).count(),
      });
      await page.getByText("crew-001").first().click();
      await drawer.getByRole("button", { name: "Delete crew-001" }).click();
      await drawer.getByRole("textbox").fill("crew-001");
      await drawer.getByRole("button", { name: /^Confirm/ }).click();
      await drawer.getByText("Deleting…").waitFor({ timeout: 5_000 });

      await close(page);
      assert.equal(await drawer.count(), 1, "the drawer is open while the delete runs");
      assert.deepEqual(await countCloses(), { live: 0, off: 1 }, "its close button reads as unavailable");
      refuse();
      await drawer.getByText(refusal).waitFor({ timeout: 5_000 });
      assert.deepEqual(await countCloses(), { live: 1, off: 0 }, "it is live again once the answer is in");

      await close(page);
      await drawer.waitFor({ state: "detached", timeout: 5_000 });
    });
  }
});

// Each paired card: its bottom edge, and the empty body under its last table row.
async function getPairedCardFill(page: Page) {
  return page.evaluate((ids) => ids.map((id) => {
    const card = document.getElementById(id)!.querySelector(".card") ?? document.getElementById(id)!;
    const body = card.querySelector(".card-body")!;
    const lastRow = Array.from(card.querySelectorAll("tbody tr")).at(-1)!;
    return { id, bottom: card.getBoundingClientRect().bottom, slack: body.getBoundingClientRect().bottom - lastRow.getBoundingClientRect().bottom };
  }), PAIRED_CARD_IDS);
}

describe("agents screen at 1440px", () => {
  let ctx: RenderContext;

  before(async () => {
    ctx = await openRenderContext(1440);
  });

  after(() => closeRenderContext(ctx));

  test("the failing-pairs and no-record cards end at one edge with no half-empty body wherever they share a row", async () => {
    try {
      for (const width of [1440, 1920]) {
        await ctx.page.setViewportSize({ width, height: 900 });
        const cards = await getPairedCardFill(ctx.page);
        const label = `${width}: ${cards.map((c) => `${c.id} bottom ${Math.round(c.bottom)} slack ${Math.round(c.slack)}`).join(" | ")}`;
        assert.ok(Math.abs(cards[0]!.bottom - cards[1]!.bottom) < 1, label);
        for (const card of cards) assert.ok(card.slack < ROW_PX, label);
      }
    } finally {
      await ctx.page.setViewportSize({ width: 1440, height: 900 });
    }
  });

  test("the paired tables sit flush on the .tbl cell geometry in the shared sans face", async () => {
    const cards = await ctx.page.evaluate((ids) => ids.map((id) => {
      const card = document.getElementById(id)!.querySelector(".card")!;
      const body = getComputedStyle(card.querySelector(".card-body")!);
      const rows = Array.from(card.querySelectorAll("tbody tr"));
      const [first] = rows;
      const cells = Array.from(first!.querySelectorAll("td"));
      const head = getComputedStyle(card.querySelector("thead th")!);
      const numericHead = getComputedStyle(card.querySelector("thead th:last-child")!);
      return {
        id,
        bodyPad: [body.paddingTop, body.paddingRight, body.paddingBottom, body.paddingLeft].join(" "),
        edge: [getComputedStyle(cells[0]!).paddingLeft, getComputedStyle(cells.at(-1)!).paddingRight],
        rowHeights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
        lastAlign: [numericHead.textAlign, getComputedStyle(cells.at(-1)!).textAlign],
        headFace: [head.textTransform, head.fontFamily, head.backgroundColor],
        bodyFont: getComputedStyle(cells[0]!).fontFamily,
      };
    }), PAIRED_CARD_IDS);
    for (const card of cards) {
      const label = JSON.stringify(card);
      assert.equal(card.bodyPad, "0px 0px 0px 0px", `flush body — ${label}`);
      assert.deepEqual(card.edge, ["16px", "16px"], `edge cells carry the card padding — ${label}`);
      assert.ok(card.rowHeights.length > 0 && card.rowHeights.every((h) => h >= ROW_PX), `no row below the 40 line — ${label}`);
      assert.deepEqual(card.lastAlign, ["right", "right"], `the numeric column stays right-aligned — ${label}`);
      assert.equal(card.headFace[0], "none", `header in sentence case — ${label}`);
      assert.doesNotMatch(card.headFace[1], /JetBrains Mono/, `header stays sans — ${label}`);
      assert.doesNotMatch(card.bodyFont, /JetBrains Mono/, `body sets sans — ${label}`);
    }
    const lifecycle = cards.find((c) => c.id === "agents-lifecycle")!;
    assert.ok(lifecycle.rowHeights.every((h) => h === ROW_PX), `one-line rows sit on the 40 line — ${JSON.stringify(lifecycle.rowHeights)}`);
  });

  test("the performance card sorts from its column heads: no select, no band between the head and the ledger, one head sorted", async () => {
    try {
      for (const width of [1440, 1024]) {
        await ctx.page.setViewportSize({ width, height: 900 });
        const geometry = await ctx.page.evaluate((id) => {
          const card = document.getElementById(id)!;
          const head = card.querySelector(".card-head")!;
          const headRow = card.querySelector("thead tr")!;
          return {
            selectsInCard: card.querySelectorAll("select").length,
            sorted: [...headRow.querySelectorAll("th[aria-sort]")]
              .filter((th) => th.getAttribute("aria-sort") !== "none")
              .map((th) => `${th.getAttribute("aria-sort")}:${th.querySelector("button.tbl-sort")?.textContent?.trim()}`),
            sortButtons: headRow.querySelectorAll("th[aria-sort] > button.tbl-sort").length,
            band: headRow.getBoundingClientRect().top - head.getBoundingClientRect().bottom,
            headRowHeight: headRow.getBoundingClientRect().height,
            headHeight: head.getBoundingClientRect().height,
            headMin: parseFloat(getComputedStyle(head).minHeight),
          };
        }, "agents-summary");
        const label = `${width}: ${JSON.stringify(geometry)}`;
        assert.equal(geometry.selectsInCard, 0, `no separate sort select — ${label}`);
        assert.equal(geometry.sortButtons, 5, `every sortable head holds its sort button — ${label}`);
        assert.equal(geometry.sorted.length, 1, `exactly one head carries the order — ${label}`);
        assert.match(geometry.sorted[0], /^descending:Failed or blocked/, `the ledger opens on breakages — ${label}`);
        assert.equal(geometry.headRowHeight, ROW_PX, `the sortable header row sits on the 40 step — ${label}`);
        assert.ok(Math.abs(geometry.band) < 1, `the ledger header starts at the head's bottom edge — ${label}`);
        assert.ok(Math.abs(geometry.headHeight - geometry.headMin) < 1, `the head stays one line at its floor — ${label}`);
      }
    } finally {
      await ctx.page.setViewportSize({ width: 1440, height: 900 });
    }
  });

  test("no chart label renders below the meta floor", async () => {
    const sizes = await ctx.page.evaluate(() =>
      Array.from(document.querySelectorAll(".recharts-wrapper text"))
        .filter((t) => (t.textContent || "").trim() !== "")
        .map((t) => ({ text: (t.textContent || "").trim(), px: parseFloat(getComputedStyle(t).fontSize) })),
    );
    assert.ok(sizes.length > 0, "the screen draws chart labels");
    const small = sizes.filter((s) => s.px < META_FLOOR_PX);
    assert.deepEqual(small, [], `${small.length} of ${sizes.length} chart labels below ${META_FLOOR_PX}px`);
  });

  test("the task-type matrix shows every column without a sideways scroll", async () => {
    await openTaskTypeFold(ctx.page, "wide");
    const result = await ctx.page.locator(MATRIX_SELECTOR).evaluate((el) => ({
      mode: el.getAttribute("data-table-mode"),
      overflow: (el.querySelector("table") as HTMLElement).getBoundingClientRect().width - el.clientWidth,
    }));

    assert.equal(result.mode, "wide", "the matrix keeps its sparkline columns at 1440");
    assert.ok(result.overflow <= 1, `matrix overflows its card by ${result.overflow}px`);
  });

  test("every block in the task-type fold starts on the card's one padding column", async () => {
    await openTaskTypeFold(ctx.page, "wide");
    const insets = await ctx.page.evaluate(() => {
      const region = document.querySelector("#agents-success-rates") as HTMLElement;
      const card = region.closest(".card") as HTMLElement;
      const edge = card.getBoundingClientRect().left + card.clientLeft;
      // [name, element, measure its content edge rather than its box edge]
      const blocks: Array<[string, Element | null | undefined, boolean]> = [
        ["fold head toggle", card.querySelector(":scope > :first-child button"), false],
        ["first body block", region.querySelector('[aria-label="Off-target pairs per agent"]') ?? region.querySelector(".px-card-pad p"), false],
        ["full matrix toggle", Array.from(region.querySelectorAll("button")).find((b) => /Full matrix/.test(b.textContent ?? "")), false],
        ["matrix head cell", region.querySelector("thead th"), true],
        ["matrix row cell", region.querySelector("tbody tr > :first-child"), true],
      ];
      const lefts = blocks.map(([name, el, isContent]) => [name, el
        ? el.getBoundingClientRect().left - edge + (isContent ? parseFloat(getComputedStyle(el).paddingLeft) : 0)
        : Number.NaN] as const);
      return { pad: parseFloat(getComputedStyle(card).getPropertyValue("--card-pad")), lefts };
    });

    for (const [name, left] of insets.lefts) {
      assert.ok(Math.abs(left - insets.pad) < 0.5, `${name} starts ${left}px in, not on the ${insets.pad}px card padding`);
    }
  });
});

// Page-scrolled ledgers: the head sticks to the nearest vertical scroller once the page scrolls into the body.
const STICKY_TABLES = [
  { name: "activity ledger", cardId: "agents-summary", isShowAll: false },
  { name: "most-failing pairs after Show all", cardId: "agents-failing-pairs", isShowAll: true },
  { name: "no completion record after Show all", cardId: "agents-lifecycle", isShowAll: true },
  { name: "task-type full matrix", cardId: "agents-success-rates", isShowAll: false, isFold: true },
];

describe("agents screen at 1024px, task-type matrix", () => {
  let ctx: RenderContext;

  before(async () => {
    ctx = await openRenderContext(1024);
  });

  after(() => closeRenderContext(ctx));

  test("the full matrix stacks its rows instead of clipping a column past the fold", async () => {
    await openTaskTypeFold(ctx.page, "stacked");
    const result = await ctx.page.locator(MATRIX_SELECTOR).evaluate((el) => ({
      mode: el.getAttribute("data-table-mode"),
      overflow: (el.querySelector("table") as HTMLElement).getBoundingClientRect().width - el.clientWidth,
    }));

    assert.equal(result.mode, "stacked");
    assert.ok(result.overflow <= 1, `matrix overflows its fold by ${result.overflow}px`);
  });
});

describe("agents screen at 1440px, sticky table heads", () => {
  let ctx: RenderContext;

  before(async () => {
    ctx = await openRenderContext(1440);
    // room below the last card → each ledger scrolls half a body past its head, whatever the folds below it hold
    await ctx.page.evaluate(() => {
      document.body.style.paddingBottom = "100vh";
    });
  });

  after(() => closeRenderContext(ctx));

  for (const row of STICKY_TABLES) {
    test(`${row.name}: the column head sticks to the top of its scroller after a scroll into the body`, async () => {
      if (row.isFold) await openTaskTypeFold(ctx.page, "wide");
      if (row.isShowAll) await ctx.page.locator(`#${row.cardId} button`, { hasText: /^Show all/ }).click();
      const result = await ctx.page.evaluate(({ cardId, rowPx }) => {
        const head = document.querySelector(`#${cardId} thead th`) as HTMLElement;
        const body = document.querySelector(`#${cardId} tbody`) as HTMLElement;
        let scroller: HTMLElement | null = head.parentElement;
        while (scroller && !(/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
        const target = scroller ?? (document.scrollingElement as HTMLElement);
        // a head the previous case left stuck reads its stuck top → measure its start from an unscrolled view
        target.scrollTop = 0;
        const viewTop = scroller ? scroller.getBoundingClientRect().top : 0;
        // half the body under the head: far enough that an unstuck head leaves the view, near enough to stay in its table
        const offsetPx = body.getBoundingClientRect().height / 2;
        const headStartPx = head.getBoundingClientRect().top - viewTop + target.scrollTop;
        const room = target.scrollHeight - target.clientHeight - headStartPx;
        target.scrollTop = headStartPx + offsetPx;
        // any scroll container between head and card binds the sticky head, overflowing or not → only the page may hold it
        const card = document.getElementById(cardId) as HTMLElement;
        let isPageScroller = true;
        for (let el = head.parentElement; el && el !== card.parentElement; el = el.parentElement) if (/(auto|scroll|hidden)/.test(getComputedStyle(el).overflowY)) isPageScroller = false;
        return { canScroll: room > offsetPx && offsetPx >= rowPx, offsetPx: head.getBoundingClientRect().top - viewTop, isPageScroller };
      }, { cardId: row.cardId, rowPx: ROW_PX });

      assert.equal(result.canScroll, true, `${row.name}: the scroller reaches half a body past the head's start`);
      assert.equal(result.isPageScroller, true, `${row.name}: the head sticks to the page, not to a scroller inside its card`);
      assert.ok(Math.abs(result.offsetPx) <= 1, `${row.name}: head ${result.offsetPx}px off the scroller top`);
    });
  }
});
