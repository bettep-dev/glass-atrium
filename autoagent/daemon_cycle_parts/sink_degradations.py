"""The detection-only sink degradation channel: the record of each detection measurement lost
to a sink outage — a named warning on stderr and an entry in a list a later reader can
enumerate — so that a sink that is down costs the row, never the cycle, and never in silence.

Split out of daemon_cycle.py, which imports `record_sink_degradation` for its sink writes and
re-exports the read and the clear, which only tests call. The list lives here: reloading
daemon_cycle does not empty it, `clear_sink_degradations` does. Nothing here reads a
daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays in
daemon_cycle.py.
"""

from __future__ import annotations

import sys

# Named channel for a detection-only measurement lost to a sink outage. The
# cycle MUST continue when the sink is down, so a skip has to leave a
# retrievable trace somewhere other than the cycle's exit status.
_SINK_DEGRADATIONS: list[dict[str, str]] = []


def get_sink_degradations() -> list[dict[str, str]]:
    """Degradations recorded so far — one entry per lost detection measurement."""
    return list(_SINK_DEGRADATIONS)


def clear_sink_degradations() -> None:
    _SINK_DEGRADATIONS.clear()


def record_sink_degradation(family: str, error: BaseException) -> None:
    """Record one lost detection-only measurement + emit its named warning.

    Named warning + named channel together are what separate this from silent
    absorption: the operator sees the line, and a later reader can enumerate
    exactly which measurements the outage cost.
    """
    detail = f"{type(error).__name__}: {str(error)[:160]}"
    _SINK_DEGRADATIONS.append({"family": family, "error": detail})
    sys.stderr.write(
        f"[daemon-cycle] WARN: sink unavailable — {family} measurement not "
        f"persisted: {detail}\n"
    )
