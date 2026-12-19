"""What the --aa-start and --aa-invalidate commands say when they write nothing: one stderr line
naming the refusal and the exit status the command returns for it, and the report for an
invalidation whose write landed no row (already recorded → 0, nothing reads back → refused).

Split out of daemon_cycle.py, which imports the names it calls from here. Nothing here reads a
daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays in
daemon_cycle.py.
"""

from __future__ import annotations

import sys

from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_ledger import _read_aa_invalidation
from daemon_cycle_parts.cycle_records import ExitCode
from daemon_cycle_parts.stage_log import _describe_fault


def _refuse_aa_start(reason: str, detail: str) -> int:
    sys.stderr.write(
        f"[daemon-cycle] --aa-start refused: {reason} — {detail}; nothing written\n"
    )
    return ExitCode.AA_START_REFUSED


def _refuse_unconfirmed_aa_invalidation(start_id: int) -> int:
    sys.stderr.write(
        f"[daemon-cycle] --aa-invalidate refused: {AA.REFUSAL.OPEN_UNCONFIRMED} — A/A {start_id} "
        "is the running A/A (its start reads as open), and invalidating it closes it "
        "irreversibly; rerun with --confirm-open-aa to close it; nothing written\n"
    )
    return ExitCode.AA_INVALIDATION_UNCONFIRMED


def _report_aa_invalidation(start_id: int) -> int:
    """A write that landed nothing: the writer returns 0 for a taken key and for an absent table
    alike → the recorded invalidation read back → 0; none → refused."""
    try:
        _, recorded = _read_aa_invalidation(start_id)
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNREADABLE, _describe_fault(exc))
    if recorded is None:
        return _refuse_aa_invalidation(
            AA.REFUSAL.LEDGER_UNWRITABLE, "the write landed no row and none reads back"
        )
    sys.stderr.write(
        f"[daemon-cycle] INFO: A/A {start_id} already invalidated (cause: {recorded!r}); "
        "nothing written\n"
    )
    return 0


def _refuse_aa_invalidation(reason: str, detail: str) -> int:
    sys.stderr.write(
        f"[daemon-cycle] --aa-invalidate refused: {reason} — {detail}; nothing written\n"
    )
    return ExitCode.AA_INVALIDATION_REFUSED
