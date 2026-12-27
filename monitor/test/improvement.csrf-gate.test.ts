// Integration tests for the mutation request guards (request-guards.ts).
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/improvement.csrf-gate.test.ts
//
// Coverage:
//   - gate leg · sec-fetch-site decision rows (same-origin passes; none / cross-site / same-site refused)
//   - gate leg · origin fallback rows (absent / the page's own origin / loopback on another port /
//     foreign / opaque / unparseable)
//   - read gate · an Origin-only read (no fetch metadata) passes only from the page's own origin
//   - read gate · judged by the route or path the router reached, so an encoded address is refused like the plain one
//   - gate leg · header-absence pass-through (curl + agent paths)
//   - read gate · API GET/HEAD from another site, or as an image/script/frame load, refused; page fetch, typed address, curl pass
//   - form leg · a form content type (urlencoded, multipart, text/plain), empty or filled → 415 before any handler,
//     on every method the gate judges and every POST route of the route table; JSON still passes
//   - approval names · they and the declared routes admit only each other; there only the request's own name is its page origin
//   - body-limit leg · over-limit JSON → 413
//   - production assembly · guards ahead of the routes (queue owner route: text/plain → 415) and attached (cross-site → 403)
//
// Test infra:
//   - Stripped-app rows need no DB: the guards are route-agnostic, so two echo routes stand in for
//     the real mutation routes and keep the assertions about the guards alone.
//   - Assembly rows run the real buildApp with a mktemp secrets dir; their fire-and-forget audit
//     rows land in the test DB, so the file needs the test DB, and after() scrubs only this file's rows.
//   - App: stripped Fastify + registerRequestGuards() attached exactly as buildApp does,
//     then app.inject() — no port binding.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { buildApp } from "../src/server/app.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { REVIEWED_ROUTES } from "../src/server/remote/route-classes.js";
import { BODY_LIMIT_BYTES, getLoopbackPageOrigins, registerRequestGuards } from "../src/server/request-guards.js";


const EVIL_ORIGIN = "https://evil.example";
const MONITOR_PORT = 16145;
const LOOPBACK_ORIGIN = `http://127.0.0.1:${MONITOR_PORT}`;
// another local server's page: loopback, but not the monitor's port
const OTHER_PORT_ORIGIN = "http://127.0.0.1:3000";
const MUTATION_URL = "/api/test/mutate";
const READ_URL = "/api/test/read";

let app: FastifyInstance;

before(async () => {
  app = Fastify({ logger: false });
  registerRequestGuards(app, getLoopbackPageOrigins(MONITOR_PORT));
  app.post(MUTATION_URL, async () => ({ ok: true }));
  app.get(READ_URL, async () => ({ ok: true }));
  await app.ready();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
});

async function postMutation(
  headers: Record<string, string | string[]>,
  payload?: string,
): Promise<number> {
  const res = await app.inject({ method: "POST", url: MUTATION_URL, headers, payload });
  return res.statusCode;
}

// The strong form of the instruction requirement: onRequest runs before the body parser, so a
// cross-site simple POST is a deterministic 403 rather than "403 or 415".
test("gate: cross-origin simple POST (text/plain + cross-site) → 403, not 415", async () => {
  const res = await app.inject({
    method: "POST",
    url: MUTATION_URL,
    headers: {
      "content-type": "text/plain",
      origin: EVIL_ORIGIN,
      "sec-fetch-site": "cross-site",
    },
    payload: "{}",
  });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual((res.json() as { error: string }).error, "cross_origin_blocked");
});

test("gate: cross-origin JSON with sec-fetch-site cross-site → 403", async () => {
  const status = await postMutation(
    { "content-type": "application/json", origin: EVIL_ORIGIN, "sec-fetch-site": "cross-site" },
    "{}",
  );
  assert.strictEqual(status, 403);
});

// same-site (same host, different port) is refused by the fetch-metadata rule before any Origin rule.
test("gate: sec-fetch-site same-site → 403 even from a loopback origin", async () => {
  const status = await postMutation(
    { "content-type": "application/json", origin: LOOPBACK_ORIGIN, "sec-fetch-site": "same-site" },
    "{}",
  );
  assert.strictEqual(status, 403);
});

