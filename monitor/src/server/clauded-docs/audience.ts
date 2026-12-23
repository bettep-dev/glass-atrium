// Exposure bit (audience) of a managed document: the allowed values, the per-format default,
// the read-side normalization of stored values, and the SQL twin of that normalization.

import { Prisma } from "../../generated/prisma/client.js";
import type { AudienceLiteral, DocFormatToken } from "../types/clauded-docs.js";

// Allowed exposure-bit values. Invalid value → 400 (no silent fallback). Legacy
// DB values (ops/public/agent-only) are absorbed read-side by normalizeAudience.
export const ALLOWED_AUDIENCES: ReadonlySet<AudienceLiteral> = new Set<AudienceLiteral>([
  "exposed",
  "hidden",
]);

// SQL mirror of computeResponseAudience + formatFromPath — hidden/agent-only explicit, or a
// plain-format body with no exposing value. One copy: a divergent second one miscounts silently.
export const HIDDEN_AUDIENCE_SQL: Prisma.Sql = Prisma.sql`(
  audience IN ('hidden', 'agent-only')
  OR (
    (audience IS NULL OR audience NOT IN ('exposed', 'public', 'ops'))
    AND (html_path LIKE '%.md' OR html_path LIKE '%.yaml' OR html_path LIKE '%.yml'
         OR html_path LIKE '%.json' OR html_path LIKE '%.txt')
  )
)`;

/**
 * Body-kind-based default for the exposure bit.
 *   - html → 'exposed' (shown in monitor UI)
 *   - plain (md/yaml/json/txt) → 'hidden' (agent-only record)
 * An explicit caller-provided audience wins; this only supplies the default.
 */
export function exposureForFormat(format: DocFormatToken): AudienceLiteral {
  return format === "html" ? "exposed" : "hidden";
}

/**
 * Normalize a DB string | null to AudienceLiteral | null.
 * - null → null (HTML primary or legacy row)
 * - not in ALLOWED_AUDIENCES → null (defensive — absorbs future schema drift)
 * - valid value → AudienceLiteral
 */
export function normalizeAudience(raw: string | null): AudienceLiteral | null {
  if (raw === null) return null;
  if (!ALLOWED_AUDIENCES.has(raw as AudienceLiteral)) return null;
  return raw as AudienceLiteral;
}

/**
 * Read-side exposure (audience) bit normalize. The DB column mixes new
 * (exposed/hidden), legacy (ops/public/agent-only), and NULL; the response
 * collapses everything to a 2-value bit:
 *   - 'exposed' | 'hidden'   → pass through
 *   - 'agent-only'           → 'hidden' (UI hidden)
 *   - 'public' | 'ops'       → 'exposed' (UI shown)
 *   - NULL / unknown         → exposureForFormat(format) (html→exposed · plain→hidden)
 *
 * Always non-null — every branch converges on exposed/hidden.
 */
export function computeResponseAudience(
  rawAudience: string | null,
  format: DocFormatToken,
): AudienceLiteral {
  if (rawAudience === "exposed" || rawAudience === "hidden") return rawAudience;
  if (rawAudience === "agent-only") return "hidden";
  if (rawAudience === "public" || rawAudience === "ops") return "exposed";
  return exposureForFormat(format);
}
