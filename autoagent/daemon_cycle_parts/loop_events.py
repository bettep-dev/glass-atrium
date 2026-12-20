"""The cycle's loop events on their way to PostgreSQL: the eval_result label of one patch
result, the per-(agent, eval_result) envelopes a cycle report aggregates to, and the emit that
hands each envelope to the helper call.

Split out of daemon_cycle.py, which imports the names it calls from here. Stdlib, models.py,
cycle_records.py, pg_access.py and loop_emit.py only; the helper call and the availability flag
are read by attribute at call time, so a test's patch of `loop_emit._invoke_pg_helper` or
`pg_access.HAS_PG_LOOP_WRITE` reaches the emit. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py. daemon_cycle.py
imports this module after pg_access, for the reason pg_access.py gives.
"""

from __future__ import annotations

import sys
from collections import defaultdict

from daemon_cycle_parts import loop_emit, pg_access
from daemon_cycle_parts.cycle_records import CycleReport
from daemon_cycle_parts.models import PatchResult

# Loop events have one sink, PostgreSQL: at each cycle end a PatchResult maps to a loop_event row
# that is UPSERTed through the helper call. Appending them to a file is forbidden.

# eval_result varchar(32) schema column-length limit.
EVAL_RESULT_MAX_LEN = 32


def _coerce_eval_result(patch: PatchResult) -> str:
    """PatchResult → eval_result varchar(32) mapping.

    Priority:
      1) reject classification → 'reject' (Haiku empty diff / missing target / scope breach)
      2) frontmatter-dryrun → 'frontmatter_dryrun' (user review queue)
      3) body-auto + pre-verify pass → 'verified'
      4) body-auto + pre-verify fail → 'unverified'
      5) body-auto + pre-verify skip (skip_haiku/preflight) → 'skipped'
      6) unknown classification → 'unknown' (defensive)

    eval_result is varchar(32) — must not exceed 32 chars.
    """
    # Read as a plain string: a row built outside the closed set still gets a label (rule 6).
    classification: str = patch.classification
    if classification == "reject":
        return "reject"
    if classification == "frontmatter-dryrun":
        return "frontmatter_dryrun"
    if classification == "body-auto":
        # pre_verify_passed=None → pre-verify did not run (skip path).
        if patch.pre_verify_passed is True:
            return "verified"
        if patch.pre_verify_passed is False:
            # Distinguish skipped:* from error:* — skipped is a normal skip.
            if patch.pre_verify_status.startswith("skipped:"):
                return "skipped"
            return "unverified"
        return "skipped"
    return "unknown"


def _aggregate_loop_events(report: CycleReport) -> list[dict[str, object]]:
    """CycleReport → list of loop_event envelopes.

    When multiple patches share the same (event_ts, agent, eval_result) key,
    pre-aggregate and emit a single envelope to avoid UNIQUE-INDEX collision
    (UPSERT overwrite) data loss.

    Aggregation rules:
      - changes_added: sum of patches[].estimated_added_lines for the same key.
        That count is taken from the FULL diff (proposed_diff is stored whole or,
        past STORED_DIFF_CHAR_LIMIT, refused and stored empty -- so re-deriving
        from it reports 0 for every refused row).
      - changes_removed: sum of patches[].estimated_removed_lines for the same key,
        taken from the same FULL diff as changes_added.
      - rice: None — the daemon does not compute RICE.

    Empty patches[] (patterns_processed=0) → empty list.
    """
    if not report.patches:
        return []

    # Per-(agent, eval_result) accumulators within one cycle.
    added_by_key: dict[tuple[str, str], int] = defaultdict(int)
    removed_by_key: dict[tuple[str, str], int] = defaultdict(int)
    for patch in report.patches:
        agent = (patch.pattern_agent or "").strip()
        if not agent:
            continue  # pre-empt a helper NOT NULL violation
        eval_result = _coerce_eval_result(patch)[:EVAL_RESULT_MAX_LEN]
        # Use the accurate counts carried from the full diff; re-deriving from
        # proposed_diff would report 0 for a row refused at STORED_DIFF_CHAR_LIMIT.
        key = (agent, eval_result)
        added_by_key[key] += max(0, int(patch.estimated_added_lines))
        removed_by_key[key] += max(0, int(patch.estimated_removed_lines))

    envelopes: list[dict[str, object]] = []
    # Census class — the pre-aggregation above IS the census key, so it stays.
    for (agent, eval_result), changes_added in added_by_key.items():
        changes_removed = removed_by_key[(agent, eval_result)]
        envelopes.append(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    "event_ts": report.generated_at,
                    "agent": agent,
                    "eval_result": eval_result,
                    "changes_added": int(changes_added),
                    "changes_removed": int(changes_removed),
                    "rice": None,  # daemon does not compute RICE
                    "subject": None,
                },
            }
        )
    return envelopes


def emit_loop_events(report: CycleReport) -> int:
    """CycleReport → core.autoagent_loop_events UPSERT (PG direct, no JSONL).

    Idempotent: every envelope here is census-class, so the helper's census arm —
    ON CONFLICT (event_ts, agent, eval_result) WHERE subject IS NULL DO UPDATE —
    turns a same-cycle re-run into an UPDATE, not a duplicate INSERT (0 row growth).

    The module-import path (HAS_PG_LOOP_WRITE=True) calls the already-loaded
    function regardless of helper-file existence; only the subprocess fallback
    needs the loop_emit.PG_DUAL_WRITE_HELPER.exists() check.

    Returns: count of successfully-called envelopes (verification/metrics).
    """
    envelopes = _aggregate_loop_events(report)
    if not envelopes:
        return 0
    if not pg_access.HAS_PG_LOOP_WRITE and not loop_emit.PG_DUAL_WRITE_HELPER.exists():
        sys.stderr.write(
            f"[daemon-cycle] WARN: PG helper missing AND module unavailable — "
            f"skip loop emit: {loop_emit.PG_DUAL_WRITE_HELPER}\n"
        )
        return 0
    succeeded = 0
    for envelope in envelopes:
        if loop_emit._invoke_pg_helper(envelope):
            succeeded += 1
    sys.stderr.write(
        f"[daemon-cycle] loop_events emitted={succeeded}/{len(envelopes)} "
        f"event_ts={report.generated_at} "
        f"path={'module' if pg_access.HAS_PG_LOOP_WRITE else 'subprocess'}\n"
    )
    return succeeded
