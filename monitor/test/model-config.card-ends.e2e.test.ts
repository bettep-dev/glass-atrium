// E2E chromium check for the Models & budgets screen (screens/model-config.jsx): the agent card spans the page above the
// daemon split row, a long roster scrolls with the page, ticking an agent never moves a row, and the split row's two columns end together — none of which a node render can measure.
//
// Runner: npx tsx --test test/model-config.card-ends.e2e.test.ts
// Prereqs (unmet → RED, no skip guard): `npm run build:jsx`, installed chromium. No network: the shell's scripts and fonts are repository copies.
// App: stripped Fastify serving the config below; every other /api read answers empty.

import test from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { chromium } from "playwright";

import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");
const MODEL = "claude-opus-5-5";

// the shipped roster: one model tier, two caps, four call tiers, one saved cap among them
const CONFIG = {
  domains: [
    {
      domain: "model.daemon_cycle_worker",
      desired: MODEL,
      actual: MODEL,
      drift: false,
      apply_mode: "next-cycle",
      editable: true,
      pricing_known: true,
    },
  ],
  budgets: ["budget.worker_max_usd", "budget.pre_verify_max_usd"].map((domain) => ({
    domain,
    desired: "10.00",
    actual: "10.00",
    drift: false,
    apply_mode: "next-cycle",
  })),
  tiers: [
    "tier.worker_effort",
    "tier.pre_verify_effort",
    "tier.worker_max_output_tokens",
    "tier.pre_verify_max_output_tokens",
  ].map((domain) => ({ domain, desired: null, actual: null, file_error: null, drift: false, apply_mode: "next-cycle" })),
  known_models: [MODEL],
  daemon_config_sync: "ok",
};

