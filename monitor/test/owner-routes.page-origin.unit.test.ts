// The high-impact owner routes refuse a mutation that does not come from the monitor page.
//
// Runner: npx tsx --test test/owner-routes.page-origin.unit.test.ts (no DB: the hook answers before any handler runs)
//
// Coverage:
//   - each gated route · no fetch metadata and no Origin (a curl, a hook, an agent's shell) → 403 not_page_origin
//   - each gated route · a cross-site fetch → 403 not_page_origin
//   - approve · the page's same-origin signal passes the hook and reaches the handler (bad id → 400, nothing spawned)
//   - restore · stays open to a header-less caller (route class agent), reaching its handler (bad id → 400)

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import Fastify, { type FastifyInstance } from "fastify";

import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import { registerDashboardRoutes } from "../src/server/routes/dashboard.js";
import { registerImprovementRoutes } from "../src/server/routes/improvement.js";
import { registerModelConfigRoutes } from "../src/server/routes/model-config.js";

type Method = "POST" | "PUT" | "DELETE";

const GATED: ReadonlyArray<{ method: Method; url: string }> = [
  { method: "POST", url: "/api/improvement/4242/approve" },
  { method: "PUT", url: "/api/model-config" },
  { method: "DELETE", url: "/api/agents/some-agent" },
  { method: "POST", url: "/api/dashboard/update" },
];

let app: FastifyInstance;

before(async () => {
  app = Fastify({ logger: false });
  await registerImprovementRoutes(app);
  await registerModelConfigRoutes(app);
  await registerAgentsRoutes(app);
  await registerDashboardRoutes(app);
  await app.ready();
});

after(async () => {
  await app.close();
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
