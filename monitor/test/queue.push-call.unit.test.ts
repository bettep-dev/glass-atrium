// The one outbound call: it refuses inside a test process, and its transport, here pointed at a server of this file on the
// loopback, follows no redirect, reads no reply body and ends within its limit.
// Runner: npx tsx --test test/queue.push-call.unit.test.ts

import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { type RequestListener, type ServerResponse, createServer, request as httpRequest } from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";

import { type PushAnswer, callPushService, postOnce } from "../src/server/queue/push-call.js";
import type { PushRequest } from "../src/server/queue/push-message.js";
import { TEST_DB_SELECTED_ENV } from "../src/server/test-db-guard.js";
import { COMPUTER_PUSH_HOST, buildPushAddress } from "./lib/push-fixtures.js";

const HOUR_MS = 3_600_000;
const SHORT_LIMIT_MS = 300;
// far past SHORT_LIMIT_MS → a call that waits for a reply's end fails its test instead of hanging
const LONG_LIMIT_MS = 20_000;

const request: PushRequest = { address: `${buildPushAddress(1)}?part=2`, headers: { topic: "queue" }, body: Buffer.from("sealed") };

interface Loopback {
  readonly options: RequestOptions[];
  readonly paths: string[];
  post(limitMs?: number, stop?: AbortSignal): Promise<PushAnswer>;
}

/** A server on the loopback in the push service's place; the transport's own options are kept for the test to read. */
async function openLoopback(t: TestContext, reply: RequestListener): Promise<Loopback> {
  const paths: string[] = [];
  const server = createServer((incoming, outgoing) => {
    paths.push(incoming.url ?? "");
    void reply(incoming, outgoing);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const options: RequestOptions[] = [];
  const open: Parameters<typeof postOnce>[1]["open"] = (given, onReply) => {
    options.push(given);
    return httpRequest({ ...given, host: "127.0.0.1", port }, onReply);
  };
  return { options, paths, post: (limitMs = LONG_LIMIT_MS, stop = new AbortController().signal) => postOnce(request, { open, stop, limitMs }) };
}

describe("the real call", () => {
  const rows = [
    { name: "with a test database selected", marker: "1" },
    { name: "without one", marker: undefined },
  ];
  for (const row of rows) {
    test(`refuses to run in a test process ${row.name}`, async (t) => {
      const before = process.env[TEST_DB_SELECTED_ENV];
      const setMarker = (value: string | undefined): void => {
        if (value === undefined) delete process.env[TEST_DB_SELECTED_ENV];
        else process.env[TEST_DB_SELECTED_ENV] = value;
      };
      t.after(() => setMarker(before));
      setMarker(row.marker);
      await assert.rejects(callPushService(request, new AbortController().signal), { message: "push_call_in_test_process" });
    });
  }
});

describe("the transport", () => {
  test("posts to the address's own host over checked https, past any proxy or shared connection", async (t) => {
    const loopback = await openLoopback(t, (_, outgoing) => outgoing.writeHead(201).end());
    await loopback.post();
    const [given] = loopback.options;
    assert.deepEqual(
      { host: given?.host, port: given?.port, method: given?.method, path: given?.path, isChecked: given?.rejectUnauthorized, agent: given?.agent },
      { host: COMPUTER_PUSH_HOST, port: 443, method: "POST", path: `${new URL(request.address).pathname}?part=2`, isChecked: true, agent: false },
    );
  });

  const waits = [
    { name: "seconds", header: "120", ms: 120_000 },
    { name: "more than an hour", header: "86400", ms: HOUR_MS },
    { name: "a date", header: "Sun, 27 Dec 2026 10:00:00 GMT", ms: 0 },
    { name: "no number", header: "-5", ms: 0 },
    { name: "nothing", header: null, ms: 0 },
  ];
  for (const row of waits) {
    test(`a reply's wait given as ${row.name} is read as ${row.ms} ms`, async (t) => {
      const loopback = await openLoopback(t, (_, outgoing) => outgoing.writeHead(429, row.header === null ? {} : { "retry-after": row.header }).end());
      assert.deepEqual(await loopback.post(), { status: 429, retryAfterMs: row.ms });
    });
  }

  test("a redirect is an answer, not a way to go", async (t) => {
    const loopback = await openLoopback(t, (_, outgoing) => outgoing.writeHead(307, { location: "/elsewhere" }).end());
    assert.deepEqual(await loopback.post(), { status: 307, retryAfterMs: 0 });
    assert.deepEqual(loopback.paths, [`${new URL(request.address).pathname}?part=2`]);
  });

  test("an endless reply is dropped at its status, and the connection with it", async (t) => {
    let closed: Promise<unknown> = Promise.reject(new Error("no reply was begun"));
    closed.catch(() => undefined);
    const loopback = await openLoopback(t, (_, outgoing) => {
      closed = once(outgoing, "close");
      putEndless(outgoing.writeHead(201));
    });
    assert.deepEqual(await loopback.post(), { status: 201, retryAfterMs: 0 });
    await closed;
  });

  test("a reply that does not begin is cut off at the limit", async (t) => {
    const loopback = await openLoopback(t, () => undefined);
    assert.deepEqual(await loopback.post(SHORT_LIMIT_MS), { status: null, reason: "timeout" });
  });

  test("a stop ends a call that is under way", async (t) => {
    const stop = new AbortController();
    const loopback = await openLoopback(t, () => stop.abort());
    assert.deepEqual(await loopback.post(LONG_LIMIT_MS, stop.signal), { status: null, reason: "ABORT_ERR" });
  });

  test("a broken connection answers with the system's code alone", async (t) => {
    const loopback = await openLoopback(t, (incoming) => incoming.socket.resetAndDestroy());
    assert.deepEqual(await loopback.post(), { status: null, reason: "ECONNRESET" });
  });
});

function putEndless(outgoing: ServerResponse): void {
  const timer = setInterval(() => outgoing.write("x".repeat(1_024)), 5);
  outgoing.once("close", () => clearInterval(timer));
}