// side-by-side widths only — below 1280 the row stacks and has no shared end edge.
// Every card ends at its own content (spec 44084 §12.3, owner decision) → the balance check gives way to it, never the reverse
for (const width of [1280, 1440, 1568, 1920]) {
  test(`${width}px: the two daemon columns share a top, every card ends at its last row, and the columns end within one row of each other`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => CONFIG);
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector(".split-row .split-col table tbody tr td input", { timeout: 30_000 });
      // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
      const ends = await page.evaluate(() => {
        const row = document.querySelector(".split-row")!;
        // a column is a card itself (the call tiers) or a stack of cards (daemon model + caps)
        const [stack, tiers] = [row.children[0], row.children[1]].map((column) =>
          column.matches(".card") ? [column] : [...column.querySelectorAll(".card")],
        );
        const cards = [...stack, ...tiers].map((card) => {
          const box = card.getBoundingClientRect();
          const body = card.querySelector(".card-body")!;
          const rows = card.querySelectorAll("tbody tr");
          const foot = card.querySelector(".card-foot");
          const contentEnds = [rows[rows.length - 1], foot].filter((el) => el !== null && el !== undefined).map((el) => el!.getBoundingClientRect().bottom);
          return {
            title: card.querySelector("h2")?.textContent ?? "",
            contentBottom: Math.max(...contentEnds),
            innerBottom: box.bottom - parseFloat(getComputedStyle(card).borderBottomWidth) - parseFloat(getComputedStyle(body).paddingBottom),
          };
        });
        const [stackBoxes, tierBoxes] = [stack, tiers].map((column) => column.map((card) => card.getBoundingClientRect()));
        return {
          rowPx: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")),
          isSideBySide: stackBoxes.every((box) => tierBoxes.every((tier) => tier.left >= box.right)),
          tops: [row.children[0].getBoundingClientRect().top, row.children[1].getBoundingClientRect().top],
          cards,
          stackBottom: Math.max(...stackBoxes.map((box) => box.bottom)),
          tiersBottom: Math.max(...tierBoxes.map((box) => box.bottom)),
        };
      });

      assert.ok(ends.rowPx > 0, "the row-height token resolves");
      assert.ok(ends.isSideBySide, `${width}px: the call tiers sit beside the daemon model + caps stack`);
      assert.ok(Math.abs(ends.tops[0] - ends.tops[1]) <= 1, `${width}px: column tops ${ends.tops.join(" vs ")}`);
      assert.strictEqual(ends.cards.length, 3, `${width}px: daemon model, caps and call tiers`);
      for (const card of ends.cards) {
        assert.ok(Math.abs(card.contentBottom - card.innerBottom) <= 1, `${width}px ${card.title}: content ends at ${card.contentBottom}, the card's inner bottom at ${card.innerBottom}`);
      }
      const gap = Math.abs(ends.stackBottom - ends.tiersBottom);
      assert.ok(gap <= ends.rowPx, `${width}px: ends ${gap}px apart, more than one ${ends.rowPx}px row`);
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

// the daemon cards as one settings form (spec 44117 §2.4): one 160 control column, so every control shares both edges;
// each label and hint holds one line, and every row is one 68 step (32 control + 4 + the 24 line slot + 2 × 3.5 + the 1 rule, none on the last);
// a call-tier control starts its text at one inset, so `CLI default` starts at one x whether a select option or a field placeholder shows it
for (const width of [1280, 1440, 1568]) {
  test(`${width}px: every daemon control shares both edges at 160, each label and hint holds one line, every row is 68, and the call-tier controls start their text at one x`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => CONFIG);
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector(".split-row .split-col table tbody tr td input", { timeout: 30_000 });
      // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
      const form = await page.evaluate(() => {
        const tierColumn = document.querySelector(".split-row")!.children[1];
        const rows = [...document.querySelectorAll<HTMLTableRowElement>(".split-row tbody tr")];
        return rows.map((tr) => {
          const control = tr.cells[tr.cells.length - 1].querySelector("select, .field-affix, input.field")!.getBoundingClientRect();
          const field = tr.cells[tr.cells.length - 1].querySelector("select, input.field")!;
          const fieldStyle = getComputedStyle(field);
          // the two columns hold equal cards → an edge is read from its own card's end edge
          const cardRight = tr.closest(".card")!.getBoundingClientRect().right;
          const lines = [...tr.cells[0].children].map((line) => {
            const range = document.createRange();
            range.selectNodeContents(line);
            return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
          });
          return {
            label: tr.cells[0].firstElementChild?.textContent ?? "",
            cells: tr.cells.length,
            left: control.left - cardRight,
            right: control.right - cardRight,
            lines,
            height: tr.getBoundingClientRect().height,
            isLast: tr === tr.parentElement!.lastElementChild,
            isTier: tierColumn.contains(tr),
            tag: field.tagName,
            inset: parseFloat(fieldStyle.paddingLeft) + parseFloat(fieldStyle.borderLeftWidth),
            align: fieldStyle.textAlign,
          };
        });
      });

      assert.strictEqual(form.length, CONFIG.domains.length + CONFIG.budgets.length + CONFIG.tiers.length, `${width}px: one row per setting`);
      const tiers = form.filter((row) => row.isTier);
      assert.strictEqual(tiers.length, CONFIG.tiers.length, `${width}px: one call-tier row per knob`);
      for (const row of tiers) {
        assert.ok(Math.abs(row.inset - tiers[0].inset) <= 0.5, `${width}px ${row.label}: text inset ${row.inset}, the first ${tiers[0].inset}`);
      }
      const inputAligns = tiers.filter((row) => row.tag === "INPUT").map((row) => (row.align === "left" ? "start" : row.align));
      assert.deepStrictEqual(inputAligns, ["start", "start"], `${width}px: the output-token fields align their value and placeholder to the start`);
      const [first] = form;
      for (const row of form) {
        assert.strictEqual(row.cells, 2, `${width}px ${row.label}: label and control only`);
        assert.ok(Math.abs(row.right - row.left - 160) <= 0.5, `${width}px ${row.label}: control ${row.right - row.left} wide`);
        assert.ok(Math.abs(row.left - first.left) <= 0.5 && Math.abs(row.right - first.right) <= 0.5, `${width}px ${row.label}: control at ${row.left}–${row.right}, the first at ${first.left}–${first.right}`);
        assert.deepStrictEqual(row.lines, row.lines.map(() => 1), `${width}px ${row.label}: label and hint lines ${row.lines}`);
        assert.ok(Math.abs(row.height - (row.isLast ? 67 : 68)) <= 0.5, `${width}px ${row.label}: row ${row.height} tall`);
      }
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

// the three tier tables on the shared .tbl geometry: one padding per cell kind, edges at the card padding, no head row;
// the rows are top-aligned, so a text cell starts half the control-to-line difference (32 − 20) / 2 below a control cell
test("every tier-table cell takes the shared .tbl padding, a text cell starting half the control-to-line step below a control cell, and no table has a head row", async () => {
  const app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  app.get("/api/model-config", async () => CONFIG);
  app.get("/api/*", async () => ({ rows: [] }));
  const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await openPage(page, `${serverUrl}/#model-config`);
    await page.waitForSelector(".split-row .split-col table tbody tr td input", { timeout: 30_000 });
    // no named helper inside evaluate — tsx would wrap it in a __name call the page does not define
    const tables = await page.evaluate(() => {
      const controls = ".btn, .seg, .field, .field-affix, .disclosure";
      return [...document.querySelectorAll(".split-row table")].map((table) => {
        return {
          caption: table.querySelector("caption")?.textContent ?? "",
          heads: table.querySelectorAll("thead").length,
          cells: [...table.querySelectorAll("tbody td")].map((td) => {
            const style = getComputedStyle(td);
            const row = td.parentElement as HTMLTableRowElement;
            return {
              isControl: td.querySelector(controls) !== null,
              isFirst: td === row.cells[0],
              isLast: td === row.cells[row.cells.length - 1],
              top: Math.round(parseFloat(style.paddingTop) * 10) / 10,
              bottom: Math.round(parseFloat(style.paddingBottom) * 10) / 10,
              start: Math.round(parseFloat(style.paddingLeft) * 10) / 10,
              end: Math.round(parseFloat(style.paddingRight) * 10) / 10,
            };
          }),
        };
      });
    });

    assert.strictEqual(tables.length, 3, "model, cap and call-tier tables render");
    for (const table of tables) {
      assert.strictEqual(table.heads, 0, `${table.caption}: the card title names the control, so no head row`);
      assert.ok(table.cells.length >= 2, `${table.caption}: rows render`);
      for (const cell of table.cells) {
        const [top, bottom] = cell.isControl ? [3.5, 3.5] : [3.5 + (32 - 20) / 2, 7.5];
        assert.deepStrictEqual([cell.top, cell.bottom], [top, bottom], `${table.caption}: ${cell.isControl ? "control" : "text"} cell block padding`);
        assert.strictEqual(cell.start, cell.isFirst ? 16 : 12, `${table.caption}: inline start padding`);
        assert.strictEqual(cell.end, cell.isLast ? 16 : 12, `${table.caption}: inline end padding`);
      }
      assert.ok(table.cells.some((cell) => cell.isControl), `${table.caption}: its control column is a control cell`);
    }
  } finally {
    await browser.close();
    await app.close();
  }
});

// On the shipped roster, with top-aligned rows and compact units, at every side-by-side width and the stacked one: the first text line of a cell centers on the
// control in its row, and every model select holds its longest option label
const LONG_ROSTER = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-fable-5-1"];
for (const width of [1024, 1280, 1440, 1920]) {
  test(`${width}px: top-aligned rows center their first line on the control, and model selects fit`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => ({ ...CONFIG, known_models: LONG_ROSTER }));
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector(".split-row .split-col table tbody tr td input", { timeout: 30_000 });
      // no named helper inside evaluate — tsx would wrap it in a __name call the page does not define
      const geometry = await page.evaluate(() => {
        const controls = ".btn, .seg, .field, .field-affix, .disclosure";
        const offsets: { row: string; offset: number }[] = [];
        for (const tr of document.querySelectorAll<HTMLTableRowElement>("tbody tr.is-top-aligned")) {
          const control = tr.querySelector(controls)!.getBoundingClientRect();
          for (const td of tr.cells) {
            if (td.querySelector(controls)) continue;
            const first = td.querySelector(".tbl-first-line");
            // a silent cell has no line to centre · a worded cell without the first-line hook fails as NaN
            if (!first) {
              if ((td.textContent ?? "").trim() !== "") offsets.push({ row: tr.cells[0].textContent ?? "", offset: NaN });
              continue;
            }
            const range = document.createRange();
            range.selectNodeContents(first);
            const line = range.getClientRects()[0];
            offsets.push({
              row: tr.cells[0].textContent ?? "",
              offset: line.top + line.height / 2 - (control.top + control.height / 2),
            });
          }
        }
        const canvas = document.createElement("canvas").getContext("2d")!;
        const modelSelects = [...document.querySelectorAll<HTMLSelectElement>("tbody select")].filter((select) =>
          (select.labels?.[0]?.textContent ?? "").endsWith(" model"),
        );
        const selects = modelSelects.map((select) => {
          const style = getComputedStyle(select);
          canvas.font = `${style.fontSize} ${style.fontFamily}`;
          const labels = [...select.options].filter((o) => o.value !== "__custom__").map((o) => o.textContent ?? "");
          return {
            name: select.labels?.[0]?.textContent ?? null,
            room: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            longest: Math.max(...labels.map((label) => canvas.measureText(label).width)),
          };
        });
        return { offsets, selects };
      });

      const rowCount = CONFIG.domains.length + CONFIG.budgets.length + CONFIG.tiers.length;
      assert.ok(geometry.offsets.length >= rowCount, `${width}px: every row has a text cell beside its control`);
      for (const { row, offset } of geometry.offsets) {
        assert.ok(Math.abs(offset) <= 0.5, `${width}px ${row}: first text line ${offset}px off the control center`);
      }
      assert.strictEqual(geometry.selects.length, CONFIG.domains.length, `${width}px: one select per model tier`);
      for (const { name, room, longest } of geometry.selects) {
        assert.ok(longest <= room, `${width}px ${name}: longest label ${longest}px in ${room}px`);
      }
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

// a listed agent folder: a long name, a missing role, an unregistered file and an unreadable one; its efforts hold every source, the longest reading of each and an unknown level
const AGENTS_CONFIG = {
  ...CONFIG,
  agents: [
    { name: "glass-atrium-dev-android", file: "glass-atrium-dev-android.md", role: "Android apps in Kotlin and Compose", pin: MODEL, effort: { level: "high", release_level: "high", source: "release" }, registered: true },
    { name: "glass-atrium-intel-researcher", file: "glass-atrium-intel-researcher.md", role: "Web and codebase research with cited sources", pin: null, effort: { level: "medium", release_level: "xhigh", source: "own" }, registered: true },
    { name: "glass-atrium-qa-debugger", file: "glass-atrium-qa-debugger.md", role: "Root causes from logs and traces", pin: null, effort: { level: "medium", release_level: null, source: "unverified" }, registered: true },
    { name: "glass-atrium-sec-guard", file: "glass-atrium-sec-guard.md", role: null, pin: "claude-3-retired-alias", effort: { level: "unknown", release_level: "low", source: "own" }, registered: true },
    { name: "my-new-agent-with-a-forty-character-name", file: "my-new-agent-with-a-forty-character-name.md", role: "Drafts release notes", pin: null, effort: { level: null, release_level: null, source: "unset" }, registered: false },
  ],
  unreadable: [{ file: "glass-atrium-broken.md", reason: "No frontmatter block" }],
};

for (const width of [1280, 1568]) {
  test(`${width}px: the agent card spans the page above the split row, and ticking an agent moves no row`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    // a model row and a cap row read from no file and named by no source → the Daemon model and caps heads each draw their own mark
    app.get("/api/model-config", async () => ({
      ...AGENTS_CONFIG,
      domains: [...AGENTS_CONFIG.domains, { ...AGENTS_CONFIG.domains[0], domain: "model.future_worker", actual: null }],
      budgets: [...AGENTS_CONFIG.budgets, { ...AGENTS_CONFIG.budgets[0], domain: "budget.future_max_usd", actual: null }],
    }));
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector("[data-roving-row] input[type=checkbox]", { timeout: 30_000 });
      const readRows = () => page.evaluate(() => [...document.querySelectorAll("[data-roving-row]")].map((row) => row.getBoundingClientRect().top));
      const layout = await page.evaluate(() => {
        const agent = document.querySelector("#mc-models .card")!.getBoundingClientRect();
        const split = document.querySelector(".split-row")!.getBoundingClientRect();
        const head = document.querySelector("#mc-models .card-head")!;
        const link = [...head.querySelectorAll("a")].find((a) => a.textContent?.includes("Cost"))!;
        const info = head.querySelector("button[aria-haspopup=dialog]")!;
        const marks = [...head.querySelectorAll("span")].filter((span) => span.textContent === "1 file not readable");
        const [markBox, infoBox, linkBox] = [marks[0], info, link].map((node) => node?.getBoundingClientRect());
        // drawn head items whose box lies between ⓘ and the link
        const between = [...head.querySelectorAll("*")].filter((node) => node.getClientRects().length > 0 && node.getBoundingClientRect().left > infoBox!.right && node.getBoundingClientRect().right < linkBox!.left && !node.contains(link));
        const domainsHead = [...document.querySelectorAll(".card-head")].find((node) => node.querySelector(".card-title")?.textContent === "Daemon model")!;
        const domainsMarks = [...domainsHead.querySelectorAll("span")].filter((span) => span.textContent === "1 not read");
        const [domainsMarkBox, domainsInfoBox] = [domainsMarks[0], domainsHead.querySelector("button[aria-haspopup=dialog]")!].map((node) => node?.getBoundingClientRect());
        // drawn head items whose box lies between the mark and ⓘ, and after ⓘ
        const domainsPast = [...domainsHead.querySelectorAll("*")].filter((node) => node.getClientRects().length > 0 && domainsMarkBox !== undefined && node.getBoundingClientRect().left > domainsMarkBox.right && !node.closest("button[aria-haspopup=dialog]"));
        const capsHead = [...document.querySelectorAll(".card-head")].find((node) => node.querySelector(".card-title")?.textContent === "Per-call budget caps")!;
        const capsMarks = [...capsHead.querySelectorAll("span")].filter((span) => span.textContent === "1 not read");
        const capsLink = [...capsHead.querySelectorAll("a")].find((a) => a.textContent?.includes("Recent costs"))!;
        const [capsMarkBox, capsInfoBox, capsLinkBox] = [capsMarks[0], capsHead.querySelector("button[aria-haspopup=dialog]")!, capsLink].map((node) => node?.getBoundingClientRect());
        return {
          agentWidth: agent.width, splitWidth: split.width, agentBottom: agent.bottom, splitTop: split.top,
          headOrder: { marks: marks.length, isMarkFirst: markBox !== undefined && markBox.left < infoBox!.left && infoBox!.left < linkBox!.left, between: between.length },
          domainsHeadOrder: { marks: domainsMarks.length, isMarkFirst: domainsMarkBox !== undefined && domainsMarkBox.right <= domainsInfoBox!.left, past: domainsPast.length },
          capsHeadOrder: { marks: capsMarks.length, isMarkFirst: capsMarkBox !== undefined && capsMarkBox.right <= capsInfoBox!.left && capsInfoBox!.right <= capsLinkBox!.left },
        };
      });
      const before = await readRows();
      // the role cell of the first agent with a box — the unreadable file sorts first and has none
      await page.click("[data-roving-row]:has(input[type=checkbox]) td:nth-child(3)");
      await page.waitForFunction(() => document.querySelector(".card-bar")?.textContent?.includes("1 selected"));
      const after = await readRows();

      assert.ok(Math.abs(layout.agentWidth - layout.splitWidth) <= 1, `${width}px: agent card ${layout.agentWidth} vs split row ${layout.splitWidth}`);
      assert.ok(layout.agentBottom <= layout.splitTop, `${width}px: the agent card ends above the split row`);
      assert.deepStrictEqual(after, before, `${width}px: ticking a row moved the rows`);
      assert.deepStrictEqual(layout.headOrder, { marks: 1, isMarkFirst: true, between: 0 }, `${width}px: the head reads the mark, then ⓘ, then Cost & usage`);
      assert.deepStrictEqual(layout.domainsHeadOrder, { marks: 1, isMarkFirst: true, past: 0 }, `${width}px: the Daemon model head reads its mark, then ⓘ last`);
      assert.deepStrictEqual(layout.capsHeadOrder, { marks: 1, isMarkFirst: true }, `${width}px: the caps head reads its mark, then ⓘ, then Recent costs`);
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

// stacked: one line per row for box, name and model, then the role (or None, Not registered, the file's reason) at the name's x
const AGENT_LINE_TWO = ["Android apps in Kotlin and Compose", "Web and codebase research with cited sources", "Root causes from logs and traces", "None", "Not registered", "Drafts release notes", "No frontmatter block"];

for (const width of [960, 768, 640]) {
  test(`${width}px stacked: every second line starts at the name's x under the name, line one shares its top, names show whole, models end on one edge, and the head names Agent and Model`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => AGENTS_CONFIG);
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector("#mc-models table.tbl--stacked [data-roving-row]", { timeout: 30_000 });
      // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
      const read = await page.evaluate((lineTwo) => {
        const rows = [...document.querySelectorAll("#mc-models tbody [data-roving-row]")].map((row) => {
          const [tick, name, model] = [...row.children].slice(0, 3);
          const firstLine = [name.firstElementChild!, model.firstElementChild!].map((el) => el.getBoundingClientRect());
          const lineOneBottom = Math.max(tick.getBoundingClientRect().bottom, ...firstLine.map((rect) => rect.bottom));
          const input = row.querySelector("input[type=checkbox]")?.getBoundingClientRect();
          return {
            nameLeft: name.getBoundingClientRect().left,
            nameBottom: name.getBoundingClientRect().bottom,
            nameFit: [...name.querySelectorAll("label")].map((label) => ({ text: label.textContent, need: label.scrollWidth, has: label.clientWidth })),
            nameRoom: (() => { const range = document.createRange(); range.selectNodeContents(model.firstElementChild!); return range.getBoundingClientRect().left - name.getBoundingClientRect().right - parseFloat(getComputedStyle(row).columnGap); })(),
            modelTextRight: (() => { const range = document.createRange(); range.selectNodeContents(model.firstElementChild!); return range.getBoundingClientRect().right; })(),
            tops: firstLine.map((rect) => rect.top),
            boxCentre: input ? (input.top + input.bottom) / 2 : null,
            nameCentre: (firstLine[0].top + firstLine[0].bottom) / 2,
            lineTwo: lineTwo.flatMap((text) => {
              const leaf = [...row.querySelectorAll("*")].find((el) => el.children.length === 0 && el.textContent?.trim() === text);
              if (!leaf) return [];
              const rect = leaf.getBoundingClientRect();
              return [{ text, left: rect.left, top: rect.top, lineOneBottom, isInName: name.contains(leaf), cellTop: leaf.closest("td")!.getBoundingClientRect().top, cellRight: leaf.closest("td")!.getBoundingClientRect().right, isModelOneLine: model.children.length === 1, size: getComputedStyle(leaf).fontSize, color: getComputedStyle(leaf).color }];
            }),
          };
        });
        const heads = [...document.querySelectorAll("#mc-models thead th")].filter((th) => th.getBoundingClientRect().width > 0);
        const faint = getComputedStyle(document.documentElement).getPropertyValue("--faint").trim().split(/\s+/).join(", ");
        return {
          rows,
          faint: `rgb(${faint})`,
          heads: heads.map((th) => ({ text: th.textContent?.trim(), left: th.getBoundingClientRect().left, right: (th.firstElementChild ?? th).getBoundingClientRect().right })),
          modelRight: document.querySelector("#mc-models tbody [data-roving-row]:has(input) > :nth-child(3)")!.getBoundingClientRect().right,
          isSubWhole: (() => { const sub = document.querySelector("#mc-models .card-sub")!; return sub.scrollWidth <= sub.clientWidth; })(),
        };
      }, AGENT_LINE_TWO);

      const lines = read.rows.flatMap((row) => row.lineTwo.map((line) => ({ ...line, nameLeft: row.nameLeft, nameBottom: row.nameBottom })));
      assert.deepStrictEqual(lines.map((line) => line.text).sort(), [...AGENT_LINE_TWO].sort(), "every second line is drawn once");
      for (const line of lines) {
        assert.ok(Math.abs(line.left - line.nameLeft) <= 1, `${width}px: '${line.text}' starts at ${line.left}, the name at ${line.nameLeft}`);
        assert.ok(line.top >= line.lineOneBottom - 0.5, `${width}px: '${line.text}' sits under the whole first line`);
        assert.strictEqual(line.size, "13px", `${width}px: '${line.text}' is the 13 meta size`);
        assert.ok(line.isInName || Math.abs(line.cellTop - line.nameBottom) <= 1, `${width}px: '${line.text}' at ${line.cellTop} sits directly under the name (${line.nameBottom}), whatever the model's height`);
      }
      for (const line of lines.filter((entry) => !entry.isInName && entry.isModelOneLine)) {
        assert.ok(Math.abs(line.cellRight - read.modelRight) <= 1, `${width}px: '${line.text}' runs to ${line.cellRight}, the row end is ${read.modelRight}`);
      }
      assert.ok(read.isSubWhole, `${width}px: the card head's sub shows whole`);
      assert.strictEqual(lines.find((line) => line.text === "None")!.color, read.faint, "an absent role is faint");
      for (const row of read.rows) {
        assert.ok(Math.abs(row.tops[0] - row.tops[1]) <= 1, `${width}px: name top ${row.tops[0]} vs model top ${row.tops[1]}`);
      }
      const boxed = read.rows.filter((row) => row.boxCentre !== null);
      assert.strictEqual(boxed.length, AGENTS_CONFIG.agents.length, "every agent row has its box");
      for (const row of boxed) {
        assert.ok(Math.abs(row.boxCentre! - row.nameCentre) <= 1, `${width}px: the box centre ${row.boxCentre} sits on the name line ${row.nameCentre}`);
        assert.ok(Math.abs(row.modelTextRight - read.modelRight) <= 1, `${width}px: a model ends at ${row.modelTextRight}, the column at ${read.modelRight}`);
        for (const fit of row.nameFit) {
          assert.ok(fit.need <= fit.has || row.nameRoom <= 1, `${width}px: '${fit.text}' needs ${fit.need}, has ${fit.has} with ${row.nameRoom} left before the model — a name is cut only where it meets the model`);
        }
      }
      assert.deepStrictEqual(read.heads.map((head) => head.text), ["", "Agent", "Model"], "the stacked head drops Role");
      assert.ok(Math.abs(read.heads[1].left - read.rows[0].nameLeft) <= 1, `${width}px: Agent heads the name x`);
      assert.ok(Math.abs(read.heads[2].right - read.modelRight) <= 1, `${width}px: Model ends over the model cell`);
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

// a roster taller than the viewport: the page scrolls it, the agent card holds no scroller of its own, and the column head stays in view
const LONG_AGENTS_CONFIG = {
  ...CONFIG,
  agents: Array.from({ length: 40 }, (_, index) => ({
    name: `glass-atrium-roster-agent-${String(index + 1).padStart(2, "0")}`,
    file: `glass-atrium-roster-agent-${String(index + 1).padStart(2, "0")}.md`,
    role: "Drafts release notes",
    pin: index % 3 === 0 ? MODEL : null,
    effort: { level: null, release_level: null, source: "unset" },
    registered: true,
  })),
  unreadable: [],
};

// every effort reading at the set widths: wide it has a column of its own after the model, stacked a labelled line of its own under the role;
// 1240 leaves the card a little under the width its two columns need, 1280 a little over
for (const width of [1280, 1440, 1920, 1240, 768, 360]) {
  test(`${width}px: every agent's effort reads whole inside its row, named Effort to a screen reader, and nothing on the page runs past the viewport`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => AGENTS_CONFIG);
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector("#mc-models [data-roving-row] input[type=checkbox]", { timeout: 30_000 });
      // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
      const read = await page.evaluate(() => {
        const table = document.querySelector("#mc-models table")!;
        const isStacked = table.classList.contains("tbl--stacked");
        const rows = [...table.querySelectorAll("tbody [data-roving-row]:has(input)")].map((row) => {
          const cells = [...row.children];
          const [name, model, role] = isStacked ? [cells[1], cells[2], cells[3]] : [cells[1], cells[3], cells[2]];
          const effort = cells[cells.length - 1];
          const reading = effort.querySelector(".tbl-first-line")!;
          // the drawn text alone: a screen-reader word is a 1px box a step above its line
          const boxes = [...effort.children].filter((el) => !el.classList.contains("sr-only")).map((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getBoundingClientRect();
          });
          // the reading as drawn, its characters gathered by the line they land on
          const lines = new Map<number, string>();
          const walker = document.createTreeWalker(reading, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            for (let at = 0; at < node.data.length; at += 1) {
              const char = document.createRange();
              char.setStart(node, at);
              char.setEnd(node, at + 1);
              const top = Math.round(char.getBoundingClientRect().top);
              lines.set(top, (lines.get(top) ?? "") + node.data[at]);
            }
          }
          return {
            text: reading.textContent ?? "",
            lines: [...lines.values()].map((line) => line.trim()).filter((line) => line !== ""),
            textLeft: Math.min(...boxes.map((box) => box.left)),
            textTop: Math.min(...boxes.map((box) => box.top)),
            textRight: Math.max(...boxes.map((box) => box.right)),
            nameLeft: name.getBoundingClientRect().left,
            roleBottom: role.getBoundingClientRect().bottom,
            modelRight: model.getBoundingClientRect().right,
            rowRight: row.getBoundingClientRect().right,
          };
        });
        const head = [...table.querySelectorAll("thead th")].find((th) => th.textContent?.trim() === "Effort")!;
        const range = document.createRange();
        range.selectNodeContents(head);
        return { isStacked, rows, headLeft: range.getBoundingClientRect().left, isHeadShown: head.getBoundingClientRect().width > 0, pageWidth: document.documentElement.scrollWidth, viewport: window.innerWidth };
      });

      const card = page.locator("#mc-models");
      const heard = { heads: await card.getByRole("columnheader", { name: "Effort", exact: true }).count(), cells: await card.getByRole("cell", { name: /^Effort: / }).count() };

      assert.strictEqual(read.isStacked, width < 1280, `${width}px: the table form`);
      assert.deepStrictEqual(heard, read.isStacked ? { heads: 0, cells: AGENTS_CONFIG.agents.length } : { heads: 1, cells: 0 }, `${width}px: the column head names the effort, or each cell does where there is no head`);
      assert.ok(read.pageWidth <= read.viewport, `${width}px: the page is ${read.pageWidth} wide in ${read.viewport}`);
      assert.strictEqual(read.isHeadShown, !read.isStacked, `${width}px: Effort heads its column only where it has one`);
      assert.deepStrictEqual(read.rows.map((row) => row.text), [
        "high — from the release", "medium — own, release: xhigh", "medium — release not verified", "Unknown level — own, release: low", "No setting — session level",
      ]);
      for (const row of read.rows) {
        // one line, or in the wide form's column a second one that holds all the row says of the release
        const [, second = ""] = row.lines;
        assert.ok(row.lines.length === 1 || (!read.isStacked && row.lines.length === 2 && /^(release: \w+|— release not verified)$/.test(second)), `${width}px '${row.text}': drawn as ${row.lines.join(" | ")}`);
        assert.ok(row.textRight <= row.rowRight, `${width}px '${row.text}': ends at ${row.textRight}, its row at ${row.rowRight}`);
        if (read.isStacked) {
          assert.ok(Math.abs(row.textLeft - row.nameLeft) <= 1, `${width}px '${row.text}': starts at ${row.textLeft}, the name at ${row.nameLeft}`);
          assert.ok(row.textTop >= row.roleBottom - 0.5, `${width}px '${row.text}': top ${row.textTop} under the role's ${row.roleBottom}`);
        } else {
          assert.ok(row.textLeft >= row.modelRight, `${width}px '${row.text}': starts at ${row.textLeft}, after the model's ${row.modelRight}`);
          assert.ok(Math.abs(row.textLeft - read.headLeft) <= 1, `${width}px '${row.text}': starts at ${row.textLeft}, its head at ${read.headLeft}`);
        }
      }
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

for (const width of [1280, 1920, 768]) {
  test(`${width}px: a long agent roster scrolls with the page to its last row, inside no scroller of its own, under a head that stays in view`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => LONG_AGENTS_CONFIG);
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector("#mc-models [data-roving-row] input[type=checkbox]", { timeout: 30_000 });
      // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
      const read = await page.evaluate(() => {
        const table = document.querySelector("#mc-models table")!;
        const rows = [...table.querySelectorAll("tbody [data-roving-row]")];
        const last = rows[rows.length - 1];
        const scrollers: string[] = [];
        for (let el = table.parentElement; el && el !== document.scrollingElement; el = el.parentElement) {
          const overflowY = getComputedStyle(el).overflowY;
          if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1) scrollers.push(`${el.tagName}.${el.className}`);
        }
        // a wide table sticks each th, a stacked one its whole thead → read whichever box sticks
        const thead = table.querySelector("thead")!;
        const head = getComputedStyle(thead).position === "sticky" ? thead : [...thead.querySelectorAll("th")].find((th) => th.getBoundingClientRect().width > 0)!;
        window.scrollTo(0, 0);
        const headStart = head.getBoundingClientRect().top;
        window.scrollTo(0, headStart + 400);
        const headOffset = head.getBoundingClientRect().top;
        const lastEnd = last.getBoundingClientRect().bottom + window.scrollY - window.innerHeight;
        window.scrollTo(0, lastEnd);
        const lastBox = last.getBoundingClientRect();
        const hit = document.elementFromPoint(lastBox.left + lastBox.width / 2, lastBox.bottom - 2);
        const scrolledTo = window.scrollY;
        window.scrollTo(0, 0);
        return { count: rows.length, scrollers, headOffset, lastEnd, scrolledTo, isLastHit: hit !== null && last.contains(hit) };
      });

      assert.strictEqual(read.count, LONG_AGENTS_CONFIG.agents.length, `${width}px: one row per agent`);
      assert.deepStrictEqual(read.scrollers, [], `${width}px: no box between the agent table and the page scrolls on its own`);
      assert.ok(Math.abs(read.scrolledTo - read.lastEnd) <= 1, `${width}px: the page scrolls to ${read.scrolledTo}, the last row needs ${read.lastEnd}`);
      assert.ok(read.isLastHit, `${width}px: the last agent row shows at its own place once the page reaches it`);
      assert.ok(Math.abs(read.headOffset) <= 1, `${width}px: the column head sits ${read.headOffset}px off the viewport top mid-table`);
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

// the round trip at the set widths: each choice alone and both together, the request the page sends, then the row and the bar after the answer
const APPLIES = [
  {
    name: "a level alone repairs an unknown one",
    width: 1280,
    agent: "glass-atrium-sec-guard",
    choice: { effort: "high" },
    body: { effort: "high", agents: [{ name: "glass-atrium-sec-guard", expected_effort: "unknown" }] },
    after: { level: "high", release_level: "low", source: "own" },
    reads: "high — own, release: low",
    toast: "Effort high set on 1 agent",
  },
  {
    name: "a model alone",
    width: 768,
    agent: "glass-atrium-intel-researcher",
    choice: { model: MODEL },
    body: { model: MODEL, agents: [{ name: "glass-atrium-intel-researcher", expected_pin: null }] },
    after: { level: "medium", release_level: "xhigh", source: "own" },
    reads: "medium — own, release: xhigh",
    toast: "Opus 5.5 set on 1 agent",
  },
  {
    name: "both, the effort back to the release",
    width: 360,
    agent: "glass-atrium-intel-researcher",
    choice: { model: MODEL, effort: "release" },
    body: { model: MODEL, effort: "release", agents: [{ name: "glass-atrium-intel-researcher", expected_pin: null, expected_effort: "medium" }] },
    after: { level: "xhigh", release_level: "xhigh", source: "release" },
    reads: "xhigh — from the release",
    toast: "Opus 5.5 set on 1 agent · effort follows the release",
  },
] as const;

for (const apply of APPLIES) {
  test(`${apply.width}px: ${apply.name} sends exactly that, and the row and the bar read the answer`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    const sent: unknown[] = [];
    app.get("/api/model-config", async () => AGENTS_CONFIG);
    app.put("/api/model-config/agents", async (request) => {
      sent.push(request.body);
      return {
        results: [{ name: apply.agent, status: "applied" }],
        agents: AGENTS_CONFIG.agents.map((agent) => (agent.name === apply.agent ? { ...agent, effort: apply.after } : agent)),
        unreadable: AGENTS_CONFIG.unreadable,
      };
    });
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width: apply.width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector("#mc-models [data-roving-row] input[type=checkbox]", { timeout: 30_000 });
      const idleHeight = await page.evaluate(() => document.querySelector("#mc-models .card-bar")!.getBoundingClientRect().height);
      await page.click(`label[for='mc-agent-${apply.agent}']`);
      for (const [field, value] of Object.entries(apply.choice)) await page.selectOption(`#mc-agent-${field}`, value);
      // anonymous callbacks only: tsx wraps a named const in a __name() helper the page lacks
      const bar = await page.evaluate(() => {
        const box = document.querySelector(".agent-bar")!.getBoundingClientRect();
        const canvas = document.createElement("canvas").getContext("2d")!;
        return {
          height: document.querySelector("#mc-models .card-bar")!.getBoundingClientRect().height,
          pageWidth: document.documentElement.scrollWidth,
          parts: [...document.querySelectorAll(".agent-bar-line select, .agent-bar-line .btn.primary")].map((el) => {
            const rect = el.getBoundingClientRect();
            return { left: rect.left - box.left, past: rect.right - box.right, height: rect.height };
          }),
          selects: [...document.querySelectorAll<HTMLSelectElement>(".agent-bar-line select")].map((select) => {
            const style = getComputedStyle(select);
            canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            const longest = Math.max(...[...select.options].map((option) => canvas.measureText(option.textContent ?? "").width));
            return { id: select.id, longest, room: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
          }),
        };
      });
      await page.click(".card-bar .btn.primary");
      await page.waitForSelector(`text=${apply.toast}`, { timeout: 10_000 });
      const after = await page.evaluate((agent) => ({
        effort: document.querySelector(`label[for='mc-agent-${agent}']`)!.closest("tr")!.lastElementChild!.querySelector(".tbl-first-line")!.textContent,
        bar: document.querySelector(".agent-bar")!.textContent,
      }), apply.agent);

      assert.deepStrictEqual(sent, [apply.body], "one request, holding the choices made and the values the row showed");
      assert.strictEqual(after.effort, apply.reads, "the row reads the answer");
      assert.strictEqual(after.bar, "Select agents to set their model or effort", "the bar is back at rest");
      assert.ok(bar.pageWidth <= apply.width, `the page is ${bar.pageWidth} wide in ${apply.width}`);
      assert.strictEqual(bar.height, idleHeight, "ticking keeps the bar's height");
      for (const part of bar.parts) assert.ok(part.left >= -0.5 && part.past <= 0.5 && part.height === 32, `a bar control sits inside the bar at 32: ${JSON.stringify(part)}`);
      for (const { id, longest, room } of bar.selects) assert.ok(longest <= room, `${id}: its longest choice needs ${longest} in ${room}`);
    } finally {
      await browser.close();
      await app.close();
    }
  });
}

test("1280px: Apply with neither chosen sends nothing, says so and puts the focus on the model choice", async () => {
  const app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  let putCount = 0;
  app.get("/api/model-config", async () => AGENTS_CONFIG);
  app.put("/api/model-config/agents", async () => {
    putCount += 1;
    return { results: [], agents: [], unreadable: [] };
  });
  app.get("/api/*", async () => ({ rows: [] }));
  const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await openPage(page, `${serverUrl}/#model-config`);
    await page.waitForSelector("#mc-models [data-roving-row] input[type=checkbox]", { timeout: 30_000 });
    await page.click("label[for='mc-agent-glass-atrium-dev-android']");
    await page.click(".card-bar .btn.primary");
    await page.waitForFunction(() => document.activeElement?.id === "mc-agent-model", undefined, { timeout: 10_000 });
    const isErrorShown = () => page.evaluate(() => [...document.querySelectorAll(".agent-bar-line select")].map((select) => select.getAttribute("aria-invalid") === "true"));
    const shown = await isErrorShown();
    await page.selectOption("#mc-agent-effort", "low");

    assert.deepStrictEqual(shown, [true, true], "both choices are marked");
    assert.deepStrictEqual(await isErrorShown(), [false, false], "either choice clears the mark");
    assert.strictEqual(putCount, 0, "nothing was sent");
  } finally {
    await browser.close();
    await app.close();
  }
});

test("1280px: a refused agent's reason line sits under its main line on the row's own fill", async () => {
  const app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  app.get("/api/model-config", async () => AGENTS_CONFIG);
  app.put("/api/model-config/agents", async () => ({
    results: [{ name: "glass-atrium-dev-android", status: "refused", reason: "File is outside the agents folder", code: "outside_folder" }],
    agents: AGENTS_CONFIG.agents,
    unreadable: AGENTS_CONFIG.unreadable,
  }));
  app.get("/api/*", async () => ({ rows: [] }));
  const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await openPage(page, `${serverUrl}/#model-config`);
    await page.waitForSelector("#mc-models [data-roving-row] input[type=checkbox]", { timeout: 30_000 });
    await page.click("label[for='mc-agent-glass-atrium-dev-android']");
    await page.selectOption("#mc-agent-model", MODEL);
    await page.click(".card-bar .btn.primary");
    await page.waitForSelector("text=Not changed — the file is outside the agents folder", { timeout: 10_000 });
    const read = await page.evaluate(() => {
      const row = document.querySelector("label[for='mc-agent-glass-atrium-dev-android']")!.closest("tr")!;
      const detail = row.nextElementSibling!;
      const reason = [...detail.querySelectorAll("div")].find((el) => el.textContent?.includes("Not changed"))!.getBoundingClientRect();
      const space2 = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--space-2"));
      return {
        fills: [row, detail].map((tr) => getComputedStyle(tr).backgroundColor),
        mainBottom: row.querySelector("label[for='mc-agent-glass-atrium-dev-android']")!.getBoundingClientRect().bottom,
        reasonTop: reason.top,
        padBelow: detail.getBoundingClientRect().bottom - reason.bottom,
        space2,
      };
    });

    assert.strictEqual(read.fills[1], read.fills[0], "the reason row takes its agent row's ticked fill");
    assert.ok(read.reasonTop >= read.mainBottom - 0.5 && read.reasonTop - read.mainBottom <= 4, `the reason starts at ${read.reasonTop}, the main line ends at ${read.mainBottom}`);
    assert.ok(Math.abs(read.padBelow - read.space2) <= 1.5, `the reason row keeps ${read.padBelow} below its line, --space-2 is ${read.space2}`);
  } finally {
    await browser.close();
    await app.close();
  }
});

for (const width of [960, 768]) {
  test(`${width}px stacked: a refused agent's reason line starts at its name's x`, async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
    app.get("/api/model-config", async () => AGENTS_CONFIG);
    app.put("/api/model-config/agents", async () => ({
      results: [{ name: "glass-atrium-sec-guard", status: "refused", reason: "File is outside the agents folder", code: "outside_folder" }],
      agents: AGENTS_CONFIG.agents,
      unreadable: AGENTS_CONFIG.unreadable,
    }));
    app.get("/api/*", async () => ({ rows: [] }));
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await openPage(page, `${serverUrl}/#model-config`);
      await page.waitForSelector("#mc-models table.tbl--stacked [data-roving-row]", { timeout: 30_000 });
      await page.click("label[for='mc-agent-glass-atrium-sec-guard']");
      await page.selectOption("#mc-agent-model", MODEL);
      await page.click(".card-bar .btn.primary");
      await page.waitForSelector("text=Not changed — the file is outside the agents folder", { timeout: 10_000 });
      const lefts = await page.evaluate(() => {
        const row = document.querySelector("label[for='mc-agent-glass-atrium-sec-guard']")!.closest("tr")!;
        const reason = [...row.nextElementSibling!.querySelectorAll("div")].find((el) => el.textContent?.includes("Not changed"))!;
        return { name: row.children[1].getBoundingClientRect().left, reason: reason.getBoundingClientRect().left };
      });

      assert.ok(Math.abs(lefts.reason - lefts.name) <= 1, `${width}px: the reason starts at ${lefts.reason}, the name at ${lefts.name}`);
    } finally {
      await browser.close();
      await app.close();
    }
  });
}
