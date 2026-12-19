"""The proposal readers that hold their own PG plumbing: the shared fetch the per-agent readers
call with their own statement, and the read of an agent's recent pre-verify failures. Both gate
on `HAS_PG_LOOP_WRITE` and fail open: PG off or a read error is one stderr line and None, never a
raise.

Split out of daemon_cycle.py, which imports the names it calls from here. The PG names are read
through `pg_access` by attribute at call time, so a test's patch of `daemon_cycle.pg_access.X`
reaches this part. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X`
reaches only the code that stays in daemon_cycle.py. Tests replace both functions on
daemon_cycle; their callers stay there and read that binding. The per-agent readers that call
`_fetch_proposal_rows` stay there for that reason, and the window readers stay beside the
environment values they read.
"""

from __future__ import annotations

import sys

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.prompt_memory import PRE_VERIFY_FAILURES_LIMIT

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
