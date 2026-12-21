"""The A/A's reads and writes of the trial ledger: the latest start, its result with the restart
that opened its window, a start's invalidation and
the window days its instrument verdict landed at, the roster's spawns, the join counts and the
spool closes in a window, and the row writes (the start, the restart, the instrument verdict, the design
effects of one A/A, and the one writer every A/A row goes through). Each read raises on a PG fault unless it says otherwise; a
write fault is one WARN line and None.

daemon_cycle.py imports the names it calls from here, except the latest start,
which it reads as an attribute of this module at call time (`aa_ledger._read_latest_aa_start()`),
so a test replaces it here and that one patch reaches every caller. This part reads the two
PG helper modules through `pg_access`, by attribute and at call time, the way daemon_cycle.py
does: a test's patch of `daemon_cycle.pg_access.X` reaches these functions too. So daemon_cycle.py
imports this part after `pg_access`, below its sys.path pins. Like spawn_reads.py, it imports
`_outcome_signal` from hooks/. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py. The void row is written in
aa_void.py and the extension row in aa_instrument.py.
"""

from __future__ import annotations

import sys
from collections import defaultdict
from collections.abc import Mapping
from datetime import datetime

from _outcome_signal import PairWindows, SpawnFacts, WindowStarts

from daemon_cycle_parts import clock, lib_access, pg_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_records import AaRestart, AaStart, AaWindow
from daemon_cycle_parts.discharge_match import _get_roster_alias
from daemon_cycle_parts.manifest_lines import MANIFEST_SPOOL_CLOSED_EVAL_RESULT
from daemon_cycle_parts.stage_log import _describe_fault, _warn_aa


def _read_latest_aa_start() -> AaStart | None:
    """The latest aa-start row → AaStart; None when no A/A was ever started. Raises on a PG fault."""
    params = {
        "start": pg_access.TRIAL_LEDGER.EVENT.AA_START,
        "result": pg_access.TRIAL_LEDGER.EVENT.AA_RESULT,
        "result_prefix": f"{pg_access.TRIAL_LEDGER.EVENT.AA_RESULT}:",
        "invalidation": pg_access.TRIAL_LEDGER.EVENT.AA_INVALIDATION,
        "invalidation_prefix": f"{pg_access.TRIAL_LEDGER.EVENT.AA_INVALIDATION}:",
        "fingerprinted": [pg_access.TRIAL_LEDGER.EVENT.AA_START, pg_access.TRIAL_LEDGER.EVENT.AA_RESTART],
    }
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.LATEST_START, params)
        row = cur.fetchone()
    return None if row is None else AaStart(*row)


def _read_aa_invalidation(start_id: int) -> tuple[bool, str | None]:
    """(an aa-start row carries the id, its invalidation's cause | None). Raises on a PG fault."""
    params = {
        "start": pg_access.TRIAL_LEDGER.EVENT.AA_START,
        "start_id": start_id,
        "event": pg_access.TRIAL_LEDGER.EVENT.AA_INVALIDATION,
        "dedupe_key": _get_aa_invalidation_key(start_id),
    }
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.INVALIDATION, params)
        row = cur.fetchone()
    if row is None:
        raise LookupError("the statement returned no row")
    is_started, cause = row
    return bool(is_started), cause


def _get_aa_invalidation_key(start_id: int) -> str:
    return f"{pg_access.TRIAL_LEDGER.EVENT.AA_INVALIDATION}:{start_id}"


def _write_aa_start(fingerprint: dict[str, str], *, previous: int) -> tuple[str, str] | None:
    """Write the aa-start row → None; refused → (AA.REFUSAL reason, detail), nothing written."""
    # keyed on the start it follows → of two racing starts only one lands
    dedupe_key = f"{pg_access.TRIAL_LEDGER.EVENT.AA_START}:after:{previous}"
    payload = {
        "fingerprint": fingerprint,
        "started_at": clock._get_utc_now().isoformat(),
        "duration": AA.DURATION,
    }
    try:
        landed = pg_access._pg_write_trial_ledger_row(
            pg_access.TRIAL_LEDGER.EVENT.AA_START,
            pg_access.TRIAL_LEDGER.ACTOR.AA,
            payload,
            dedupe_key=dedupe_key,
        )
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return AA.REFUSAL.LEDGER_UNWRITABLE, _describe_fault(exc)
    if landed != 1:
        return AA.REFUSAL.ALREADY_OPEN, f"start key {dedupe_key} taken by a concurrent start"
    sys.stderr.write(
        f"[daemon-cycle] INFO: A/A started ({dedupe_key}) on {len(fingerprint)} fingerprint "
        "entries; each writing cycle evaluates it until its aa-result\n"
    )
    return None


def _write_aa_restart(start_id: int, restart: AaRestart, cycle_date: str) -> None:
    dedupe_key = _get_aa_restart_key(start_id, cycle_date)
    payload = {"start_id": start_id, **restart._asdict()}
    _write_aa_row(pg_access.TRIAL_LEDGER.EVENT.AA_RESTART, payload, dedupe_key)


def _get_aa_restart_key(start_id: int, cycle_date: str) -> str:
    return f"{pg_access.TRIAL_LEDGER.EVENT.AA_RESTART}:{start_id}:{cycle_date}"


