// Every pooled connection carries the server-side statement and idle-transaction bounds.
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/db-pool-timeouts.test.ts
//
// Coverage:
//   - SHOW statement_timeout / idle_in_transaction_session_timeout read the db.ts constants
//   - timezone stays UTC (the startup options are one string, so a join mistake would drop it)

import test, { after } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";

import { disconnectPrisma, getPrisma, IDLE_IN_TRANSACTION_TIMEOUT_MS, STATEMENT_TIMEOUT_MS } from "../src/server/db.js";

after(async () => {
  await disconnectPrisma();
});

async function show(name: "statement_timeout" | "idle_in_transaction_session_timeout" | "timezone"): Promise<string> {
  const rows = await getPrisma().$queryRawUnsafe<Array<Record<string, string>>>(`SHOW ${name}`);
  return Object.values(rows[0] ?? {})[0] ?? "";
}

test("pooled connections carry the statement and idle-transaction bounds", async () => {
  assert.equal(await show("statement_timeout"), `${STATEMENT_TIMEOUT_MS / 1000}s`);
  assert.equal(await show("idle_in_transaction_session_timeout"), `${IDLE_IN_TRANSACTION_TIMEOUT_MS / 60_000}min`);
  assert.equal(await show("timezone"), "UTC");
});
