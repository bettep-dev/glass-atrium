// The Queue page's change stream: who gets one, every byte it carries, how many are open, how long one lives, and how it ends.
// Runner: npx tsx --test test/queue.change-stream.unit.test.ts (no database: the signal is raised by hand; both listeners stand at a free port of their own)

import test, { type TestContext, describe, mock } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";

import Fastify, { type FastifyInstance } from "fastify";

import { logger } from "../src/server/logger.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { type OwnerSession, createOwnerSession, setOwnerSession, setOwnerSessionGuardedElsewhere } from "../src/server/owner-session.js";
import { registerPageReadHook } from "../src/server/page-reads.js";
import { CHANGE_STREAM, ChangeStreamService, STREAM_MARK } from "../src/server/queue/change-stream.js";
import { QueueChanges, queueChanges } from "../src/server/queue/changes.js";
import { getPageOrigins, setListenerContext } from "../src/server/queue/request-gate.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import type { DeviceSummary } from "../src/server/remote/devices.js";
import { type RemoteAuditEvent, registerRemoteGate } from "../src/server/remote/gate.js";
import { closeRemoteApp, setRemoteSocketLimits } from "../src/server/remote/listener.js";
import type { RouteClass } from "../src/server/remote/route-classes.js";
import { DEVICE_COOKIE } from "../src/server/remote/session.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";
import { getWithin } from "../src/server/wait.js";

const PORT = 16145;
const STREAM_URL = "/api/queue/owner/changes";
// another read of the page: what refuses it has to refuse the stream alike
const PAGE_READ_URL = "/api/queue/owner/items";
const LOCAL_HOST = `127.0.0.1:${PORT}`;
const REMOTE_HOST = "owner-mac.local:16146";
const PAGE_FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };
const { OPEN_MAX, HEARTBEAT_MS, LIFE_MS, BUFFER_BYTES } = CHANGE_STREAM;
// a stream that stays silent or open fails its own case here → the listeners are closed and the run goes on
const WAIT_MS = 2_000;

type Headers = Record<string, string>;

interface LocalApp {
  app: FastifyInstance;
  page: Headers;
  logLines: string[];
}

interface RemoteApp {
  app: FastifyInstance;
  connections: DeviceConnections;
  events: RemoteAuditEvent[];
  issueDevice: () => { id: bigint; headers: Headers };
}

/** One open stream as a client on this Mac sees it. */
interface ClientStream {
  status: number;
  headers: http.IncomingHttpHeaders;
  getText: () => string;
  /** Waits until as much text has come, then asks for exactly this text. */
  assertText: (expected: string) => Promise<void>;
  /** true → the answer came to its regular end, false → the connection was cut */
  waitForEnd: () => Promise<boolean>;
  leave: () => void;
}

/** The streams that listen to the one signal of the process, over every listener of this file. */
let listeningCount = 0;
const subscribe = queueChanges.subscribe.bind(queueChanges);
mock.method(queueChanges, "subscribe", (listener: () => void) => {
  const end = subscribe(listener);
  listeningCount += 1;
  return () => {
    listeningCount -= 1;
    end();
  };
});

const getCookie = (session: OwnerSession): string => `${session.cookieName}=${session.value}`;

async function listen(app: FastifyInstance, t: TestContext): Promise<void> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    // a stream that a failed case left open would hold the close to the end of its life
    app.server.closeAllConnections();
    await app.close();
    // freed some turns after its connection → its timers are cleared on this case's clock, not on the next one's
    const deadline = performance.now() + WAIT_MS;
    while (listeningCount > 0 && performance.now() < deadline) await nextTurn();
    assert.equal(listeningCount, 0, "a stream outlives its listener");
  });
}

