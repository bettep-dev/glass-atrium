"""The A/A's progress as one cycle reports it: the record of where the latest A/A stands (none,
open, closed without a pass, passed, failed, or unknown with the reason the ledger could not be
read), the read that fills it from the trial ledger, and the one stderr line a writing cycle
prints from it. The cycle report carries the same record (CycleReport.aa_state), so the line and
the report cannot disagree.

Nothing here decides anything: the state is read after the cycle's A/A stage with that stage's own
reads and rules. The window start is the recorded_at of the start row or of the restart row that
opened the window (aa_ledger.py → `_read_latest_aa_start`); the days it needs are
aa_criteria.py → `_get_aa_window_days`, on the extension and verdict rows and the roster spawns
the stage's result reads; a result counts as passed the way the power check counts it, an
invalidated one never. `read_aa_progress` raises on nothing: a fault is the `unknown` state, or an
open state whose days are unread, each with its reason.

daemon_cycle.py imports the names it calls from here. The ledger reads go
through `aa_ledger`, `aa_instrument` and `aa_state`, which read `pg_access` by attribute at call
time, so a test's patch of `daemon_cycle.pg_access.X` reaches this part; the clock is read on
`clock` the same way. Like aa_criteria.py it needs hooks/ on sys.path, so daemon_cycle.py imports
it below its sys.path pins, after pg_access. Nothing here reads a daemon_cycle global.
"""

from __future__ import annotations

import math
import sys
from collections.abc import Mapping
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import NamedTuple, TypedDict

from _outcome_signal import SpawnFacts

from daemon_cycle_parts import aa_ledger, clock, pg_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_criteria import _get_aa_window_days, _get_roster_names
from daemon_cycle_parts.aa_instrument import _read_aa_extension
from daemon_cycle_parts.aa_records import AaEvidenceUnreadable, AaStart, AaStateUnreadable
from daemon_cycle_parts.aa_state import _read_aa_state
from daemon_cycle_parts.haiku_text import flatten_log_field
from daemon_cycle_parts.roster_intake import _agent_roster
from daemon_cycle_parts.stage_log import _describe_fault

AA_PROGRESS = SimpleNamespace(
    STATE=SimpleNamespace(
        NONE="none",  # the ledger holds no aa-start row
        OPEN="open",
        CLOSED="closed",  # closed without a pass or a fail: a void, pending arms, an invalidation
        PASSED="passed",
        FAILED="failed",
        UNKNOWN="unknown",  # the ledger could not be read — never reported as none
    ),
    # where an open window's needed days come from
    DAYS_BASIS=SimpleNamespace(
        VERDICT="landed-verdict",  # the landed instrument verdict's window days
        EXTENSION="extension",  # the window was extended at its duration end
        SPAWN_COUNTS="spawn-counts",  # the busiest agents' spawns over the ended duration
        # the duration still runs: the extended length holds only while an agent stays short
        SPAWN_COUNTS_SO_FAR="spawn-counts-so-far",
        UNREAD="unread",  # a read the days need failed; `reason` names it
    ),
    # how a closed A/A reopens (daemon_cycle.py → run_aa_stage opens only an install's first)
    REOPEN="the next A/A opens only by --aa-start",
)


class AaWindowDays(TypedDict):
    """An open window's days; on the unread basis both counts are None. A dict, so
    `AaProgress._asdict()` stays JSON-ready."""

    needed: int | None  # the days the window runs under the frozen rule
    basis: str  # AA_PROGRESS.DAYS_BASIS
    left: int | None  # whole days from now to earliest_finish, rounded up, 0 once due


class AaProgress(NamedTuple):
    """Where the latest A/A stands after a cycle's A/A stage. Every value is JSON-ready: the
    cycle report stores `_asdict()` as its `aa_state`."""

    state: str  # AA_PROGRESS.STATE
    # unknown: why the ledger could not be read · closed: what closed it · open on the unread
    # days basis: the read that failed
    reason: str | None = None
    start_id: int | None = None
    # recorded_at of the start row, or of the restart row that opened the current window
    window_start: str | None = None
    # open only: the duration rule frozen in the start row (AA.DURATION's keys)
    duration_rule: dict | None = None
    days: AaWindowDays | None = None  # open only
    # open only, a forecast: window_start + the needed days, the earliest the result can land under
    # the frozen rule if nothing restarts the window; a straddle at the duration end can still
    # extend it, and on the so-far basis the extended length shortens once no agent is short
    earliest_finish: str | None = None
    restart_reason: str | None = None  # AA.RESTART_REASON of the restart that opened the window
    restarted_on: str | None = None  # that restart's cycle date
    is_restarted_this_cycle: bool = False


