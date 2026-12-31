// The process's one database pool and the two Prisma 7 clients on it (@prisma/adapter-pg): page reads get a bounded share, all other work the whole pool.
// connectionString = Unix-socket URL (host=/tmp), set in .env; generated client at src/generated/prisma/.

import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

import { type Prisma, PrismaClient } from "../generated/prisma/client.js";
import { logger } from "./logger.js";
import { PageReadPool, isPageRead } from "./page-reads.js";
import { assertTestDatabaseSelected } from "./test-db-guard.js";

interface Database {
  pool: pg.Pool;
  /**
   * Two clients, not one over a pool that asks who is calling: a Prisma client sends the lookups of one tick together, in the
   * context of the first → a queue lookup could wait in the page reads' line, or be dropped with a page's caller.
   * Two page reads can still share such a send → when the first one's caller leaves, the other is refused with it.
   */
  client: { pageRead: PrismaClient; other: PrismaClient };
}

let database: Database | null = null;

/** Longest a single statement may run before the server cancels it (ms). */
export const STATEMENT_TIMEOUT_MS = 30_000;
/** Longest a connection may sit idle inside an open transaction before the server ends it (ms). */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;
/** Pool size, stated rather than left to the pg default so a reader sees the ceiling. */
export const POOL_MAX_CONNECTIONS = 10;
/** The pool's share page reads may hold at once; the rest stays free for a queue poll, a post and an audit write. */
export const PAGE_READ_CONNECTIONS_MAX = POOL_MAX_CONNECTIONS - 3;

// Block the adapter-pg ^7.8.0 timestamptz 9h drift → force UTC on every connection via a pg Pool startup param
// (wire-protocol startup message → consistent across pool reuse). Rejected alternatives: pool.on('connect') SET TIME ZONE (node-postgres #3265 race) · $executeRaw SET TIME ZONE (not applied to reused connections)
const POOL_STARTUP_OPTIONS = [
  "-c timezone=UTC",
  // Server-side bounds, set the same way so every pooled connection carries them.
  // A runaway query is cancelled after 30s instead of holding a pooled connection (and
  // with it the owner queue) indefinitely; a transaction left open and idle is ended after 60s.
  // Both sit well above the slowest route query and the client's own limit on a transaction, 5s; runWithPoolLimits allows one the 30s.
  `-c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
  `-c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
].join(" ");

// warm-pool config — blocking idle drain removes cold starts (draining to 0 re-pays the Prisma 7 per-query-shape JS compile, ~0.2~0.42s)
const POOL_WARM_CONFIG = {
  // idleTimeoutMillis falsy(0) → no idle-close setTimeout is scheduled → kept indefinitely (a positive value only delays the drain, which still reaches 0)
  idleTimeoutMillis: 0,
  // pg-pool is reactive only (prevents close) and does no proactive fill → the boot pre-warm creates 1 connection, which is then kept
  min: 1,
  // socket-level liveness — harmless on a Unix socket, kept in case of a switch to TCP
  keepAlive: true,
  // connect timeout 5s — unset(0) = pg default = unbounded connect, and the boot-time assert/prewarm attaching to a still-booting
  // cluster would hang indefinitely → bounded, it throws within 5s → fatal exit → respawn
  connectionTimeoutMillis: 5000,
  // the pg default, written down: the most connections this process opens
  max: POOL_MAX_CONNECTIONS,
} as const;

/** Longest a statement may wait for a connection of the pool (ms). */
export const CONNECTION_TIMEOUT_MS = POOL_WARM_CONFIG.connectionTimeoutMillis;

/** What opens a transaction: a client, or a transaction, in which it is a savepoint. */
export interface TransactionOpener {
  $transaction<R>(work: (tx: Prisma.TransactionClient) => Promise<R>, limits?: { maxWait?: number; timeout?: number }): Promise<R>;
}

/**
 * Runs `work` in a transaction that may wait for a connection, and then run, as long as one statement of the pool may.
 * For work that must not be given up on a busy pool: the client's defaults, 2 s and 5 s, end it earlier.
 */
export function runWithPoolLimits<R>(db: TransactionOpener, work: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R> {
  // built per call → the client writes the outer transaction's id into the object it is handed
  return db.$transaction(work, { maxWait: CONNECTION_TIMEOUT_MS, timeout: STATEMENT_TIMEOUT_MS });
}

/**
 * Logs an error raised by an idle pooled connection, for example when the server ends it.
 * pg-pool already drops that connection and opens a new one on next use; without this the
 * error was only visible with DEBUG set.
 */
export function logPoolError(err: Error): void {
  logger.error({ err }, "monitor DB pool: idle connection error; it is dropped and replaced on next use");
}

/** Returns the caller's Prisma client, opening the database lazily: inside a page read the one bounded to its share, anywhere else the unbounded one. */
export function getPrisma(): PrismaClient {
  database ??= createDatabase();
  return isPageRead() ? database.client.pageRead : database.client.other;
}

function createDatabase(): Database {
  assertTestDatabaseSelected();
  const connectionString = process.env.DATABASE_URL;
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw new Error(
      "DATABASE_URL is not set; expected Unix-socket URL (postgresql://user@localhost/db?host=/tmp).",
    );
  }
  const pool = new pg.Pool({ connectionString, options: POOL_STARTUP_OPTIONS, ...POOL_WARM_CONFIG });
  // on the pool itself, not through an adapter → it stands whichever client connects first
  pool.on("error", logPoolError);
  const pageReadPool = new PageReadPool(pool, { connectionsMax: PAGE_READ_CONNECTIONS_MAX, waitMs: POOL_WARM_CONFIG.connectionTimeoutMillis });
  return {
    pool,
    client: {
      pageRead: new PrismaClient({ adapter: new PrismaPg(pageReadPool) }),
      other: new PrismaClient({ adapter: new PrismaPg(pool) }),
    },
  };
}

/**
 * Startup-time assertion — verifies the pg session is actually UTC.
 * Fatal if not UTC — blocks silent drift. main.ts calls it BEFORE server.listen() as a DB gate,
 * so an unavailable DB exits (1) before binding :16145 (connectionTimeoutMillis bounds the connect).
 */
export async function assertSessionTimezoneIsUtc(): Promise<void> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<Array<{ TimeZone: string }>>`SHOW timezone`;
  const actual = rows[0]?.TimeZone;
  if (actual !== "UTC") {
    throw new Error(
      `pg session_timezone verification failed: expected UTC, actual ${actual ?? "<null>"}. ` +
        `adapter-pg Pool startup options not applied — check db.ts POOL_STARTUP_OPTIONS.`,
    );
  }
}

/** Closes both clients and the pool under them. Idempotent. */
export async function disconnectPrisma(): Promise<void> {
  if (database === null) {
    return;
  }
  const { pool, client } = database;
  database = null;
  await Promise.all([client.pageRead.$disconnect(), client.other.$disconnect()]);
  // a pool the adapters did not create is not theirs to end
  await pool.end();
}
