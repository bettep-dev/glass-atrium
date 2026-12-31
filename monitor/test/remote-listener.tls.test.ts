// Remote listener transport: HTTPS only on the address it is given, and a silent leaf reissue on the open listener.
// Binds only 127.0.0.1 on an ephemeral port — the stand-in for the Wi-Fi address.

import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { X509Certificate, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { connect as connectTcp, createServer } from "node:net";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type PeerCertificate, type TLSSocket, checkServerIdentity as checkTlsIdentity, connect as connectTls } from "node:tls";

import Fastify, { type FastifyInstance } from "fastify";

import { buildRemoteApp } from "../src/server/app.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { logger } from "../src/server/logger.js";
import { DeviceConnections } from "../src/server/remote/connections.js";
import type { DeviceSummary } from "../src/server/remote/devices.js";
import { REMOTE_LIMITS, buildRefusalLog } from "../src/server/remote/limits.js";
import {
  LEAF_REISSUE_AHEAD_MS,
  REMOTE_TIMEOUTS,
  type RemoteTimeouts,
  type RemoteTls,
  closeRemoteApp,
  getRemoteServerOptions,
  isLeafDue,
  setRemoteCertificate,
  setRemoteSocketLimits,
} from "../src/server/remote/listener.js";
import { RegistrationCodes } from "../src/server/remote/registration-code.js";
import { getRouteClass } from "../src/server/remote/route-classes.js";
import { buildRemoteOpener } from "../src/server/remote/start.js";
import { CSRF_HEADER, DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { createStandInTls } from "./lib/remote-tls.js";
import { deleteDirectory } from "./lib/remove-dir.js";

const STAND_IN = "127.0.0.1";
const fixtureDirs: string[] = [];

after(async () => {
  await disconnectPrisma();
  for (const dir of fixtureDirs) deleteDirectory(dir);
});

async function getTls(): Promise<RemoteTls> {
  const tls = await createStandInTls();
  fixtureDirs.push(tls.dir);
  return tls;
}

/** Remote app listening on the stand-in address, an ephemeral port; the caller closes it. */
async function openStandIn(
  tls: RemoteTls,
  devices: ReadonlyMap<string, DeviceSummary> = new Map(),
  connections = new DeviceConnections(),
): Promise<{ app: FastifyInstance; port: number }> {
  let port = 0;
  const getHosts = () => new Set([`${STAND_IN}:${port}`]);
  const getPageOrigins = () => new Set([`https://${STAND_IN}:${port}`]);
  const app = await buildRemoteApp({
    tls,
    listener: { kind: "remote", getHosts, getPageOrigins },
    gate: {
      getHosts,
      getPageOrigins,
      findDevice: async (presented) => devices.get(presented) ?? null,
      getRouteClass,
      connections,
      preAuthRoutes: new Set(),
      audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
    },
    registration: { codes: new RegistrationCodes(), createDevice: async () => ({ outcome: "cap_reached" }) },
    device: { revoke: async () => false, revokeAll: async () => [], markOff: () => undefined, turnOff: () => undefined },
  });
  await app.listen({ host: STAND_IN, port: 0 });
  port = (app.server.address() as AddressInfo).port;
  return { app, port };
}

function getOverTls(port: number, ca: Buffer): Promise<{ status: number; protocol: string; fingerprint: string }> {
  return new Promise((resolve, reject) => {
    const request = https.get({ host: STAND_IN, port, path: "/api/health", ca, agent: false }, (response) => {
      const socket = response.socket as TLSSocket;
      const result = { status: response.statusCode ?? 0, protocol: socket.getProtocol() ?? "", fingerprint: socket.getPeerCertificate().fingerprint256 };
      response.resume();
      response.on("end", () => resolve(result));
    });
    request.on("error", reject);
  });
}

test("a client trusting the leaf reaches the gate over TLS 1.3, and plain HTTP gets no HTTP answer", async () => {
  const tls = await getTls();
  const { app, port } = await openStandIn(tls);
  try {
    const served = await getOverTls(port, tls.cert);
    assert.deepEqual({ status: served.status, protocol: served.protocol }, { status: 401, protocol: "TLSv1.3" });
    await assert.rejects(
      new Promise((resolve, reject) => {
        http.get({ host: STAND_IN, port, path: "/api/health", agent: false }, resolve).on("error", reject);
      }),
    );
  } finally {
    await app.close();
  }
});

test("a reissued leaf is served to the next connection without reopening the listener", async () => {
  const { app, port } = await openStandIn(await getTls());
  try {
    const next = await getTls();
    setRemoteCertificate(app, next);
    const served = await getOverTls(port, next.cert);
    assert.equal(served.fingerprint, new X509Certificate(next.cert).fingerprint256);
  } finally {
    await app.close();
  }
});

/** Raw bytes over TLS → the whole answer, read until the server closes the connection. */
function sendRawOverTls(port: number, ca: Buffer, bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTls({ host: STAND_IN, port, ca }, () => socket.end(bytes));
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (answer += chunk));
    socket.on("close", () => resolve(answer));
    socket.on("error", reject);
  });
}