def read_aa_progress(cycle_date: str, agents_dir: Path) -> AaProgress:
    """The latest A/A's standing as the ledger holds it now; a restart whose row carries
    cycle_date is this cycle's. Never raises: a ledger it cannot read is the unknown state."""
    try:
        return _read_ledger_progress(cycle_date, agents_dir)
    except AaStateUnreadable as exc:
        return AaProgress(AA_PROGRESS.STATE.UNKNOWN, str(exc))
    except Exception as exc:  # noqa: BLE001 — an unread ledger is a reported state, never a raise
        return AaProgress(AA_PROGRESS.STATE.UNKNOWN, _describe_fault(exc))


def _read_ledger_progress(cycle_date: str, agents_dir: Path) -> AaProgress:
    """Raises on a fault of the state reads; an open window's days have their own unread form."""
    state = AA_PROGRESS.STATE
    latest = _read_aa_state()
    if latest is None:
        return AaProgress(state.NONE)
    overall, restart_reason, restart_key = aa_ledger._read_aa_standing(latest)
    cause = aa_ledger._read_aa_invalidation(latest.id)[1] if latest.is_closed else None
    name, reason = _get_aa_state(latest, overall, cause)
    progress = AaProgress(
        name,
        reason,
        latest.id,
        latest.window_start.isoformat(),
        restart_reason=restart_reason,
        restarted_on=_get_restart_date(latest, restart_key),
        is_restarted_this_cycle=(
            restart_key is not None
            and restart_key == aa_ledger._get_aa_restart_key(latest.id, cycle_date)
        ),
    )
    if name != state.OPEN:
        return progress
    forecast = _read_window_forecast(latest, agents_dir, clock._get_utc_now())
    return progress._replace(duration_rule=latest.duration, **forecast)


def _get_aa_state(
    latest: AaStart, overall: str | None, cause: str | None
) -> tuple[str, str | None]:
    """(state, what closed it without a pass). An invalidation outranks the result, as in the
    power check's read of a passed A/A (power_contract.py → DESIGN_EFFECT_SQL)."""
    state = AA_PROGRESS.STATE
    if not latest.is_closed:
        return state.OPEN, None
    if cause is not None:
        return state.CLOSED, f"invalidated: {cause[:160]}"
    if overall == AA.VERDICT.PASS:
        return state.PASSED, None
    if overall == AA.VERDICT.FAIL:
        return state.FAILED, None
    return state.CLOSED, f"result {overall or 'without an overall verdict'}"


def _get_restart_date(latest: AaStart, restart_key: str | None) -> str | None:
    """The cycle date a restart row's dedupe key ends with."""
    if restart_key is None:
        return None
    return restart_key.removeprefix(aa_ledger._get_aa_restart_key(latest.id, ""))


def _read_window_forecast(latest: AaStart, agents_dir: Path, now: datetime) -> dict:
    """The open window's days, their basis, the earliest finish and the days left; a read fault
    gives the unread basis with its reason instead."""
    basis = AA_PROGRESS.DAYS_BASIS
    try:
        needed, source = _read_window_days(latest, agents_dir, now)
    except Exception as exc:  # noqa: BLE001 — the state stays open; only its days are unread
        reason = str(exc) if isinstance(exc, AaEvidenceUnreadable) else _describe_fault(exc)
        return {"days": AaWindowDays(needed=None, basis=basis.UNREAD, left=None), "reason": reason}
    finish = latest.window_start + timedelta(days=needed)
    left = max(0, math.ceil((finish - now) / timedelta(days=1)))
    return {
        "days": AaWindowDays(needed=needed, basis=source, left=left),
        "earliest_finish": finish.isoformat(),
    }


