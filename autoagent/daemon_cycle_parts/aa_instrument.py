"""The A/A's instrument: the D1 break-even contract (the metric it reads, its readings and
verdicts, the break-even bound and where the owner's reference numbers live) and the extension
record that keeps an extended window extended: its key, its read and its write. The read raises
on a PG fault; a write fault is one WARN line from the row writer, and the next cycle retries.

Split out of daemon_cycle.py, which imports the names it calls from here. The trial-ledger names
are read through `pg_access` by attribute at call time, so a test's patch of
`daemon_cycle.pg_access.X` reaches this part. Like aa_ledger.py, it imports `_outcome_signal`
from hooks/, which daemon_cycle.py puts on sys.path before it imports any part. Nothing here
reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays
in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from types import SimpleNamespace

from _outcome_signal import METRIC_BUDGET_OVERAGE

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_ledger import _write_aa_row
from daemon_cycle_parts.aa_records import AaStart

# D1 break-even rule: the A/A's switch between injection (R1) and the switchback (R2)
INSTRUMENT = SimpleNamespace(
    METRIC_KEY=METRIC_BUDGET_OVERAGE,  # per spawn, tool_use half included — the binding version
    READING=SimpleNamespace(
        HOLDS="r1-holds", SWITCH="switch-to-r2", STRADDLE="straddle", UNDECIDED="undecided"
    ),
    VERDICT=SimpleNamespace(
        HOLDS="r1-holds", SWITCH="switch-to-r2", EXTEND="extend", RELAY="relay"
    ),
    BREAK_EVEN=SimpleNamespace(
        # a break-even at or below this cannot decide a trial at design effect 1 → excluded, named
        DECIDABLE=1.0,
        # the owner's D1 break-evens: a local {agent: number} file in the data root, never shipped
        REFERENCE_SEGMENTS=("learning", "instrument-reference.json"),
    ),
)


def _read_aa_extension(latest: AaStart) -> bool:
    """Whether the window was extended at its duration end. Raises on a PG fault."""
    params = {
        "event": pg_access.TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT,
        "dedupe_key": _get_aa_extension_key(latest),
    }
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.EXTENSION, params)
        row = cur.fetchone()
    if row is None:
        raise LookupError("the statement returned no row")
    (is_extended,) = row
    return is_extended


def _get_aa_extension_key(latest: AaStart) -> str:
    """Keyed on the window's salt: a restart opens a window that may extend again."""
    event = pg_access.TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT
    return f"{event}:{latest.id}:{INSTRUMENT.VERDICT.EXTEND}:{latest.salt_id}"


def _write_aa_extension(latest: AaStart, payload: dict) -> None:
    """Durable, so later cycles read the extension instead of recomputing the verdict at a later
    now, where it could flip and close the window early. A write fault WARNs; the next cycle retries."""
    dedupe_key = _get_aa_extension_key(latest)
    landed = _write_aa_row(pg_access.TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT, payload, dedupe_key)
    if landed is not None:
        sys.stderr.write(
            f"[daemon-cycle] INFO: A/A {latest.id} straddles at {payload['window_days']} days;"
            f" window extended to {latest.duration['extended_days']} ({dedupe_key})\n"
        )
