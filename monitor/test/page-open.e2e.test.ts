// Page-open instrument (lib/page-open.ts) on a loopback server: a stalled request named at the timeout (a Playwright one or a
// test's own Node-side wait), a normal open measured.
// No outbound network → the non-loopback hosts below are fulfilled by the test's own page.route.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { Browser, Page } from "playwright";
import { chromium, errors } from "playwright";

import { openPage, pollUntil } from "./lib/page-open.js";

const STALL_PATH = "/stall.js";
const EXTERNAL_URLS = ["https://cdn.harbor.example/meadow.js", "https://fonts.quartz.example/lumen.css"];
const PAGES: Record<string, string> = {
  "/stalled.html": `<script src="${STALL_PATH}"></script>`,
  "/stalled-after-load.html": `<script>addEventListener("load", () => fetch("${STALL_PATH}"))</script>`,
  "/stalled-on-click.html": `<button id="send" onclick="fetch('${STALL_PATH}')">send</button>`,
  "/stalled-image.html": `<p id="parsed">parsed</p><img src="${STALL_PATH}">`,
  "/external.html": [
    `<script src="/local.js"></script>`,
    `<script src="${EXTERNAL_URLS[0]}"></script>`,
    `<link rel="stylesheet" href="${EXTERNAL_URLS[1]}">`,
  ].join(""),
  "/local.js": "",
};

let server: Server;
let serverUrl: string;
let browser: Browser;

before(async () => {
  server = createServer((request, response) => {
    if (request.url === STALL_PATH) return;
    const body = PAGES[request.url ?? ""];
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    const type = request.url?.endsWith(".js") ? "text/javascript" : "text/html";
    response.writeHead(200, { "content-type": type }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; // listen(0, host) → always an AddressInfo
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
});

test("a page open past its bound prints each pending request with its host and elapsed time, and rethrows the timeout", async (t) => {
  const printed = t.mock.method(console, "error", () => undefined);
  const page = await browser.newPage();
  try {
    await assert.rejects(openPage(page, `${serverUrl}/stalled.html`, { timeoutMs: 500 }), errors.TimeoutError);
  } finally {
    await page.close();
  }
  const lines = printed.mock.calls.map((call) => String(call.arguments[0]));
  const pendingLine = lines.find((line) => line.includes(`${serverUrl}${STALL_PATH}`));
  assert.ok(pendingLine, `no printed line names the stalled request: ${lines.join(" | ")}`);
  assert.match(pendingLine, /host=127\.0\.0\.1:\d+ elapsed=\d+ms/);
});

test("a plain wait that times out after an in-page action on an opened page prints the request the action left pending, and rethrows the timeout", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const printed = t.mock.method(console, "error", () => undefined);
  const page = await browser.newPage();
  try {
    await openPage(page, `${serverUrl}/stalled-on-click.html`);
    await page.click("#send");
    await assert.rejects(page.waitForSelector("#sent", { timeout: 500 }), errors.TimeoutError);
  } finally {
    await page.close();
  }
  const lines = printed.mock.calls.map((call) => String(call.arguments[0]));
  const pendingLine = lines.find((line) => line.includes(`${serverUrl}${STALL_PATH}`));
  assert.ok(pendingLine, `no printed line names the request pending at the wait's timeout: ${lines.join(" | ")}`);
  assert.match(pendingLine, /host=127\.0\.0\.1:\d+ elapsed=\d+ms/);
});

test("a Node-side wait that expires on an opened page prints the request left pending under its label, and returns the last value read", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const printed = t.mock.method(console, "error", () => undefined);
  const page = await browser.newPage();
  let reads = 0;
  let last: number;
  try {
    await openPage(page, `${serverUrl}/stalled-on-click.html`);
    await page.click("#send");
    last = await pollUntil("harbor wait", () => ++reads, () => false, { timeoutMs: 300, intervalMs: 50 });
  } finally {
    await page.close();
  }
  assert.equal(last, reads, "the value returned is the last one read");
  const lines = printed.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(lines.some((line) => line.startsWith("[page-open] harbor wait timed out")), `no line names the expired wait: ${lines.join(" | ")}`);
  const pendingLine = lines.find((line) => line.includes(`${serverUrl}${STALL_PATH}`));
  assert.ok(pendingLine, `no printed line names the request pending at the wait's expiry: ${lines.join(" | ")}`);
  assert.match(pendingLine, /host=127\.0\.0\.1:\d+ elapsed=\d+ms/);
});

test("a Node-side wait that is met before its bound prints nothing and returns the accepted value", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const printed = t.mock.method(console, "error", () => undefined);
  const page = await browser.newPage();
  let reads = 0;
  let accepted: number;
  try {
    await openPage(page, `${serverUrl}/stalled-after-load.html`);
    accepted = await pollUntil("meadow wait", () => ++reads, (value) => value === 3, { timeoutMs: 5_000, intervalMs: 10 });
  } finally {
    await page.close();
  }
  assert.equal(accepted, 3);
  assert.deepEqual(printed.mock.calls.map((call) => String(call.arguments[0])), []);
});

describe("nothing is printed", () => {
  const rows = [
    {
      name: "for a call on an opened page that fails without timing out",
      fail: async (page: Page) => {
        await openPage(page, `${serverUrl}/stalled-after-load.html`);
        await page.evaluate(() => Promise.reject(new Error("refused by the page")));
      },
    },
    {
      name: "for a timeout after the opened page has closed, so a closed page's requests never reach a later test",
      fail: async (page: Page) => {
        const opened = await browser.newPage();
        await openPage(opened, `${serverUrl}/stalled-after-load.html`);
        await opened.close();
        await page.waitForSelector("#sent", { timeout: 500 });
      },
    },
  ];
  for (const row of rows) {
    test(row.name, async (t) => {
      t.mock.method(console, "log", () => undefined);
      const printed = t.mock.method(console, "error", () => undefined);
      const page = await browser.newPage();
      try {
        await assert.rejects(row.fail(page));
      } finally {
        await page.close();
      }
      assert.deepEqual(printed.mock.calls.map((call) => String(call.arguments[0])), []);
    });
  }
});

test("a page open settles at the load state the caller names, so an image that holds load back does not hold a DOMContentLoaded open", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const page = await browser.newPage();
  try {
    await openPage(page, `${serverUrl}/stalled-image.html`, { timeoutMs: 2_000, waitUntil: "domcontentloaded" });
    assert.equal(await page.textContent("#parsed"), "parsed");
  } finally {
    await page.close();
  }
});

test("a page open reports its duration and counts only the requests that leave the loopback", async (t) => {
  const printed = t.mock.method(console, "log", () => undefined);
  const page = await browser.newPage();
  try {
    await page.route(/\.example\//, (route) => route.fulfill({ status: 200, body: "" }));
    const reading = await openPage(page, `${serverUrl}/external.html`);
    assert.equal(reading.nonLoopbackCount, EXTERNAL_URLS.length);
    assert.ok(reading.durationMs > 0, `duration ${reading.durationMs}ms`);
    const line = printed.mock.calls.map((call) => String(call.arguments[0])).join("\n");
    assert.match(line, new RegExp(`${reading.durationMs}ms non-loopback=${reading.nonLoopbackCount}`));
  } finally {
    await page.close();
  }
});