async function buildLocalApp(t: TestContext): Promise<LocalApp> {
  const logLines: string[] = [];
  const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => void logLines.push(line) } } });
  const session = createOwnerSession(PORT);
  setOwnerSession(app, session, getPageOrigins(PORT));
  registerPageReadHook(app);
  registerAuditLogHook(app);
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
  await listen(app, t);
  logLines.length = 0;
  return { app, logLines, page: { host: LOCAL_HOST, ...PAGE_FETCH, cookie: getCookie(session) } };
}

async function buildRemoteApp(t: TestContext, routeClass: RouteClass | null = "page"): Promise<RemoteApp> {
  const app = Fastify({ logger: false });
  const devices = new Map<string, DeviceSummary>();
  const events: RemoteAuditEvent[] = [];
  const connections = new DeviceConnections();
  const names = { getHosts: () => new Set([REMOTE_HOST]), getPageOrigins: () => new Set([`https://${REMOTE_HOST}`]) };
  setRemoteSocketLimits(app, () => undefined);
  setListenerContext(app, { kind: "remote", ...names });
  await registerRemoteGate(app, {
    ...names,
    findDevice: async (presented) => devices.get(presented) ?? null,
    getRouteClass: () => routeClass,
    preAuthRoutes: new Set(),
    connections,
    audit: {
      insertIntent: () => Promise.reject(new Error("a read writes no intent row")),
      setResult: () => Promise.reject(new Error("a read writes no result")),
      insertEvent: async (event) => void events.push(event),
    },
  });
  setOwnerSessionGuardedElsewhere(app);
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
  await listen(app, t);
  const issueDevice = () => {
    const presented = randomBytes(32).toString("base64url");
    const id = BigInt(devices.size + 1);
    devices.set(presented, { id, label: `device ${id}` });
    return { id, headers: { host: REMOTE_HOST, ...PAGE_FETCH, cookie: `${DEVICE_COOKIE.NAME}=${presented}` } };
  };
  return { app, connections, events, issueDevice };
}

async function openStream(app: FastifyInstance, headers: Headers, { method = "GET", url = STREAM_URL } = {}): Promise<ClientStream> {
  const { port } = app.server.address() as AddressInfo;
  // as a browser asks: one that means to use the connection again
  const agent = new http.Agent({ keepAlive: true });
  const request = http.request({ host: "127.0.0.1", port, path: url, method, headers, agent });
  // a caller that leaves ends its own request as an error
  request.on("error", () => undefined);
  request.end();
  const [response] = (await once(request, "response")) as [http.IncomingMessage];
  let text = "";
  response.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
  // a cut connection ends the answer as an error
  response.on("error", () => undefined);
  const closed = new Promise<boolean>((resolve) => response.once("close", () => resolve(response.complete)));
  return {
    status: response.statusCode ?? 0,
    headers: response.headers,
    getText: () => text,
    assertText: async (expected) => {
      const signal = AbortSignal.timeout(WAIT_MS);
      while (text.length < expected.length) await once(response, "data", { signal });
      assert.equal(text, expected);
    },
    waitForEnd: () => getWithin(closed, { waitTimeoutMs: WAIT_MS }),
    leave: () => request.destroy(),
  };
}

/** Asks until a place is free: the server learns that a caller left by its closed connection alone. */
async function openFreedStream(app: FastifyInstance, headers: Headers): Promise<ClientStream> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const stream = await openStream(app, headers);
    if (stream.status === 200) return stream;
    await stream.waitForEnd();
  }
  throw new Error("no place became free");
}

async function getRefusal(stream: ClientStream): Promise<{ status: number; error: string }> {
  await stream.waitForEnd();
  return { status: stream.status, error: (JSON.parse(stream.getText()) as { error: string }).error };
}

const openMany = (app: FastifyInstance, headers: Headers, count: number): Promise<ClientStream[]> =>
  Promise.all(Array.from({ length: count }, () => openStream(app, headers)));

