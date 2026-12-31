// The high-impact owner routes refuse a mutation that does not come from the monitor page.
//
// Runner: npx tsx --test test/owner-routes.page-origin.unit.test.ts (the hook answers before any handler runs; the document routes probe the DB once at register, so the pool is closed after)
//
// Coverage:
//   - each gated route · no fetch metadata and no Origin (a curl, a hook, an agent's shell) → 403 not_page_origin
//   - each gated route · a cross-site fetch → 403 not_page_origin
//   - approve · the page's same-origin signal passes the hook and reaches the handler (bad id → 400, nothing spawned)
//   - the page-only document, proposal and outcome mutations (group, ungroup, reorder, bulk export, reject, close) · same refusals
//   - the agent-called neighbour (outcome close-by-cid) stays open to a header-less caller
//   - every live POST, PUT, PATCH and DELETE route · refuses a header-less caller as not from the page, or is named in OPEN_ROUTES
//     with its reason; an OPEN_ROUTES entry that names no live route fails too, so a new route has to be put on one side
//   - the same routes on an instance that holds a page session · the page's own headers with no session cookie → 403 owner_session

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";

import Fastify, { type FastifyInstance, type RouteOptions } from "fastify";

import { disconnectPrisma } from "../src/server/db.js";
import { getMonitorPort } from "../src/server/monitor-port.js";
import { createOwnerSession, setOwnerSession } from "../src/server/owner-session.js";
import { getPageOrigins } from "../src/server/queue/request-gate.js";
import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import { registerClaudedDocsRoutes } from "../src/server/routes/clauded-docs.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import { registerDashboardRoutes } from "../src/server/routes/dashboard.js";
import { registerImprovementRoutes } from "../src/server/routes/improvement.js";
import { registerModelConfigRoutes } from "../src/server/routes/model-config.js";
import { registerLiveRoutes } from "./lib/live-routes.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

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
  // the rows on this instance measure the page-origin signal; the session has its own rows below
  askForNoOwnerSession(app);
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

