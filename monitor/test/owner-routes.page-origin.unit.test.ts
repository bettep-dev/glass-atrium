// The high-impact owner routes refuse a mutation that does not come from the monitor page.
//
// Runner: npx tsx --test test/owner-routes.page-origin.unit.test.ts (the hook answers before any handler runs; the document routes probe the DB once at register, so the pool is closed after)
//
// Coverage:
//   - each gated route · no fetch metadata and no Origin (a curl, a hook, an agent's shell) → 403 not_page_origin
//   - each gated route · a cross-site fetch → 403 not_page_origin
//   - approve · the page's same-origin signal passes the hook and reaches the handler (bad id → 400, nothing spawned)
//   - restore · stays open to a header-less caller (route class agent), reaching its handler (bad id → 400)
//   - the page-only document, proposal and outcome mutations (group, ungroup, reorder, bulk export, reject, close) · same refusals
//   - the agent-called neighbours (outcome close-by-cid, document move-group) stay open to a header-less caller

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma } from "../src/server/db.js";
import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import { registerDashboardRoutes } from "../src/server/routes/dashboard.js";
import { registerImprovementRoutes } from "../src/server/routes/improvement.js";
import { registerModelConfigRoutes } from "../src/server/routes/model-config.js";

type Method = "POST" | "PUT" | "PATCH" | "DELETE";

const GATED: ReadonlyArray<{ method: Method; url: string }> = [
  { method: "POST", url: "/api/improvement/4242/approve" },
  { method: "PUT", url: "/api/model-config" },
  { method: "DELETE", url: "/api/agents/some-agent" },
  { method: "POST", url: "/api/dashboard/update" },
  { method: "POST", url: "/api/clauded-docs/group" },
  { method: "POST", url: "/api/clauded-docs/ungroup" },
  { method: "PATCH", url: "/api/clauded-docs/group/7/reorder" },
  { method: "POST", url: "/api/clauded-docs/html-export" },
  { method: "POST", url: "/api/improvement/4242/reject" },
  { method: "PATCH", url: "/api/outcomes/4242/close" },
];

let app: FastifyInstance;

before(async () => {
  app = Fastify({ logger: false });
  await registerImprovementRoutes(app);
  await registerModelConfigRoutes(app);
  await registerAgentsRoutes(app);
  await registerDashboardRoutes(app);
  await registerClaudedDocsRoutes(app);
  await registerOutcomesRoutes(app);
  await app.ready();
});

after(async () => {
  await app.close();
  await disconnectPrisma();
});

for (const route of GATED) {
  test(`${route.method} ${route.url}: a header-less local client is refused`, async () => {
    const res = await app.inject({ method: route.method, url: route.url, payload: {} });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "not_page_origin" });
  });

  test(`${route.method} ${route.url}: a cross-site fetch is refused`, async () => {
    const res = await app.inject({
      method: route.method,
      url: route.url,
      headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      payload: {},
    });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "not_page_origin" });
  });
}

test("POST approve: the page's same-origin signal reaches the handler", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/abc/approve", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(res.statusCode, 400);
});

test("POST restore: stays open to a header-less caller (agent route class)", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/abc/restore" });
  assert.equal(res.statusCode, 400);
});

test("POST reject: the page's same-origin signal reaches the handler", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/abc/reject", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(res.statusCode, 400);
});

test("PATCH outcome close: the page's same-origin signal reaches the handler", async () => {
  const res = await app.inject({ method: "PATCH", url: "/api/outcomes/abc/close", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(res.statusCode, 400);
});

test("PATCH move-group: stays open to a header-less caller (agent route class)", async () => {
  const res = await app.inject({ method: "PATCH", url: "/api/clauded-docs/abc/move-group", payload: {} });
  assert.notEqual(res.statusCode, 403);
});

test("PATCH close-by-cid: stays open to a header-less caller (agent route class)", async () => {
  const res = await app.inject({ method: "PATCH", url: "/api/outcomes/close-by-cid", payload: {} });
  assert.notEqual(res.statusCode, 403);
});
