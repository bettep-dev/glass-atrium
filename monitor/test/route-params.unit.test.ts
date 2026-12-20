// route-params shared parser + route-level oversized-id guard tests (pins regressions).
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/route-params.unit.test.ts
//
// Pinned invariant: digit strings in 2^53..2^63 become a different integer through parseInt float-rounding
// (wrong row), so they are rejected with 400 by the safe-int cap · >2^63 were inputs that produced a false 503 via pg bigint overflow (22003)
// — both are 400 at the parser stage.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

import { disconnectPrisma } from "../src/server/db.js";
import { parseIdParam, parseOffsetParam } from "../src/server/route-params.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import { registerImprovementRoutes } from "../src/server/routes/improvement.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

const BIGINT_OVERFLOW = "9223372036854775808"; // 2^63 (bigint max + 1)
const FLOAT_ROUNDED = "9007199254740993"; // 2^53 + 1 — parseInt → ...992 (wrong row)
const MAX_SAFE = "9007199254740991"; // Number.MAX_SAFE_INTEGER — the boundary value must pass

let app: FastifyInstance;

before(async () => {
  app = Fastify({ logger: false });
  askForNoOwnerSession(app);
  await registerOutcomesRoutes(app);
  await registerImprovementRoutes(app);
  await app.ready();
});

after(async () => {
  try {
    await app.close();
  } catch {
    // best-effort
  }
  await disconnectPrisma();
});

test("parseIdParam: only valid positive integers pass", () => {
  assert.strictEqual(parseIdParam("12"), 12);
  assert.strictEqual(parseIdParam(MAX_SAFE), Number.MAX_SAFE_INTEGER);
  assert.strictEqual(parseIdParam("0"), null);
  assert.strictEqual(parseIdParam("-3"), null);
  assert.strictEqual(parseIdParam("abc"), null);
  assert.strictEqual(parseIdParam("1e3"), null);
  assert.strictEqual(parseIdParam(""), null);
  assert.strictEqual(parseIdParam("1.5"), null);
});

test("parseIdParam: rejects unsafe integers (overflow + float-round)", () => {
  assert.strictEqual(parseIdParam(BIGINT_OVERFLOW), null);
  assert.strictEqual(parseIdParam(FLOAT_ROUNDED), null);
  assert.strictEqual(parseIdParam("99999999999999999999999999"), null);
});

test("parseOffsetParam: default/valid values/unsafe rejected", () => {
  assert.strictEqual(parseOffsetParam(undefined), 0);
  assert.strictEqual(parseOffsetParam(""), 0);
  assert.strictEqual(parseOffsetParam("0"), 0);
  assert.strictEqual(parseOffsetParam("25"), 25);
  assert.strictEqual(parseOffsetParam("-1"), null);
  assert.strictEqual(parseOffsetParam(BIGINT_OVERFLOW), null);
  assert.strictEqual(parseOffsetParam(FLOAT_ROUNDED), null);
});

test("GET /api/outcomes/:id — an oversized id is 400, not 503", async () => {
  for (const raw of [BIGINT_OVERFLOW, FLOAT_ROUNDED]) {
    const res = await app.inject({ method: "GET", url: `/api/outcomes/${raw}` });
    assert.strictEqual(res.statusCode, 400, `id=${raw} → 400`);
    assert.deepStrictEqual(res.json(), { error: "invalid_param", param: "id" });
  }
});

test("GET /api/outcomes/:id — the MAX_SAFE_INTEGER boundary value reaches the DB (404 not_found)", async () => {
  const res = await app.inject({ method: "GET", url: `/api/outcomes/${MAX_SAFE}` });
  assert.strictEqual(res.statusCode, 404, "a boundary id is not rejected and is looked up normally → 404");
});

test("GET /api/outcomes/search — an oversized offset is 400, not 503", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/api/outcomes/search?offset=${BIGINT_OVERFLOW}`,
  });
  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual(res.json(), { error: "invalid_param", param: "offset" });
});

test("POST /api/improvement/:id/approve|reject — an oversized id is 400 invalid_param", async () => {
  // Rejected at the parser stage — the daemon-apply script that a valid id would have run never runs.
  // The page-origin hook gates both routes: the monitor page sends same-origin fetch metadata, so these rows do too.
  for (const action of ["approve", "reject"]) {
    const res = await app.inject({
      method: "POST",
      url: `/api/improvement/${BIGINT_OVERFLOW}/${action}`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    assert.strictEqual(res.statusCode, 400, `${action} → 400`);
    assert.deepStrictEqual(res.json(), { status: "invalid_param", param: "id" });
  }
});
