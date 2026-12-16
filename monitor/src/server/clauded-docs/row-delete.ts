// The delete of one monitor.documents row.

import type { PrismaClient } from "../../generated/prisma/client.js";
import { CLAUDED_DOC_SELECT_COLUMNS, type ClaudedDocDbRow } from "./row.js";

/** Deletes the row with this id and returns it as it was, or undefined when no row had that id. */
export async function deleteDocRow(prisma: PrismaClient, id: number): Promise<ClaudedDocDbRow | undefined> {
  const rows = await prisma.$queryRaw<ClaudedDocDbRow[]>`
    DELETE FROM monitor.documents
    WHERE id = ${BigInt(id)}
    RETURNING ${CLAUDED_DOC_SELECT_COLUMNS}
  `;
  return rows[0];
}
