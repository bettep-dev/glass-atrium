// Cross-file lock for monitor.remote_devices: node:test runs files in parallel, and a suite that counts or removes every device inside
// its own transaction would meet the rows another suite commits. Such a suite shares the lock in each of its transactions; a case that
// needs committed devices holds it alone. A transaction's end releases it.

import { Prisma } from "../../src/generated/prisma/client.js";
import { getPrisma } from "../../src/server/db.js";

const LOCK_KEY = Prisma.sql`hashtextextended('monitor.test.device_rows', 0)`;

/** The first statement of a transaction whose case takes the devices it created for the only ones. */
export async function shareDeviceRows(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${LOCK_KEY})`;
}

/** Runs `work`, which commits devices and deletes them again, while no sharing transaction is open; kept short → theirs time out after 5 s. */
export async function withDeviceRowsAlone(work: () => Promise<void>): Promise<void> {
  await getPrisma().$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
      await work();
    },
    { timeout: 20_000 },
  );
}
