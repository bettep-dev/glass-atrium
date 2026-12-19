"""How long ago a proposal last landed: the landing day of the latest applied row on or before
the cycle date, and the whole days from it to the cycle date. Both fail open — a PG fault, no
applied row or an unreadable date gives 0 days, so a missing history never raises the
regression alert; the read failure goes to stderr.

Split out of daemon_cycle.py, which imports `_days_since_last_applied` from here. The PG names
are read through `pg_access` by attribute at call time, so a test's patch of
`daemon_cycle.pg_access.X` reaches this part. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py. Tests replace
`_days_since_last_applied` on daemon_cycle; its caller stays there and reads that binding.
"""

from __future__ import annotations

import sys
from datetime import date

from daemon_cycle_parts import pg_access


def _days_since_last_applied(current_cycle_date: str | None) -> int:
    """Whole days between the most recent APPLIED proposal and the current cycle.

    Corroborating crit for the systemic-regression check: a large gap since
    anything actually landed. A row lands on its apply day — the UTC date of
    reviewed_at, which the apply flip stamps — not its cycle_date, which a trialled
    row keeps from its pre-registration weeks earlier; a row with no stamp falls
    back to cycle_date. No applied row ever (fresh DB) → 0 (fail-open:
    absence of history must never fabricate a regression alert). PG unavailable
    / read error / no current date → 0 (same fail-open contract as
    _prior_all_reject_cycle_count).
    """
    if not pg_access.HAS_PG_LOOP_WRITE or not current_cycle_date:
        return 0

    last_applied = _get_last_applied_date(current_cycle_date)
    if last_applied is None:
        return 0
    try:
        current = date.fromisoformat(str(current_cycle_date))
        last = (
            last_applied
            if isinstance(last_applied, date)
            else date.fromisoformat(str(last_applied))
        )
    except (ValueError, TypeError):
        return 0
    return max((current - last).days, 0)


def _get_last_applied_date(current_cycle_date: str) -> date | str | None:
    """The latest applied row's landing day on or before `current_cycle_date`; None when no
    row lands there or the read fails (fail-open, the failure on stderr)."""
    landed_on = "coalesce((reviewed_at AT TIME ZONE 'UTC')::date, cycle_date)"
    select_sql = (
        f"SELECT max({landed_on}) "
        "FROM core.autoagent_proposals "
        f"WHERE status::text = 'applied' AND {landed_on} <= %s::date"
    )
    try:
        with pg_access._pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (current_cycle_date,))
                row = cur.fetchone()
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not alert
        sys.stderr.write(
            f"[daemon-cycle] days-since-applied: PG read failed — "
            f"fail-open (days=0): {type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None
    return row[0] if row else None
