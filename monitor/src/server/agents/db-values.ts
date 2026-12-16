// PostgreSQL value converters shared by the agents screen queries: COUNT/SUM
// arrive as bigint, numeric as Prisma.Decimal, DATE as a midnight-UTC Date.

import type { Prisma } from "../../generated/prisma/client.js";

export function bigintToNumber(value: bigint): number {
  // PG SUM/COUNT returns bigint; values realistic for this app fit in safe-int range.
  // Guard against future scale: surface a clear error rather than silent truncation.
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`bigint ${value} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return Number(value);
}

export function decimalToNumber(value: Prisma.Decimal | null): number {
  if (value === null) {
    return 0;
  }
  // Ratios fit in numeric(8,6); duration aggregates fit in numeric(12,3).
  // toString() → Number() yields a JSON-safe finite double.
  return Number(value.toString());
}

export function formatDateOnly(date: Date): string {
  // PG DATE arrives as midnight UTC; toISOString preserves Y-M-D.
  return date.toISOString().slice(0, 10);
}
