// Owner reads behind the page-origin hook: a caller that sends no page signal reads no owner route, on either listener.

import test from "node:test";
import assert from "node:assert/strict";

import Fastify, { type FastifyInstance } from "fastify";

import { buildHostAllowlistHook, buildPageOriginHook, getPageOrigins, setListenerContext } from "../src/server/queue/request-gate.js";
import { isPageRead } from "../src/server/request-guards.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

const MONITOR_PORT = 16145;
const LOOPBACK_HOST = `127.0.0.1:${MONITOR_PORT}`;
const REMOTE_HOST = "owner-mac.local:16146";
const READ_URLS = [
  "/api/queue/owner/items",
  "/api/queue/owner/items/7",
  "/api/queue/owner/items/7/scan-approval",
  "/api/queue/owner/sessions",
  "/api/queue/owner/resumes",
  "/api/queue/owner/orders",
  "/api/queue/owner/line",
  "/api/queue/owner/work",
  "/api/queue/owner/images/abc",
  "/api/queue/owner/held-calls/abc",
  "/api/queue/owner/changes",
] as const;

/** The owner plugin's wiring (routes/queue.ts, routes/queue-owner.ts) over handlers that count their calls. */
async function buildApp(kind: "loopback" | "remote"): Promise<{ app: FastifyInstance; getHandled: () => number }> {
  const app = Fastify({ logger: false });
  // these rows measure the host and page-origin answers, not the page session
  askForNoOwnerSession(app);
  let handled = 0;
  if (kind === "remote") {
    setListenerContext(app, { kind: "remote", getHosts: () => new Set([REMOTE_HOST]), getPageOrigins: () => new Set([`https://${REMOTE_HOST}`]) });
  }
  await app.register(async (queue) => {
    queue.addHook("onRequest", buildHostAllowlistHook(MONITOR_PORT));
    await queue.register(async (owner) => {
      owner.addHook("onRequest", buildPageOriginHook(getPageOrigins(MONITOR_PORT)));
      for (const url of ["/api/queue/owner/items", "/api/queue/owner/items/:id", "/api/queue/owner/items/:id/scan-approval", "/api/queue/owner/sessions", "/api/queue/owner/resumes", "/api/queue/owner/orders", "/api/queue/owner/line", "/api/queue/owner/work", "/api/queue/owner/images/:id", "/api/queue/owner/held-calls/:id", "/api/queue/owner/changes"]) {
        owner.get(url, async () => {
          handled += 1;
          return { ok: true };
        });
      }
    });
    // a session route beside the owner plugin: the hook must not reach it
    queue.get("/api/queue/count", async () => ({ ok: true }));
  });
  await app.ready();
  return { app, getHandled: () => handled };
}

test("a caller with no page signal reads no owner route and reaches no handler", async () => {
  const { app, getHandled } = await buildApp("loopback");
  try {
    for (const url of READ_URLS) {
      for (const method of ["GET", "HEAD"] as const) {
        const response = await app.inject({ method, url, headers: { host: LOOPBACK_HOST } });
        assert.equal(response.statusCode, 403, `${method} ${url}`);
        if (method === "GET") assert.equal(response.json<{ error: string }>().error, "not_page_origin", url);
      }
    }
    assert.equal(getHandled(), 0);
  } finally {
    await app.close();
  }
});