test("a request the framework rejects before any route is answered with the one opaque reply", async () => {
  const tls = await getTls();
  const { app, port } = await openStandIn(tls);
  const host = `Host: ${STAND_IN}:${port}\r\nConnection: close\r\n\r\n`;
  const rows = [
    { name: "malformed request line", bytes: "\u0001NOT-HTTP\r\n\r\n", echo: "NOT-HTTP" },
    { name: "undecodable url", bytes: `GET /%E0%A4%A HTTP/1.1\r\n${host}`, echo: "%E0%A4%A" },
    { name: "undecodable url under a route prefix", bytes: `GET /api/remote/%zz HTTP/1.1\r\n${host}`, echo: "%zz" },
  ];
  try {
    for (const row of rows) {
      const answer = await sendRawOverTls(port, tls.cert, row.bytes);
      const [head = "", body] = answer.split("\r\n\r\n");
      assert.match(head, /^HTTP\/1\.1 400 /, row.name);
      assert.equal(body, '{"error":"bad_request"}', row.name);
      assert.ok(!answer.includes(row.echo) && !answer.includes("FST_"), `${row.name}: no echo, no framework code`);
    }
  } finally {
    await app.close();
  }
});

/** Plain bytes to the TLS port → resolves once the server closes the connection. */
function sendPlainBytes(port: number, bytes: string): Promise<void> {
  return new Promise((resolve) => {
    const socket = connectTcp(port, STAND_IN, () => socket.write(bytes));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve());
    socket.resume();
  });
}

test("a TLS client error leaves one info line with its code and the peer address, and none of the client's bytes", async () => {
  const { app, port } = await openStandIn(await getTls());
  const marker = "galaxy-probe-7f3a";
  const info = mock.method(logger, "info", () => undefined);
  try {
    await sendPlainBytes(port, `GET /${marker} HTTP/1.1\r\nHost: ${STAND_IN}:${port}\r\nX-Probe: ${marker}\r\n\r\n`);
  } finally {
    info.mock.restore();
    await app.close();
  }
  const refusals = info.mock.calls
    .map((call) => call.arguments)
    .filter(([fields]) => typeof fields === "object" && fields !== null && "reason" in fields);
  assert.equal(refusals.length, 1);
  const [fields] = refusals[0] ?? [];
  assert.match(JSON.stringify(fields), /^\{"reason":"client_error","code":"ERR_SSL_[A-Z0-9_]+","address":"127\.0\.0\.1"\}$/);
  assert.ok(!JSON.stringify(refusals).includes(marker), "no request bytes in the line");
});

