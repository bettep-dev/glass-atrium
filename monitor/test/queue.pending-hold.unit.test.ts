// A waiting session's held ask: when it is answered, what is checked before it claims, how many are held, and how one ends.
// Runner: npx tsx --test test/queue.pending-hold.unit.test.ts (no database: the rows stand in memory; the listener stands at a free port of its own)

import test, { type TestContext, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";

import Fastify, { type FastifyInstance } from "fastify";

import { getPrisma } from "../src/server/db.js";
import { QueueChanges, queueChanges } from "../src/server/queue/changes.js";
import { WAIT_FRESH_MS, isSessionWaiting } from "../src/server/queue/delivery.js";
import { PENDING_HOLD, type PendingAsk, PendingHoldService, isAskHeld } from "../src/server/queue/pending-hold.js";
import { registerQueueRoutes, resolveQueueRouteOptions } from "../src/server/routes/queue.js";
import { TEST_DB_SELECTED_ENV } from "../src/server/test-db-guard.js";
import { getWithin } from "../src/server/wait.js";

const PORT = 16145;
const { MAX_MS, OPEN_MAX, LOOKS_MAX } = PENDING_HOLD;
const HOLD = `?holdS=${MAX_MS / 1_000}`;
// far below a hold → an answer inside it did not come from a hold's end
const WAIT_MS = 2_000;

// the client is built and never connects: every call of it that these routes make is replaced below
process.env[TEST_DB_SELECTED_ENV] = "1";
process.env.DATABASE_URL = "none";

interface Session {
  id: string;
  pid: number;
}

interface Item {
  id: bigint;
  sessionId: string;
  status: string;
}

interface Reply {
  status: number;
  body: { items?: unknown[]; answeredWaiting?: number; error?: string };
}

/** One ask as the queue CLI sends it. */
interface Ask {
  reply: Promise<Reply>;
  isAnswered: () => boolean;
  leave: () => void;
}

interface Route {
  name: string;
  url: string;
  getBody: (session: Session) => object;
}

const store = {
  sessions: new Map<string, { pid: number; state: string }>(),
  items: [] as Item[],
  /** session locks asked for → the looks at the rows so far */
  lockCount: 0,
  /** what a look waits for before it holds its session's lock */
  lock: Promise.resolve(),
};

const getAnswered = (sessionId: string): Item[] => store.items.filter((item) => item.sessionId === sessionId && item.status === "answered");

const transaction = {
  $queryRaw: async (_sql: TemplateStringsArray, sessionId: string) => {
    store.lockCount += 1;
    await store.lock;
    const session = store.sessions.get(sessionId);
    return session === undefined ? [] : [{ ...session }];
  },
  queueItem: {
    // the read of withheld items names no ids to leave out; none is withheld here
    findMany: async ({ where }: { where: { sessionId: string; id?: unknown } }) => (where.id === undefined ? [] : getAnswered(where.sessionId)),
    // the relays and the notices are counted beside the whole; none stands here
    count: async ({ where }: { where: { sessionId?: string; kind?: string } }) =>
      where.sessionId === undefined || where.kind !== undefined ? 0 : getAnswered(where.sessionId).length,
    updateMany: async ({ where, data }: { where: { id: bigint; status: string }; data: { status: string } }) => {
      const moved = store.items.filter((item) => item.id === where.id && item.status === where.status);
      for (const item of moved) item.status = data.status;
      return { count: moved.length };
    },
  },
  queueDelivery: { create: async () => undefined },
};

Object.assign(getPrisma(), { $transaction: async (work: (tx: typeof transaction) => Promise<unknown>) => work(transaction) });
Object.assign(getPrisma().queueItem, {
  findMany: async ({ where }: { where: { id: { in: bigint[] } } }) =>
    where.id.in.map((id) => ({ id, kind: "decision", withdrawReason: null, promptReportId: null, sentOnFromId: null, fromSession: null })),
});

afterEach(() => {
  store.sessions.clear();
  store.items.length = 0;
  store.lock = Promise.resolve();
});

function addSession(): Session {
  const session = { id: randomUUID(), pid: 700_000 + store.sessions.size };
  store.sessions.set(session.id, { pid: session.pid, state: "live" });
  return session;
}

function addAnswered({ id }: Session): Item {
  const item = { id: BigInt(store.items.length + 1), sessionId: id, status: "answered" };
  store.items.push(item);
  return item;
}

/** An answer as the owner saves it: the row, then the signal. */
function saveAnswer(session: Session): Item {
  const item = addAnswered(session);
  queueChanges.publish();
  return item;
}

async function waitUntil(isDone: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = performance.now() + WAIT_MS;
  while (!(await isDone())) {
    if (performance.now() > deadline) throw new Error(`${what}: not within ${WAIT_MS} ms`);
    await nextTurn();
  }
}

async function buildApp(t: TestContext, logLines: string[] = []): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => void logLines.push(line) } } });
  await registerQueueRoutes(app, { ...resolveQueueRouteOptions(), port: PORT, hostProgramPath: null });
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  logLines.length = 0;
  return app;
}