def _read_aa_standing(latest: AaStart) -> tuple[str | None, str | None, str | None]:
    """(the start's aa-result overall; None before one lands, the reason of the restart row that
    opened its window, that row's dedupe key; both None when the window is the start's own).
    Raises on a PG fault."""
    params = {
        "result": pg_access.TRIAL_LEDGER.EVENT.AA_RESULT,
        "result_key": f"{pg_access.TRIAL_LEDGER.EVENT.AA_RESULT}:{latest.id}",
        "restart": pg_access.TRIAL_LEDGER.EVENT.AA_RESTART,
        "salt_id": latest.salt_id,
    }
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.STANDING, params)
        row = cur.fetchone()
    if row is None:
        raise LookupError("the statement returned no row")
    overall, restart_reason, restart_key = row
    return overall, restart_reason, restart_key


def _read_aa_verdict_days(start_id: int) -> int | None:
    """The window days the start's instrument verdict landed at; None before it lands. Raises on a
    PG fault."""
    params = {
        "event": pg_access.TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT,
        "dedupe_key": _get_aa_verdict_key(start_id),
    }
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.VERDICT_DAYS, params)
        row = cur.fetchone()
    return None if row is None else row[0]


def _get_aa_verdict_key(start_id: int) -> str:
    return f"{pg_access.TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT}:{start_id}"


def _read_aa_spawns(
    roster: frozenset[str], names: list[str], start: datetime, now: datetime
) -> dict[str, list[SpawnFacts]]:
    """Each roster stem's spawns started in [start, now), MANIFEST aliases folded onto the stem."""
    _, spawns_by_type = pg_access._pg_read_spawn_facts(
        names, PairWindows(WindowStarts(start, start, start), now)
    )
    spawns: dict[str, list[SpawnFacts]] = defaultdict(list)
    for agent_type, agent_spawns in spawns_by_type.items():
        stem = (
            agent_type
            if agent_type in roster
            else _get_roster_alias(agent_type, roster)
        )
        if stem is not None:
            spawns[stem].extend(
                spawn for spawn in agent_spawns if spawn.started_at >= start
            )
    return spawns


def _read_aa_join_counts(names: list[str], window: AaWindow) -> tuple[int, int]:
    """(roster outcomes recorded in the window, those that join their spawn). Raises on a PG fault."""
    params = {"agents": names, "start": window.start, "end": window.end}
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.JOIN_COVERAGE, params)
        row = cur.fetchone()
    if row is None:
        raise LookupError("the statement returned no row")
    outcomes, joined = row
    return outcomes, joined


def _read_aa_spool_closes(
    start: datetime,
) -> dict[str, tuple[int | None, int | None]] | None:
    """Spool → (lines read, lines without a row) per close recorded from start; None on a schema
    without the count columns. Raises on any other PG fault."""
    params = {"event": MANIFEST_SPOOL_CLOSED_EVAL_RESULT, "start": start}
    try:
        with pg_access._pg_connect() as conn, conn.cursor() as cur:
            cur.execute(AA.SQL.SPOOL_CLOSES, params)
            rows = cur.fetchall()
    except Exception as exc:
        if getattr(exc, "sqlstate", None) != AA.UNDEFINED_COLUMN_SQLSTATE:
            raise
        return None
    return {spool: (lines_read, lost) for spool, lines_read, lost in rows}


def _write_instrument_verdict(start_id: int, payload: dict) -> bool:
    """The D1 verdict row (a taken key = written earlier); False after a WARNed fault, the result
    deferred."""
    event = pg_access.TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT
    if _write_aa_row(event, payload, _get_aa_verdict_key(start_id)) is None:
        _warn_aa(
            f"A/A {start_id} instrument verdict not written",
            "aa-result deferred to a later cycle",
        )
        return False
    return True


def _write_aa_design_effects(
    start_id: int, effects: Mapping[tuple[str, str], lib_access.trial_design.ArmDesignEffect]
) -> bool:
    """One row per agent and row key (a taken key = written earlier); False after a WARNed fault."""
    event = pg_access.TRIAL_LEDGER.EVENT.AA_ARM_DESIGN_EFFECT
    is_complete = True
    for (agent, row_key), reading in effects.items():
        landed = _write_aa_row(
            event,
            {"metric_key": row_key, **reading._asdict()},
            f"{event}:{start_id}:{agent}:{row_key}",
            agent=agent,
        )
        is_complete = is_complete and landed is not None
    if not is_complete:
        _warn_aa(
            f"A/A {start_id} design effects incomplete",
            "aa-result deferred to a later cycle",
        )
    return is_complete


def _write_aa_row(
    event: str, payload: dict, dedupe_key: str, *, agent: str | None = None
) -> int | None:
    """Rows landed (0 = key taken or ledger absent); None after a WARNed fault."""
    try:
        return pg_access._pg_write_trial_ledger_row(
            event, pg_access.TRIAL_LEDGER.ACTOR.AA, payload, agent=agent, dedupe_key=dedupe_key
        )
    except Exception as exc:  # noqa: BLE001 — a ledger write fault never fails the cycle
        _warn_aa(
            f"{dedupe_key} not written: {_describe_fault(exc)}", "the cycle continues"
        )
        return None
