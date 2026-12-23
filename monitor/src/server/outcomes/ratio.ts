// Shared rate helper of the outcomes endpoints (attribution-daily and the
// cross-analysis grader breakdown).

// Fraction of total, or null when the denominator is 0 (no attributed rows in
// window → a rate is undefined, not 0). 6-dp rounding avoids float noise.
export function ratioOrNull(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return Math.round((numerator / denominator) * 1_000_000) / 1_000_000;
}
