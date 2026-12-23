// An error on an idle pooled connection is logged and the monitor keeps serving queries.
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/db-pool-error.test.ts
//
// Coverage:
//   - the server ending an idle pooled connection reaches logPoolError via the pool's "error" event
//   - the process stays up and the next query runs on a fresh connection

import test, { after, mock } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";
import pg from "pg";

import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { logger } from "../src/server/logger.js";

after(async () => {
  mock.restoreAll();
  await disconnectPrisma();
});

async function backendPid(): Promise<number> {
  const rows = await getPrisma().$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  return rows[0]!.pid;
}

test("an idle pooled connection ended by the server is logged and replaced", async () => {
  const logged = mock.method(logger, "error", () => {});

  // The warm pool keeps this one connection open and idle after the query returns.
  const pid = await backendPid();

  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ ended: boolean }>("SELECT pg_terminate_backend($1) AS ended", [pid]);
    assert.equal(rows[0]?.ended, true);
  } finally {
    await admin.end();
  }

  const deadline = Date.now() + 5_000;
  while (logged.mock.callCount() === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(logged.mock.callCount(), 1, "the pool error was not logged");
  const [fields, message] = logged.mock.calls[0]!.arguments as unknown as [{ err: Error }, string];
  assert.ok(fields.err instanceof Error);
  assert.match(message, /idle connection error/);

  assert.notEqual(await backendPid(), pid, "the next query should run on a new connection");
});
