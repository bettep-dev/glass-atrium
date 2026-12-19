"""The A/A's instrument: the D1 break-even contract (the metric it reads, its readings and
verdicts, the break-even bound and where the owner's reference numbers live), the read of that
reference file, the verdict over the two readings, and the extension record that keeps an
extended window extended: its key, its read and its write. The extension read raises on a PG
fault; a write fault is one WARN line from the row writer, and the next cycle retries. A
reference file that is absent or unreadable gives no reference reading (INFO or WARN).

Split out of daemon_cycle.py, which imports the names it calls from here. The trial-ledger names
are read through `pg_access` by attribute at call time, so a test's patch of
`daemon_cycle.pg_access.X` reaches this part. Like aa_ledger.py, it imports `_outcome_signal`
from hooks/, and like aa_void.py `ga_paths`; daemon_cycle.py puts hooks/ on sys.path before it
imports any part. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X`
reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace

import ga_paths
from _outcome_signal import METRIC_BUDGET_OVERAGE

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_ledger import _write_aa_row
from daemon_cycle_parts.aa_records import AaStart
from daemon_cycle_parts.stage_log import _describe_fault, _warn_aa
from daemon_cycle_parts.trial_math import _is_break_even_map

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


def _read_reference_break_evens() -> dict[str, float] | None:
    """agent → the owner's D1 break-even from this install's local file; None when the file is
    absent (INFO) or unreadable / not an agent → number object (WARN) → no reference reading."""
    path = ga_paths.get_data_root().joinpath(*INSTRUMENT.BREAK_EVEN.REFERENCE_SEGMENTS)
    scope = "verdict on the recomputed break-even alone"
    try:
        body = json.loads(path.read_bytes().decode("utf-8"))
    except FileNotFoundError:
        sys.stderr.write(
            f"[daemon-cycle] INFO: A/A instrument reference absent at {path}; {scope}\n"
        )
        return None
    # ValueError spans JSONDecodeError, UnicodeError and the int digit limit; RecursionError = depth
    except (OSError, ValueError, RecursionError) as exc:
        _warn_aa(f"instrument reference unreadable at {path}: {_describe_fault(exc)}", scope)
        return None
    if not _is_break_even_map(body):
        _warn_aa(f"instrument reference at {path} is not an agent → number object", scope)
        return None
    return {agent: float(value) for agent, value in body.items()}


def get_instrument_verdict(
    recomputed: str, reference: str | None, *, window_days: int, extended_days: int
) -> str:
    """The D1 verdict: the readings on both break-evens agree → that reading, a straddle extending
    once; disagreeing readings, a straddle after the extension or nothing decidable → owner relay.
    reference None = no owner file on this install → the recomputed reading decides alone."""
    if reference is not None and recomputed != reference:
        return INSTRUMENT.VERDICT.RELAY
    if recomputed in (INSTRUMENT.READING.HOLDS, INSTRUMENT.READING.SWITCH):
        return recomputed
    if recomputed == INSTRUMENT.READING.STRADDLE and window_days < extended_days:
        return INSTRUMENT.VERDICT.EXTEND
    return INSTRUMENT.VERDICT.RELAY
