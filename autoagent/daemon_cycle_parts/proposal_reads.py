"""The proposal readers: the shared fetch with its PG plumbing, the per-agent readers that call it
with their own statement (an agent's proposal history, its pending modify diffs, the edits it
landed, the proposals it trialled), and the read of an agent's recent pre-verify failures. All
gate on `HAS_PG_LOOP_WRITE` and fail open: PG off or a read error is None, never a raise.

Split out of daemon_cycle.py, which imports the names it calls from here. The PG names are read
through `pg_access` by attribute at call time, so a test's patch of `daemon_cycle.pg_access.X`
reaches this part. Nothing here reads a daemon_cycle global. The per-agent readers call
`_fetch_proposal_rows` by this module's binding: a test that replaces the shared fetch for them
replaces it here, on `daemon_cycle_parts.proposal_reads`. Tests also replace the readers
themselves on daemon_cycle; their callers stay there and read that binding. The window readers
stay in daemon_cycle.py beside the environment values they read.
"""

from __future__ import annotations

import sys

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.prompt_memory import (
    LANDED_HISTORY_LIMIT,
    PRE_VERIFY_FAILURES_LIMIT,
    PRIOR_ATTEMPTS,
)
from daemon_cycle_parts.trial_records import PriorAttempt

def _fetch_proposal_rows(
    target_agent: str,
    select_sql: str,
    params: tuple[object, ...],
    log_label: str,
) -> list[tuple] | None:
    """Shared PG fetch + fail-OPEN plumbing for the per-agent proposal readers.

    Owns the ``HAS_PG_LOOP_WRITE``/``target_agent`` gate, the connect + execute +
    ``fetchall``, and the broad-except fail-OPEN stderr — returning the RAW
    ``cur.fetchall()`` rows for the caller to normalize. Each caller keeps its OWN
    ``select_sql`` + ``params``; the projection is NEVER widened here. PG off /
    read error → ``None`` (a read failure must never snooze or terminalize a
    healthy pattern).
    """
    if not pg_access.HAS_PG_LOOP_WRITE or not target_agent:
        return None
    try:
        with pg_access._pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, params)
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not snooze/terminalize
        sys.stderr.write(
            f"[daemon-cycle] {log_label}: PG read failed for "
            f"agent={target_agent} — fail-open: "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def _fetch_proposal_history(
    target_agent: str,
) -> list[tuple[str, str, str]] | None:
    """Recent proposal adjudication history for one agent, newest-first.

    Bounded LIMIT 50 mirrors consecutive_timeout_count (only recent history
    matters for a back-off decision). PG unavailable / read error → None
    (fail-OPEN: a read failure must never snooze a healthy pattern).

    This LIMIT also bounds every count stamped into a reason template ({n} in
    the reject-streak and apply-cap reasons), which is what lets
    test_reason_tail_budget.py check those budgets at a three-digit width.
    Raising it past 999 means widening _WIDEST_SUBSTITUTION there in the same
    change, or an over-long reason gets sliced silently with the test green.
    """
    select_sql = (
        "SELECT status::text, pattern_label, rationale "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT 50"
    )
    rows = _fetch_proposal_rows(
        target_agent, select_sql, (target_agent,), "reject-streak"
    )
    if rows is None:
        return None
    return [
        (status or "", label or "", rationale or "")
        for status, label, rationale in rows
    ]


def _fetch_pending_modify_diffs(
    target_agent: str,
) -> list[tuple[str, str, str]] | None:
    """Recent PENDING proposal diffs for one agent, newest-first.

    Feeds the non-auto-fixable gate (``drop_non_auto_fixable_patterns``): the gate
    matches each intake pattern against these rows via ``_covers_pattern_label`` and
    probes the diff with ``_diff_modifies_out_of_region``. SEPARATE projection from
    the shared ``_fetch_proposal_history`` (do NOT widen that one — its docstring
    forbids it): this SELECTs ``proposed_diff`` + ``target_file`` and filters on
    ``status='pending'``.

    Mirrors ``_fetch_proposal_history``'s connection + fail-OPEN discipline:
    ``HAS_PG_LOOP_WRITE`` gate and PG off / read error → ``None`` (a read failure
    must never terminalize a healthy pattern).

    Returns:
        ``[(pattern_label, proposed_diff, target_file), ...]`` newest-first (≤ 50),
        ``[]`` when PG holds no pending rows, ``None`` on PG-off / read error.
    """
    select_sql = (
        "SELECT pattern_label, proposed_diff, target_file "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s AND status = 'pending' "
        "AND proposed_diff IS NOT NULL "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT 50"
    )
    rows = _fetch_proposal_rows(
        target_agent, select_sql, (target_agent,), "non-auto-fixable"
    )
    if rows is None:
        return None
    return [
        (label or "", diff or "", target_file or "")
        for label, diff, target_file in rows
    ]


def _fetch_landed_proposals(
    target_agent: str,
    limit: int = LANDED_HISTORY_LIMIT,
) -> list[tuple[int, str, str]] | None:
    """Recently APPLIED proposals with no live pre-registration, newest-first.

    The feedback half of the optimizer-side memory: the generator is told what it
    already landed so it builds on those rules instead of re-proposing them.
    SEPARATE projection from the sibling readers (do NOT widen theirs) — this one
    SELECTs the patch text and filters on the terminal ``applied`` status. A trialled
    proposal renders in the prior-attempts block instead; it is dropped in SQL,
    before the limit, so trialled rows never crowd out legacy ones.

    Mirrors the sibling fail-OPEN discipline: PG off / read error → ``None``
    (a memory miss must never block generation).

    Returns:
        ``[(proposal_id, pattern_label, proposed_diff), ...]`` newest-first
        (≤ ``limit``), ``[]`` when PG holds no such rows, ``None`` on PG-off / read error.
    """
    if not pg_access.HAS_PG_LOOP_WRITE:
        return None
    select_sql = (
        "SELECT id, pattern_label, proposed_diff "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s AND status::text = 'applied' "
        "AND proposed_diff IS NOT NULL "
        "AND NOT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger t "
        "WHERE t.event = %s AND (t.payload->>'proposal_id')::bigint = autoagent_proposals.id) "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT %s"
    )
    params = (target_agent, pg_access.TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION, limit)
    rows = _fetch_proposal_rows(target_agent, select_sql, params, "landed-history")
    if rows is None:
        return None
    return [(proposal_id, label or "", diff or "") for proposal_id, label, diff in rows]


def _fetch_prior_attempts(
    target_agent: str,
    limit: int = PRIOR_ATTEMPTS.LIMIT,
) -> list[PriorAttempt] | None:
    """The agent's trialled proposals, newest pre-registration first, with their ledger effect.

    Joined by the proposal id the live pre-registration payload carries. Fail-OPEN as
    the sibling readers: PG off / read error → ``None``.
    """
    if not pg_access.HAS_PG_LOOP_WRITE:
        return None
    event = pg_access.TRIAL_LEDGER.EVENT
    params = (event.LIVE_LOOK, event.LIVE_PREREGISTRATION, target_agent, limit)
    rows = _fetch_proposal_rows(target_agent, PRIOR_ATTEMPTS.SQL, params, "prior-attempts")
    if rows is None:
        return None
    return [
        PriorAttempt(
            proposal_id,
            label or "",
            status or "",
            diff or "",
            look if isinstance(look, dict) else None,
            decision if isinstance(decision, dict) else None,
        )
        for proposal_id, label, status, diff, look, decision in rows
    ]


def _fetch_pre_verify_failures(
    target_agent: str,
    limit: int = PRE_VERIFY_FAILURES_LIMIT,
) -> list[tuple[dict, str]] | None:
    """Recent pre_verify-FAILED proposal shapes for one agent, newest-first.

    Optimizer-side memory (SkillOpt R2): the generator prepends these known-bad
    diff shapes into its prompt so it learns to avoid them. SEPARATE from the
    shared ``_fetch_proposal_history`` projection (do NOT widen that one) — this
    SELECTs the pre-verify detail (``pre_verify_axes`` JSONB + ``rationale``)
    and filters on ``pre_verify_passed = false``, verifier verdicts only: an
    ``error:*`` outage or a ``skipped:*`` skip judged no diff shape, so it is
    excluded in SQL and never takes a ``limit`` slot.

    Mirrors ``_fetch_proposal_history``'s connection + fail-OPEN discipline:
    ``HAS_PG_LOOP_WRITE`` gate (``_pg_connect`` is unbound when psycopg is
    absent — same import as the proposal-history reader) and PG off / read
    error → ``None`` (never raise — a memory miss must never block generation).

    Returns:
        ``[(pre_verify_axes_dict, rationale), ...]`` newest-first (≤ ``limit``),
        ``[]`` when PG holds no failed rows, ``None`` on PG-off / read error.
    """
    if not pg_access.HAS_PG_LOOP_WRITE or not target_agent:
        return None

    select_sql = (
        "SELECT pre_verify_axes, rationale "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s AND pre_verify_passed = false "
        "AND pre_verify_status NOT LIKE %s "
        "AND pre_verify_status NOT LIKE %s "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT %s"
    )
    try:
        with pg_access._pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (target_agent, "error:%", "skipped:%", limit))
                return [
                    (axes if isinstance(axes, dict) else {}, rationale or "")
                    for axes, rationale in cur.fetchall()
                ]
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not block generation
        sys.stderr.write(
            f"[daemon-cycle] avoid-memory: pre-verify-failure read failed for "
            f"agent={target_agent} — fail-open: "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None