def _read_window_days(latest: AaStart, agents_dir: Path, now: datetime) -> tuple[int, str]:
    """(the days the window runs, AA_PROGRESS.DAYS_BASIS). The spawn read is skipped when the
    verdict or extension row already fixes the days. Raises on a read fault."""
    basis = AA_PROGRESS.DAYS_BASIS
    roster = _agent_roster(agents_dir)
    verdict_days = aa_ledger._read_aa_verdict_days(latest.id)
    is_extended = verdict_days is None and _read_aa_extension(latest)
    if verdict_days is not None:
        days_basis = basis.VERDICT
    elif is_extended:
        days_basis = basis.EXTENSION
    elif now >= latest.window_start + timedelta(days=latest.duration["days"]):
        days_basis = basis.SPAWN_COUNTS
    else:
        days_basis = basis.SPAWN_COUNTS_SO_FAR
    spawns: Mapping[str, list[SpawnFacts]] = {}
    if days_basis in (basis.SPAWN_COUNTS, basis.SPAWN_COUNTS_SO_FAR):
        if not pg_access.HAS_PG_PATTERN_READ:
            raise AaEvidenceUnreadable("PG pattern reads unavailable (import failed)")
        spawns = aa_ledger._read_aa_spawns(
            roster, _get_roster_names(roster), latest.window_start, now
        )
    days = _get_aa_window_days(
        latest, roster, spawns, is_extended=is_extended, verdict_days=verdict_days
    )
    return days, days_basis


def log_aa_progress(progress: AaProgress) -> None:
    """The cycle's one A/A state line: WARN when the A/A is closed without a pass, failed,
    unread or open past its finish, INFO otherwise. The record keeps an operator's cause as
    given, so the text is flattened here."""
    state = AA_PROGRESS.STATE
    is_warned = progress.state in (state.CLOSED, state.FAILED, state.UNKNOWN) or (
        progress.days is not None and _is_due(progress.days)
    )
    level = "WARN" if is_warned else "INFO"
    text = flatten_log_field(_get_progress_text(progress))
    sys.stderr.write(f"[daemon-cycle] {level}: A/A state — {text}\n")


def _is_due(days: AaWindowDays) -> bool:
    """The finish passed and the A/A stage, which ran before this read, landed no result."""
    return days["left"] == 0


def _get_progress_text(progress: AaProgress) -> str:
    state = AA_PROGRESS.STATE
    label = f"(A/A {progress.start_id})"
    if progress.state == state.NONE:
        return "none: the trial ledger holds no aa-start row"
    if progress.state == state.UNKNOWN:
        return f"unknown: the trial ledger could not be read: {progress.reason}"
    if progress.state == state.PASSED:
        return f"passed {label}"
    if progress.state == state.FAILED:
        return f"failed {label}; {AA_PROGRESS.REOPEN}"
    if progress.state == state.CLOSED:
        return f"closed without a pass {label}: {progress.reason}; {AA_PROGRESS.REOPEN}"
    return (
        f"open {label}: window from {progress.window_start}; {_get_days_text(progress)}; "
        f"{_get_restart_text(progress)}"
    )


def _get_days_text(progress: AaProgress) -> str:
    days = progress.days
    if days is None or days["basis"] == AA_PROGRESS.DAYS_BASIS.UNREAD:
        return f"days needed unread: {progress.reason}"
    needs = f"needs {days['needed']} days ({_get_basis_text(progress, days)})"
    if _is_due(days):
        return f"{needs}, due since {progress.earliest_finish}, result not landed"
    return (
        f"{needs}, earliest finish {progress.earliest_finish} if nothing restarts the window, "
        f"{days['left']} day(s) left"
    )


def _get_basis_text(progress: AaProgress, days: AaWindowDays) -> str:
    basis = AA_PROGRESS.DAYS_BASIS
    rule = progress.duration_rule
    if days["basis"] == basis.VERDICT:
        return "its landed instrument verdict"
    if days["basis"] == basis.EXTENSION:
        return "extended at its duration end"
    if rule is None or progress.window_start is None:
        return days["basis"]
    if days["basis"] == basis.SPAWN_COUNTS:
        return f"spawn counts over its first {rule['days']} days"
    if days["needed"] == rule["days"]:
        return "spawn counts so far"
    duration_end = datetime.fromisoformat(progress.window_start) + timedelta(days=rule["days"])
    return (
        f"spawn counts so far; {rule['days']} once each of the {rule['busiest_agents']} busiest "
        f"agents has {rule['minimum_spawns']} spawns before {duration_end.isoformat()}"
    )


def _get_restart_text(progress: AaProgress) -> str:
    if progress.restart_reason is None:
        return "no restart since its start"
    if progress.is_restarted_this_cycle:
        return f"restarted this cycle: {progress.restart_reason}"
    return f"last restart on cycle date {progress.restarted_on}: {progress.restart_reason}"
