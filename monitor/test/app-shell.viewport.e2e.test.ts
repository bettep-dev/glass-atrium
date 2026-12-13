// App-shell viewport — index.html's own declaration, before any script runs: a phone lays the page out at the desktop width; a desktop browser keeps its window width.
// Every route's device-width layout on a phone (app.jsx → setViewport, after this static declaration) → test/app-shell.phone.e2e.test.ts, test/queue.phone.e2e.test.ts
// Runner: npx tsx --test test/app-shell.viewport.e2e.test.ts
//
// Layout width only → every script request and every off-origin request is aborted, so the width is read before app.jsx rewrites the declaration.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { Browser, Request } from "playwright";
import { chromium } from "playwright";

import { openPage } from "./lib/page-open.js";

const PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
// the Queue desk needs 1012 → the page's own declared layout width
const DESKTOP_LAYOUT_WIDTH = 1280;

const DEVICES = [
  { name: "a phone lays the page out at the declared desktop width", options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, expected: DESKTOP_LAYOUT_WIDTH },
  { name: "a tablet lays the page out at the declared desktop width", options: { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true }, expected: DESKTOP_LAYOUT_WIDTH },
  { name: "a desktop browser keeps its own window width", options: { viewport: { width: 1440, height: 900 } }, expected: 1440 },
];

let app: FastifyInstance;
let serverUrl: string;
let browser: Browser;

// the page's own document and styles only → no script runs, the vendored React and app.jsx included
function isStaticDeclarationRequest(request: Request): boolean {
  return request.url().startsWith(serverUrl) && request.resourceType() !== "script";
}

before(async () => {
  app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  app.get("/api/*", async () => ({ rows: [] }));
  serverUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await app?.close();
});

describe("app-shell layout width per device", () => {
  for (const device of DEVICES) {
    test(device.name, async () => {
      const context = await browser.newContext(device.options);
      try {
        const page = await context.newPage();
        await page.route("**/*", (route) => (isStaticDeclarationRequest(route.request()) ? route.continue() : route.abort()));
        await openPage(page, `${serverUrl}/`, { waitUntil: "domcontentloaded" });

        const layoutWidth = await page.evaluate(() => document.documentElement.clientWidth);

        assert.equal(layoutWidth, device.expected, `${device.name}: layout width ${layoutWidth}`);
      } finally {
        await context.close();
      }
    });
  }
});
