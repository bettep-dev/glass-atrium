// The loopback page's session: the shell document sets it once per monitor start, and every owner route asks for it.
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/owner-session.unit.test.ts
// (building the app registers the routes, and the clauded-docs registrar probes the DB once → the pool is closed in after())
//
// Coverage:
//   - the shell read from the page (typed address, reload, the page's own re-read, a 304 re-read) sets the cookie, with its attributes
//   - a read that is not the page's, another method, or another path sets none
//   - one start keeps one value; a second start has another, and the first start's cookie is refused by it
//   - an owner mutation and an owner read · the page's headers without this start's cookie → 403 owner_session
//   - the same requests with the cookie reach their handler
//   - a header-less caller holding the cookie is still refused as not from the page
//   - the session side of the queue and the open reads ask for no cookie

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import type { FastifyInstance } from "fastify";

import { buildApp } from "../src/server/app.js";
import { DISPLAY_ZONE_COOKIE } from "../src/server/display-zone.js";
import { disconnectPrisma } from "../src/server/db.js";
import { DAY_BUCKET_TIMEZONE } from "../src/server/timezone.js";
import { getOwnerCookie } from "./lib/owner-session.js";

const PORT = 16145;
const HOST = `127.0.0.1:${PORT}`;
const PAGE_ORIGIN = `http://${HOST}`;
const COOKIE_NAME = `ga_owner_${PORT}`;
const PAGE_FETCH = { host: HOST, "sec-fetch-site": "same-origin" };

const OWNER_MUTATION = { method: "POST", url: "/api/improvement/not-a-number/approve" } as const;
const OWNER_READ = { method: "GET", url: "/api/queue/owner/items" } as const;

let app: FastifyInstance;
let pageCookie = "";

before(async () => {
  app = await buildApp(PORT);
  await app.ready();
  pageCookie = await getOwnerCookie(app, HOST);
});

after(async () => {
  await app.close();
  await disconnectPrisma();
});

// the shell also carries the display zone (src/server/display-zone.ts), after the session cookie
const ZONE_COOKIE = `${DISPLAY_ZONE_COOKIE}=${encodeURIComponent(DAY_BUCKET_TIMEZONE)}; Path=/; SameSite=Strict`;

function getSetCookies(headers: Record<string, unknown>): string[] {
  const value = headers["set-cookie"];
  return Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];
}

/** Every cookie the answer sets except the display zone, which is no session and rides on any served shell. */
function getSessionCookies(headers: Record<string, unknown>): string[] {
  return getSetCookies(headers).filter((cookie) => cookie !== ZONE_COOKIE);
}

test("a shell read from the page sets the session cookie: HttpOnly, SameSite=Strict, no expiry", async () => {
  const rows = [
    { name: "a typed address or bookmark", url: "/", headers: { "sec-fetch-site": "none" } },
    { name: "the page's own re-read", url: "/", headers: { "sec-fetch-site": "same-origin" } },
    { name: "the index document by name", url: "/index.html", headers: { "sec-fetch-site": "none" } },
    { name: "a query string on the shell", url: "/?from=bookmark", headers: { "sec-fetch-site": "none" } },
    { name: "a browser that sends only a Referer", url: "/", headers: { referer: `${PAGE_ORIGIN}/` } },
  ];
  for (const row of rows) {
    const res = await app.inject({ method: "GET", url: row.url, headers: { host: HOST, ...row.headers } });

    assert.equal(res.statusCode, 200, row.name);
    assert.deepEqual(getSetCookies(res.headers), [`${pageCookie}; Path=/; HttpOnly; SameSite=Strict`, ZONE_COOKIE], row.name);
  }
});

test("a conditional re-read answered 304 still sets the cookie, so a reload after a restart renews it", async () => {
  const first = await app.inject({ method: "GET", url: "/", headers: { host: HOST, "sec-fetch-site": "none" } });
  const etag = first.headers.etag;
  assert.equal(typeof etag, "string", "the shell is served with an ETag");

  const again = await app.inject({ method: "GET", url: "/", headers: { host: HOST, "sec-fetch-site": "none", "if-none-match": String(etag) } });

  assert.equal(again.statusCode, 304);
  assert.deepEqual(getSetCookies(again.headers), [`${pageCookie}; Path=/; HttpOnly; SameSite=Strict`, ZONE_COOKIE]);
});