describe("the signal", () => {
  test("a listener that throws stops neither the saved act nor the next listener", (t) => {
    const errorLog = t.mock.method(logger, "error", () => undefined);
    const changes = new QueueChanges();
    let heard = 0;
    changes.subscribe(() => {
      throw new Error("listener failed");
    });
    changes.subscribe(() => (heard += 1));
    changes.publish();
    assert.deepEqual([heard, errorLog.mock.callCount()], [1, 1]);
  });

  test("a listener that ended its listening hears nothing more", () => {
    const changes = new QueueChanges();
    let heard = 0;
    const end = changes.subscribe(() => (heard += 1));
    changes.publish();
    end();
    changes.publish();
    assert.equal(heard, 1);
  });
});

describe("who gets a stream", () => {
  test("the page on this Mac hears of a change at once, in bytes that name nothing of it", async (t) => {
    const { app, page } = await buildLocalApp(t);
    const stream = await openStream(app, page);
    assert.equal(stream.status, 200);
    assert.equal(stream.headers["content-type"], "text/event-stream; charset=utf-8");
    assert.equal(stream.headers["cache-control"], "private, no-store");
    // an end that finishes after the closing server shut its idle connections would hold that server otherwise
    assert.equal(stream.headers.connection, "close");
    await stream.assertText(STREAM_MARK.HEARTBEAT);
    queueChanges.publish();
    await stream.assertText(STREAM_MARK.HEARTBEAT + STREAM_MARK.CHANGE);
  });

  test("a caller the page's reads refuse gets the same refusal from the stream", async (t) => {
    const { app, page } = await buildLocalApp(t);
    const { host = "", cookie = "" } = page;
    const rows: Array<{ name: string; headers: Headers; error: string }> = [
      { name: "no page signal", headers: { host, cookie }, error: "not_page_origin" },
      { name: "another site", headers: { ...page, "sec-fetch-site": "cross-site" }, error: "not_page_origin" },
      { name: "a page on another port", headers: { host, cookie, origin: `http://127.0.0.1:${PORT + 1}` }, error: "not_page_origin" },
      { name: "another Host", headers: { ...page, host: "attacker.example" }, error: "host_not_allowed" },
      { name: "no page session", headers: { host, ...PAGE_FETCH }, error: "owner_session" },
      { name: "a page session of an earlier start", headers: { ...page, cookie: getCookie(createOwnerSession(PORT)) }, error: "owner_session" },
    ];
    for (const row of rows) {
      for (const url of [STREAM_URL, PAGE_READ_URL]) {
        assert.deepEqual(await getRefusal(await openStream(app, row.headers, { url })), { status: 403, error: row.error }, `${row.name}: ${url}`);
      }
    }
  });

  test("any query is refused, and the refusal does not repeat it", async (t) => {
    const { app, page } = await buildLocalApp(t);
    const response = await openStream(app, page, { url: `${STREAM_URL}?since=harbor` });
    assert.deepEqual(await getRefusal(response), { status: 400, error: "invalid_input" });
    assert.doesNotMatch(response.getText(), /since|harbor/);
  });

  test("a HEAD request gets the headers alone and takes no place", async (t) => {
    const { app, page } = await buildLocalApp(t);
    for (let asked = 0; asked <= OPEN_MAX.page; asked += 1) {
      const head = await openStream(app, page, { method: "HEAD" });
      assert.deepEqual([head.status, await head.waitForEnd(), head.getText()], [200, true, ""], `HEAD number ${asked + 1}`);
    }
  });

  test("a registered device gets one where the route's class is open to it", async (t) => {
    const { app, issueDevice } = await buildRemoteApp(t);
    const stream = await openStream(app, issueDevice().headers);
    assert.equal(stream.status, 200);
    assert.equal(stream.headers["cache-control"], "no-store");
    assert.ok(stream.headers["strict-transport-security"], "the answer went past the gate's own headers");
    queueChanges.publish();
    await stream.assertText(STREAM_MARK.HEARTBEAT + STREAM_MARK.CHANGE);
  });

  const closed: Array<{ name: string; routeClass: RouteClass | null }> = [
    { name: "the row has the class agent", routeClass: "agent" },
    { name: "the route has no row", routeClass: null },
  ];
  for (const row of closed) {
    test(`a registered device is refused and opens no stream where ${row.name}, with one audit row for the one ask`, async (t) => {
      const { app, events, issueDevice } = await buildRemoteApp(t, row.routeClass);
      assert.deepEqual(await getRefusal(await openStream(app, issueDevice().headers)), { status: 403, error: "route_not_available" });
      assert.equal(listeningCount, 0);
      assert.deepEqual(events.map((event) => event.actionKind), ["remote.route_denied"]);
    });
  }
});

