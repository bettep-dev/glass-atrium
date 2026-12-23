// The reject write of the improvement page: the status flip of one proposal row.
// No request parsing and no HTTP status here — routes/improvement.ts owns both.

import type { PrismaClient } from "../../generated/prisma/client.js";

interface RejectedRow {
  id: bigint;
  reviewed_at: Date;
}

// Flips one pending/snoozed proposal to rejected and returns the reviewed_at it stamped,
// or undefined when the predicate matched no row.
export async function rejectProposal(prisma: PrismaClient, id: number): Promise<Date | undefined> {
  // UPDATE ... RETURNING — the returned row count IS the idempotency gate:
  //   - 1 row  → transitioned pending/snoozed → rejected (200).
  //   - 0 rows → predicate matched nothing = already terminal/approved (409).
  // reviewed_by 'monitor-user' — one owner on the Mac and every registered device (no per-device rights);
  // a remote call passes the device gate first and its audit row's actor names the device.
  const rows = await prisma.$queryRaw<RejectedRow[]>`
    UPDATE core.autoagent_proposals
    SET status = 'rejected'::core."ProposalStatus",
        reviewed_at = NOW(),
        reviewed_by = 'monitor-user'
    WHERE id = ${BigInt(id)}
      AND status IN ('pending'::core."ProposalStatus", 'snoozed'::core."ProposalStatus")
    RETURNING id, reviewed_at
  `;
  return rows[0]?.reviewed_at;
}
