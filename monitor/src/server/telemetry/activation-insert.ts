// The INSERT of one core.skill_activations row (POST /api/telemetry/activation).

import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type { ActivationSource } from "../types/telemetry.js";

// The validated values of one activation — what the route's body parser returns.
export interface ActivationInsertValues {
  source: ActivationSource;
  agent_name: string;
  trigger_phrase: string | null;
  selected: boolean;
  match_score: number | null;
  cid: string | null;
  metadata: Record<string, unknown> | null;
}

export interface InsertedRow {
  id: bigint;
  occurred_at: Date;
}

// Returns the inserted row's id and timestamp; undefined when RETURNING came back
// empty, which the route reports as a 5xx.
export async function insertActivation(
  prisma: PrismaClient,
  values: ActivationInsertValues,
): Promise<InsertedRow | undefined> {
  // metadata is JSONB — explicit cast via Prisma.sql (JSON.stringify + ::jsonb).
  const metadataLiteral =
    values.metadata === null
      ? Prisma.sql`NULL`
      : Prisma.sql`${JSON.stringify(values.metadata)}::jsonb`;
  const matchScoreLiteral =
    values.match_score === null ? Prisma.sql`NULL` : Prisma.sql`${values.match_score}::numeric(4,3)`;
  const rows = await prisma.$queryRaw<InsertedRow[]>`
    INSERT INTO core.skill_activations
      (source, agent_name, trigger_phrase, selected, match_score, cid, metadata)
    VALUES (
      ${values.source},
      ${values.agent_name},
      ${values.trigger_phrase},
      ${values.selected},
      ${matchScoreLiteral},
      ${values.cid},
      ${metadataLiteral}
    )
    RETURNING id, occurred_at
  `;
  return rows[0];
}