/** One keep-alive request as a registered device → the socket it leaves open, still pooled by its agent. */
function openDeviceSocket(port: number, ca: Buffer, presented: string): Promise<Socket> {
  const agent = new https.Agent({ keepAlive: true, ca });
  return new Promise((resolve, reject) => {
    const headers = { cookie: `${DEVICE_COOKIE.NAME}=${presented}` };
    const request = https.get({ host: STAND_IN, port, path: "/", agent, headers }, (response) => {
      assert.equal(response.statusCode, 200);
      // read before end → the agent detaches the socket from the response once it returns to the pool
      const socket = response.socket;
      response.resume();
      response.on("end", () => resolve(socket));
    });
    request.on("error", reject);
  });
}

test("cutting off one device closes its open connections and leaves another device's open", async () => {
  const tls = await getTls();
  const devices = new Map<string, DeviceSummary>();
  const presented = { phone: randomBytes(32).toString("base64url"), tablet: randomBytes(32).toString("base64url") };
  devices.set(presented.phone, { id: 1n, label: "Owner phone" });
  devices.set(presented.tablet, { id: 2n, label: "Owner tablet" });
  const connections = new DeviceConnections();
  const { app, port } = await openStandIn(tls, devices, connections);
  try {
    const phone = await openDeviceSocket(port, tls.cert, presented.phone);
    const tablet = await openDeviceSocket(port, tls.cert, presented.tablet);
    const phoneClosed = new Promise((resolve) => phone.once("close", resolve));
    assert.equal(connections.close(1n), 1);
    await phoneClosed;
    assert.equal(tablet.destroyed, false);
    tablet.destroy();
  } finally {
    await app.close();
  }
});

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().listen(0, STAND_IN, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

function getStatusForHost(port: number, ca: Buffer, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // the client takes its TLS name from the Host header → identity is checked against the stand-in leaf's address instead
    const checkServerIdentity = (_name: string, cert: PeerCertificate) => checkTlsIdentity(STAND_IN, cert);
    const options = { host: STAND_IN, port, path: "/api/health", ca, agent: false, headers: { host }, checkServerIdentity };
    const request = https.get(options, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
  });
}

test("the opener admits only the bound address and the .local name at the remote port, and reopens on a fresh instance", async () => {
  const tls = await getTls();
  const port = await getFreePort();
  const open = buildRemoteOpener({
    port,
    gate: {
      findDevice: async () => null,
      audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
      connections: new DeviceConnections(),
    },
    registration: { codes: new RegistrationCodes(), createDevice: async () => ({ outcome: "cap_reached" }) },
    device: { revoke: async () => false, revokeAll: async () => [], markOff: () => undefined, turnOff: () => undefined },
  });
  const first = await open(STAND_IN, "owner-mac.local", tls);
  const rows = [
    { name: "bound address at the remote port", host: `${STAND_IN}:${port}`, status: 401 },
    { name: ".local name at the remote port", host: `owner-mac.local:${port}`, status: 401 },
    { name: "rebound name", host: `attacker.example:${port}`, status: 403 },
    { name: "bound address at the loopback monitor port", host: `${STAND_IN}:16145`, status: 403 },
  ];
  try {
    for (const row of rows) assert.equal(await getStatusForHost(port, tls.cert, row.host), row.status, row.name);
  } finally {
    await first.close();
  }
  const reopened = await open(STAND_IN, "owner-mac.local", tls);
  await reopened.close();
});

/**
 * Three held connections, the mid-request one last → its answer shows the server accepted the other two before it.
 * Its partial request goes out in one write with a full one → the answer shows the server has read both.
 * @returns `active`: before its ClientHello and mid-request, never idle to Node's own close · `silent`: handshaken, not one byte sent
 */
