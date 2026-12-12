// Every pooled connection carries the server-side statement and idle-transaction bounds.
//
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/db-pool-timeouts.test.ts
//
// Coverage:
//   - pg_settings reports statement_timeout / idle_in_transaction_session_timeout as the db.ts
//     constants, in milliseconds (the raw setting, so no unit conversion is needed)
//   - timezone stays UTC (the startup options are one string, so a join mistake would drop it)

import test, { after } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";

import { disconnectPrisma, getPrisma, IDLE_IN_TRANSACTION_TIMEOUT_MS, STATEMENT_TIMEOUT_MS } from "../src/server/db.js";

after(async () => {
  await disconnectPrisma();
});

// SHOW prints a time setting in the largest unit that divides it (30000 → "30s", 60000 → "1min"),
// so read the raw value and its unit from pg_settings instead and compare numbers.
async function timeoutSetting(name: "statement_timeout" | "idle_in_transaction_session_timeout"): Promise<{ ms: number; unit: string | null }> {
  const rows = await getPrisma().$queryRaw<Array<{ setting: string; unit: string | null }>>`
    SELECT setting, unit FROM pg_settings WHERE name = ${name}`;
  assert.equal(rows.length, 1, `pg_settings has no row for ${name}`);
  return { ms: Number(rows[0]!.setting), unit: rows[0]!.unit };
}

test("pooled connections carry the statement and idle-transaction bounds", async () => {
  assert.deepEqual(await timeoutSetting("statement_timeout"), { ms: STATEMENT_TIMEOUT_MS, unit: "ms" });
  assert.deepEqual(await timeoutSetting("idle_in_transaction_session_timeout"), {
    ms: IDLE_IN_TRANSACTION_TIMEOUT_MS,
    unit: "ms",
  });
  const tz = await getPrisma().$queryRaw<Array<{ TimeZone: string }>>`SHOW timezone`;
  assert.equal(tz[0]?.TimeZone, "UTC");
});