const getConnectionCount = (app: FastifyInstance): Promise<number> =>
  new Promise((resolve, reject) => app.server.getConnections((error, count) => (error === null ? resolve(count) : reject(error))));

const waitRoute: Route = { name: "the wait's ask", url: "/api/queue/pending", getBody: ({ id, pid }) => ({ sessionId: id, pid, wait: true }) };
const countRoute: Route = { name: "the listener's ask", url: "/api/queue/pending/count", getBody: ({ id, pid }) => ({ sessionId: id, pid }) };
const getSize = ({ body }: Reply): number | undefined => body.items?.length ?? body.answeredWaiting;

function send(app: FastifyInstance, route: Route, session: Session, { query = HOLD, extra = {} } = {}): Ask {
  const { port } = app.server.address() as AddressInfo;
  // a caller that means to use its connection again → a closing listener would wait for it
  const agent = new http.Agent({ keepAlive: true });
  const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json" };
  const request = http.request({ host: "127.0.0.1", port, path: route.url + query, method: "POST", headers, agent });
  let isAnswered = false;
  const answered = (async () => {
    const [response] = (await once(request, "response")) as [http.IncomingMessage];
    isAnswered = true;
    return { status: response.statusCode ?? 0, body: JSON.parse((await response.toArray()).join("")) as Reply["body"] };
  })();
  request.end(JSON.stringify({ ...route.getBody(session), ...extra }));
  const reply = getWithin(answered, { waitTimeoutMs: WAIT_MS * 2 });
  // a caller that leaves, and one the case never waits for, ends its request as an error
  reply.catch(() => undefined);
  return { reply, isAnswered: () => isAnswered, leave: () => request.destroy() };
}

async function sendHeld(app: FastifyInstance, route: Route, session: Session): Promise<Ask> {
  const ask = send(app, route, session);
  await waitUntil(() => isAskHeld(session.id), "the ask to be held");
  return ask;
}

const waitForHoldEnd = (session: Session): Promise<void> => waitUntil(() => !isAskHeld(session.id), "the hold of a gone caller to end");

for (const route of [waitRoute, countRoute]) {
  describe(`${route.name}, with a hold`, () => {
    test("is answered at once with what is there already", async (t) => {
      const app = await buildApp(t);
      const session = addSession();
      addAnswered(session);
      assert.equal(getSize(await send(app, route, session).reply), 1);
    });

    test("stays open through a change for another session and is answered as soon as something arrives for its own", async (t) => {
      const app = await buildApp(t);
      const [session, other] = [addSession(), addSession()];
      const ask = await sendHeld(app, route, session);
      const { lockCount } = store;
      saveAnswer(other);
      await waitUntil(() => store.lockCount > lockCount, "the look the change sets off");
      await nextTurn();
      assert.deepEqual([ask.isAnswered(), isAskHeld(session.id)], [false, true]);
      saveAnswer(session);
      const reply = await ask.reply;
      assert.deepEqual([reply.status, getSize(reply)], [200, 1]);
    });

    for (const { name, state, pidOffset } of [
      { name: "ended", state: "exited", pidOffset: 0 },
      { name: "taken over by another process", state: "live", pidOffset: 1 },
    ]) {
      test(`is refused once its session is ${name} during the hold, and claims nothing`, async (t) => {
        const app = await buildApp(t);
        const session = addSession();
        const ask = await sendHeld(app, route, session);
        store.sessions.set(session.id, { pid: session.pid + pidOffset, state });
        const item = saveAnswer(session);
        const { status, body } = await ask.reply;
        assert.deepEqual([status, body.error, item.status], [409, "session_not_live", "answered"]);
      });
    }

    test("claims nothing once its caller is cut off, and the next ask gets the answer at once", async (t) => {
      const app = await buildApp(t);
      const session = addSession();
      const ask = await sendHeld(app, route, session);
      ask.leave();
      await waitForHoldEnd(session);
      const item = saveAnswer(session);
      await nextTurn();
      assert.equal(item.status, "answered");
      assert.equal(getSize(await send(app, route, session).reply), 1);
    });

    test("keeps its session waiting for as long as it is held, and no longer than the freshness window after it", async (t) => {
      const app = await buildApp(t);
      const session = addSession();
      const ask = await sendHeld(app, route, session);
      const isWaitingPastWindow = (): boolean => isSessionWaiting(session.id, new Date(Date.now() + WAIT_FRESH_MS));
      assert.equal(isWaitingPastWindow(), true);
      ask.leave();
      await waitForHoldEnd(session);
      assert.equal(isWaitingPastWindow(), false);
    });
  });

  describe(`${route.name}, with no hold asked for`, () => {
    for (const query of ["", "?holdS=0", "?holdS=", "?holdS=soon", "?holdS=-5", "?holdS=25&holdS=25"]) {
      test(`is answered at once with nothing there: "${query}"`, async (t) => {
        const app = await buildApp(t);
        const session = addSession();
        const reply = await send(app, route, session, { query }).reply;
        assert.deepEqual([reply.status, getSize(reply), isAskHeld(session.id)], [200, 0, false]);
      });
    }
  });

  test(`${route.name} keeps its strict body: a wish to be held is no field of it`, async (t) => {
    const app = await buildApp(t);
    const { status, body } = await send(app, route, addSession(), { extra: { holdS: 25 } }).reply;
    assert.deepEqual([status, body.error], [400, "invalid_input"]);
  });
}

