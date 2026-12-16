// Value converters of the activation telemetry rows. They are not the shared ones
// in ../db-values.ts: this bigintToNumber has no safe-integer guard and this
// decimalToNumber keeps NULL as null.

import type { Prisma } from "../../generated/prisma/client.js";

/** BigInt id → JSON-safe number · at 100+ rows/hour ingest, exceeding MAX_SAFE_INTEGER is unreachable in practice. */
export function bigintToNumber(value: bigint): number {
  return Number(value);
}

/** Prisma.Decimal → number | null. */
export function decimalToNumber(value: Prisma.Decimal | null): number | null {
  if (value === null) {
    return null;
  }
  return Number(value.toString());
}
