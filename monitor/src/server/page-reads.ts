// Page reads and the database connections they may use: a hook marks each one, and the marked ones run on a bounded share of
// the pool, so a flood of page opens never takes the connections the queue's session routes need.

import { AsyncLocalStorage } from "node:async_hooks";

import type { FastifyInstance, FastifyReply } from "fastify";
import pg from "pg";

import { API_PREFIX, READ_METHODS } from "./request-guards.js";
import { TurnLine } from "./turn-line.js";

/** The reason a getCallerSignal signal aborts with. */
export class CallerGoneError extends Error {
  constructor() {
    super("caller gone before its reply was written");
    this.name = "CallerGoneError";
  }
}

/** Aborted when the caller's connection closes before its reply is written → work still waiting for its turn is dropped. */
export function getCallerSignal(reply: FastifyReply): AbortSignal {
  const caller = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) caller.abort(new CallerGoneError());
  });
  return caller.signal;
}

// a GET the queue CLI and the turn-end hook send for a session, never the page → it keeps the reserved share
const SESSION_READ_ROUTES: ReadonlySet<string> = new Set(["/api/queue/items/:id"]);

const callerOfPageRead = new AsyncLocalStorage<AbortSignal>();

/** True inside the handling of a page read, everything it awaits or starts included. */
export function isPageRead(): boolean {
  return callerOfPageRead.getStore() !== undefined;
}

/** Marks every API read but a session's own → a read route added later is bounded without touching it. */
export function registerPageReadHook(app: FastifyInstance): void {
  app.addHook("onRequest", (request, reply, done) => {
    const route = request.routeOptions.url ?? "";
    const isMarked = READ_METHODS.has(request.method) && route.startsWith(API_PREFIX) && !SESSION_READ_ROUTES.has(route);
    if (isMarked) callerOfPageRead.run(getCallerSignal(reply), done);
    else done();
  });
}

type ConnectCallback = (error: Error | undefined, client: pg.PoolClient | undefined, done: (release?: Error | boolean) => void) => void;

export interface PageReadShare {
  /** connections page reads hold at once, whichever requests started them */
  connectionsMax: number;
  /** longest a page read waits for one of them (ms) */
  waitMs: number;
}

/**
 * The pool page reads run on: lends the shared pool's connections, at most connectionsMax at once, and opens none itself.
 * A caller that leaves while its query waits is dropped from the line → the query never starts.
 */
export class PageReadPool extends pg.Pool {
  readonly #shared: pg.Pool;
  readonly #line: TurnLine;
  readonly #waitMs: number;

  constructor(shared: pg.Pool, { connectionsMax, waitMs }: PageReadShare) {
    super();
    this.#shared = shared;
    this.#line = new TurnLine(connectionsMax);
    this.#waitMs = waitMs;
  }

  // the inherited query() borrows through this method too, in the callback form
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    const borrowed = this.#borrow();
    if (callback === undefined) return borrowed;
    borrowed.then(
      (client) => callback(undefined, client, client.release),
      (error: Error) => callback(error, undefined, () => undefined),
    );
  }

  async #borrow(): Promise<pg.PoolClient> {
    const caller = callerOfPageRead.getStore();
    const giveBack = await this.#takeTurn(caller);
    const client = await this.#shared.connect().catch((error: unknown) => {
      giveBack();
      throw error;
    });
    // the pool sets a fresh release on every checkout → this one is wrapped once
    const release = client.release;
    client.release = (error) => {
      release(error);
      giveBack();
    };
    if (caller?.aborted === true) {
      client.release();
      throw caller.reason;
    }
    return client;
  }

  async #takeTurn(caller: AbortSignal | undefined): Promise<() => void> {
    const limit = AbortSignal.timeout(this.#waitMs);
    try {
      return await this.#line.take(caller === undefined ? limit : AbortSignal.any([caller, limit]));
    } catch (error) {
      if (error instanceof CallerGoneError) throw error;
      throw new Error(`page read waited ${this.#waitMs} ms for a database connection`, { cause: error });
    }
  }
}
