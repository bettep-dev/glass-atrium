// SQL fragment helper shared by the improvement queries that gate on registry
// membership.

import { Prisma } from "../../generated/prisma/client.js";

// Turns a bare membership fragment into a full WHERE clause, or a no-op when
// the fragment is empty (fail-open on an empty registry — never emit a bare
// `WHERE`). Shared by the no-WHERE-base queries (handleImprovementStats,
// handleLearningLog, loadLoopEvents), whose ternary was previously
// duplicated verbatim at each call site.
export function toBareWhere(fragment: Prisma.Sql): Prisma.Sql {
  return fragment === Prisma.empty ? Prisma.empty : Prisma.sql`WHERE ${fragment}`;
}