describe("how many are open", () => {
  test("one past the Mac page's number is refused, the open ones go on, and a page that left makes room", async (t) => {
    const { app, page } = await buildLocalApp(t);
    const streams = await openMany(app, page, OPEN_MAX.page);
    assert.deepEqual(await getRefusal(await openStream(app, page)), { status: 429, error: "too_many_streams" });
    queueChanges.publish();
    for (const stream of streams) await stream.assertText(STREAM_MARK.HEARTBEAT + STREAM_MARK.CHANGE);
    streams[0]?.leave();
    await (await openFreedStream(app, page)).assertText(STREAM_MARK.HEARTBEAT);
  });

  test("one device past its number takes nothing from another", async (t) => {
    const { app, issueDevice } = await buildRemoteApp(t);
    const [phone, tablet] = [issueDevice(), issueDevice()];
    await openMany(app, phone.headers, OPEN_MAX.device);
    assert.deepEqual(await getRefusal(await openStream(app, phone.headers)), { status: 429, error: "too_many_streams" });
    assert.equal((await openStream(app, tablet.headers)).status, 200);
  });

  test("a listener keeps no more than its own number, whoever asks", (t) => {
    const streams = new ChangeStreamService(new QueueChanges());
    t.after(() => streams.stop());
    for (let device = 1; device <= OPEN_MAX.listener; device += 1) streams.createStreamOrThrow(BigInt(device));
    assert.throws(() => streams.createStreamOrThrow(BigInt(OPEN_MAX.listener + 1)), { statusCode: 429, code: "too_many_streams" });
  });
});

describe("how long one lives", () => {
  test("it beats at a fixed interval, ends by itself at the end of its life and leaves its place", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const streams = new ChangeStreamService(new QueueChanges());
    t.after(() => streams.stop());
    const [first] = Array.from({ length: OPEN_MAX.page }, () => streams.createStreamOrThrow(null));
    assert.ok(first);
    t.mock.timers.tick(LIFE_MS - 1);
    assert.throws(() => streams.createStreamOrThrow(null), { code: "too_many_streams" });
    t.mock.timers.tick(1);
    streams.createStreamOrThrow(null);
    const text = Buffer.concat(await first.toArray()).toString();
    assert.match(text, /^(: heartbeat\n\n)+$/);
    const beats = text.length / STREAM_MARK.HEARTBEAT.length;
    // the one at the opening, then one per interval; the last one falls together with the end
    assert.ok(beats >= LIFE_MS / HEARTBEAT_MS && beats <= LIFE_MS / HEARTBEAT_MS + 1, `${beats} heartbeats`);
    assert.ok(text.length < BUFFER_BYTES, "a life's heartbeats alone fill the buffer → a change behind them is lost");
  });

  test("an ended stream listens no more", (t) => {
    const streams = new ChangeStreamService(queueChanges);
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    streams.createStreamOrThrow(null);
    streams.createStreamOrThrow(null);
    assert.equal(listeningCount, 2);
    t.mock.timers.tick(LIFE_MS);
    assert.equal(listeningCount, 0);
  });

  test("a caller that reads nothing makes the monitor hold a fixed amount, a change mark in it", (t) => {
    const changes = new QueueChanges();
    const streams = new ChangeStreamService(changes);
    t.after(() => streams.stop());
    const stream = streams.createStreamOrThrow(null);
    for (let count = 0; count < 10_000; count += 1) changes.publish();
    assert.ok(stream.readableLength < BUFFER_BYTES + STREAM_MARK.CHANGE.length, `${stream.readableLength} bytes wait`);
    assert.ok(String(stream.read()).endsWith(STREAM_MARK.CHANGE));
  });

  test("a removed device loses its open stream at once, and another device keeps its own", async (t) => {
    const { app, connections, issueDevice } = await buildRemoteApp(t);
    const [phone, tablet] = [issueDevice(), issueDevice()];
    const [removed, kept] = [await openStream(app, phone.headers), await openStream(app, tablet.headers)];
    assert.equal(connections.close(phone.id), 1);
    assert.equal(await removed.waitForEnd(), false);
    queueChanges.publish();
    await kept.assertText(STREAM_MARK.HEARTBEAT + STREAM_MARK.CHANGE);
  });
});

