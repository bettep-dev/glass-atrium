"""The A/A's state and its invalidation: the latest A/A and the open one as the stages read them,
the --aa-invalidate command with the row it writes, and the removal of every canary file but an
open live trial's when an A/A closes.

daemon_cycle.py imports the names it calls from here. The latest start and
the open trials are read as attributes of `aa_ledger` and `trial_ledger`, and the ledger write and
its availability flag through `pg_access`, at call time, so a test's patch on any of the three
reaches this part. The functions here call each other by this module's bindings; callers that stay
in daemon_cycle.py read daemon_cycle's bindings. Nothing here reads a daemon_cycle global.
daemon_cycle.py imports this module after pg_access, for the reason pg_access.py gives. The
stages that start, advance and close an A/A stay in daemon_cycle.py.
"""

from __future__ import annotations

import sys

from daemon_cycle_parts import aa_ledger, pg_access, trial_ledger
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_ledger import _get_aa_invalidation_key, _read_aa_invalidation
from daemon_cycle_parts.aa_records import AaStart, AaStateUnreadable
from daemon_cycle_parts.aa_refusals import (
    _refuse_aa_invalidation,
    _refuse_unconfirmed_aa_invalidation,
    _report_aa_invalidation,
)
from daemon_cycle_parts.canary_files import _delete_canaries, _get_canary_files, _get_canary_path
from daemon_cycle_parts.stage_log import _describe_fault, _warn_aa


def invalidate_aa(start_id: int, cause: str, *, is_confirmed: bool = False) -> int:
    """--aa-invalidate: record one A/A start void-by-defect → 0, a repeat reporting the recorded
    cause; refused with a named reason and nothing written → ExitCode.AA_INVALIDATION_REFUSED.

    The record closes an open start, and its passed result's design effects size nothing. The open
    start carries the running A/A and its closure is irreversible (the ledger is append-only), so
    it needs is_confirmed — unconfirmed → ExitCode.AA_INVALIDATION_UNCONFIRMED; a closed start
    needs none. Readers honour the record only on installed code that carries them.
    Closing the open start removes every canary file but an open live trial's at once, as the
    cycle's closed-A/A step does; a closed start's invalidation removes none. Either way the next
    writing cycle voids every held live trial sized on the start, open or won with its row
    pending, and ends its bound row unadjudicated — irreversible too (once-only :decision key).
    """
    cause = cause.strip()
    if not cause:
        return _refuse_aa_invalidation(AA.REFUSAL.CAUSE_MISSING, "--cause names the defect")
    if not pg_access.HAS_PG_LOOP_WRITE:
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNWRITABLE, "PG helper import failed")
    try:
        is_started, _ = _read_aa_invalidation(start_id)
        latest = aa_ledger._read_latest_aa_start()
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNREADABLE, _describe_fault(exc))
    if not is_started:
        return _refuse_aa_invalidation(AA.REFUSAL.UNKNOWN_START, f"no aa-start row {start_id}")
    # only the latest start can be open — the one _read_open_aa_start would return
    is_open = latest is not None and latest.id == start_id and not latest.is_closed
    if is_open and not is_confirmed:
        return _refuse_unconfirmed_aa_invalidation(start_id)
    return _write_aa_invalidation(start_id, cause, is_open=is_open)


def _write_aa_invalidation(start_id: int, cause: str, *, is_open: bool) -> int:
    try:
        landed = pg_access._pg_write_trial_ledger_row(
            pg_access.TRIAL_LEDGER.EVENT.AA_INVALIDATION,
            pg_access.TRIAL_LEDGER.ACTOR.AA,
            {"start_id": start_id, "cause": cause},
            dedupe_key=_get_aa_invalidation_key(start_id),
        )
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNWRITABLE, _describe_fault(exc))
    if landed != 1:
        return _report_aa_invalidation(start_id)
    if is_open:
        # the hook delivers a file by its lease, not by ledger state → removed now, not next cycle
        _delete_aa_canaries("the A/A is invalidated")
    closure = "it was the open A/A, now closed irreversibly" if is_open else "it reads as closed"
    sys.stderr.write(
        f"[daemon-cycle] INFO: A/A {start_id} invalidated (cause: {cause!r}); {closure}, "
        "and its result sizes nothing\n"
    )
    return 0


def _delete_aa_canaries(reason: str) -> None:
    """Remove every canary file but an open live trial's — the trial stage owns that one. Open
    trials unreadable → WARN, none removed."""
    try:
        open_trials = trial_ledger._pg_read_open_trials()
    except Exception as exc:  # noqa: BLE001 — an unread trial state removes no file
        _warn_aa(
            f"open live trials unreadable: {_describe_fault(exc)}",
            "no canary file is removed; the next writing cycle retries",
        )
        return
    kept = {_get_canary_path(agent).name for agent in open_trials}
    _delete_canaries([path for path in _get_canary_files() if path.name not in kept], reason)


def _read_aa_state() -> AaStart | None:
    """The latest A/A, open or closed; None when the ledger holds no aa-start row. Raises
    AaStateUnreadable on a ledger read fault."""
    if not pg_access.HAS_PG_LOOP_WRITE:
        raise AaStateUnreadable("PG helper import failed")
    try:
        return aa_ledger._read_latest_aa_start()
    except Exception as exc:  # any read fault → the one state run_aa_stage WARNs on
        raise AaStateUnreadable(_describe_fault(exc)) from exc


def _read_open_aa_start() -> AaStart | None:
    """The open A/A; None when none is open. Raises AaStateUnreadable on a ledger read fault."""
    latest = _read_aa_state()
    return None if latest is None or latest.is_closed else latest
