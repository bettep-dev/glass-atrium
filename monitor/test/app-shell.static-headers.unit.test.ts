// The headers of the page's own files: every file refuses to be framed, and the notification worker carries a policy of its
// own, because the page's policy does not reach a worker and a worker's request would carry the owner's session.
// Runner: npx tsx --test test/app-shell.static-headers.unit.test.ts

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import Fastify, { type FastifyInstance } from "fastify";

import { registerStaticFiles } from "../src/server/app.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { getStaticHeaders } from "../src/server/response-headers.js";

const WORKER_URL = "/push/worker.js";
const WORKER_POLICY = "default-src 'none'; frame-ancestors 'none'";
const FRAME_POLICY = "frame-ancestors 'none'";
const REMOTE_HOST = "owner-mac.local:16146";

async function buildApp(t: TestContext, prepare: (app: FastifyInstance) => Promise<void> = async () => undefined): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await prepare(app);
  await registerStaticFiles(app);
  await app.ready();
  return app;
}

describe("the notification worker's file", () => {
  test("is served with a policy that allows it no request, is checked again at each load and never widens its own reach", async (t) => {
    const { statusCode, headers, body } = await (await buildApp(t)).inject({ method: "GET", url: WORKER_URL });
    assert.deepEqual(
      {
        statusCode,
        policy: headers["content-security-policy"],
        sniffing: headers["x-content-type-options"],
        cache: headers["cache-control"],
        frames: headers["x-frame-options"],
        reach: headers["service-worker-allowed"],
      },
      { statusCode: 200, policy: WORKER_POLICY, sniffing: "nosniff", cache: "no-cache", frames: "DENY", reach: undefined },
    );
    assert.match(String(headers["content-type"]), /^(text|application)\/javascript/);
    assert.equal(body, await readFile(path.join(import.meta.dirname, "../public", WORKER_URL), "utf8"));
  });

  test("keeps that policy when a registered device loads it from the remote listener", async (t) => {
    const app = await buildApp(t, (remote) =>
      registerRemoteGate(remote, {
        getHosts: () => new Set([REMOTE_HOST]),
        getPageOrigins: () => new Set([`https://${REMOTE_HOST}`]),
        findDevice: async () => ({ id: 3n, label: "Owner phone" }),
        getRouteClass: () => "page",
        preAuthRoutes: new Set(),
        connections: new DeviceConnections(),
        audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
      }),
    );
    const { statusCode, headers } = await app.inject({ method: "GET", url: WORKER_URL, headers: { host: REMOTE_HOST, cookie: "__Host-ga_device=registered-phone" } });
    assert.deepEqual([statusCode, headers["content-security-policy"], headers["x-content-type-options"], headers["cache-control"]], [200, WORKER_POLICY, "nosniff", "no-cache"]);
  });
});

test("every other file carries the frame rule alone, a file named like the worker included", async (t) => {
  const app = await buildApp(t);
  for (const url of ["/", "/sign-in.js", "/src/app.jsx"]) {
    const { statusCode, headers } = await app.inject({ method: "GET", url });
    assert.deepEqual([statusCode, headers["content-security-policy"], headers["x-frame-options"]], [200, FRAME_POLICY, "DENY"], url);
  }
  for (const file of ["worker.js", "push/worker.js.map", "src/push/worker.js"]) {
    assert.deepEqual(getStaticHeaders(file), { "content-security-policy": FRAME_POLICY, "x-frame-options": "DENY" }, file);
  }
});
