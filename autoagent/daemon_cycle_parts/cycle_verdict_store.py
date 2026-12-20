"""The all-reject walk's PostgreSQL legs: whether the verdict table exists, the leading run of
all-reject cycles before the current one (from the stored verdicts, or from proposal statuses on a
schema without the table), and the insert of this cycle's verdict with the backfill of earlier
report dates.

daemon_cycle.py imports the names it calls from here. The connection and the
availability flag are read through `pg_access` by attribute at call time, so a test's patch of
`daemon_cycle.pg_access.X` reaches this part. The count calls the table check by this module's
binding: a test that replaces the check for the count replaces it here. Callers that stay in
daemon_cycle.py read daemon_cycle's bindings, so a test's patch there still reaches them. Nothing
here reads a daemon_cycle global. daemon_cycle.py imports this module after pg_access, for the
reason pg_access.py gives.
"""

from __future__ import annotations

import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Protocol

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.cycle_records import CycleReport
from daemon_cycle_parts.cycle_verdicts import (
    _ALL_REJECT_HORIZON_DATES,
    _CYCLE_VERDICTS_MIGRATION,
    _all_reject_streak_from_rows,
    _get_report_backfill,
    _get_report_verdict,
    _get_streak_from_verdicts,
)


class _Cursor(Protocol):
    """What these reads and writes ask of a cursor: psycopg's, or a test's stand-in."""

    @property
    def rowcount(self) -> int: ...

    def execute(self, query: str, params: Sequence[object] = ...) -> object: ...

    def fetchone(self) -> Sequence[Any] | None: ...

    def fetchall(self) -> list[Any]: ...


def _has_cycle_verdicts_table(cur: _Cursor) -> bool:
    cur.execute("SELECT to_regclass('core.autoagent_cycle_verdicts')")
    row = cur.fetchone()
    return bool(row and row[0])


def _prior_all_reject_cycle_count(current_cycle_date: str) -> int:
    """Leading run of persisted all-reject cycles STRICTLY BEFORE the current one.

    Walks the stored cycle-time verdicts (core.autoagent_cycle_verdicts), so a
    later status change on a past proposal cannot rewrite a past date. The
    current cycle is judged from the in-memory report — excluding it here keeps
    a same-day re-run from double-counting today. A schema without the verdict
    table falls back to the proposals walk with a DEGRADED line naming the
    migration. PG unavailable / read error → 0 (fail-open: a read failure must
    never fabricate an alert).
    """
    if not pg_access.HAS_PG_LOOP_WRITE or not current_cycle_date:
        return 0
    try:
        with pg_access._pg_connect() as conn, conn.cursor() as cur:
            if _has_cycle_verdicts_table(cur):
                return _get_stored_verdict_streak(cur, current_cycle_date)
            rows = _get_proposal_streak_rows(cur, current_cycle_date)
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not alert
        sys.stderr.write(
            f"[daemon-cycle] all-reject alert: PG read failed — "
            f"fail-open (count=0): {type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return 0

    return _all_reject_streak_from_rows(rows)


def _get_stored_verdict_streak(cur: _Cursor, current_cycle_date: str) -> int:
    """Leading all-reject run over the stored verdicts of the horizon dates before the current."""
    cur.execute(
        "SELECT verdict::text FROM core.autoagent_cycle_verdicts "
        "WHERE cycle_date < %s::date ORDER BY cycle_date DESC LIMIT %s",
        (current_cycle_date, _ALL_REJECT_HORIZON_DATES),
    )
    return _get_streak_from_verdicts(row[0] for row in cur.fetchall())


def _get_proposal_streak_rows(
    cur: _Cursor, current_cycle_date: str
) -> list[tuple[object, str, str | None]]:
    """(cycle_date, status, rationale) rows of the horizon dates before the current, newest first.

    The fallback walk for a schema without the verdict table — announced by a DEGRADED line.
    """
    sys.stderr.write(
        "[daemon-cycle] all-reject alert: DEGRADED — "
        "core.autoagent_cycle_verdicts absent (apply migration "
        f"{_CYCLE_VERDICTS_MIGRATION}); walking proposal statuses\n"
    )
    cur.execute(
        "SELECT cycle_date, status::text, rationale "
        "FROM core.autoagent_proposals "
        # bound on DISTINCT DATES — a row LIMIT would shrink the horizon, several rows per date
        "WHERE cycle_date IN ("
        "SELECT cycle_date FROM core.autoagent_proposals "
        "WHERE cycle_date < %s::date "
        "GROUP BY cycle_date ORDER BY cycle_date DESC LIMIT %s) "
        "ORDER BY cycle_date DESC",
        (current_cycle_date, _ALL_REJECT_HORIZON_DATES),
    )
    return cur.fetchall()


def _create_verdict_rows(cur: _Cursor, report: CycleReport, reports_dir: Path) -> int:
    cur.execute(
        "SELECT cycle_date::text FROM core.autoagent_cycle_verdicts WHERE cycle_date < %s::date",
        (report.cycle_date,),
    )
    stored_dates = {row[0] for row in cur.fetchall()}
    backfill = _get_report_backfill(reports_dir, report.cycle_date, stored_dates)
    inserted = 0
    for cycle_date, verdict in [(report.cycle_date, _get_report_verdict(report)), *backfill]:
        cur.execute(
            "INSERT INTO core.autoagent_cycle_verdicts (cycle_date, verdict) "
            'VALUES (%s::date, %s::core."CycleVerdict") ON CONFLICT (cycle_date) DO NOTHING',
            (cycle_date, verdict),
        )
        inserted += cur.rowcount == 1
    sys.stderr.write(
        f"[daemon-cycle] cycle verdicts: inserted={inserted} backfill_candidates={len(backfill)}\n"
    )
    return inserted