test("gate: agent/curl JSON path — both signal headers absent → passes gate and parser", async () => {
  const status = await postMutation({ "content-type": "application/json" }, "{}");
  assert.strictEqual(status, 200);
});

// The existing `curl -X POST` agent habit: no body, no content-type, no signal headers.
test("gate: agent/curl body-less POST → passes (parsers only apply to bodied requests)", async () => {
  const res = await app.inject({ method: "POST", url: MUTATION_URL });
  assert.strictEqual(res.statusCode, 200);
});

// A document's form can send only these types → each is refused whatever the body, so a field-less form is too
const FORM_REQUESTS = [
  { name: "an empty urlencoded form", contentType: "application/x-www-form-urlencoded", payload: "" },
  { name: "a filled urlencoded form", contentType: "application/x-www-form-urlencoded", payload: "code=R1" },
  { name: "an empty multipart form", contentType: "multipart/form-data; boundary=----form", payload: "" },
  { name: "a filled multipart form", contentType: "Multipart/Form-Data; boundary=----form", payload: '------form\r\nContent-Disposition: form-data; name="code"\r\n\r\nR1\r\n------form--\r\n' },
  { name: "an empty text/plain form", contentType: "text/plain", payload: "" },
  { name: "a filled text/plain form", contentType: "text/plain;charset=UTF-8", payload: "code=R1" },
];
// the route table's POST rows, a path parameter filled → every POST route the monitor serves
const POST_ROUTES = REVIEWED_ROUTES.filter((row) => row.route.startsWith("POST ")).map((row) => row.route.slice("POST ".length));

describe("a form content type on a mutation", () => {
  let routeApp: FastifyInstance;
  const handled: string[] = [];

  before(async () => {
    routeApp = Fastify({ logger: false });
    registerRequestGuards(routeApp);
    for (const url of POST_ROUTES) {
      routeApp.route({ method: ["POST", "PUT", "PATCH", "DELETE"], url, handler: async (request) => {
        handled.push(`${request.method} ${url}`);
        return { ok: true };
      } });
    }
    await routeApp.ready();
  });

  after(async () => {
    await routeApp.close();
  });

  for (const row of FORM_REQUESTS) {
    test(`${row.name} is refused with 415 before the handler on every POST route of the route table and on PUT, PATCH and DELETE`, async () => {
      handled.length = 0;
      const sent = [...POST_ROUTES.map((url) => ({ method: "POST" as const, url })), ...(["PUT", "PATCH", "DELETE"] as const).map((method) => ({ method, url: POST_ROUTES[0] ?? "" }))];
      for (const request of sent) {
        const url = request.url.replace(/:id\b/, "1");
        const res = await routeApp.inject({ method: request.method, url, headers: { "content-type": row.contentType, "sec-fetch-site": "same-origin" }, payload: row.payload });
        assert.deepEqual([res.statusCode, res.json()], [415, { error: "form_content_type" }], `${request.method} ${url}`);
      }
      assert.deepEqual([sent.length > POST_ROUTES.length, handled], [true, []]);
    });
  }

  test("a JSON call and a body-less call with no content type still reach every POST route's handler", async () => {
    handled.length = 0;
    for (const url of POST_ROUTES.map((route) => route.replace(/:id\b/, "1"))) {
      const json = await routeApp.inject({ method: "POST", url, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: "{}" });
      const bare = await routeApp.inject({ method: "POST", url, headers: { "sec-fetch-site": "same-origin" } });
      assert.deepEqual([json.statusCode, bare.statusCode], [200, 200], url);
    }
    assert.equal(handled.length, POST_ROUTES.length * 2);
  });
});

test("gate: same-origin UI click → passes", async () => {
  const status = await postMutation(
    { "content-type": "application/json", origin: LOOPBACK_ORIGIN, "sec-fetch-site": "same-origin" },
    "{}",
  );
  assert.strictEqual(status, 200);
});

// A typed address or bookmark never sends a mutation: a request claiming `none` is not the page.
test("gate: sec-fetch-site none on a mutation → 403", async () => {
  const status = await postMutation(
    { "content-type": "application/json", "sec-fetch-site": "none" },
    "{}",
  );
  assert.strictEqual(status, 403);
});

