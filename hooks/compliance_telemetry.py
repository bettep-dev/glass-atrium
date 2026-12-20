#!/usr/bin/env python3
"""Shared compliance-rate SoT (plan doc 57031 T3/T4).

Single home for the compliance-rate computation that the daemon cycle
(autoagent/daemon_cycle.py) and the learning aggregator
(hooks/learning-aggregator.py) previously duplicated:

  ``compute_compliance_rate`` — a TRUE compliance rate derived from an ACTUAL
     event source (the workflow-gate trace log), never the degenerate
     ``1 - (override+trip)/(override+trip)`` that algebraically collapses to a
     0/1 flag. The rate is ``pass / total`` over real gate encounters. When no
     durable event source exists for a dimension, the rate is ``None``
     (insufficient-data) — NEVER a fabricated 0.0/1.0 (plan Principle 7 Goodhart
  guard + honest-telemetry requirement).

The JSONL signal-store writer half (``append_signal`` + ``SIGNAL_STORE_FILE``)
is RETIRED: both populated families now land in Postgres and the store is a
frozen archive, so the module keeps only the rate half.

DETECTION-ONLY: nothing here blocks or raises into a cycle. Every public helper
is fail-soft — an unreadable log degrades to insufficient-data, never an
exception that reaches the caller.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# Pin this hook's own dir on sys.path so the sibling ga_paths seam resolves under
# any invocation (script or importlib) — mirrors learning-aggregator.py's insert.
_HOOKS_DIR = str(Path(__file__).resolve().parent)
if _HOOKS_DIR not in sys.path:
    sys.path.insert(0, _HOOKS_DIR)
import ga_paths  # noqa: E402 — sys.path insert immediately above


def _resolve(env_key: str, default: Path) -> Path:
    """Resolve a path at CALL time, env first (so a test env override applied
    AFTER import still redirects), falling back to the import-time default."""
    return Path(os.environ.get(env_key, str(default)))


def insufficient_data_rate(*, source: object = None) -> dict[str, object]:
    """The canonical insufficient-data compliance dict (rate=None, zero counts).

    Single home for the shape both ``compute_compliance_rate``'s ``total<=0``
    branch and a caller's module-absent fallback return, so the contract is
    defined once. ``source`` is the compliance_source value (a log path string
    when known, ``None`` when the telemetry module itself is unavailable).
    """
    return {
        "compliance_rate": None,  # None when insufficient data
        "gate_pass_count": 0,
        "gate_trip_count": 0,
        "gate_total_count": 0,
        # No durable override event store exists → honestly insufficient-data.
        "override_rate": None,
        "compliance_source": source,
    }

# --- compliance-rate event source ------------------------------------------

# Durable, append-only gate trace written per gate encounter by
# hooks/enforce-workflow-verify-stage.sh::emit_trace. TAB-delimited columns:
#   ts \t tool_name=Workflow \t verdict=<tag> \t script_len=N
# where <tag> ∈ pass | pass-noscript | unevaluated | block-norev |
# block-noverifydev | block-order | block-docroute | block-entry (historical
# rows may carry the legacy bare 'block', and rows written before the
# 'unevaluated' tag carry a bare 'pass' for a firing the gate could not
# evaluate). This is the ONLY durable compliance event store today, so it
# supplies the denominator (every evaluated row) and the trip numerator
# (verdict=block*).
# Env-overridable for tests. NOTE: a block* verdict is a TRIP (the gate fired),
# not an override.
_DEFAULT_GATE_LOG = str(ga_paths.get_data_root() / "workflow-gate-fired.log")
WORKFLOW_GATE_LOG_FILE = Path(
    os.environ.get("WORKFLOW_GATE_LOG_FILE", _DEFAULT_GATE_LOG)
)


def _resolve_gate_log_file() -> Path:
    return _resolve("WORKFLOW_GATE_LOG_FILE", WORKFLOW_GATE_LOG_FILE)

# A verdict whose value starts with this token is a TRIP (the gate fired a warning):
# block-norev / block-noverifydev / block-order / block-docroute / block-entry
# (+ legacy bare 'block'). A pass-prefixed verdict (pass / pass-noscript) is
# compliant.
_TRIP_VERDICT_PREFIX = "block"
_PASS_VERDICT = "pass"
# A firing the gate could not evaluate (no python3, a verdict helper that
# crashed or passed its time limit). It says nothing about compliance either
# way, so it is left out of the rate: not a pass, not a trip, not in the total.
_UNEVALUATED_VERDICT = "unevaluated"


def parse_gate_log(log_file: Path | None = None) -> dict[str, int | None]:
    """Parse the workflow-gate trace into ``{pass, trip, total}`` counts.

    TAB-aware column split (NOT a regex over TAB boundaries): each row is split
    on the literal TAB, and the ``verdict=`` field is read by key, so column
    REORDERING or an extra field cannot misattribute a count. A malformed row
    (no ``verdict=`` field) is skipped, not counted, and so is a row the gate
    recorded as ``unevaluated``.

    Fail-soft: an absent / unreadable / empty log yields ``total=0`` (which the
    caller maps to compliance_rate=None — insufficient data). NEVER raises.
    """
    target = log_file if log_file is not None else _resolve_gate_log_file()
    pass_count = 0
    trip_count = 0
    total = 0
    try:
        text = target.read_text(encoding="utf-8", errors="replace")
    except OSError:
        # Absent / unreadable → insufficient data, not an error.
        return {"pass": 0, "trip": 0, "total": 0}

    for line in text.splitlines():
        if not line.strip():
            continue
        verdict: str | None = None
        for field in line.split("\t"):
            if field.startswith("verdict="):
                verdict = field[len("verdict="):].strip()
                break
        if verdict is None:
            # Malformed row (no verdict column) — skip, do not count.
            continue
        if verdict == _UNEVALUATED_VERDICT:
            continue
        total += 1
        if verdict.startswith(_TRIP_VERDICT_PREFIX):
            trip_count += 1
        elif verdict.startswith(_PASS_VERDICT):
            # startswith counts pass-noscript (and future pass-* refinements) as
            # pass; safe because the block-prefix trip check above runs FIRST,
            # so no block* row can reach this branch.
            pass_count += 1
        # An unknown non-block, non-pass verdict still counts toward total but is
        # neither pass nor trip (defensive — future verdict values are visible in
        # the total/ratio discrepancy rather than silently miscategorized).
    return {"pass": pass_count, "trip": trip_count, "total": total}


def compute_compliance_rate(
    *,
    log_file: Path | None = None,
    round_ndigits: int = 4,
) -> dict[str, object]:
    """TRUE compliance rate from the gate-trace event source (detection-only).

    ``compliance_rate = pass / total`` over REAL gate encounters — a genuine
    rate in ``[0.0, 1.0]``, NOT the degenerate ``1 - (trip)/(trip)`` flag.

    Insufficient-data contract (honest, never fabricated):
      * ``total == 0`` (log absent / empty / unreadable) → ``compliance_rate``
        is ``None``, NOT 1.0. There is genuinely nothing to measure yet.
      * the OVERRIDE dimension has NO event source: no override event exists.
        The verification-gate same-batch reviewer+DEV race ends in a
        VGATE-REVIEWER-001 warning on orchestrator origin, and the durable
        verification-gate-fired.log that enforce-verification-gate.sh writes
        records tripped-check warnings only — so ``override_rate`` is ALWAYS ``None``
        (insufficient data), never 0.

    Returns a dict carrying the rate, the raw counts, and the override-None note.
    NEVER raises into the cycle.
    """
    counts = parse_gate_log(log_file)
    total = int(counts["total"])
    pass_count = int(counts["pass"])
    trip_count = int(counts["trip"])
    source = str(log_file if log_file is not None else WORKFLOW_GATE_LOG_FILE)

    if total <= 0:
        return insufficient_data_rate(source=source)

    return {
        "compliance_rate": round(pass_count / total, round_ndigits),
        "gate_pass_count": pass_count,
        "gate_trip_count": trip_count,
        "gate_total_count": total,
        # No durable override event store exists → honestly insufficient-data.
        "override_rate": None,
        "compliance_source": source,
    }