async function holdConnections(port: number, ca: Buffer): Promise<{ active: Socket[]; silent: Socket }> {
  const beforeClientHello = connectTcp(port, STAND_IN);
  await once(beforeClientHello, "connect");
  const silent = connectTls({ host: STAND_IN, port, ca });
  await once(silent, "secureConnect");
  const midRequest = connectTls({ host: STAND_IN, port, ca });
  const partial = `GET /api/health HTTP/1.1\r\nHost: ${STAND_IN}:${port}\r\n`;
  midRequest.write(`${partial}\r\n${partial}`);
  await once(midRequest, "data");
  // the server's end may arrive as a reset; flowing → the end is seen at all
  for (const socket of [beforeClientHello, silent, midRequest]) socket.on("error", () => undefined).resume();
  return { active: [beforeClientHello, midRequest], silent };
}

test("closing the opened listener ends every held connection within the bound, force-ending those before a handshake or mid-request, and frees the port at once", async () => {
  const tls = await getTls();
  const port = await getFreePort();
  const open = buildRemoteOpener({
    port,
    gate: {
      findDevice: async () => null,
      audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
      connections: new DeviceConnections(),
    },
    registration: { codes: new RegistrationCodes(), createDevice: async () => ({ outcome: "cap_reached" }) },
    device: { revoke: async () => false, revokeAll: async () => [], markOff: () => undefined, turnOff: () => undefined },
  });
  const handle = await open(STAND_IN, null, tls);
  const { active, silent } = await holdConnections(port, tls.cert);
  const held = [...active, silent];
  const ended = Promise.all(held.map((socket) => new Promise((resolve) => socket.once("close", resolve))));
  let forced: number | "close_timeout";
  try {
    const closing = Promise.all([handle.close(), ended]).then(([count]) => count);
    forced = await Promise.race([closing, delay(5_000, "close_timeout" as const, { ref: false })]);
  } finally {
    for (const socket of held) socket.destroy();
  }
  const reopened = await open(STAND_IN, null, tls);
  await reopened.close();
  // Node 26 ends the silent one as idle when the server closes, Node 24 leaves it to the forced end → only its place in the count differs
  assert.ok(forced === active.length || forced === held.length, `force-ended: ${forced}`);
});

/**
 * Grace reference armed just before the close → same-duration Node timers fire in arming order → over before the close's grace timer can force an end.
 * Timers run on the loop's whole-millisecond clock → an elapsed `performance.now()` reads up to 1 ms under a grace the timer kept.
 * @returns whether the grace is over
 */
function createGraceTimer(): () => boolean {
  let isOver = false;
  setTimeout(() => {
    isOver = true;
  }, REMOTE_TIMEOUTS.CLOSE_GRACE_MS).unref();
  return () => isOver;
}

