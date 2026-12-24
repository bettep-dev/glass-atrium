"""The agent roster and what intake does with a row whose agent is off it: the roster read from
the top-level `agents/*.md` stems (the charter file excluded), the WARN line and loop event for a
mismatched intake row, and the move of that row to 'dormant'.

daemon_cycle.py imports the names it calls from here. The loop-event helper
is read through `loop_emit` and the status write through `pg_access`, by attribute at call time,
so a test's patch of `daemon_cycle.loop_emit.X` or `daemon_cycle.pg_access.X` reaches this part.
The charter file's name comes from paths.py; only its name is read, so the roster does not depend
on HOME. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only
the code that stays in daemon_cycle.py. daemon_cycle.py imports this module below its sys.path
pins, for the reason pg_access.py gives. The intake read that calls these stays in
daemon_cycle.py.
"""

from __future__ import annotations

import sys
from pathlib import Path

from daemon_cycle_parts import loop_emit, pg_access
from daemon_cycle_parts.discharge_match import ROSTER
from daemon_cycle_parts.paths import GLOBAL_RULES_FILE


def _agent_roster(agents_dir: Path) -> frozenset[str]:
    """Real agent names = stems of the top-level `agents/*.md`, the non-agent charter excluded
    (single SoT for the roster; the agent set of `_get_agent_body_name` and of
    `scripts/update.sh` → `update_roster_names_from_dir`).

    Intake validates the `agent` column against this set so a task_type value
    (e.g. 'bug-fix') accidentally written into the agent column never yields a
    doomed proposal targeting a non-existent 'bug-fix.md'. Glob failure (missing
    dir / perm) → empty set → caller skips validation (fail-open: never drop
    legitimate patterns).
    """
    try:
        return frozenset(
            p.stem for p in agents_dir.glob("*.md") if p.name != GLOBAL_RULES_FILE.name
        )
    except OSError:
        return frozenset()


def _warn_roster_mismatch(agent: str, signature: str, event_ts: str) -> None:
    """Roster-mismatch intake row → stderr WARN + loop-event emit, then skip.

    A dropped intake row must stay observable (Precondition Loud-Fail):
    eval_result='roster-mismatch' rows in core.autoagent_loop_events surface
    the drop to the monitor; the stderr line names the offending agent value
    for log-side triage.
    """
    sys.stderr.write(
        f"[daemon-cycle] WARN: intake roster mismatch — agent {agent!r} is not "
        f"an agents/*.md stem (signature: {signature[:80]!r}); pattern skipped, "
        "loop event emitted\n"
    )
    # Census class — one row per (day, agent, cause); no subject to adjudicate.
    loop_emit._invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": event_ts,
                "agent": agent[:64],  # varchar(64) guard — mirrors the aggregator
                "eval_result": "roster-mismatch",
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": None,
            },
        }
    )


def _put_roster_dormant(pattern_id: int, *, live: bool) -> None:
    """Move an off-roster intake row to 'dormant' so it stops re-entering intake.

    'dormant' is non-terminal: the aggregator's next passing pair returns it to
    'identified' only once its agent is on the agent registry, or while that
    registry is unreadable; an agent still off the roster is then moved again by
    the next writing cycle. A not-matched answer (row moved since the read, or a
    schema without the label) leaves the row in whatever status it holds.
    """
    if not live:
        sys.stderr.write(
            f"[daemon-cycle] roster mismatch (no-write cycle): learning_log "
            f"id={pattern_id} would move to dormant\n"
        )
        return
    result = pg_access._pg_put_learning_pattern_status(pattern_id, "dormant", ROSTER.MISMATCH_REASON)
    if result.outcome == pg_access.TRANSITION_FAILED:
        sys.stderr.write(
            f"[daemon-cycle] WARN: roster mismatch — learning_log id={pattern_id} not "
            "moved to dormant: the call never completed, retried next cycle\n"
        )
