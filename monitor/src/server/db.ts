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

// adapter-pg ^7.8.0 timestamptz 9h drift 차단 → pg Pool startup param 으로 모든 커넥션 UTC 강제
// (wire-protocol startup message → pool reuse 전체 일관). 대안 기각: pool.on('connect') SET TIME ZONE (node-postgres #3265 race) · $executeRaw SET TIME ZONE (재사용 커넥션 미적용)
const POOL_STARTUP_OPTIONS = [
  "-c timezone=UTC",
  // Server-side bounds, set the same way so every pooled connection carries them.
  // A runaway query is cancelled after 30s instead of holding a pooled connection (and
  // with it the owner queue) indefinitely; a transaction left open and idle is ended after 60s.
  // Both sit well above the slowest route query and the interactive-transaction timeouts.
  `-c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
  `-c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
].join(" ");

// warm-pool config — idle drain 차단으로 cold-start 제거 (drain → 0 시 Prisma 7 per-query-shape JS compile ~0.2~0.42s 재지불)
const POOL_WARM_CONFIG = {
  // idleTimeoutMillis falsy(0) → idle-close setTimeout 미예약 → 무기한 유지 (양수값은 drain 만 지연, 결국 0 도달)
  idleTimeoutMillis: 0,
  // pg-pool 은 reactive only (close 방지)이고 proactive fill 안 함 → boot pre-warm 이 1개 생성 후 유지
  min: 1,
  // socket-level liveness — Unix socket 에선 무해, TCP 전환 대비 유지
  keepAlive: true,
  // connect timeout 5s — unset(0) = pg default = 무기한 connect. still-booting cluster 에 붙는
  // boot-time assert/prewarm 이 무기한 hang 하던 step-12 원인 → bounded 로 5s 내 throw → fatal exit → respawn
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
  // 단일 PoolConfig object → adapter-pg 가 그대로 new pg.Pool() 전달: options(UTC drift fix) + warm-pool 필드 공존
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
