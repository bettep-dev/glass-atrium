"""The live trial's reads and writes of the trial ledger: the open and held trials by agent, a
trial's recorded looks, the open trials' pre-registration rows, the held trials sized on an
invalidated A/A start, and the row writes (the shadow rows with the power pass count and the look
row, the decision and the start). A read raises on a PG fault; a write says in its docstring
whether its fault is raised, returned or one WARN line.

daemon_cycle.py imports the names it calls from here, except the open and the held
trials by agent: those two it reads as attributes of this module at call time
(`trial_ledger._pg_read_open_trials()`), so a test replaces them here and that one patch reaches
every caller. The trial-ledger names are read through `pg_access` by attribute at call time, so a
test's patch of `daemon_cycle.pg_access.X` reaches this part. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py, and no function
here calls another one that a test replaces there.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.signal_records import PowerResult
from daemon_cycle_parts.stage_log import _describe_fault, _warn_shadow
from daemon_cycle_parts.trial_records import Look, ShadowRow, TrialCanary
from daemon_cycle_parts.trial_sql import LIVE_TRIAL

def _pg_read_open_trials() -> dict[str, list[int]]:
    """Agent → proposal ids of its open live trials; raises on any PG fault."""
    return _pg_read_trials(LIVE_TRIAL.OPEN_SQL)


def _pg_read_held_trials() -> dict[str, list[int]]:
    """Agent → proposal ids of its held live trials; raises on any PG fault."""
    return _pg_read_trials(LIVE_TRIAL.HELD_SQL)


def _pg_read_trials(sql: str) -> dict[str, list[int]]:
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(sql, (pg_access.TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
        rows = cur.fetchall()
    trials: dict[str, list[int]] = defaultdict(list)
    for agent, proposal_id in rows:
        trials[agent].append(proposal_id)
    return dict(trials)


def _write_power_pass_count(power: PowerResult, cycle_date: str) -> None:
    _write_shadow_row(
        ShadowRow(
            pg_access.TRIAL_LEDGER.EVENT.POWER_PASS_COUNT,
            pg_access.TRIAL_LEDGER.ACTOR.SHADOW,
            power.counts,
            dedupe_key=f"power-pass-count:{cycle_date}",
        )
    )


def _read_look_payloads(trial_key: str) -> dict[int, dict]:
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.LOOK_SQL, (pg_access.TRIAL_LEDGER.EVENT.LIVE_LOOK, trial_key))
        rows = cur.fetchall()
    return {payload["look"]: payload for (payload,) in rows}


def _get_live_look_row(canary: TrialCanary, look: Look, payload: dict) -> ShadowRow:
    return ShadowRow(
        pg_access.TRIAL_LEDGER.EVENT.LIVE_LOOK,
        pg_access.TRIAL_LEDGER.ACTOR.LIVE,
        payload,
        dedupe_key=f"{canary.key}:look:{look.number}",
    )


def _write_shadow_row(row: ShadowRow, trial: TrialCanary | None = None) -> int | None:
    """Rows landed (0 = dedupe key taken or ledger absent); None after a WARNed fault."""
    try:
        return pg_access._pg_write_trial_ledger_row(
            row.event,
            row.actor,
            row.payload,
            trial_key=None if trial is None else trial.key,
            agent=None if trial is None else trial.agent,
            learning_pattern_id=None if trial is None else trial.pattern_id,
            dedupe_key=row.dedupe_key,
        )
    except Exception as exc:  # noqa: BLE001 — a ledger write fault never fails the cycle
        _warn_shadow(
            f"{row.event} {row.dedupe_key} not written: {_describe_fault(exc)}",
            "the stage continues",
        )
        return None


def _read_trial_canaries() -> list[TrialCanary]:
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.CANARY_SQL, (pg_access.TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
        rows = cur.fetchall()
    return [TrialCanary(*row) for row in rows]


def _read_invalidated_trial_keys() -> frozenset[str]:
    """The held live trials sized on an invalidated A/A start → their keys; raises on a fault."""
    event = pg_access.TRIAL_LEDGER.EVENT
    params = (event.LIVE_PREREGISTRATION, event.AA_INVALIDATION, event.LIVE_PREREGISTRATION)
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.INVALIDATED_SQL, params)
        return frozenset(key for (key,) in cur.fetchall())


def _write_live_decision(
    trial_key: str, agent: str, pattern_id: int | None, payload: dict
) -> int:
    """The trial's one <live trial key>:decision row → rows landed (0 = already decided or the
    ledger absent); raises on a PG fault."""
    return pg_access._pg_write_trial_ledger_row(
        pg_access.TRIAL_LEDGER.EVENT.LIVE_DECISION,
        pg_access.TRIAL_LEDGER.ACTOR.LIVE,
        payload,
        trial_key=trial_key,
        agent=agent,
        learning_pattern_id=pattern_id,
        dedupe_key=f"{trial_key}:decision",
    )


def _write_trial_start(trial: TrialCanary, started_at: datetime) -> str | None:
    """None when the start row landed; otherwise why it did not."""
    payload = {
        "started_at": started_at.isoformat(),
        "text_sha256": trial.payload["canary"]["text_sha256"],
    }
    try:
        landed = pg_access._pg_write_trial_ledger_row(
            pg_access.TRIAL_LEDGER.EVENT.LIVE_START,
            pg_access.TRIAL_LEDGER.ACTOR.LIVE,
            payload,
            trial_key=trial.key,
            agent=trial.agent,
            learning_pattern_id=trial.pattern_id,
            dedupe_key=f"{trial.key}:start",
        )
    except Exception as exc:  # noqa: BLE001 — a fault is a record fault, never a failed cycle
        return _describe_fault(exc)
    return None if landed == 1 else f"{landed} rows landed"