test("gate: older browser on the page's own origin (no sec-fetch) → passes, on every loopback name", async () => {
  for (const origin of [LOOPBACK_ORIGIN, `http://localhost:${MONITOR_PORT}`, `http://[::1]:${MONITOR_PORT}`]) {
    const status = await postMutation({ "content-type": "application/json", origin }, "{}");
    assert.strictEqual(status, 200, origin);
  }
});

// Another local server's page (a dev server, a tool's UI) is loopback too, but not the monitor.
test("gate: older browser on a loopback origin at another port, or https, (no sec-fetch) → 403", async () => {
  for (const origin of [OTHER_PORT_ORIGIN, "http://localhost:8080", `https://127.0.0.1:${MONITOR_PORT}`]) {
    const status = await postMutation({ "content-type": "application/json", origin }, "{}");
    assert.strictEqual(status, 403, origin);
  }
});

test("gate: older browser on a foreign origin (no sec-fetch) → 403", async () => {
  const status = await postMutation(
    { "content-type": "application/json", origin: EVIL_ORIGIN },
    "{}",
  );
  assert.strictEqual(status, 403);
});

// `Origin: null` is the literal opaque-origin string, not header absence.
test("gate: opaque origin (literal null) → 403", async () => {
  const status = await postMutation({ "content-type": "application/json", origin: "null" }, "{}");
  assert.strictEqual(status, 403);
});

// An unparseable Origin must be a 403, never a URL-constructor 500.
test("gate: unparseable origin → 403, no 500", async () => {
  const status = await postMutation(
    { "content-type": "application/json", origin: "not a url" },
    "{}",
  );
  assert.strictEqual(status, 403);
});

// A duplicated Sec-Fetch-Site must not slip the check.
test("gate: duplicated sec-fetch-site carrying cross-site → 403", async () => {
  const status = await postMutation(
    { "content-type": "application/json", "sec-fetch-site": ["cross-site", "same-origin"] },
    "{}",
  );
  assert.strictEqual(status, 403);
});