test("a plain pull is never held: it names no process that could be checked again", async (t) => {
  const app = await buildApp(t);
  const plain: Route = { ...waitRoute, getBody: ({ id }) => ({ sessionId: id }) };
  assert.equal(getSize(await send(app, plain, addSession()).reply), 0);
});

test("a caller that leaves while its look waits for the session's lock claims nothing", async (t) => {
  const app = await buildApp(t);
  const session = addSession();
  const ask = await sendHeld(app, waitRoute, session);
  const { lockCount } = store;
  let unlock = (): void => undefined;
  store.lock = new Promise((resolve) => (unlock = resolve));
  const item = saveAnswer(session);
  await waitUntil(() => store.lockCount > lockCount, "the look to wait for the lock");
  ask.leave();
  await waitUntil(async () => (await getConnectionCount(app)) === 0, "the connection to close");
  // the reply hears of it in the same turn, after the count
  await nextTurn();
  unlock();
  await waitForHoldEnd(session);
  assert.equal(item.status, "answered");
});

describe("one held ask per session, over both routes", () => {
  test("a newer one ends the older at once, answered as empty, and is held in its place", async (t) => {
    const app = await buildApp(t);
    const session = addSession();
    const older = await sendHeld(app, countRoute, session);
    const newer = send(app, waitRoute, session);
    assert.equal(getSize(await older.reply), 0);
    assert.equal(isAskHeld(session.id), true);
    saveAnswer(session);
    assert.equal(getSize(await newer.reply), 1);
  });

  test("one that the checks refuse leaves the older held", async (t) => {
    const app = await buildApp(t);
    const session = addSession();
    const older = await sendHeld(app, waitRoute, session);
    const { status } = await send(app, waitRoute, { ...session, pid: session.pid + 1 }).reply;
    assert.deepEqual([status, older.isAnswered(), isAskHeld(session.id)], [409, false, true]);
  });
});

test("a stopping monitor ends its held asks itself and closes at once; each leaves one request in the log and no failure", async (t) => {
  const logLines: string[] = [];
  const app = await buildApp(t, logLines);
  const asks = [await sendHeld(app, waitRoute, addSession()), await sendHeld(app, countRoute, addSession()), await sendHeld(app, waitRoute, addSession())];
  await getWithin(app.close(), { waitTimeoutMs: WAIT_MS });
  const replies = await Promise.all(asks.map((ask) => ask.reply));
  assert.deepEqual(replies.map(({ status, body }) => [status, body.error]), asks.map(() => [503, "monitor_stopping"]));
  const messages = logLines.map((line) => (JSON.parse(line) as { msg: string }).msg);
  assert.deepEqual(messages.sort(), [...asks.map(() => "incoming request"), ...asks.map(() => "request completed")]);
});

/** The service alone, over looks the case writes itself. */
function createHolds(t: TestContext) {
  const changes = new QueueChanges();
  const holds = new PendingHoldService(changes);
  t.after(() => holds.stop());
  const ask = (look: () => Promise<string[]>, fields: Partial<PendingAsk<string[]>> = {}): Promise<string[]> => {
    const answer = holds.getAnswer({ sessionId: randomUUID(), holdMs: MAX_MS, caller: new AbortController().signal, look, hasAny: (found) => found.length > 0, ...fields });
    // held to the end of its case → refused by the stop
    answer.catch(() => undefined);
    return answer;
  };
  return { changes, holds, ask };
}

