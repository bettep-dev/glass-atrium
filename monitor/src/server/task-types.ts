// Single SoT for the 9-type task_type canonical allowlist (mirrors rules/core-outcome-record.md) — shared by agents.ts/outcomes.ts/improvement.ts.
// Per-route copies cause enum drift; if the 4 non-code types (review/diagnosis/doc/cleanup) are missing, each route's defensive allowlist guard silently drops those rows.

export const TASK_TYPES = [
  "bug-fix",
  "feature",
  "refactor",
  "research",
  "plan",
  "review",
  "diagnosis",
  "doc",
  "cleanup",
] as const;

export type TaskType = (typeof TASK_TYPES)[number];