test("a read that is not the page's shell read sets no session cookie", async () => {
  const rows = [
    { name: "no browser header at all", method: "GET", url: "/", headers: {} },
    { name: "a cross-site navigation", method: "GET", url: "/", headers: { "sec-fetch-site": "cross-site" } },
    { name: "a same-site sibling page", method: "GET", url: "/", headers: { "sec-fetch-site": "same-site" } },
    { name: "a Referer from another origin", method: "GET", url: "/", headers: { referer: "http://127.0.0.1:9999/" } },
    { name: "a HEAD of the shell", method: "HEAD", url: "/", headers: { "sec-fetch-site": "none" } },
    { name: "a stylesheet", method: "GET", url: "/styles/base.css", headers: { "sec-fetch-site": "same-origin" } },
    { name: "an api read", method: "GET", url: "/api/health", headers: { "sec-fetch-site": "same-origin" } },
    { name: "a path that only starts like the shell", method: "GET", url: "/index.html.bak", headers: { "sec-fetch-site": "none" } },
  ] as const;
  for (const row of rows) {
    const res = await app.inject({ method: row.method, url: row.url, headers: { host: HOST, ...row.headers } });

    assert.deepEqual(getSessionCookies(res.headers), [], `${row.name} (status ${res.statusCode})`);
  }
});

test("one start keeps one value; a second start has another and refuses the first one's cookie", async () => {
  assert.equal(await getOwnerCookie(app, HOST), pageCookie, "every shell read of one start hands the same value");
  assert.match(pageCookie, new RegExp(`^${COOKIE_NAME}=[A-Za-z0-9_-]{43}$`), "32 random bytes, base64url, under the port's name");

  const restarted = await buildApp(PORT);
  try {
    await restarted.ready();
    const nextCookie = await getOwnerCookie(restarted, HOST);
    assert.notEqual(nextCookie, pageCookie);

    const stale = await restarted.inject({ ...OWNER_MUTATION, headers: { ...PAGE_FETCH, cookie: pageCookie } });
    assert.equal(stale.statusCode, 403);
    assert.deepEqual(stale.json(), { error: "owner_session" });

    const renewed = await restarted.inject({ ...OWNER_MUTATION, headers: { ...PAGE_FETCH, cookie: nextCookie } });
    assert.equal(renewed.statusCode, 400, "the renewed cookie reaches the handler (bad id)");
  } finally {
    await restarted.close();
  }
});

test("an owner route refuses the page's headers without this start's cookie with 403 owner_session", async () => {
  const value = pageCookie.slice(COOKIE_NAME.length + 1);
  const rows: ReadonlyArray<{ name: string; cookie?: string }> = [
    { name: "no cookie" },
    { name: "an empty value", cookie: `${COOKIE_NAME}=` },
    { name: "another value", cookie: `${COOKIE_NAME}=${"A".repeat(43)}` },
    { name: "the value cut short", cookie: `${COOKIE_NAME}=${value.slice(0, -1)}` },
    { name: "the value under another port's name", cookie: `ga_owner_${PORT + 1}=${value}` },
    { name: "a wrong copy ahead of the right one", cookie: `${COOKIE_NAME}=wrong; ${pageCookie}` },
  ];
  for (const route of [OWNER_MUTATION, OWNER_READ]) {
    for (const row of rows) {
      const headers = row.cookie === undefined ? PAGE_FETCH : { ...PAGE_FETCH, cookie: row.cookie };
      const res = await app.inject({ ...route, headers });

      assert.equal(res.statusCode, 403, `${route.method} ${route.url}: ${row.name}`);
      assert.deepEqual(res.json(), { error: "owner_session" }, `${route.method} ${route.url}: ${row.name}`);
    }
  }
});

test("the page's headers with this start's cookie reach the handler", async () => {
  const mutation = await app.inject({ ...OWNER_MUTATION, headers: { ...PAGE_FETCH, cookie: pageCookie } });
  assert.equal(mutation.statusCode, 400, "approve answers its own bad-id error");

  const read = await app.inject({ ...OWNER_READ, headers: { ...PAGE_FETCH, cookie: `theme=dark; ${pageCookie}; other=1` } });
  assert.equal(read.statusCode, 200, "the cookie is found among others");
});

test("a header-less caller holding the cookie is still refused as not from the page", async () => {
  for (const route of [OWNER_MUTATION, OWNER_READ]) {
    const res = await app.inject({ ...route, headers: { host: HOST, cookie: pageCookie } });

    assert.equal(res.statusCode, 403, `${route.method} ${route.url}`);
    assert.deepEqual(res.json(), { error: "not_page_origin" }, `${route.method} ${route.url}`);
  }
});

test("routes outside the owner set ask for no cookie", async () => {
  const rows = [
    { name: "the open health read", method: "GET", url: "/api/health", headers: { host: HOST } },
    { name: "the queue count the shell polls", method: "GET", url: "/api/queue/count", headers: PAGE_FETCH },
    { name: "a session's own pending count, posted by a hook", method: "POST", url: "/api/queue/pending/count", headers: { host: HOST } },
  ] as const;
  for (const row of rows) {
    const res = await app.inject({ method: row.method, url: row.url, headers: row.headers, ...(row.method === "POST" ? { payload: {} } : {}) });

    assert.notEqual(res.statusCode === 403 && res.json().error === "owner_session", true, `${row.name} (status ${res.statusCode})`);
    assert.notEqual(res.statusCode, 404, row.name);
  }
});
