// The two close mutations of the Outcome explorer. They are the monitor's only
// writes to core.outcomes and set closed_at alone. No request parsing and no HTTP
// status here — routes/outcomes.ts owns both.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { bigintToNumber } from "../db-values.js";
import type { OutcomeResultLiteral } from "../types/outcomes.js";
import { ALLOWED_RESULTS, CLOSABLE_RESULT } from "./literals.js";

// RETURNING row — closed_at is non-null since it was just stamped.
interface OutcomeClosedDbRow {
  id: bigint;
  closed_at: Date;
}

// classification read that tells apart the three causes of a 0-row UPDATE (missing / non-DWC / already closed).
interface OutcomeCloseProbeDbRow {
  id: bigint;
  result: string;
  closed_at: Date | null;
}

// What one close call came to. `closed` covers the first close (isRepeat false) and
// a repeat call on an already-closed row (isRepeat true, the stored timestamp).
export type CloseOutcomeResult =
  | { status: "closed"; id: number; closedAt: Date; isRepeat: boolean }
  | { status: "not_found" }
  | { status: "invalid_result"; result: OutcomeResultLiteral };

export async function closeOutcome(prisma: PrismaClient, idNumeric: number): Promise<CloseOutcomeResult> {
  const idBigint = BigInt(idNumeric);

  // Why RETURNING: an affected-count of 0 from a bare UPDATE cannot tell missing / non-DWC / already-closed
  // apart. 1 row confirms the first close; 0 rows go to the classification read below to find the cause.
  const closedRows = await prisma.$queryRaw<OutcomeClosedDbRow[]>`
    UPDATE core.outcomes
    SET closed_at = now()
    WHERE id = ${idBigint}
      AND result::text = ${CLOSABLE_RESULT}
      AND closed_at IS NULL
    RETURNING id, closed_at
  `;

  const stamped = closedRows[0];
  if (stamped !== undefined) {
    return { status: "closed", id: bigintToNumber(stamped.id), closedAt: stamped.closed_at, isRepeat: false };
  }

  const probeRows = await prisma.$queryRaw<OutcomeCloseProbeDbRow[]>`
    SELECT id, result::text AS result, closed_at
    FROM core.outcomes
    WHERE id = ${idBigint}
    LIMIT 1
  `;
  const probe = probeRows[0];
  if (probe === undefined) {
    return { status: "not_found" };
  }
  if (probe.result !== CLOSABLE_RESULT) {
    // enum text outside the registered surface is defensively an exception (the convention of detail.ts → loadDetail).
    if (!ALLOWED_RESULTS.has(probe.result as OutcomeResultLiteral)) {
      throw new Error(`outcome ${idNumeric} has unrecognized result value`);
    }
    return { status: "invalid_result", result: probe.result as OutcomeResultLiteral };
  }
  if (probe.closed_at === null) {
    // DWC + not closed yet the UPDATE missed it = only when a concurrent session just closed it and cleared it again.
    throw new Error(`outcome ${idNumeric} close did not converge`);
  }

  // repeat call — echoes the stored timestamp as is, no re-stamp (idempotent).
  return { status: "closed", id: bigintToNumber(probe.id), closedAt: probe.closed_at, isRepeat: true };
}

// Closes every open closable row of one cid in a single UPDATE and returns the ids it stamped.
export async function closeOutcomesByCid(prisma: PrismaClient, cid: string): Promise<number[]> {
  // RETURNING collects only the ids this call actually stamped — rows already closed drop out in WHERE, so
  // the list is exactly the set of rows closed this time.
  const closedRows = await prisma.$queryRaw<{ id: bigint }[]>`
    UPDATE core.outcomes
    SET closed_at = now()
    WHERE cid = ${cid}
      AND result::text = ${CLOSABLE_RESULT}
      AND closed_at IS NULL
    RETURNING id
  `;
  return closedRows.map((row) => bigintToNumber(row.id));
}
