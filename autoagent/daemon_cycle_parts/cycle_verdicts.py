"""The all-reject walk's vocabulary and its pure readings: the terminal statuses the walk counts,
the CYCLE_VERDICT labels one cycle date carries, the walk's horizon and the migration that adds
the verdict table, the streak over a run of labels, and the listing of the horizon's stored cycle
reports by date. The label of one date, which classifies a rationale, the reading of a report's
rows and every PG read or write stay in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on an
install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a test's patch
of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date
from pathlib import Path
from types import SimpleNamespace


# Terminal non-output statuses every all-reject discriminator reads. Named once
# so the in-memory and the persisted walk cannot drift apart on the set.
# 'unadjudicated' only reaches _is_non_adjudication_reject here, never counts.
_TERMINAL_NEGATIVE_STATUSES = frozenset({"rejected", "reverted", "unadjudicated"})

CYCLE_VERDICT = SimpleNamespace(
    # core."CycleVerdict" labels — one cycle date's state in the all-reject walk
    EXTENDS="extends",
    NEUTRAL="neutral",
    BREAKS="breaks",
)
_CYCLE_VERDICTS_MIGRATION = "20261008000000_add_trial_ledger_and_cycle_verdicts"
# Walk horizon in DISTINCT DATES; the backfill reads the same horizon of reports
_ALL_REJECT_HORIZON_DATES = 400


def _get_streak_from_verdicts(verdicts: Iterable[str]) -> int:
    """Leading run of extending dates over verdicts newest-first; neutral skips, breaks stops."""
    streak = 0
    for verdict in verdicts:
        if verdict == CYCLE_VERDICT.BREAKS:
            return streak
        if verdict == CYCLE_VERDICT.EXTENDS:
            streak += 1
    return streak


def _get_horizon_reports(reports_dir: Path, current_cycle_date: str) -> list[tuple[str, Path]]:
    """(date, path) of the horizon's report dates before the current one, newest first."""
    report_paths = {
        path.name.removeprefix("autoagent-").removesuffix(".json"): path
        for path in reports_dir.glob("autoagent-*.json")
    }
    horizon = sorted(
        (day for day in report_paths if _is_iso_date(day) and day < current_cycle_date),
        reverse=True,
    )[:_ALL_REJECT_HORIZON_DATES]
    return [(day, report_paths[day]) for day in horizon]


def _is_iso_date(text: str) -> bool:
    try:
        return date.fromisoformat(text).isoformat() == text
    except ValueError:
        return False