test("POST reject: the page's same-origin signal reaches the handler", async () => {
  const res = await app.inject({ method: "POST", url: "/api/improvement/abc/reject", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(res.statusCode, 400);
});

test("PATCH outcome close: the page's same-origin signal reaches the handler", async () => {
  const res = await app.inject({ method: "PATCH", url: "/api/outcomes/abc/close", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(res.statusCode, 400);
});

test("PATCH close-by-cid: stays open to a header-less caller (agent route class)", async () => {
  const res = await app.inject({ method: "PATCH", url: "/api/outcomes/close-by-cid", payload: {} });
  assert.notEqual(res.statusCode, 403);
});

const STATE_CHANGING_METHODS: readonly Method[] = ["POST", "PUT", "PATCH", "DELETE"];
// the queue plugin's Host allowlist answers before the owner routes' page-origin hook → the probe names the monitor's own host
const PAGE_HOST = `127.0.0.1:${getMonitorPort()}`;

// State-changing routes that do not carry the page-origin hook, each with who calls it or which other gate it sits behind.
// Exact: a live route missing here must refuse a header-less caller as not from the page, and an entry naming no live route fails.
const OPEN_ROUTES: ReadonlyArray<{ route: string; reason: string }> = [
  // documents: agent sessions write them over loopback with no browser header
  { route: "POST /api/clauded-docs", reason: "the reporter and planner agents create documents with curl" },
  { route: "PUT /api/clauded-docs/:id", reason: "the page and the agents both update documents (done transition, body rewrite)" },
  { route: "DELETE /api/clauded-docs/:id", reason: "the page and the orchestrator's managed-document deletion both call it" },
  // hooks: they post with curl and send no fetch metadata
  { route: "PATCH /api/outcomes/close-by-cid", reason: "hooks/track-outcome.sh closes the open rows of one cid" },
  { route: "POST /api/telemetry/activation", reason: "hooks/telemetry-activation.sh posts activation rows" },
  // queue, session side: the queue CLI (scripts/atrium-queue.sh and scripts/lib/) and the session hooks; each acts only on the session id its body names
  { route: "POST /api/queue/sessions/register", reason: "the session-start hook and the queue CLI register a session" },
  { route: "POST /api/queue/sessions/deregister", reason: "the queue CLI deregisters a session" },
  { route: "POST /api/queue/items", reason: "the queue CLI posts a report or decision" },
  { route: "POST /api/queue/pending", reason: "the queue CLI claims a session's answered items" },
  { route: "POST /api/queue/pending/count", reason: "the queue listener hook counts a session's answered items" },
  { route: "POST /api/queue/items/:id/ack", reason: "the queue CLI acknowledges a delivered item" },
  { route: "POST /api/queue/items/:id/withdraw", reason: "the queue CLI withdraws a session's own item" },
  // queue, session only: these refuse any request that carries a browser header (browser_request_refused)
  { route: "POST /api/queue/peers", reason: "session ops library; a browser request is refused" },
  { route: "POST /api/queue/relay", reason: "session ops library; a browser request is refused" },
  { route: "POST /api/queue/scan-approvals", reason: "the secret-scan hook; a browser request is refused" },
  { route: "POST /api/queue/scan-approvals/consume", reason: "the secret-scan hook; a browser request is refused" },
  { route: "POST /api/queue/permission-prompts", reason: "the permission-prompt hook; a browser request is refused" },
  { route: "POST /api/queue/permission-prompts/end", reason: "the permission-prompt hook; a browser request is refused" },
  { route: "POST /api/queue/held-calls/open", reason: "the permission hook hands in the call it waits on; a browser request is refused" },
  { route: "POST /api/queue/held-calls/ask", reason: "the permission hook; a browser request is refused" },
  { route: "POST /api/queue/held-calls/collect", reason: "the permission hook; a browser request is refused" },
  { route: "POST /api/queue/attachments", reason: "the queue CLI uploads a session's file; a browser request is refused" },
  // remote access, the Mac page: a stricter gate of its own (same-origin fetch metadata and the fixed page header)
  { route: "POST /api/remote/registration", reason: "Mac page gate (remote/admin-routes.ts)" },
  { route: "DELETE /api/remote/devices/:id", reason: "Mac page gate (remote/admin-routes.ts)" },
  { route: "POST /api/remote/devices/revoke-all", reason: "Mac page gate (remote/admin-routes.ts)" },
  { route: "POST /api/remote/access/on", reason: "Mac page gate (remote/admin-routes.ts)" },
  { route: "POST /api/remote/access/off", reason: "Mac page gate (remote/admin-routes.ts)" },
  { route: "POST /api/remote/access/trust", reason: "Mac page gate (remote/admin-routes.ts)" },
  // browser notifications, the Mac page: behind that same gate
  { route: "POST /api/queue/owner/push/subscribe", reason: "Mac page gate (remote/admin-routes.ts)" },
  { route: "POST /api/queue/owner/push/unsubscribe", reason: "Mac page gate (remote/admin-routes.ts)" },
  // remote access, the glass-atrium CLI: its fixed header, no browser header, loopback socket (not_cli, not_loopback)
  { route: "DELETE /api/remote/cli/devices/:id", reason: "CLI gate (remote/cli-routes.ts)" },
  { route: "POST /api/remote/cli/devices/revoke-all", reason: "CLI gate (remote/cli-routes.ts)" },
  // remote listener only: the remote gate admits a registered device from its page, or the code POST before one exists
  { route: "POST /api/remote/register", reason: "remote gate, pre-auth code entry (remote/gate.ts)" },
  { route: "POST /api/remote/logout", reason: "remote gate, registered device (remote/gate.ts)" },
  { route: "POST /api/remote/off", reason: "remote gate, registered device (remote/gate.ts)" },
  { route: "POST /api/remote/push/subscribe", reason: "remote gate, registered device (remote/gate.ts)" },
  { route: "POST /api/remote/push/unsubscribe", reason: "remote gate, registered device (remote/gate.ts)" },
];

describe("every live state-changing route", () => {
  let liveApp: FastifyInstance;
  const liveRoutes: Array<{ method: Method; url: string }> = [];

  before(async () => {
    liveApp = Fastify({ logger: false });
    // added before the routes → it sees every one of them
    liveApp.addHook("onRoute", (route: RouteOptions): void => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        const name = STATE_CHANGING_METHODS.find((candidate) => candidate === String(method).toUpperCase());
        if (name !== undefined) liveRoutes.push({ method: name, url: route.url });
      }
    });
    await registerLiveRoutes(liveApp);
    await liveApp.ready();
  });

  after(async () => {
    await liveApp.close();
  });

  test("a route outside OPEN_ROUTES refuses a header-less caller as not from the page", async () => {
    const open = new Set(OPEN_ROUTES.map((entry) => entry.route));
    const answers: string[] = [];
    for (const route of liveRoutes) {
      if (open.has(`${route.method} ${route.url}`)) continue;
      // a path parameter filled with a digit; the hook answers before any handler or body parser runs
      const res = await liveApp.inject({ method: route.method, url: route.url.replace(/:[^/]+/g, "1"), headers: { host: PAGE_HOST } });
      const isRefused = res.statusCode === 403 && res.body === JSON.stringify({ error: "not_page_origin" });
      if (!isRefused) answers.push(`${route.method} ${route.url} → ${res.statusCode}`);
    }
    assert.deepEqual(answers, [], "give these routes the page-origin hook, or name them in OPEN_ROUTES with who calls them");
  });

  test("on an instance given neither a page session nor the remote listener's mark, a route outside OPEN_ROUTES refuses the page's headers", async () => {
    const bareApp = Fastify({ logger: false });
    await registerLiveRoutes(bareApp);
    await bareApp.ready();
    try {
      const open = new Set(OPEN_ROUTES.map((entry) => entry.route));
      const answers: string[] = [];
      for (const route of liveRoutes) {
        if (open.has(`${route.method} ${route.url}`)) continue;
        const res = await bareApp.inject({
          method: route.method,
          url: route.url.replace(/:[^/]+/g, "1"),
          headers: { host: PAGE_HOST, "sec-fetch-site": "same-origin" },
        });
        const isRefused = res.statusCode === 403 && res.body === JSON.stringify({ error: "owner_session" });
        if (!isRefused) answers.push(`${route.method} ${route.url} → ${res.statusCode}`);
      }
      assert.deepEqual(answers, [], "these routes answered a page request on an instance that was never given a session");
    } finally {
      await bareApp.close();
    }
  });

  test("on an instance that holds a page session, a route outside OPEN_ROUTES refuses the page's headers without the cookie", async () => {
    const port = getMonitorPort();
    const sessionApp = Fastify({ logger: false });
    setOwnerSession(sessionApp, createOwnerSession(port), getPageOrigins(port));
    await registerLiveRoutes(sessionApp);
    await sessionApp.ready();
    try {
      const open = new Set(OPEN_ROUTES.map((entry) => entry.route));
      const answers: string[] = [];
      for (const route of liveRoutes) {
        if (open.has(`${route.method} ${route.url}`)) continue;
        const res = await sessionApp.inject({
          method: route.method,
          url: route.url.replace(/:[^/]+/g, "1"),
          headers: { host: PAGE_HOST, "sec-fetch-site": "same-origin" },
        });
        const isRefused = res.statusCode === 403 && res.body === JSON.stringify({ error: "owner_session" });
        if (!isRefused) answers.push(`${route.method} ${route.url} → ${res.statusCode}`);
      }
      assert.deepEqual(answers, [], "these routes answered a page request that carried no session cookie");
    } finally {
      await sessionApp.close();
    }
  });

  test("every OPEN_ROUTES entry names a live route, once", () => {
    const live = new Set(liveRoutes.map((route) => `${route.method} ${route.url}`));
    const named = OPEN_ROUTES.map((entry) => entry.route);
    assert.deepEqual(named.filter((route) => !live.has(route)), [], "remove these entries: no such route is registered");
    assert.equal(new Set(named).size, named.length, "an entry is listed twice");
  });
});
