"""The two reads made over today's pair windows at the day anchor: the per-key evidence a
prompt cites for an agent, and intake's re-check that keeps a keyed pattern only while its pair
passes, with the named skip of one that fails or cannot be read.

daemon_cycle.py imports both names from here. The PG reads and their
availability flag are read through `pg_access`, and the clock through `clock`, by attribute at
call time, so a test's patch of `daemon_cycle.pg_access.X` or of `clock._get_utc_now` reaches this
part. The skip's WARN and loop event go through gate_events.py. Nothing here reads a daemon_cycle
global: a test's patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
Like spawn_reads.py, this imports `_outcome_signal` from hooks/, which daemon_cycle.py puts on
sys.path before it imports any part; daemon_cycle.py imports this module after pg_access, for the
reason pg_access.py gives.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from _outcome_signal import VERDICT_PASS, get_pair_windows

from daemon_cycle_parts import clock, pg_access
from daemon_cycle_parts.gate_events import _warn_pattern_skip
from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.park_reasons import PAIR_FAIL_EVAL
from daemon_cycle_parts.spawn_reads import _get_pair_skip_reason

if TYPE_CHECKING:
    from _outcome_signal import PatternEvidence


def _fetch_pattern_evidence(agent: str) -> dict[str, PatternEvidence] | None:
    """The agent's per-key evidence over today's pair windows; None = unavailable.

    Fail-open like the pre-verify memory: intake already failed closed on the floor, and
    a missing evidence read only thins the prompt.
    """
    if not pg_access.HAS_PG_PATTERN_READ:
        return None
    windows = get_pair_windows(clock._get_utc_now())
    # judged at the day anchor, the instant the intake re-check judged the floor at
    return pg_access._pg_read_pattern_evidence(agent, windows, windows.end)


def drop_pair_failing_patterns(agent: str, patterns: list[Pattern]) -> list[Pattern]:
    """Intake re-check: keep a keyed pattern only while its detection and confirmation pair passes.

    Reads the pair the aggregator's status sweep reads — the UTC-day windows of
    get_pair_windows and the floors of read_pattern_floors — and, like it, evaluates pending
    at the windows' end, the day anchor: on one UTC day both actors read identical windows
    at one instant, so a no-SubagentStop spawn started within PENDING_GRACE before the anchor
    is pending for both all day. Intake rows are 'identified', and the aggregator's
    last_transition_at anchor gates only a 'dormant' row's re-entry, so no anchor
    applies here either. A failing or unreadable pair skips the pattern this cycle
    with a named reason (fail closed — an outage is never a pass); no status write,
    the aggregator owns the move to 'dormant'.
    """
    if not patterns:
        return patterns
    windows = get_pair_windows(clock._get_utc_now())
    evaluated_at = windows.end
    floors = (
        pg_access._pg_read_pattern_floors([agent], windows, evaluated_at) if pg_access.HAS_PG_PATTERN_READ else None
    )
    event_ts = evaluated_at.strftime("%Y-%m-%dT00:00:00.000Z")
    kept: list[Pattern] = []
    for pattern in patterns:
        key = pattern.metric_key
        floor = None if floors is None or key is None else floors.get((agent, key))
        if floor is not None and floor.verdict == VERDICT_PASS:
            kept.append(pattern)
            continue
        reason = _get_pair_skip_reason(pattern.metric_key, floor, windows.start.detection)
        _warn_pattern_skip(
            agent, pattern.raw_line, event_ts, eval_result=PAIR_FAIL_EVAL, reason=reason
        )
    return kept
