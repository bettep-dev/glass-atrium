"""The post-apply watches' query texts and time readings: the applied-proposal, regression-warning
and budget-overage statements the discharge stage, the regression gate and the confound signature
select with, the UTC reading of a stored timestamp, and the split of an agent's outcome rows into
the windows before and after an apply. Text and pure functions only: every read that executes a
statement, the env-read windows and thresholds, and the verdicts stay in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on an
install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a test's patch
of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from datetime import datetime, timezone


def _split_outcome_windows(
    rows: list[dict],
    applied_ts: datetime,
) -> tuple[list[dict], list[dict]]:
    """Partition agent outcome rows into (pre, post) windows around the apply.

    A naive record_ts borrows applied_ts's tzinfo (PG returns tz-aware); a
    row without record_ts cannot be placed on either side → skipped.
    """
    pre_rows: list[dict] = []
    post_rows: list[dict] = []
    for row in rows:
        record_ts = row.get("record_ts")
        if record_ts is None:
            continue
        if record_ts.tzinfo is None and applied_ts.tzinfo is not None:
            record_ts = record_ts.replace(tzinfo=applied_ts.tzinfo)
        if record_ts > applied_ts:
            post_rows.append(row)
        else:
            pre_rows.append(row)
    return pre_rows, post_rows


# Unlinked rows are selected too, so the stage can count the legacy rows it skips.
_APPLIED_FOR_DISCHARGE_SELECT_SQL = (
    "SELECT id, learning_pattern_id "
    "FROM core.autoagent_proposals "
    "WHERE status::text = 'applied' AND reviewed_at IS NOT NULL "
    "AND reviewed_at > now() - make_interval(days => %s) "
    "ORDER BY reviewed_at DESC"
)

_REGRESSION_WARNINGS_SELECT_SQL = (
    "SELECT event_ts, agent "
    "FROM core.autoagent_loop_events "
    "WHERE eval_result = %s AND event_ts IS NOT NULL AND agent IS NOT NULL "
    "AND event_ts > now() - make_interval(days => %s) "
    "ORDER BY event_ts DESC"
)

# status 'reverted' is SELECTed, not filtered out: a human back-out releases the
# gate early, and the release is decided in python so it is testable.
_REGRESSION_PROPOSALS_SELECT_SQL = (
    "SELECT id, target_agent, reviewed_at, pattern_label, status::text "
    "FROM core.autoagent_proposals "
    "WHERE status::text IN ('applied', 'reverted') AND reviewed_at IS NOT NULL "
    "AND target_agent IS NOT NULL AND pattern_label IS NOT NULL "
    "AND reviewed_at > now() - make_interval(days => %s) "
    "ORDER BY reviewed_at DESC"
)


def _as_utc(value: object) -> datetime | None:
    """UTC-aware datetime from a stored timestamp, or None when unparseable."""
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


_APPLIED_FOR_CONFOUND_SELECT_SQL = (
    "SELECT target_agent, reviewed_at "
    "FROM core.autoagent_proposals "
    "WHERE status::text = 'applied' AND reviewed_at IS NOT NULL "
    "AND target_agent IS NOT NULL "
    "AND reviewed_at > now() - make_interval(days => %s) "
    "ORDER BY reviewed_at DESC"
)

_OVERAGE_ROWS_SELECT_SQL = (
    "SELECT agent_type, ts "
    "FROM core.budget_overages "
    "WHERE agent_type IS NOT NULL "
    "AND ts > now() - make_interval(days => %s)"
)
