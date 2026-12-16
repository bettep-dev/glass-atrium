// DEV-agent DELETE request shapes: validation of the :name param and body, the
// `agent_lifecycle delete` argv for the preview (--dry-run) and commit (--confirm)
// steps, and the dry-run report parser. No child process is spawned here.

import type { AgentMutationErrorBody, DeleteAgentPreviewResult } from "../types/agents.js";

// timeouts

// Generous ceiling for the long commit path — manifest regenerate + symlink
// swap dominate and can run several seconds on a cold farm. Well above the
// preview round-trip (gate+preflight only) so a slow commit is not killed
// mid-symlink-swap, which would itself need recovery.
export const COMMIT_TIMEOUT_MS = 120_000;
export const PREVIEW_TIMEOUT_MS = 20_000;

// Agent-name charset — defense-in-depth alongside the CLI re-validation.
// Lowercase-slug shape; the DELETE :name param + --confirm token are gated on it.
// Leading char MUST be alphanumeric: a leading hyphen (e.g. "--dry-run") would be
// parsed by argparse as a CLI flag once passed positionally to agent_lifecycle.
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

// Reconcile of the three inject-scope-rules.sh arrays is now executable: the
// named skill drives the tested CLI sync-inject verb (transactional .bak +
// atomic write + rollback), replacing the former manual hand-edit instruction.
export const RECONCILE_SKILL = "glass-atrium-ops-reconcile-inject";
export const RECONCILE_HINT = "run: python -m agent_lifecycle orphan-scan --mode reconcile";

// T2 — DELETE /api/agents/:name — gated DEV-agent DELETE via the CLI `delete`.

// The delete dry-run report (delete.py render_dry_run) carries `-> ALLOWED` or
// `-> REFUSED` on its first line, the reason on the `reason:` line, and the
// numbered target lines after `targets (nothing mutated):`. Parsed read-only;
// nothing in the report is a write.
export function parseDeleteDryRun(stdout: string): DeleteAgentPreviewResult | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const lines = trimmed.split("\n");
  const header = lines[0] ?? "";
  // First line: `delete dry-run: <name> -> ALLOWED|REFUSED`.
  const headerMatch = /delete dry-run:\s*(\S+)\s*->\s*(ALLOWED|REFUSED)/.exec(header);
  if (headerMatch === null) {
    return null;
  }
  const name = headerMatch[1] ?? "";
  const allowed = headerMatch[2] === "ALLOWED";
  // `  reason: ...` line — the single authorization explanation.
  const reasonLine = lines.find((l) => /^\s*reason:/.test(l));
  const reason =
    reasonLine === undefined ? "" : reasonLine.replace(/^\s*reason:\s*/, "").trim();
  // The numbered `N. ...` target lines between the `targets ...:` marker and the
  // trailing `(dry-run: ...)` notice.
  const targets = lines
    .filter((l) => /^\s*\d+\.\s/.test(l))
    .map((l) => l.trim());
  return { result: "preview", name, allowed, reason, targets };
}

// Build the delete preview argv (`delete <name> --dry-run`). `name` is the sole
// positional; --dry-run forces the pure-read path (exit 0 even when REFUSED).
export function buildDeletePreviewArgv(name: string): string[] {
  return ["-m", "agent_lifecycle", "delete", name, "--dry-run"];
}

// Build the delete commit argv (`delete <name> --confirm <confirm>`). Both are
// discrete execFile elements; the CLI re-checks `confirm === name` (hard gate),
// so a mismatch returns exit 4 (refused), never a silent delete.
export function buildDeleteCommitArgv(name: string, confirm: string): string[] {
  return ["-m", "agent_lifecycle", "delete", name, "--confirm", confirm];
}

export type DeleteBodyValidation =
  | { kind: "preview"; name: string }
  | { kind: "commit"; name: string; confirm: string }
  | { kind: "error"; body: AgentMutationErrorBody };

// Validate the :name route param + body BEFORE any child-process spawn. `name`
// is charset-gated (the CLI re-validates as the chokepoint — defense-in-depth).
export function validateDeleteRequest(rawName: string, rawBody: unknown): DeleteBodyValidation {
  if (typeof rawName !== "string" || !NAME_RE.test(rawName)) {
    return { kind: "error", body: invalidMutationBody("name", "must match ^[a-z0-9][a-z0-9-]*$") };
  }
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { kind: "error", body: invalidMutationBody("body", "must be a JSON object") };
  }
  const body = rawBody as Record<string, unknown>;
  const mode = body.mode;
  if (mode === "preview") {
    return { kind: "preview", name: rawName };
  }
  if (mode === "commit") {
    const confirm = body.confirm;
    if (typeof confirm !== "string" || !NAME_RE.test(confirm)) {
      return {
        kind: "error",
        body: invalidMutationBody("confirm", "must match ^[a-z0-9][a-z0-9-]*$ (the typed agent name)"),
      };
    }
    return { kind: "commit", name: rawName, confirm };
  }
  return { kind: "error", body: invalidMutationBody("mode", "must be 'preview' or 'commit'") };
}

function invalidMutationBody(field: string, reason: string): AgentMutationErrorBody {
  return { error: "invalid_body", field, reason };
}
