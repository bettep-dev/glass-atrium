"""The loop events and stderr lines of the pattern gates: the shared loop-event envelope, the
WARN of a skipped or snoozed pattern, the skip of a keyless intake row with the INFO line that
counts the ones skipped by design, the skip of a pattern that fails its pair floor, and the INFO
line of a power verdict.

daemon_cycle.py imports the names it calls from here. The loop-event helper call is read
through `loop_emit` by attribute at call time, so a test's patch of `loop_emit._invoke_pg_helper`
reaches every event sent from here. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py. daemon_cycle.py imports this
module after pg_access, which loop_emit reads.
"""

from __future__ import annotations

import sys

from daemon_cycle_parts import loop_emit
from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.park_reasons import (
    NO_METRIC_KEY_EVAL,
    NO_METRIC_KEY_REASON,
    NO_METRIC_KEY_UNEXPECTED_REASON,
    PAIR_FAIL_EVAL,
)
from daemon_cycle_parts.pattern_labels import is_discovery_family_label
from daemon_cycle_parts.power_contract import POWER


def _emit_gate_loop_event(
    agent: str,
    event_ts: str,
    eval_result: str,
    *,
    event_subject: str | None = None,
) -> None:
    """Shared loop-event envelope for the pattern-gate observability helpers.

    Lives once so a schema change to core.autoagent_loop_events cannot land on the
    skip path and miss the fail-open path.

    event_subject: None = census class, keyed per (day, agent, cause); a subject =
    verdict class for a writer verdict cause — the writer refuses either mismatch.
    """
    loop_emit._invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": event_ts,
                "agent": agent[:64],  # varchar(64) guard — mirrors the aggregator
                "eval_result": eval_result,
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": event_subject,
            },
        }
    )


def _warn_pattern_skip(
    agent: str,
    signature: str,
    event_ts: str,
    *,
    eval_result: str,
    reason: str,
    skip_loop_emit: bool = False,
) -> None:
    """Skipped/snoozed pattern → stderr WARN + loop-event emit, never silent.

    Same observability contract as _warn_roster_mismatch (Precondition
    Loud-Fail): eval_result rows in core.autoagent_loop_events surface the drop
    to the monitor; the stderr line carries the recompute / streak detail.
    skip_loop_emit (no-write cycle) keeps the WARN and writes no loop event.
    """
    sys.stderr.write(
        f"[daemon-cycle] WARN: pattern {eval_result} — agent={agent} "
        f"({signature[:80]!r}): {reason}\n"
    )
    if not skip_loop_emit:
        _emit_gate_loop_event(agent, event_ts, eval_result)


def _send_keyless_skip(agent: str, signature: str, event_ts: str) -> bool:
    """One keyless intake row's skip → True when the row is ineligible by design.

    Every keyless row writes its no-metric-key loop event. A discovery family's row is keyless
    by design and gets no stderr line of its own: the caller counts it into
    _send_keyless_skip_count. Any other keyless row keeps its own WARN, so a keyed family's row
    that lost its key, or a row of a family intake does not know, is never folded into a count.
    """
    if is_discovery_family_label(signature.rsplit("|", 1)[0]):
        _emit_gate_loop_event(agent, event_ts, NO_METRIC_KEY_EVAL)
        return True
    _warn_pattern_skip(
        agent,
        signature,
        event_ts,
        eval_result=NO_METRIC_KEY_EVAL,
        reason=NO_METRIC_KEY_UNEXPECTED_REASON,
    )
    return False


def _send_keyless_skip_count(agents: list[str]) -> None:
    """The one INFO line for an intake's by-design keyless skips; `agents` holds one entry per row."""
    if not agents:
        return
    sys.stderr.write(
        f"[daemon-cycle] INFO: pattern {NO_METRIC_KEY_EVAL} — {len(agents)} row(s) of "
        f"{len(set(agents))} agent(s), by design: {NO_METRIC_KEY_REASON}; "
        "the loop events name the agents\n"
    )


def _warn_floor_fail_skip(
    pattern: Pattern, reason: str, event_ts: str, *, skip_loop_emit: bool
) -> None:
    """A floor-failing keyed pattern's named stale-pattern-skip, carrying PAIR_FAIL_EVAL."""
    _warn_pattern_skip(
        pattern.agent,
        pattern.raw_line,
        event_ts,
        eval_result=PAIR_FAIL_EVAL,
        reason=reason,
        skip_loop_emit=skip_loop_emit,
    )


def _send_power_verdict(
    pattern: Pattern, verdict: str, detail: str, event_ts: str, *, skip_loop_emit: bool
) -> None:
    sys.stderr.write(
        f"[daemon-cycle] INFO: power check — agent={pattern.agent} key={pattern.metric_key}: "
        f"{verdict} — {detail}; status unchanged\n"
    )
    if not skip_loop_emit:
        _emit_gate_loop_event(pattern.agent, event_ts, POWER.CHECK_EVAL_PREFIX + verdict)