test("the monitor page's own reads pass: fetch metadata, or an Origin or Referer naming the page", async () => {
  const { app, getHandled } = await buildApp("loopback");
  try {
    const rows: Array<{ name: string; headers: Record<string, string>; status: number }> = [
      { name: "the page's fetch", headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" }, status: 200 },
      { name: "the page's <img>", headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" }, status: 200 },
      { name: "a typed address", headers: { "sec-fetch-site": "none", "sec-fetch-dest": "document" }, status: 200 },
      { name: "upper-case fetch metadata", headers: { "sec-fetch-site": " Same-Origin " }, status: 200 },
      { name: "no fetch metadata, the page as Referer", headers: { referer: `http://127.0.0.1:${MONITOR_PORT}/#queue` }, status: 200 },
      { name: "no fetch metadata, localhost as Referer", headers: { referer: `http://localhost:${MONITOR_PORT}/` }, status: 200 },
      { name: "no fetch metadata, the page as Origin", headers: { origin: `http://[::1]:${MONITOR_PORT}` }, status: 200 },
      { name: "cross-site", headers: { "sec-fetch-site": "cross-site" }, status: 403 },
      { name: "same-site (another port of this host)", headers: { "sec-fetch-site": "same-site" }, status: 403 },
      { name: "cross-site beside the page's Referer", headers: { "sec-fetch-site": "cross-site", referer: `http://127.0.0.1:${MONITOR_PORT}/` }, status: 403 },
      { name: "a Referer on another port", headers: { referer: `http://127.0.0.1:${MONITOR_PORT + 1}/` }, status: 403 },
      { name: "a Referer over https", headers: { referer: `https://127.0.0.1:${MONITOR_PORT}/` }, status: 403 },
      { name: "a Referer that only starts like the page", headers: { referer: `http://127.0.0.1:${MONITOR_PORT}.evil.example/` }, status: 403 },
      { name: "a Referer with the page as userinfo", headers: { referer: `http://127.0.0.1:${MONITOR_PORT}@evil.example/` }, status: 403 },
      { name: "a foreign Origin beside the page's Referer", headers: { origin: "https://evil.example", referer: `http://127.0.0.1:${MONITOR_PORT}/` }, status: 403 },
      { name: "the opaque Origin null", headers: { origin: "null" }, status: 403 },
      { name: "a malformed Referer", headers: { referer: "not a url" }, status: 403 },
    ];
    let expected = 0;
    for (const row of rows) {
      for (const url of READ_URLS) {
        const response = await app.inject({ method: "GET", url, headers: { host: LOOPBACK_HOST, ...row.headers } });
        assert.equal(response.statusCode, row.status, `${row.name} ${url}: ${response.body}`);
        if (row.status === 200) expected += 1;
      }
    }
    assert.equal(getHandled(), expected);
  } finally {
    await app.close();
  }
});

test("the remote instance judges a read by its own page origins, never the loopback ones", async () => {
  const { app } = await buildApp("remote");
  try {
    const rows = [
      { name: "the remote page's fetch", headers: { "sec-fetch-site": "same-origin" }, status: 200 },
      { name: "the remote page as Referer", headers: { referer: `https://${REMOTE_HOST}/` }, status: 200 },
      { name: "the loopback page as Referer", headers: { referer: `http://127.0.0.1:${MONITOR_PORT}/` }, status: 403 },
      { name: "no page signal", headers: {}, status: 403 },
    ];
    for (const row of rows) {
      const response = await app.inject({ method: "GET", url: "/api/queue/owner/sessions", headers: { host: REMOTE_HOST, ...row.headers } });
      assert.equal(response.statusCode, row.status, `${row.name}: ${response.body}`);
    }
  } finally {
    await app.close();
  }
});

test("a session route beside the owner plugin still answers a header-less caller", async () => {
  const { app } = await buildApp("loopback");
  try {
    assert.equal((await app.inject({ method: "GET", url: "/api/queue/count", headers: { host: LOOPBACK_HOST } })).statusCode, 200);
  } finally {
    await app.close();
  }
});

test("a duplicated header is judged by its first value", () => {
  const origins = getPageOrigins(MONITOR_PORT);
  assert.equal(isPageRead({ "sec-fetch-site": ["cross-site", "same-origin"] as unknown as string }, origins), false);
  assert.equal(isPageRead({ "sec-fetch-site": ["same-origin", "cross-site"] as unknown as string }, origins), true);
});
