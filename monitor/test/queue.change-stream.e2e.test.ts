// E2E chromium — the Queue page's change stream as a browser asks for it: a fetch passes the page's read check, and tabs holding every
// allowed stream leave the page a connection for its reads.
// Runner: npx tsx --test test/queue.change-stream.e2e.test.ts (no database: the signal is raised by hand)
// Prereqs (unmet → RED, no skip guard): installed chromium.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";

import Fastify, { type FastifyInstance } from "fastify";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";

import { createOwnerSession, setOwnerSession } from "../src/server/owner-session.js";
import { CHANGE_STREAM, STREAM_MARK } from "../src/server/queue/change-stream.js";
import { queueChanges } from "../src/server/queue/changes.js";
import { getPageOrigins } from "../src/server/queue/request-gate.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";

const STREAM_URL = "/api/queue/owner/changes";
const READ_URL = "/api/stand-in";
const WAIT_MS = 10_000;

type StreamReader = ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;

let app: FastifyInstance;
let browser: Browser;
let context: BrowserContext;
let serverUrl: string;

before(async () => {
  const port = await getFreePort();
  serverUrl = `http://127.0.0.1:${port}`;
  const session = createOwnerSession(port);
  app = Fastify({ logger: false });
  setOwnerSession(app, session, getPageOrigins(port));
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port, hostProgramPath: null });
  app.get("/", async (_request, reply) => reply.type("text/html").send("<!doctype html><title>stand-in</title>"));
  app.get(READ_URL, async () => ({ rows: [] }));
  await app.listen({ host: "127.0.0.1", port });
  browser = await chromium.launch();
  context = await browser.newContext();
  await context.addCookies([{ name: session.cookieName, value: session.value, url: serverUrl, httpOnly: true, sameSite: "Strict" }]);
});

after(async () => {
  await browser?.close();
  await app?.close();
});

// the page checks compare the port itself → it is known before the routes are registered
async function getFreePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

async function openTab(): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(WAIT_MS);
  await page.goto(serverUrl);
  return page;
}

/** Opens a stream in the tab, which keeps it, and returns its status with the first bytes. */
function openStream(page: Page): Promise<{ status: number; text: string }> {
  return page.evaluate(async (url) => {
    const response = await fetch(url);
    const reader = response.body!.getReader();
    (window as unknown as { reader: StreamReader }).reader = reader;
    const { value } = await reader.read();
    return { status: response.status, text: new TextDecoder().decode(value) };
  }, STREAM_URL);
}

test("a browser's fetch passes the page's read check and hears of a change", { timeout: 60_000 }, async () => {
  const page = await openTab();
  assert.deepEqual(await openStream(page), { status: 200, text: STREAM_MARK.HEARTBEAT });
  queueChanges.publish();
  const text = await page.evaluate(async () => {
    const { value } = await (window as unknown as { reader: StreamReader }).reader.read();
    return new TextDecoder().decode(value);
  });
  assert.equal(text, STREAM_MARK.CHANGE);
  await page.close();
});

test("tabs that hold every stream the page may have leave a connection for its reads", { timeout: 60_000 }, async () => {
  const tabs: Page[] = [];
  for (let count = 0; count < CHANGE_STREAM.OPEN_MAX.page; count += 1) {
    const tab = await openTab();
    assert.equal((await openStream(tab)).status, 200, `stream ${count + 1}`);
    tabs.push(tab);
  }
  for (const tab of tabs) {
    const status = await tab.evaluate(async ({ url, waitMs }) => (await fetch(url, { signal: AbortSignal.timeout(waitMs) })).status, { url: READ_URL, waitMs: WAIT_MS });
    assert.equal(status, 200);
  }
});
