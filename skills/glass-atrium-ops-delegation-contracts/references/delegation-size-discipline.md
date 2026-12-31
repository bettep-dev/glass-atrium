# Delegation-size discipline (per-delegation, distinct from runtime concurrency)

- **Pointer site**: `skills/glass-atrium-ops-orchestrator-role.md` → `### Spawn Budget` → `#### Delegation-size discipline`, which states the duties and when they fire.

## DEV-mode token

- **`[SIZE-EST]` self-attestation token**: the DEV-mode form.
  - Format `[SIZE-EST] units=N bundles=N tool_uses~=N — <1-line reason>`.
    - `units` = how many work-units this spawn carries: 1 by default, above 1 only for tiny units (`skills/glass-atrium-ops-orchestrator-role.md` → `## Spawn Granularity` → **One work-unit per DEV spawn**).
    - `bundles` = how many PRIMARY categories this delegation packs.
    - `tool_uses~=N` = the orchestrator's rough pre-spawn tool_use estimate.
  - Placement: `skills/glass-atrium-ops-orchestrator-role.md` → `### Context Handoff Size` → Attestation-token placement.
  - **Honesty framing** — why the file-head **Pointer site** rounds a borderline count up: an under-estimate is the dangerous error, masking an oversized delegation past the split triggers; an over-estimate is the safe error.
    - It covers `bundles`/`tool_uses` here and `reads~`/`fields` at an analysis-mode spawn (`## Analysis-mode token`).
  - Backing — both paths warn on a DEV spawn missing the token, and neither blocks it:
    - manual: `enforce-verification-gate.sh` reads it from `.tool_input.prompt`, guarded by `hook_is_subagent` so it fires on orchestrator-origin spawns only;
    - ultracode: `enforce-workflow-verify-stage.sh`, DEV-gated, raw-scanning the script.
    - Except a simple-task entry with no plan-ref, which both pass silently (`skills/glass-atrium-ops-orchestrator-role.md` → `#### Entry classification (DEV delegations)` → **Simple-task waiver**).
  - Honest backing: the token records the orchestrator's own estimate, and no gate blocks on its value — the same existence-only boundary as `[ENTRY-CLASS]`.
    - No gate reads `units=`: the manual gate checks the token's presence (`hooks/enforce-verification-gate.sh` → `has_size_est_token`), and the ultracode value check keys on `tool_uses~=` (`hooks/enforce-workflow-verify-stage.sh` → `SIZE_EST_TOOLUSES_RE`).
    - The one value check is advisory: the ultracode gate nudges, never blocks, when the declared `tool_uses~` falls below implementation slots × 4.5 or above ~40.
- **Per-file tool_use measurement**: one file edit+verify+commit unit costs ~4-5 tool_uses measured.
  - The `files × 4.5` anchor built on it is a floor, calibrated up, never down.
  - Its split line sits clear of the truncation band, with headroom for the reserved `[COMPLETION]`/emit tail.

## Analysis-mode token

- **`[SIZE-EST]` analysis mode**: the form for a schema-mode non-DEV analysis, research or audit spawn — the input-side right-sizing complement.
  - Which spawns: glass-atrium-intel-researcher / glass-atrium-intel-planner / glass-atrium-intel-reporter / glass-atrium-qa-code-reviewer, each one whose terminal StructuredOutput is the deliverable.
  - Why: such a spawn has no `files × 4.5` edit analog — it spends its budget on reads and reasoning, so a broad read + `effort:high` + a 3-4-field schema starves the emit step (the non-emit failure class).
    - Non-emission share and re-derivation recipe: `skills/glass-atrium-ops-orchestrator.md` → `#### Completion-channel non-emission`.
  - Format `[SIZE-EST] reads~=N fields=N effort=<medium|high> scope=<allowlist|bounded> — <1-line reason>`.
    - `reads~=N` = the pre-spawn read/tool-use estimate.
    - `fields` = the output schema's declared-field count.
    - `effort` = the chosen reasoning tier.
    - `scope` = an explicit file/dir read allowlist, never a repo sweep.
  - Read-scope anchor (the read analog of `files × 4.5`): a simple fact-find ~3-10 reads · a direct comparison ~10-15 reads per source.
  - **Reserve-then-check**: before work begins, size the read allowlist to `input_budget = context_window − reserved_output`.
  - **Output-field cap**: 2-3 fields.
  - **Effort matched to depth**: the unmeasured default for a spawn whose author sets a tier — `medium` for broad reads, `high` only for narrow-scope deep reasoning.
  - Gate: `enforce-workflow-verify-stage.sh` prints an advisory nudge (exit 0, fail-open) on a schema-mode non-DEV analysis spawn in a non-DEV workflow missing this token.
  - Honest backing: only the token's presence is checked, never its `reads~`/`fields` values.

## Notes on the pointer-site items

- **One-agent-budget sizing**: an over-packed delegation truncates — the sub-agent runs out of budget mid-work and emits no `[COMPLETION]`.
  - The cause is per-delegation size, not the number of workflow stages.
- **DEV-mode split shape**: order each kept implementation+tests unit tests-first.
  - Peel off report-consolidation.
  - No part carries a full-suite run: each part runs the tests of its change, and the full suite has its own spawn, right before a merge into main (`references/delegation-prompt.md` → `## Verification-scope line`).
  - Worked (≈ figures illustrative): 3-category request → A = implement + its new tests (≈25 tool_uses) → orchestrator cheap-verify → B = report (≈10).
  - Each is ≤2 bundles and under the HARD SECONDARY ceiling.
  - Never split B finer: `skills/glass-atrium-ops-orchestrator-role.md` → `#### Delegation-size discipline` → **COUNTER-CAVEAT (over-fragmentation)**.
    - Why: each extra spawn re-tokenizes the system prompt, tool schemas and handoff, inflating session cost.
