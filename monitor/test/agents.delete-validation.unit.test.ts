// DELETE /api/agents/:name name validation regression — names with a leading hyphen are rejected so they can't be read as CLI flags.
// validateDeleteRequest is a pure function that runs before the child process spawn, so it has no DB dependency.
// The route-level probe also confirms the 400 without Postgres, since validation precedes the CLI spawn.
// Runner: npx tsx --test test/agents.delete-validation.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";

import Fastify, { type FastifyInstance } from "fastify";

import { buildDeleteCommitArgv, validateDeleteRequest } from "../src/server/agents/delete-request.js";
import { registerAgentsRoutes } from "../src/server/routes/agents.js";
import { askForNoOwnerSession } from "./lib/owner-session.js";

// The page-origin hook gates this route: the monitor page sends same-origin fetch metadata, so these rows do too.
const PAGE_HEADERS = { "sec-fetch-site": "same-origin" } as const;

test("validateDeleteRequest: a name with a leading hyphen is an error (can't be read as a CLI flag)", () => {
  const v = validateDeleteRequest("--dry-run", { mode: "commit", confirm: "--dry-run" });
  assert.strictEqual(v.kind, "error");
  if (v.kind === "error") {
    assert.strictEqual(v.body.field, "name");
  }
});

test("validateDeleteRequest: a lone hyphen and leading-hyphen variants are all rejected", () => {
  for (const bad of ["-x", "--confirm", "-", "-abc"]) {
    const v = validateDeleteRequest(bad, { mode: "preview" });
    assert.strictEqual(v.kind, "error", `${bad} → error`);
  }
});

test("validateDeleteRequest: a normal slug preview passes", () => {
  const v = validateDeleteRequest("glass-atrium-dev-react", { mode: "preview" });
  assert.strictEqual(v.kind, "preview");
});

test("validateDeleteRequest: a normal slug commit passes + confirm reflected", () => {
  const v = validateDeleteRequest("glass-atrium-dev-react", {
    mode: "commit",
    confirm: "glass-atrium-dev-react",
  });
  assert.strictEqual(v.kind, "commit");
  if (v.kind === "commit") {
    assert.strictEqual(v.confirm, "glass-atrium-dev-react");
  }
});

test("validateDeleteRequest: a confirm with a leading hyphen is an error", () => {
  const v = validateDeleteRequest("glass-atrium-dev-react", {
    mode: "commit",
    confirm: "--confirm",
  });
  assert.strictEqual(v.kind, "error");
  if (v.kind === "error") {
    assert.strictEqual(v.body.field, "confirm");
  }
});

test("buildDeleteCommitArgv: name is the 3rd positional, --confirm a separate argv element", () => {
  const argv = buildDeleteCommitArgv("glass-atrium-dev-react", "glass-atrium-dev-react");
  assert.deepStrictEqual(argv, [
    "-m",
    "agent_lifecycle",
    "delete",
    "glass-atrium-dev-react",
    "--confirm",
    "glass-atrium-dev-react",
  ]);
});

test("route DELETE /api/agents/:name: a name with a leading hyphen → 400 (no DB/CLI contact)", async () => {
  const app: FastifyInstance = Fastify({ logger: false });
  askForNoOwnerSession(app);
  await registerAgentsRoutes(app);
  await app.ready();
  try {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/agents/--dry-run", headers: PAGE_HEADERS,
      payload: { mode: "commit", confirm: "--dry-run" },
    });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.json().field, "name");
  } finally {
    await app.close();
  }
});