// API reads: a page on another site, or a stored document's image tag, never reaches a read handler
describe("read gate on API GET and HEAD", () => {
  const read = (headers: Record<string, string>, method: "GET" | "HEAD" = "GET", url = READ_URL) => app.inject({ method, url, headers });

  test("a cross-site or same-site fetch is refused 403 cross_origin_read_blocked", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const res = await read({ origin: EVIL_ORIGIN, "sec-fetch-site": site, "sec-fetch-dest": "empty" });
      assert.strictEqual(res.statusCode, 403, site);
      assert.deepEqual(res.json(), { error: "cross_origin_read_blocked" });
    }
  });

  test("a cross-site HEAD is refused too", async () => {
    const res = await read({ "sec-fetch-site": "cross-site" }, "HEAD");
    assert.strictEqual(res.statusCode, 403);
  });

  test("a same-origin image, script or frame load of a read is refused", async () => {
    for (const dest of ["image", "script", "style", "iframe", "object"]) {
      const res = await read({ "sec-fetch-site": "same-origin", "sec-fetch-dest": dest });
      assert.strictEqual(res.statusCode, 403, dest);
    }
  });

  test("an Origin-only read (no fetch metadata) passes only from the page's own origin", async () => {
    assert.strictEqual((await read({ origin: LOOPBACK_ORIGIN })).statusCode, 200);
    for (const origin of [OTHER_PORT_ORIGIN, EVIL_ORIGIN, "null"]) {
      const res = await read({ origin });
      assert.strictEqual(res.statusCode, 403, origin);
      assert.deepEqual(res.json(), { error: "cross_origin_read_blocked" });
    }
  });

  test("the page's own fetch, a typed address and a header-less client pass", async () => {
    assert.strictEqual((await read({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" })).statusCode, 200);
    assert.strictEqual((await read({ "sec-fetch-site": "none", "sec-fetch-dest": "document" })).statusCode, 200);
    assert.strictEqual((await read({})).statusCode, 200);
  });

  // each reaches READ_URL's handler → the page's own fetch of it answers 200
  for (const url of ["/%61pi/test/read", "/a%70i/test/re%61d?days=7", "/%61%70%69/%74est/read"]) {
    test(`the read answers and refuses at ${url} as at its plain address`, async () => {
      const crossSite = { "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" };
      const statuses = {
        page: (await read({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" }, "GET", url)).statusCode,
        crossSite: (await read(crossSite, "GET", url)).statusCode,
        crossSiteHead: (await read(crossSite, "HEAD", url)).statusCode,
        foreignOrigin: (await read({ origin: EVIL_ORIGIN }, "GET", url)).statusCode,
        image: (await read({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" }, "GET", url)).statusCode,
      };
      assert.deepEqual(statuses, { page: 200, crossSite: 403, crossSiteHead: 403, foreignOrigin: 403, image: 403 });
    });
  }

  test("a cross-site read of an API path no route claims is refused, with or without the static wildcard; a page file is not", async () => {
    const staticApp = Fastify({ logger: false });
    registerRequestGuards(staticApp);
    staticApp.get("/*", async () => ({ ok: true }));
    const headers = { "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" };
    try {
      for (const url of ["/api/test/none", "/%61pi/test/none", "/api%2Ftest%2Fnone"]) {
        const replies = await Promise.all([app, staticApp].map((target) => target.inject({ method: "GET", url, headers })));
        assert.deepEqual(replies.map((reply) => [reply.statusCode, reply.json<{ error: string }>().error]), Array(2).fill([403, "cross_origin_read_blocked"]), url);
      }
      assert.strictEqual((await staticApp.inject({ method: "GET", url: "/index.html", headers })).statusCode, 200);
    } finally {
      await staticApp.close();
    }
  });

  test("the queue image route stays an <img> target for the page", async () => {
    const imageApp = Fastify({ logger: false });
    registerRequestGuards(imageApp);
    imageApp.get("/api/queue/owner/images/:id", async () => ({ ok: true }));
    imageApp.get("/static/x.png", async () => ({ ok: true }));
    await imageApp.ready();
    try {
      const ok = await imageApp.inject({ method: "GET", url: "/api/queue/owner/images/abc", headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" } });
      assert.strictEqual(ok.statusCode, 200);
      const cross = await imageApp.inject({ method: "GET", url: "/api/queue/owner/images/abc", headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" } });
      assert.strictEqual(cross.statusCode, 403);
      for (const url of ["/%61pi/queue/owner/images/abc", "/api/queue/owner/im%61ges/abc"]) {
        const respelled = await imageApp.inject({ method: "GET", url, headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" } });
        assert.strictEqual(respelled.statusCode, 403, `only the plain address is an <img> target: ${url}`);
      }
      const asset = await imageApp.inject({ method: "GET", url: "/static/x.png", headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" } });
      assert.strictEqual(asset.statusCode, 200, "a non-API path is outside the read gate");
    } finally {
      await imageApp.close();
    }
  });
});

describe("the approval names", () => {
  const ONE_TIME_NAME = "0f8c2b6e1d4a49539a7be3c05d61f284.queue-answer.localhost";
  const APPROVAL = { HOST: `${ONE_TIME_NAME}:${MONITOR_PORT}`, URL: "/approval-page", READ_URL: "/api/approval-read" };
  const DECLARED_ROUTES = [`GET ${APPROVAL.URL}`, `POST ${APPROVAL.URL}`, `GET ${APPROVAL.READ_URL}`];
  const REFUSAL = { status: 403, error: "host_not_allowed" };
  let shippedApp: FastifyInstance;
  let declaredApp: FastifyInstance;

  async function buildGuardedApp(...approvalRoutes: [] | [ReadonlySet<string>]): Promise<FastifyInstance> {
    const guarded = Fastify({ logger: false });
    registerRequestGuards(guarded, getLoopbackPageOrigins(MONITOR_PORT), ...approvalRoutes);
    for (const url of ["/", READ_URL, APPROVAL.URL, APPROVAL.READ_URL]) guarded.get(url, async () => ({ ok: true }));
    for (const url of [MUTATION_URL, APPROVAL.URL]) guarded.post(url, async () => ({ ok: true }));
    await guarded.ready();
    return guarded;
  }

  async function send(target: FastifyInstance, route: string, headers: Record<string, string>): Promise<{ status: number; error?: string }> {
    const [method, url] = route.split(" ") as ["GET" | "POST", string];
    const response = await target.inject({ method, url, headers, ...(method === "POST" ? { payload: {} } : {}) });
    const { error } = response.json<{ error?: string }>();
    return { status: response.statusCode, ...(error === undefined ? {} : { error }) };
  }

  before(async () => {
    shippedApp = await buildGuardedApp();
    declaredApp = await buildGuardedApp(new Set([APPROVAL.URL, APPROVAL.READ_URL]));
  });

  after(async () => {
    await Promise.all([shippedApp.close(), declaredApp.close()]);
  });

  const everyRoute = ["GET /", `GET ${READ_URL}`, `POST ${MUTATION_URL}`, "GET /no-such-page", ...DECLARED_ROUTES];
  const spellings = [
    { name: "a one-time name", host: APPROVAL.HOST },
    { name: "the fixed part alone", host: `queue-answer.localhost:${MONITOR_PORT}` },
    { name: "a name two levels below the fixed part", host: `a.${APPROVAL.HOST}` },
    { name: "a one-time name in capitals", host: APPROVAL.HOST.toUpperCase() },
    { name: "a one-time name with the root dot", host: `${ONE_TIME_NAME}.:${MONITOR_PORT}` },
    { name: "a one-time name without a port", host: ONE_TIME_NAME },
  ];
  for (const { name, host } of spellings) {
    test(`${name} reaches no page and no route while none is declared`, async () => {
      for (const route of everyRoute) {
        assert.deepEqual(await send(shippedApp, route, { host, "sec-fetch-site": "same-origin" }), REFUSAL, route);
      }
    });
  }

  test("a declared route admits a one-time name, and that name reaches nothing else", async () => {
    const headers = { host: APPROVAL.HOST, "sec-fetch-site": "same-origin" };
    for (const route of everyRoute) {
      const expected = DECLARED_ROUTES.includes(route) ? { status: 200 } : REFUSAL;
      assert.deepEqual(await send(declaredApp, route, headers), expected, route);
    }
  });

  const otherHosts = [
    { name: "127.0.0.1", host: `127.0.0.1:${MONITOR_PORT}` },
    { name: "localhost", host: `localhost:${MONITOR_PORT}` },
    { name: "[::1]", host: `[::1]:${MONITOR_PORT}` },
    { name: "the fixed part alone", host: `queue-answer.localhost:${MONITOR_PORT}` },
    { name: "a name two levels below the fixed part", host: `a.${APPROVAL.HOST}` },
    { name: "a one-time name on another port", host: `${ONE_TIME_NAME}:3000` },
    { name: "a one-time name without a port", host: ONE_TIME_NAME },
  ];
  for (const { name, host } of otherHosts) {
    test(`no declared route is served at ${name}`, async () => {
      for (const route of DECLARED_ROUTES) {
        assert.deepEqual(await send(declaredApp, route, { host, "sec-fetch-site": "same-origin" }), REFUSAL, route);
      }
    });
  }

  const originGates = [
    { name: "post", route: `POST ${APPROVAL.URL}`, error: "cross_origin_blocked" },
    { name: "API read", route: `GET ${APPROVAL.READ_URL}`, error: "cross_origin_read_blocked" },
  ];
  for (const { name, route, error } of originGates) {
    test(`an Origin-only ${name} at a one-time name passes only from that same name`, async () => {
      const origins = [
        { name: "its own name", origin: `http://${APPROVAL.HOST}`, expected: { status: 200 } },
        { name: "another one-time name", origin: `http://b${APPROVAL.HOST}`, expected: { status: 403, error } },
        { name: "the monitor page", origin: LOOPBACK_ORIGIN, expected: { status: 403, error } },
        { name: "its own name on another port", origin: `http://${ONE_TIME_NAME}:3000`, expected: { status: 403, error } },
      ];
      for (const { name: source, origin, expected } of origins) {
        assert.deepEqual(await send(declaredApp, route, { host: APPROVAL.HOST, origin }), expected, source);
      }
    });
  }

  test("a one-time name is no origin of the monitor page", async () => {
    const headers = { host: `127.0.0.1:${MONITOR_PORT}`, origin: `http://${APPROVAL.HOST}` };
    assert.deepEqual(await send(declaredApp, `POST ${MUTATION_URL}`, headers), { status: 403, error: "cross_origin_blocked" });
  });

  test("the ordinary names, and names that only resemble the fixed part, are not judged as approval names", async () => {
    for (const name of ["127.0.0.1", "localhost", "[::1]", "x.localhost", "myqueue-answer.localhost", "queue-answer.localhost.example"]) {
      assert.deepEqual(await send(shippedApp, "GET /", { host: `${name}:${MONITOR_PORT}` }), { status: 200 }, name);
    }
  });
});

test("bodyLimit: JSON body over the stated limit → 413", async () => {
  const oversized = `{"pad":"${"x".repeat(BODY_LIMIT_BYTES)}"}`;
  const status = await postMutation({ "content-type": "application/json" }, oversized);
  assert.strictEqual(status, 413);
});

// Production assembly: the real buildApp, aimed at a queue owner mutation route inside the first
// encapsulated plugin. A child plugin copies its parent's content-type parsers when it loads, so the
// text/plain row fails if the guards ever move after registerRoutes; the cross-site row fails if the
// guards are missing from the assembly.
// An item id no sequence reaches → its audit rows are this file's alone; both rows stop before the handler
const ASSEMBLY_ITEM_ID = Number.MAX_SAFE_INTEGER - randomInt(1_000_000_000);
const ASSEMBLY = {
  HOST: "127.0.0.1:16145",
  ANSWER_URL: `/api/queue/owner/items/${ASSEMBLY_ITEM_ID}/answer`,
  AUDITED_ANSWERS: 2,
} as const;
let auditBaselineId = 0n;

before(async () => {
  const [row] = await getPrisma().$queryRaw<{ maxId: bigint | null }[]>`SELECT MAX(id) AS "maxId" FROM monitor.audit_log`;
  auditBaselineId = row?.maxId ?? 0n;
});

async function withOwnerAssembly(run: (assembly: FastifyInstance) => Promise<void>): Promise<void> {
  const assembly = await buildApp();
  try {
    await run(assembly);
  } finally {
    await assembly.close();
  }
}

test("assembly: text/plain with a body to a queue owner route, from the monitor page → 415", async () => {
  await withOwnerAssembly(async (assembly) => {
    const res = await assembly.inject({
      method: "POST",
      url: ASSEMBLY.ANSWER_URL,
      headers: { host: ASSEMBLY.HOST, "sec-fetch-site": "same-origin", "content-type": "text/plain" },
      payload: '{"code":"R1"}',
    });
    assert.strictEqual(res.statusCode, 415, res.body);
  });
});

test("assembly: a cross-site mutation to a queue owner route is refused with 403 before its handler", async () => {
  await withOwnerAssembly(async (assembly) => {
    const res = await assembly.inject({
      method: "POST",
      url: ASSEMBLY.ANSWER_URL,
      headers: { host: ASSEMBLY.HOST, "content-type": "application/json", "sec-fetch-site": "cross-site", origin: EVIL_ORIGIN },
      payload: { code: "R1" },
    });
    assert.strictEqual(res.statusCode, 403, res.body);
  });
});

after(async () => {
  try {
    await waitForAnswerAuditRows();
    await getPrisma().$executeRaw`
      DELETE FROM monitor.audit_log
      WHERE actor = 'monitor-web' AND id > ${auditBaselineId}
        AND target_table = 'queue-item' AND target_id = ${ASSEMBLY_ITEM_ID}
    `;
  } finally {
    await disconnectPrisma();
  }
});

// The audit INSERT is fire-and-forget → let this file's rows land before the scrub reads them
async function waitForAnswerAuditRows(): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const [row] = await getPrisma().$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*)::bigint AS count FROM monitor.audit_log
      WHERE target_table = 'queue-item' AND target_id = ${ASSEMBLY_ITEM_ID} AND id > ${auditBaselineId}`;
    if (Number(row?.count ?? 0n) >= ASSEMBLY.AUDITED_ANSWERS) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