describe("a stopping monitor", () => {
  test("the Mac's listener ends its open streams itself and closes inside its step", async (t) => {
    const { app, page } = await buildLocalApp(t);
    const streams = await openMany(app, page, 2);
    await getWithin(app.close(), { waitTimeoutMs: WAIT_MS });
    assert.deepEqual(await Promise.all(streams.map((stream) => stream.waitForEnd())), [true, true]);
  });

  test("the remote listener ends them inside its grace, so no connection is cut", async (t) => {
    const { app, issueDevice } = await buildRemoteApp(t);
    const streams = await openMany(app, issueDevice().headers, 2);
    assert.equal(await closeRemoteApp(app), 0);
    assert.deepEqual(await Promise.all(streams.map((stream) => stream.waitForEnd())), [true, true]);
  });

  test("a stream asked for while the monitor stops is refused, not opened into the close", (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const streams = new ChangeStreamService(new QueueChanges());
    streams.stop();
    assert.throws(() => streams.createStreamOrThrow(null), { statusCode: 503, code: "monitor_stopping" });
  });
});

describe("what one leaves behind", () => {
  test("its opening, its heartbeats, its end and the next one write no log line on the Mac", async (t) => {
    const { app, page, logLines } = await buildLocalApp(t);
    t.mock.timers.enable({ apis: ["setInterval"] });
    const left = await openStream(app, page);
    t.mock.timers.tick(3 * HEARTBEAT_MS);
    await left.assertText(STREAM_MARK.HEARTBEAT.repeat(4));
    left.leave();
    await (await openFreedStream(app, page)).assertText(STREAM_MARK.HEARTBEAT);
    assert.deepEqual(logLines, []);
  });

  test("a caller refused as not the monitor's page leaves its warning in the log on the Mac, and no other line", async (t) => {
    const { app, page, logLines } = await buildLocalApp(t);
    const { host = "", cookie = "" } = page;
    assert.deepEqual(await getRefusal(await openStream(app, { host, cookie })), { status: 403, error: "not_page_origin" });
    const logged = logLines.map((line) => JSON.parse(line) as { level: number; route?: string; msg: string });
    // 40 → pino's number of the level warn
    assert.deepEqual(
      logged.map(({ level, route, msg }) => ({ level, route, msg })),
      [{ level: 40, route: STREAM_URL, msg: "owner read refused: not from the monitor page" }],
    );
  });

  test("its opening, its heartbeats, its end and the next one write no audit row on the remote listener", async (t) => {
    const { app, events, issueDevice } = await buildRemoteApp(t);
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { headers } = issueDevice();
    const left = await openStream(app, headers);
    t.mock.timers.tick(3 * HEARTBEAT_MS);
    await left.assertText(STREAM_MARK.HEARTBEAT.repeat(4));
    left.leave();
    await (await openFreedStream(app, headers)).assertText(STREAM_MARK.HEARTBEAT);
    assert.deepEqual(events, []);
  });
});