- **HARD SECONDARY**: it closes the single-giant-implement-bundle hole that the bundle count alone leaves open.
- **Subagent-side runtime complement**: this orchestrator-side split is the primary guard, and it is honor-system; the subagent's own turn meter and tool-use advisory only make its threshold visible.

## Effort-scaling table

- **Pointer site**: `skills/glass-atrium-ops-orchestrator-role.md` → `#### Analysis fan-out and team cardinality` → **Effort-scaling by task shape**.

| Task shape | Team cardinality | Example |
|------------|------------------|---------|
| Simple fact lookup / single-file edit | **1 agent** (no fan-out) | "find where X is defined and fix the typo" |
| Comparison / multi-source cross-check / independent multi-section work | **2-4 agents** in parallel | "compare 3 libraries", "review these 4 independent modules" |
| Broad open-ended research sweep | fan out toward the engine's runtime concurrency self-cap | "survey the whole landscape of Y" |

- Deep-but-single-threaded work stays one agent: more agents add no depth to a single line of reasoning.
  - Its depth lever is the `effort` tier, which this table does not set: the table decides team cardinality only.

## Analysis-Track Right-Sizing (input-side)

- **Pointer site**: `skills/glass-atrium-ops-orchestrator.md` → `#### Analysis-Track Right-Sizing (input-side) [ORCHESTRATOR]`, which states the duty and when it fires.
- The skeleton calls `robustAgent`, the output-side layer: `skills/glass-atrium-ops-orchestrator.md` → `##### Copyable helper (robustAgent)`.
- Rule SoT, per bound:
  - read allowlist (`scope`), **Effort matched to depth** and field cap — `## Analysis-mode token` above → **`[SIZE-EST]` analysis mode**;
  - the analysis-mode split trigger — `skills/glass-atrium-ops-orchestrator-role.md` → `#### Delegation-size discipline` → **Split triggers**;
  - decompose-by-domain — `skills/glass-atrium-ops-orchestrator-role.md` → `#### Analysis fan-out and team cardinality`.
- Deltas this section adds, per track:
  - **Bounded read-scope** — each allowlist entry is a `{ path, extent }` pair the skeleton renders into the prompt; a bare-path entry is the defect.
    - Extent follows `references/delegation-prompt.md` → `## Read-Extent Discipline`.
  - **Output-field shape** — prefer a single free-text absorber field, `findings` in the skeleton (`skills/glass-atrium-ops-orchestrator.md` → `#### Resilient Workflow Authoring [ORCHESTRATOR]` → **Shape-tolerant schema authoring**).
  - **Budget-guard idiom** — a hard tool-use ceiling with a stop-and-emit-partial instruction in the delegation prompt.

Copyable skeleton — every bound rendered into one bounded fan-out:

```js
// [SIZE-EST] reads~=8 fields=2 effort=medium scope=allowlist — bounded per-track analysis spawn
// [OWNERSHIP] trackA: hooks/** worktree: <path|isolated> · trackB: monitor/src/** worktree: <path|isolated> — disjoint read sets, existence-only
// per-track read allowlists — explicit + disjoint, one per [OWNERSHIP] track, never a repo sweep.
// `<…>` extents are substitution points: each example names a section of its own path, so change the extent whenever you change the path.
const READ_TRACKS = [
  { allowlist: [
      { path: 'hooks/enforce-workflow-verify-stage.sh', extent: '<extent — e.g. the token-grammar block only>' },
      { path: 'hooks/test/', extent: '<extent — e.g. the bats cases naming that hook>' },
    ], goal: 'trackA: audit the gate hook + its bats coverage' },
  { allowlist: [
      { path: 'monitor/src/server/routes/', extent: '<extent — e.g. handler signatures; a body only where a signature flags>' },
    ], goal: 'trackB: audit the monitor route surface' },
];
// Render guard — a bare-string allowlist entry would render `undefined — undefined` silently.
const renderEntry = (a) => {
  if (!a || !a.path || !a.extent) throw new Error('READ_TRACKS entry must be { path, extent }: ' + JSON.stringify(a));
  return a.path + ' — ' + a.extent;
};
const budgetGuard =
  'Hard budget: about 15 tool uses. The terminal StructuredOutput is the deliverable, so keep enough budget to emit it. ' +
  'Read only the allowlist below, at the stated extent; no repo sweep. ' +
  'Emit only the declared fields, none of them capped; write bulk evidence to a file and return its path in findings. ' +
  'When you near the budget, stop and emit a partial cited answer: a partial beats a lost one.';
// bounded schema: one free-text absorber + the completion channel, both uncapped (Absolute schema-cap rules)
const AnalysisSchema = { findings: 'string', completion_block: 'string' };
const results = await parallel(READ_TRACKS.map((t) =>
  robustAgent('glass-atrium-intel-researcher', {
    agentType: 'glass-atrium-intel-researcher',
    goal: budgetGuard + '\nREAD ALLOWLIST (path — extent; read no more of each): '
      + t.allowlist.map(renderEntry).join(' · ') + '\nTASK: ' + t.goal,
    effort: 'medium', schema: AnalysisSchema,
  })));
const findings = results.filter(Boolean); // dropped nulls = surfaced-incomplete, re-delegable
```