const lookAtNothing = async (): Promise<string[]> => [];

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await nextTurn();
};

test("the queue CLI wishes for no longer hold than the monitor keeps, so it can tell a whole one", () => {
  const cli = readFileSync(new URL("../../scripts/atrium-queue.sh", import.meta.url), "utf8");
  const holdMs = Number(/^readonly WAIT_HOLD_S=(\d+)$/m.exec(cli)?.[1]) * 1_000;

  assert.ok(holdMs > 0 && holdMs <= MAX_MS, `the CLI wishes for ${holdMs} ms, the monitor keeps ${MAX_MS} ms`);
});

describe("the service that holds them", () => {
  test("a change that lands during the first look is looked at too", async (t) => {
    const { changes, ask } = createHolds(t);
    const reads = [[], ["late"]];
    const answer = ask(async () => {
      const found = reads.shift() ?? [];
      // saved after this look read its rows
      if (found.length === 0) changes.publish();
      return found;
    });
    assert.deepEqual(await getWithin(answer, { waitTimeoutMs: WAIT_MS }), ["late"]);
  });

  for (const { name, holdMs, endMs } of [
    { name: "its own time", holdMs: 3_000, endMs: 3_000 },
    { name: "the longest hold, however long the wish", holdMs: MAX_MS * 100, endMs: MAX_MS },
  ]) {
    test(`a hold ends after ${name}, with a last look for what no change tells`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { ask } = createHolds(t);
      const found: string[] = [];
      let answer: string[] | null = null;
      void ask(async () => [...found], { holdMs }).then((value) => (answer = value));
      await settle();
      found.push("claimable by time alone");
      t.mock.timers.tick(endMs - 1);
      await settle();
      assert.equal(answer, null);
      t.mock.timers.tick(1);
      await settle();
      assert.deepEqual(answer, found);
    });
  }

  test("past the number of held asks one more is answered at once, the others stay, and a held session keeps its own place", async (t) => {
    const { ask } = createHolds(t);
    const sessionIds = Array.from({ length: OPEN_MAX }, () => randomUUID());
    const [older] = sessionIds.map((sessionId) => ask(lookAtNothing, { sessionId }));
    await settle();
    assert.deepEqual(await getWithin(ask(lookAtNothing), { waitTimeoutMs: WAIT_MS }), []);
    assert.ok(sessionIds.every(isAskHeld));
    void ask(lookAtNothing, { sessionId: sessionIds[0] });
    assert.deepEqual(await older, []);
    assert.ok(sessionIds.every(isAskHeld));
  });

  test("a held ask has no look open, a change opens a few at a time, and changes met while waiting for a turn cost no look more", async (t) => {
    const { changes, ask } = createHolds(t);
    const looks = { open: 0, openMax: 0, count: 0 };
    let read = Promise.resolve();
    const askCount = LOOKS_MAX * 5;
    for (let count = 0; count < askCount; count += 1) {
      void ask(async () => {
        looks.count += 1;
        looks.open += 1;
        looks.openMax = Math.max(looks.openMax, looks.open);
        await read;
        looks.open -= 1;
        return [];
      });
    }
    await settle();
    assert.deepEqual([looks.count, looks.open], [askCount, 0]);
    Object.assign(looks, { openMax: 0, count: 0 });
    let endReads = (): void => undefined;
    read = new Promise((resolve) => (endReads = resolve));
    changes.publish();
    await settle();
    for (let count = 0; count < 50; count += 1) changes.publish();
    endReads();
    await settle();
    // the looks that were open during the later changes read too early → these asks alone look again
    assert.deepEqual(looks, { open: 0, openMax: LOOKS_MAX, count: askCount + LOOKS_MAX });
  });

  test("a stopped listener holds nothing more, and another listener's asks stay held", async (t) => {
    const [stopped, other] = [createHolds(t), createHolds(t)];
    const sessionId = randomUUID();
    void other.ask(lookAtNothing, { sessionId });
    await settle();
    stopped.holds.stop();
    assert.deepEqual(await getWithin(stopped.ask(lookAtNothing), { waitTimeoutMs: WAIT_MS }), []);
    // an end of the other's hold would have landed by now
    await settle();
    assert.equal(isAskHeld(sessionId), true);
  });
});