test("a close that fails early still waits out the grace before force-ending a connection mid-request, then reports the failure", async () => {
  const app = Fastify();
  setRemoteSocketLimits(app, buildRefusalLog());
  let enter = () => undefined as void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  // a request inside its handler → the connection is active, never closed as idle by the close itself
  app.get("/held", () => {
    enter();
    return new Promise(() => undefined);
  });
  await app.listen({ host: STAND_IN, port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const midRequest = connectTcp(port, STAND_IN);
  midRequest.on("error", () => undefined);
  await once(midRequest, "connect");
  midRequest.write(`GET /held HTTP/1.1\r\nHost: ${STAND_IN}:${port}\r\n\r\n`);
  await entered;
  // the forced end arrives as a reset → its close, not the error once() would reject on
  const ended = new Promise((resolve) => midRequest.on("close", resolve));
  // the instance's close rejects at once while the real close goes on underneath
  const close = app.close.bind(app);
  Object.assign(app, { close: () => Promise.all([close(), Promise.reject(new Error("close failed early"))]) });
  const isGraceOver = createGraceTimer();
  const start = performance.now();
  // read at the report → right after the forced end, never a loop turn later at the peer's close event
  const closing = closeRemoteApp(app).then(() => ["closed", isGraceOver()], (error: Error) => [error.message, isGraceOver()]);
  await ended;
  const endedMs = performance.now() - start;
  assert.deepEqual(await closing, ["close failed early", true], `ended after ${endedMs} ms`);
});

/** One owner answer from the device's page → its status, or the transport error when the connection ends before a whole answer. */
function postAnswer(port: number, ca: Buffer, presented: string, itemId: bigint): Promise<number> {
  const body = JSON.stringify({ code: "R1" });
  const headers = {
    cookie: `${DEVICE_COOKIE.NAME}=${presented}`,
    origin: `https://${STAND_IN}:${port}`,
    [CSRF_HEADER]: getCsrfToken(presented),
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  };
  return new Promise((resolve, reject) => {
    const request = https.request({ host: STAND_IN, port, method: "POST", path: `/api/queue/owner/items/${itemId}/answer`, ca, agent: false, headers }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** Holds the item's row lock until `release` → an answer's guarded write waits inside its handler meanwhile. */
function holdItemRow(itemId: bigint): { held: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = getPrisma().$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "monitor"."queue_items" WHERE "id" = ${itemId} FOR UPDATE`;
      await released;
    },
    { timeout: 15_000 },
  );
  return { held, release };
}

/** Resolves once some query waits on a row lock — the answer has reached its write. */
async function waitForLockWaiter(limitMs: number): Promise<void> {
  const start = performance.now();
  while (performance.now() - start < limitMs) {
    // a row-lock waiter holds the tuple lock on the row → only this database's queue_items waits count, never another client's
    const [row] = await getPrisma().$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*) AS waiting FROM pg_locks waiter
      WHERE NOT waiter.granted AND waiter.pid IN (
        SELECT tuple.pid FROM pg_locks tuple
        WHERE tuple.locktype = 'tuple' AND tuple.relation = '"monitor"."queue_items"'::regclass
          AND tuple.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      )`;
    if ((row?.waiting ?? 0n) > 0n) return;
    await delay(50);
  }
  throw new Error(`no answer reached its write within ${limitMs} ms`);
}

async function waitForStatus(itemId: bigint, status: string, limitMs: number) {
  const start = performance.now();
  while (performance.now() - start < limitMs) {
    const item = await getPrisma().queueItem.findUniqueOrThrow({ where: { id: itemId } });
    if (item.status === status) return item;
    await delay(50);
  }
  throw new Error(`item ${itemId} not ${status} within ${limitMs} ms`);
}

/** A live session with one open decision → the decision's id. */
async function seedDecision(sessionId: string): Promise<bigint> {
  const prisma = getPrisma();
  await prisma.queueSession.create({
    data: { sessionId, isConfigDirSet: false, profileLabel: "default", cwd: "/tmp/atrium-test", worktreeRoot: "/tmp/atrium-test", processStartTime: "Mon Nov  9 08:01:12 2026", state: "live", lastSeenAt: new Date(), pid: 700_001 },
  });
  const options = [
    { code: "R1", label: "Keep the index", pros: "fast reads", cons: "slower writes" },
    { code: "R2", label: "Drop the index", pros: "fast writes", cons: "slow reads" },
  ];
  const item = await prisma.queueItem.create({ data: { kind: "decision", sessionId, title: "Keep the index?", body: "Reads or writes.", options, recommendedCode: "R1" } });
  return item.id;
}

test("an answer still in its handler when the close grace ends is cut off, stands at most once, and a re-send after re-reading is refused", async () => {
  const tls = await getTls();
  const presented = randomBytes(32).toString("base64url");
  const devices = new Map<string, DeviceSummary>([[presented, { id: 1n, label: "Owner phone" }]]);
  const sessionId = randomUUID();
  const prisma = getPrisma();
  const apps: FastifyInstance[] = [];
  let release = () => undefined as void;
  await lockQueueRows();
  try {
    const itemId = await seedDecision(sessionId);
    const lock = holdItemRow(itemId);
    release = lock.release;
    const first = await openStandIn(tls, devices);
    apps.push(first.app);
    const sent = postAnswer(first.port, tls.cert, presented, itemId).then(String, (error: NodeJS.ErrnoException) => error.code ?? error.message);
    await waitForLockWaiter(3_000);
    const isGraceOver = createGraceTimer();
    const startedAt = performance.now();
    const forced = await closeRemoteApp(first.app);
    const isClosedAfterGrace = isGraceOver();
    const closedMs = performance.now() - startedAt;
    const cut = await sent;
    lock.release();
    await lock.held;
    const answered = await waitForStatus(itemId, "answered", 3_000);
    const second = await openStandIn(tls, devices);
    apps.push(second.app);
    const resent = await postAnswer(second.port, tls.cert, presented, itemId);
    const after = await prisma.queueItem.findUniqueOrThrow({ where: { id: itemId } });
    assert.ok(forced >= 1 && isClosedAfterGrace && closedMs <= 5_000, `forced ${forced} after ${closedMs} ms, grace over: ${isClosedAfterGrace}`);
    assert.equal(cut, "ECONNRESET", "the page sees a transport failure, never a status");
    assert.equal(resent, 409);
    assert.deepEqual([after.status, after.answerCode, after.answeredAt?.getTime()], ["answered", "R1", answered.answeredAt?.getTime()]);
  } finally {
    release();
    for (const app of apps) await app.close();
    await prisma.queueItem.deleteMany({ where: { sessionId } });
    await prisma.queueSession.deleteMany({ where: { sessionId } });
    await unlockQueueRows();
  }
});

/** The remote server's transport alone — its options and connection caps, no routes → no database. */
async function openTransport(tls: RemoteTls, timeouts: RemoteTimeouts = REMOTE_TIMEOUTS): Promise<{ app: FastifyInstance; port: number }> {
  const logRefusal = buildRefusalLog();
  const app = Fastify(getRemoteServerOptions(tls, logRefusal, timeouts));
  setRemoteSocketLimits(app, logRefusal);
  await app.listen({ host: STAND_IN, port: 0 });
  return { app, port: (app.server.address() as AddressInfo).port };
}

test("the remote server's own bounds for an unauthenticated peer stay within the ruled limits", () => {
  const { https: server } = getRemoteServerOptions({ key: Buffer.alloc(0), cert: Buffer.alloc(0) }, () => undefined);
  const rows = [
    { name: "header wait", value: server.headersTimeout, maxMs: 10_000 },
    { name: "connection check interval", value: server.connectionsCheckingInterval, maxMs: 5_000 },
    { name: "TLS handshake", value: server.handshakeTimeout, maxMs: 10_000 },
  ];
  for (const row of rows) assert.ok(typeof row.value === "number" && row.value > 0 && row.value <= row.maxMs, `${row.name}: ${row.value}`);
});

// scheduling slack over a bound → a loaded machine does not fail a bound the server met
const TIMER_SLACK_MS = 600;

/** Milliseconds from `openedAt` until the server ends the socket; Infinity when it is still open past `limitMs`. */
function getMsUntilClose(socket: Socket, openedAt: number, limitMs: number): Promise<number> {
  const closed = once(socket, "close").then(() => performance.now() - openedAt);
  // the server answers before it ends the socket → an unread answer holds back "close"
  socket.resume();
  return Promise.race([closed, delay(limitMs, Number.POSITIVE_INFINITY, { ref: false })]);
}

test("an open remote server ends a silent handshaken connection within header wait plus check interval, and a stalled handshake within its bound", async () => {
  const tls = await getTls();
  const timeouts = { ...REMOTE_TIMEOUTS, HEADERS_MS: 400, CONNECTIONS_CHECK_MS: 200, HANDSHAKE_MS: 400 };
  const { app, port } = await openTransport(tls, timeouts);
  const info = mock.method(logger, "info", () => undefined);
  const stalledAt = performance.now();
  const stalled = connectTcp(port, STAND_IN);
  const silentAt = performance.now();
  const silent = connectTls({ host: STAND_IN, port, ca: tls.cert });
  for (const socket of [stalled, silent]) socket.on("error", () => undefined);
  const rows = [
    { name: "silent after the handshake", socket: silent, openedAt: silentAt, boundMs: timeouts.HEADERS_MS + timeouts.CONNECTIONS_CHECK_MS },
    { name: "no ClientHello", socket: stalled, openedAt: stalledAt, boundMs: timeouts.HANDSHAKE_MS },
  ];
  try {
    const lifetimes = await Promise.all(rows.map((row) => getMsUntilClose(row.socket, row.openedAt, row.boundMs + TIMER_SLACK_MS)));
    rows.forEach((row, index) => assert.ok((lifetimes[index] ?? Infinity) <= row.boundMs + TIMER_SLACK_MS, `${row.name}: ${lifetimes[index]} ms`));
  } finally {
    info.mock.restore();
    for (const row of rows) row.socket.destroy();
    await app.close();
  }
});

test("the remote server refuses a connection past the per-address cap at accept, and keeps the ones under it", async () => {
  const { app, port } = await openTransport(await getTls());
  const info = mock.method(logger, "info", () => undefined);
  const kept: Socket[] = [];
  try {
    for (let index = 0; index < REMOTE_LIMITS.CONNECTIONS.perAddress; index += 1) {
      const socket = connectTcp(port, STAND_IN);
      socket.on("error", () => undefined);
      kept.push(socket);
      await once(socket, "connect");
    }
    const extra = connectTcp(port, STAND_IN);
    extra.on("error", () => undefined);
    kept.push(extra);
    assert.ok((await getMsUntilClose(extra, performance.now(), 1_000)) < 1_000, "the connection past the cap is closed at once");
    assert.equal(kept.slice(0, -1).filter((socket) => socket.closed).length, 0, "the connections under the cap stay open");
  } finally {
    info.mock.restore();
    for (const socket of kept) socket.destroy();
    await app.close();
  }
  const refusals = info.mock.calls.map((call) => call.arguments[0]).filter((fields) => typeof fields === "object" && fields !== null && "reason" in fields);
  assert.deepEqual(refusals, [{ reason: "connection_cap", address: STAND_IN }]);
});

test("a leaf is due when it expires within 30 days or no longer names the current host and address", async () => {
  const current = await createStandInTls({ address: "192.168.0.10", hostName: "studio-mac.local", days: 400 });
  const expiring = await createStandInTls({ address: "192.168.0.10", hostName: "studio-mac.local", days: 20 });
  fixtureDirs.push(current.dir, expiring.dir);
  const here = { hostName: "studio-mac.local", address: "192.168.0.10" };
  const rows = [
    { name: "current names, more than 30 days left", cert: current.cert, names: here, isDue: false },
    { name: "host name unreadable → only the address is checked", cert: current.cert, names: { ...here, hostName: null }, isDue: false },
    { name: "expires within 30 days", cert: expiring.cert, names: here, isDue: true },
    { name: "the Wi-Fi address changed", cert: current.cert, names: { ...here, address: "192.168.0.23" }, isDue: true },
    { name: "Bonjour renamed the Mac", cert: current.cert, names: { ...here, hostName: "studio-mac-2.local" }, isDue: true },
    { name: "an unparseable leaf", cert: Buffer.from("not a certificate"), names: here, isDue: true },
  ];
  for (const row of rows) assert.equal(isLeafDue(row.cert, row.names, Date.now()), row.isDue, row.name);
});

test("the monitor reissues a leaf as far ahead of expiry as the CLI and the updater do", async () => {
  const library = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "lib", "ga-remote.sh");
  const { stdout } = await promisify(execFile)("/bin/bash", ["-c", 'source "$1" && printf "%s" "${GA_REMOTE_REISSUE_AHEAD_SECONDS}"', "_", library]);
  assert.equal(Number(stdout) * 1000, LEAF_REISSUE_AHEAD_MS);
});
