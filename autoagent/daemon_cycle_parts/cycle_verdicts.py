"""The all-reject walk without its PostgreSQL legs: the terminal statuses the walk counts, the
CYCLE_VERDICT labels one cycle date carries, the walk's horizon and the migration that adds the
verdict table, the label of one date and of the in-memory cycle, the streak over a run of labels or
of proposal rows, and the horizon's stored cycle reports: their listing by date, the reading of one
report's rows and the backfill verdicts they give. Every PG read or write stays in daemon_cycle.py.

daemon_cycle.py imports the names it calls from here. Stdlib and sibling parts
only (failure_classes.py for the rationale classifier, cycle_records.py for the report shape), so it
imports on an install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a
test's patch of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in
daemon_cycle.py.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Iterable
from datetime import date
from itertools import groupby
from pathlib import Path
from types import SimpleNamespace

from daemon_cycle_parts.cycle_records import CycleReport
from daemon_cycle_parts.failure_classes import (
    _NON_ADJUDICATION_CLASSES,
    classify_failure_rationale,
)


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


def _is_non_adjudication_reject(status: str, rationale: str | None) -> bool:
    """A terminal row that was never genuinely adjudicated.

    The single discriminator both all-reject walks and consecutive_reject_count
    set a row aside on, delegated to classify_failure_rationale — never a
    parallel rationale.startswith(...) test, and never a status/agent carve-out
    per infra class.

    Status-gated deliberately: an 'unadjudicated' row is set aside by status
    alone — its writer already classified it non-adjudicating. Of the rest ONLY
    a 'rejected' row is classifiable. A
    'pending'/'snoozed'/'applied' row is pipeline output and is judged by status
    alone — classifying it would let a blank-rationale queued row vanish instead
    of breaking the streak, silently extending it over a night that shipped.
    'reverted' is terminal by status for the same reason, in the other direction.
    """
    if status == "unadjudicated":
        return True
    return (
        status == "rejected"
        and classify_failure_rationale(rationale or "") in _NON_ADJUDICATION_CLASSES
    )


def _get_date_verdict(rows: Iterable[tuple[str, str | None]]) -> str:
    """One cycle date's (status, rationale) rows → its CYCLE_VERDICT label.

    Any row that is not terminal-negative breaks (a queued or applied row is
    pipeline output); a date whose rejects ALL classify non-adjudicating is
    neutral, like a quiet night; a date carrying >=1 adjudicating reject extends.
    """
    verdict = CYCLE_VERDICT.NEUTRAL
    for status, rationale in rows:
        if status not in _TERMINAL_NEGATIVE_STATUSES:
            return CYCLE_VERDICT.BREAKS
        if not _is_non_adjudication_reject(status, rationale):
            verdict = CYCLE_VERDICT.EXTENDS
    return verdict


def _all_reject_streak_from_rows(rows: list[tuple[object, str, str | None]]) -> int:
    """Leading run of all-reject dates over (cycle_date, status, rationale) rows.

    Rows arrive newest-date-first, so equal dates are contiguous; each date is
    judged by _get_date_verdict — the same state a stored verdict row carries.
    """
    return _get_streak_from_verdicts(
        _get_date_verdict((status, rationale) for _date, status, rationale in date_rows)
        for _cycle_date, date_rows in groupby(rows, key=lambda row: row[0])
    )


def _get_report_backfill(
    reports_dir: Path, current_cycle_date: str, stored_dates: set[str]
) -> list[tuple[str, str]]:
    """(cycle_date, verdict) per horizon report date before the current one that has no row.

    A report counts only when every patch carries a status — older reports
    predate the field. An unreadable or malformed report is named on stderr and
    skipped, so no report can suppress the current date's insert.
    """
    backfill: list[tuple[str, str]] = []
    for day, path in _get_horizon_reports(reports_dir, current_cycle_date):
        if day in stored_dates:
            continue
        rows = _get_readable_report_rows(path)
        if rows is not None:
            backfill.append((day, _get_date_verdict(rows)))
    return backfill


def _get_readable_report_rows(path: Path) -> list[tuple[str, str | None]] | None:
    """_get_report_rows of one report; None, named on stderr, when it is unreadable or malformed."""
    try:
        return _get_report_rows(path)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] cycle verdicts: WARN — report {path} "
            f"unreadable or malformed, date left absent: {type(exc).__name__}: "
            f"{str(exc)[:200]}\n"
        )
        return None


def _get_report_rows(path: Path) -> list[tuple[str, str | None]] | None:
    """A report's (status, rationale) rows; None when a patch predates the status field.

    Raises ValueError on a shape no status-bearing report has, so the caller
    names the file instead of deriving a verdict from it.
    """
    patches = json.loads(path.read_text(encoding="utf-8"))["patches"]
    if not isinstance(patches, list):
        raise ValueError("patches is not a list")
    rows: list[tuple[str, str | None]] = []
    is_every_status_set = True
    for patch in patches:
        if not isinstance(patch, dict):
            raise ValueError("a patch is not an object")
        status, rationale = patch.get("status"), patch.get("rationale")
        if not all(value is None or isinstance(value, str) for value in (status, rationale)):
            raise ValueError("a patch status or rationale is not a string")
        if isinstance(status, str) and status:
            rows.append((status, rationale))
        else:
            is_every_status_set = False
    return rows if is_every_status_set else None


def _all_rejected_this_cycle(report: CycleReport) -> bool:
    """Shared discriminator: this cycle INGESTED input and rejected ALL of it.

    A rejected patch whose OWN rationale classifies non-adjudicating is set aside
    first (_is_non_adjudication_reject) — it is neither output nor a rejection: a
    marker row carries TIMEOUT_BACKOFF_RATIONALE_PREFIX, so the classifier looks
    past it and the back-off marker needs no status carve-out of its own.
    Keys on the rationale, never failure_class: the class is filled only on the
    failure branches while the rationale rides every row. True iff >=1 patch
    remains AND every remaining patch is terminal-negative. A quiet night
    (patches=[] or set-aside-only) is False — the single SoT for the
    "all-reject-this-cycle" precondition both alert_all_reject_streak and
    is_systemic_regression gate on (a 'snoozed'/'pending'/'applied' row is
    non-rejected pipeline output → False, whatever its rationale). 'reverted'
    counts as rejected-equivalent regardless of rationale: a backed-out apply is
    terminal-non-resurrectable, NOT live pipeline output, so it must never
    resurrect the healthy-output claim.
    """
    return _get_report_verdict(report) == CYCLE_VERDICT.EXTENDS


def _get_report_verdict(report: CycleReport) -> str:
    """The in-memory cycle's CYCLE_VERDICT — the state create_cycle_verdicts stores."""
    return _get_date_verdict((patch.status, patch.rationale) for patch in report.patches)
