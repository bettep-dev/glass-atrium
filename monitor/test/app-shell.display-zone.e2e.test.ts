// E2E chromium check of the page's first mount against the zone its server reports.
// A shell that brings the zone → the page renders in it at once and the health read changes nothing it is keyed on.
// A shell that brings none → the page starts in UTC and mounts again when the health read brings the zone.
// Payloads: test/fixtures/dashboard-payloads.json; /api/health is held until the test has marked the first mount.
//
// Runner: npx tsx --test test/app-shell.display-zone.e2e.test.ts
// Prereqs (unmet → RED, no skip guard): `npm run build:client`, installed chromium.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";

import { setDisplayZone } from "../src/server/display-zone.js";
import { openPage } from "./lib/page-open.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(HERE, "..", "public");
const PAYLOADS: Record<string, unknown> = JSON.parse(
  readFileSync(resolve(HERE, "fixtures", "dashboard-payloads.json"), "utf8"),
);
const HEALTH_PATH = "/api/health";
const SERVER_ZONE = (PAYLOADS[HEALTH_PATH] as { timezone: string }).timezone;
// the page's own root elements: a second mount replaces them, so a mark set on one is gone
const PAGE_ROOT = "#main-content > *";
const FIRST_MOUNT = "data-first-mount";
const WAIT_MS = 30_000;

interface HeldServer {
  app: FastifyInstance;
  url: string;
  /** lets every held and later health read answer */
  release: () => void;
}

let browser: Browser;
const servers: HeldServer[] = [];

async function startServer({ sendsZone }: { sendsZone: boolean }): Promise<HeldServer> {
  const app = Fastify({ logger: false });
  let release: () => void = () => undefined;
  const held = new Promise<void>((settle) => {
    release = settle;
  });
  if (sendsZone) setDisplayZone(app, SERVER_ZONE);
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  for (const [path, payload] of Object.entries(PAYLOADS)) {
    app.get(path, async () => {
      if (path === HEALTH_PATH) await held;
      return payload;
    });
  }
  app.get("/api/*", async () => ({ rows: [] }));
  await app.ready();
  const server = { app, url: await app.listen({ host: "127.0.0.1", port: 0 }), release };
  servers.push(server);
  return server;
}

/** Opens the Dashboard with the health read still held and marks the page's first mount. */
async function openMarked(server: HeldServer): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await openPage(page, `${server.url}/#dashboard`);
  await page.waitForSelector(PAGE_ROOT, { state: "attached", timeout: WAIT_MS });
  await page.evaluate(
    ([selector, mark]) => {
      for (const node of document.querySelectorAll(selector)) node.setAttribute(mark, "");
    },
    [PAGE_ROOT, FIRST_MOUNT] as const,
  );
  return page;
}

function getZone(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { UI: { getDisplayTimezone: () => string } }).UI.getDisplayTimezone());
}

function countMarked(page: Page): Promise<number> {
  return page.evaluate((mark) => document.querySelectorAll(`[${mark}]`).length, FIRST_MOUNT);
}

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  for (const server of servers) server.release();
  await browser?.close();
  for (const server of servers) await server.app.close();
});

test("a shell that brings the server's zone: the page renders in it before any health read and mounts once", async () => {
  assert.notEqual(SERVER_ZONE, "UTC", "the fixture server reports a zone other than the page's default");
  const server = await startServer({ sendsZone: true });
  const page = await openMarked(server);
  try {
    const marked = await countMarked(page);
    assert.ok(marked > 0, "the page mounted while the health read was held");
    assert.equal(await getZone(page), SERVER_ZONE, "the zone before the read");

    server.release();
    // the status card names the harness up or down only once the shell's first read, health included, has landed
    await page.waitForFunction(
      () => / (up|down)/.test(document.querySelector("#dash-status .stat")?.textContent ?? ""),
      undefined,
      { timeout: WAIT_MS },
    );

    assert.equal(await getZone(page), SERVER_ZONE, "the zone after the read");
    assert.equal(await countMarked(page), marked, "every element of the first mount is still on the page");
  } finally {
    await page.close();
  }
});

test("a shell that brings no zone: the page starts in UTC and mounts again when the health read brings one", async () => {
  const server = await startServer({ sendsZone: false });
  const page = await openMarked(server);
  try {
    assert.ok((await countMarked(page)) > 0, "the page mounted while the health read was held");
    assert.equal(await getZone(page), "UTC", "the zone before the read");

    server.release();
    await page.waitForFunction((mark) => document.querySelector(`[${mark}]`) === null, FIRST_MOUNT, { timeout: WAIT_MS });

    assert.equal(await getZone(page), SERVER_ZONE, "the zone after the read");
  } finally {
    await page.close();
  }
});
