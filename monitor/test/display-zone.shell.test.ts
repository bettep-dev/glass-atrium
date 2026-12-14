// The display zone rides on the shell document (src/server/display-zone.ts): which answers carry it, and in what form.
// No DB, no browser.
//
// Runner: npx tsx --test test/display-zone.shell.test.ts

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";

import { DISPLAY_ZONE_COOKIE, setDisplayZone } from "../src/server/display-zone.js";

const PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const ZONE = "America/Argentina/Buenos_Aires";
const SENT = `${DISPLAY_ZONE_COOKIE}=America%2FArgentina%2FBuenos_Aires; Path=/; SameSite=Strict`;

let app: FastifyInstance;

function getCookies(header: string | string[] | number | undefined): string[] {
  if (header === undefined || typeof header === "number") return [];
  return Array.isArray(header) ? header : [header];
}

before(async () => {
  app = Fastify({ logger: false });
  // an earlier hook's cookie on the same answer, as the page session sets one on the shell
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("set-cookie", "earlier=1; Path=/");
  });
  setDisplayZone(app, ZONE);
  await app.register(fastifyStatic, { root: PUBLIC_ROOT, prefix: "/", index: ["index.html"] });
  app.get("/api/health", async () => ({ timezone: ZONE }));
  app.post("/", async () => ({ ok: true }));
  await app.ready();
});

after(async () => {
  await app?.close();
});

test("the shell document carries the zone, URL-encoded and readable by the page script", async () => {
  for (const url of ["/", "/index.html", "/?from=bookmark", "/index.html?x=1"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200, url);
    const sent = getCookies(response.headers["set-cookie"]).filter((cookie) => cookie.startsWith(`${DISPLAY_ZONE_COOKIE}=`));
    assert.deepEqual(sent, [SENT], url);
    assert.ok(!/httponly/i.test(sent[0] ?? ""), "the page script has to read it");
  }
});

test("the zone joins a cookie an earlier hook set; it does not replace it", async () => {
  const response = await app.inject({ method: "GET", url: "/" });
  assert.deepEqual(getCookies(response.headers["set-cookie"]), ["earlier=1; Path=/", SENT]);
});

test("a shell answered 'not modified' renews the zone", async () => {
  const first = await app.inject({ method: "GET", url: "/" });
  const etag = first.headers.etag;
  assert.equal(typeof etag, "string", "the static shell carries a validator");
  const again = await app.inject({ method: "GET", url: "/", headers: { "if-none-match": String(etag) } });
  assert.equal(again.statusCode, 304);
  assert.ok(getCookies(again.headers["set-cookie"]).includes(SENT));
});

test("no other answer carries it: an asset, an API read, a missing file, a write to the shell path", async () => {
  const others = [
    { method: "GET", url: "/styles/fonts.css" },
    { method: "GET", url: "/api/health" },
    { method: "GET", url: "/no-such-file.html" },
    { method: "POST", url: "/" },
  ] as const;
  for (const request of others) {
    const response = await app.inject({ method: request.method, url: request.url });
    const sent = getCookies(response.headers["set-cookie"]).filter((cookie) => cookie.startsWith(`${DISPLAY_ZONE_COOKIE}=`));
    assert.deepEqual(sent, [], `${request.method} ${request.url}`);
  }
});
