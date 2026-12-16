// The read behind the improvement page's restore: the one proposal row a restore acts on.
// No request parsing and no HTTP status here — routes/improvement.ts owns both.

import type { PrismaClient } from "../../generated/prisma/client.js";

export interface ProposalRestoreRow {
  status: string;
  cycle_id: string;
  pattern_label: string;
}

// Returns the proposal's status, agents-bak cycle-id and pattern label, or undefined when no row has the id.
export async function loadRestoreTarget(prisma: PrismaClient, id: number): Promise<ProposalRestoreRow | undefined> {
  // Derive the agents-bak cycle-id (<cycle_date>_p<id>) directly in SQL, matching
  // daemon-apply.sh's `${patch_cycle}_p${patch_id}` sink naming. to_char pins the
  // date text to the psql rendering the daemon used (no JS-side TZ drift).
  const rows = await prisma.$queryRaw<ProposalRestoreRow[]>`
    SELECT status::text AS status,
           to_char(cycle_date, 'YYYY-MM-DD') || '_p' || id::text AS cycle_id,
           pattern_label
    FROM core.autoagent_proposals
    WHERE id = ${BigInt(id)}
  `;
  return rows[0];
}
