// The headers of the page's own files: every file refuses to be framed, and the notification worker carries a policy of its
// own, because the page's policy does not reach a worker and a worker's request would carry the owner's session.
// Runner: npx tsx --test test/app-shell.static-headers.unit.test.ts

import test, { type TestContext, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify, { type FastifyInstance } from "fastify";

import { registerStaticFiles } from "../src/server/app.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { PUSH_WORKER } from "../src/server/response-headers.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const TEMP_PREFIX = "static-headers-";
const WORKER_URL = "/push/worker.js";
const WORKER_POLICY = "default-src 'none'; frame-ancestors 'none'";
const FRAME_POLICY = "frame-ancestors 'none'";
const REMOTE_HOST = "owner-mac.local:16146";

/** A public folder with a page file, the worker, and files whose names come close to the worker's. */
async function createPublicRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), TEMP_PREFIX));
  t.after(() => deleteTempDirectory(root, TEMP_PREFIX));
  for (const file of ["index.html", "worker.js", PUSH_WORKER.FILE, "push/worker.js.map", "src/push/worker.js"]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), "// file\n");
  }
  return root;
}

async function buildApp(t: TestContext, prepare: (app: FastifyInstance) => Promise<void> = async () => undefined): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await prepare(app);
  await registerStaticFiles(app, await createPublicRoot(t));
  await app.ready();
  return app;
}

describe("the notification worker's file", () => {
  before(() => assert.equal(`/${PUSH_WORKER.FILE}`, WORKER_URL));

  test("is served with a policy that allows it no request, is checked again at each load and never widens its own reach", async (t) => {
    const { statusCode, headers } = await (await buildApp(t)).inject({ method: "GET", url: WORKER_URL });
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
  });

  test("is the shipped file, whole, at the address its headers are kept for", async (t) => {
    const app = Fastify({ logger: false });
    t.after(() => app.close());
    await registerStaticFiles(app);
    const { statusCode, headers, body } = await app.inject({ method: "GET", url: WORKER_URL });
    assert.deepEqual([statusCode, headers["content-security-policy"]], [200, WORKER_POLICY]);
    assert.equal(body, await readFile(path.join(import.meta.dirname, "../public", PUSH_WORKER.FILE), "utf8"));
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
  for (const url of ["/", "/worker.js", "/push/worker.js.map", "/src/push/worker.js"]) {
    const { statusCode, headers } = await app.inject({ method: "GET", url });
    assert.deepEqual([statusCode, headers["content-security-policy"], headers["x-frame-options"]], [200, FRAME_POLICY, "DENY"], url);
  }
});
