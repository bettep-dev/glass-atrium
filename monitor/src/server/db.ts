// Prisma 7 client singleton via @prisma/adapter-pg driver-adapter pattern.
// connectionString = Unix-socket URL (host=/tmp), set in .env; generated client at src/generated/prisma/.

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { logger } from "./logger.js";
import { assertTestDatabaseSelected } from "./test-db-guard.js";

let prismaSingleton: PrismaClient | null = null;

/** Longest a single statement may run before the server cancels it (ms). */
export const STATEMENT_TIMEOUT_MS = 30_000;
/** Longest a connection may sit idle inside an open transaction before the server ends it (ms). */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;
/** Pool size, stated rather than left to the pg default so a reader sees the ceiling. */
export const POOL_MAX_CONNECTIONS = 10;

// Block the adapter-pg ^7.8.0 timestamptz 9h drift → force UTC on every connection via a pg Pool startup param
// (wire-protocol startup message → consistent across pool reuse). Rejected alternatives: pool.on('connect') SET TIME ZONE (node-postgres #3265 race) · $executeRaw SET TIME ZONE (not applied to reused connections)
const POOL_STARTUP_OPTIONS = [
  "-c timezone=UTC",
  // Server-side bounds, set the same way so every pooled connection carries them.
  // A runaway query is cancelled after 30s instead of holding a pooled connection (and
  // with it the owner queue) indefinitely; a transaction left open and idle is ended after 60s.
  // Both sit well above the slowest route query and the interactive-transaction timeouts.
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
  // connect timeout 5s — unset(0) = pg default = unbounded connect. The boot-time assert/prewarm attaching to a still-booting cluster
  // hung indefinitely (the step-12 cause) → bounded, it throws within 5s → fatal exit → respawn
  connectionTimeoutMillis: 5000,
  // the pg default, written down: the most connections this process opens
  max: POOL_MAX_CONNECTIONS,
} as const;

/**
 * Logs an error raised by an idle pooled connection, for example when the server ends it.
 * pg-pool already drops that connection and opens a new one on next use; without this the
 * error was only visible with DEBUG set.
 */
export function logPoolError(err: Error): void {
  logger.error({ err }, "monitor DB pool: idle connection error; it is dropped and replaced on next use");
}

/** Returns the lazily-initialized Prisma client (one per process). */
export function getPrisma(): PrismaClient {
  if (prismaSingleton !== null) {
    return prismaSingleton;
  }
  assertTestDatabaseSelected();
  const connectionString = process.env.DATABASE_URL;
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw new Error(
      "DATABASE_URL is not set; expected Unix-socket URL (postgresql://user@localhost/db?host=/tmp).",
    );
  }
  // a single PoolConfig object → adapter-pg passes it as is to new pg.Pool(): options (UTC drift fix) and warm-pool fields coexist
  // onPoolError is attached as a listener for the pool's "error" event.
  const adapter = new PrismaPg(
    {
      connectionString,
      options: POOL_STARTUP_OPTIONS,
      ...POOL_WARM_CONFIG,
    },
    { onPoolError: logPoolError },
  );
  prismaSingleton = new PrismaClient({ adapter });
  return prismaSingleton;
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

/** Closes the singleton's pg pool. Idempotent. */
export async function disconnectPrisma(): Promise<void> {
  if (prismaSingleton === null) {
    return;
  }
  const client = prismaSingleton;
  prismaSingleton = null;
  await client.$disconnect();
}
