"""The manifest ingest's binding of deliveries to trials: the open trial each agent's deliveries
bind to, the spool offsets the database already holds and the delivered rows it does not, the
salt rows the racing predicate reads and the predicate itself, the stored rows that carry another
hash, the two ledger writes (the unbound delivery and the trial's void), and the judgments over
them: which unjudged row binds, which row binds to the open A/A, what a delivery with no open
trial leaves behind, and which trial a foreign row voids. A read raises on a PG fault unless its
docstring says otherwise; a judgment's fault is one WARN line under the stage's area.

Split out of daemon_cycle.py, which imports the names it calls from here. The PG names are read
through `pg_access` by attribute at call time, so a test's patch of `daemon_cycle.pg_access.X`
reaches this part. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X`
reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from collections.abc import Iterable, Mapping

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_ledger import _write_aa_row
from daemon_cycle_parts.aa_void import _void_aa
from daemon_cycle_parts.canary_files import CANARY, _delete_canaries, _get_canary_path
from daemon_cycle_parts.canary_text import _get_text_sha256
from daemon_cycle_parts.manifest_lines import (
    MANIFEST,
    ManifestExposureAbsent,
    _get_row_trial,
    _get_start_instant,
    _get_trial_floor,
    _is_trial_hash,
)
from daemon_cycle_parts.manifest_records import (
    DeliveryBinding,
    ManifestRow,
    SaltRows,
    StoredManifestRow,
    TrialBinding,
    TrialVoid,
    UnjudgedRows,
)
from daemon_cycle_parts.stage_log import (
    STAGE_AREA,
    _describe_fault,
    _get_void_cause,
    _log_trial_void,
    _warn_trial,
    _warn_unbound,
)
from daemon_cycle_parts.trial_ledger import _write_live_decision
from daemon_cycle_parts.trial_records import StageJudgment
from daemon_cycle_parts.trial_sql import LIVE_TRIAL

def _get_unstored_deliveries(spool: str, rows: list[ManifestRow]) -> list[ManifestRow]:
    """Delivered rows the database does not hold yet — a re-read binds only these. Raises on a
    PG fault, so the spool is kept."""
    delivered = [row for row in rows if row.delivered]
    if not delivered:
        return []
    stored = _read_stored_manifest_offsets(spool)
    return [row for row in delivered if row.line_offset not in stored]


def _read_trial_bindings() -> dict[str, TrialBinding]:
    """Agent (hook_path_safe_key form) → its open live trial, the latest when several; raises on a
    PG fault."""
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.BINDING_SQL, (pg_access.TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
        rows = cur.fetchall()
    return _get_trial_bindings(
        TrialBinding(
            agent, key, pattern_id, text_sha256, committed_at, _get_start_instant(started_at)
        )
        for agent, key, pattern_id, text_sha256, committed_at, started_at in rows
    )


def _get_trial_bindings(trials: Iterable[TrialBinding]) -> dict[str, TrialBinding]:
    """The one mapping rule of the ingest and the trial stage: agent (hook_path_safe_key form) →
    its open live trial; trials given in id order → the latest when several."""
    return {CANARY.UNSAFE_KEY.sub("", trial.agent): trial for trial in trials}


def _is_racing_row(row: ManifestRow, salts: SaltRows) -> bool:
    if row.salt_id in salts.aa_ids:
        return row.delivered_hash == _get_text_sha256(CANARY.AA_TEXT)
    decided = salts.decided.get(row.salt_id) if row.salt_id is not None else None
    return decided == (row.agent_type, row.delivered_hash)


def _write_trial_void(void: TrialVoid, area: str) -> None:
    """Its <live trial key>:decision row; a void the ledger did not take WARNs and is not held —
    the next trial stage reads the stored row again."""
    detail = {"reason": CANARY.VOID_REASON, "agent": void.agent, "text_sha256": void.text_sha256}
    try:
        landed = _write_live_decision(void.key, void.agent, void.pattern_id, {"void": detail})
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        sys.stderr.write(
            f"[daemon-cycle] WARN: {area} — trial {void.key} void not recorded: "
            f"{_get_void_cause(void)}): "
            f"{_describe_fault(exc)}; not held — the next trial stage reads its stored row "
            "again; no canary is written or renewed for that trial at this cycle's trial stage\n"
        )
        return
    _log_trial_void(void, area, landed)


def _write_unbound_delivery(spool: str, row: ManifestRow) -> None:
    """The ledger row the doctor reads for a delivery bound to no trial; keyed by its spool line,
    so a re-read adds none."""
    event = pg_access.TRIAL_LEDGER.EVENT.CANARY_UNBOUND_DELIVERY
    payload = {
        "agent": row.agent_type,
        "spool": spool,
        "line_offset": row.line_offset,
        "salt_id": row.salt_id,
        "delivered_hash": row.delivered_hash,
    }
    _write_aa_row(event, payload, f"{event}:{spool}:{row.line_offset}", agent=row.agent_type)


def _read_stored_manifest_offsets(spool: str) -> frozenset[int]:
    """The line offsets core.spawn_manifest already holds for one spool. Raises on a PG fault."""
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(MANIFEST.STORED_OFFSETS_SQL, {"spool": spool})
        return frozenset(offset for (offset,) in cur.fetchall())


def _read_salt_rows(salt_ids: frozenset[int]) -> SaltRows:
    """The given salt ids naming an aa-start or aa-restart row, and those naming a decided live
    pre-registration with its agent (hook_path_safe_key form) and canary hash. Raises on a PG
    fault."""
    if not salt_ids:
        return SaltRows(frozenset(), {})
    events = pg_access.TRIAL_LEDGER.EVENT
    params = {
        "events": [events.AA_START, events.AA_RESTART, events.LIVE_PREREGISTRATION],
        "ids": sorted(salt_ids),
    }
    with pg_access._pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.SALT_ROWS, params)
        rows = cur.fetchall()
    aa_ids = frozenset(row_id for row_id, event, *_ in rows if event != events.LIVE_PREREGISTRATION)
    decided = {
        row_id: (CANARY.UNSAFE_KEY.sub("", agent), text_sha256)
        for row_id, event, agent, text_sha256, is_decided in rows
        if event == events.LIVE_PREREGISTRATION and is_decided
    }
    return SaltRows(aa_ids, decided)


def _read_other_hash_rows(trials: Mapping[str, TrialBinding]) -> list[StoredManifestRow]:
    """Each mapped agent's stored delivered rows from its trial's commit second whose hash is not
    that trial's canary hash — a row with no hash included — in id order.

    Raises ManifestExposureAbsent on a schema without the exposure columns, never an empty
    result: 'no row' there would read as 'no other text delivered'. Raises on any other PG fault.
    """
    agents = sorted(trials)
    params = {
        "agents": agents,
        "floors": [_get_trial_floor(trials[agent]) for agent in agents],
        "hashes": [trials[agent].text_sha256 for agent in agents],
    }
    try:
        with pg_access._pg_connect() as conn, conn.cursor() as cur:
            cur.execute(MANIFEST.OTHER_HASH_ROWS_SQL, params)
            rows = cur.fetchall()
    except Exception as exc:
        if getattr(exc, "sqlstate", None) != AA.UNDEFINED_COLUMN_SQLSTATE:
            raise
        raise ManifestExposureAbsent from exc
    return [StoredManifestRow(spool, ManifestRow(*columns)) for spool, *columns in rows]


def _judge_other_hash_rows(
    stored: list[StoredManifestRow], binding: DeliveryBinding
) -> StageJudgment:
    """One salt read over the returned rows; unreadable → each trial holding a row unjudged, a
    named WARN, nothing voided — a trial holding none is judged."""
    in_trial = [
        (item, trial)
        for item in stored
        if (trial := _get_row_trial(item.row, binding)) is not None
    ]
    salt_ids = frozenset(item.row.salt_id for item, _ in in_trial if item.row.salt_id is not None)
    try:
        salts = _read_salt_rows(salt_ids)
    except Exception as exc:  # noqa: BLE001 — a read fault never fails the cycle
        unjudged = frozenset(trial.key for _, trial in in_trial)
        _warn_trial(
            f"salt rows unreadable: {_describe_fault(exc)}",
            f"trial(s) {', '.join(sorted(unjudged))} not judged this cycle — no canary written "
            "or renewed for them, a file in place left to its lease unless its unstarted void "
            "removes it",
        )
        return StageJudgment(frozenset(), unjudged)
    return StageJudgment(_void_foreign_rows(in_trial, salts, binding), frozenset())


def _void_foreign_rows(
    in_trial: list[tuple[StoredManifestRow, TrialBinding]],
    salts: SaltRows,
    binding: DeliveryBinding,
) -> frozenset[str]:
    """Each trial's first foreign row in id order voids it → the trial keys voided."""
    voided: set[str] = set()
    for item, trial in in_trial:
        is_foreign = not _is_trial_hash(item.row, binding) and not _is_racing_row(item.row, salts)
        if is_foreign and trial.key not in voided:
            voided.add(trial.key)
            _void_stored_trial_row(item, trial)
    return frozenset(voided)


def _void_stored_trial_row(stored: StoredManifestRow, trial: TrialBinding) -> None:
    """The trial's foreign-hash void by its stored row, its file removed whether or not the row
    lands; a void the ledger refuses is not held — the next stage reads the row again."""
    row = stored.row
    void = TrialVoid(
        trial.key, trial.agent, trial.pattern_id, row.delivered_hash, stored.spool, row.line_offset
    )
    _write_trial_void(void, STAGE_AREA.TRIAL)
    _delete_canaries([_get_canary_path(trial.agent)], f"trial {trial.key} voided", STAGE_AREA.TRIAL)


def _bind_unjudged(spool: str, unjudged: UnjudgedRows, binding: DeliveryBinding) -> None:
    """The rows the racing predicate judges: one salt read; a fault leaves them unbound, named."""
    foreign, outside = unjudged
    rows = foreign + outside
    if not rows:
        return
    try:
        salts = _read_salt_rows(frozenset(row.salt_id for row in rows if row.salt_id is not None))
    except Exception as exc:  # noqa: BLE001 — any read fault leaves the rows unbound, named
        _warn_unbound(spool, len(rows), f"salt rows unreadable: {_describe_fault(exc)}")
        return
    for row in foreign:
        if not _is_racing_row(row, salts):
            _void_trial_row(spool, row, binding)
    for row in outside:
        if not _is_racing_row(row, salts):
            _bind_outside_window(spool, row, binding)


def _bind_to_open_aa(row: ManifestRow, binding: DeliveryBinding) -> bool:
    """True = the row binds to the open A/A; the first foreign hash voids it."""
    latest = binding.latest
    if latest is None or row.agent_type not in binding.roster:
        return False
    # started_at is whole seconds → floored start keeps a first-second delivery in the window
    if row.started_at < latest.window_start.replace(microsecond=0):
        return False
    if row.delivered_hash != _get_text_sha256(CANARY.AA_TEXT) and not binding.is_voided:
        binding.is_voided = True
        _void_aa(latest, row.agent_type, row.delivered_hash)
    return True


def _bind_outside_window(spool: str, row: ManifestRow, binding: DeliveryBinding) -> None:
    """A delivery with no open trial: its unbound row and WARN; the file removed unless the agent
    has an open trial, which owns it."""
    _write_unbound_delivery(spool, row)
    sys.stderr.write(
        f"[daemon-cycle] WARN: manifest binding — {row.agent_type} canary delivered with no "
        f"open trial ({spool} line {row.line_offset}, salt_id={row.salt_id}, "
        f"delivered_hash={row.delivered_hash})\n"
    )
    if row.agent_type not in binding.trials:
        _delete_canaries(
            [_get_canary_path(row.agent_type)], "delivered with no open trial", STAGE_AREA.BINDING
        )


def _void_trial_row(spool: str, row: ManifestRow, binding: DeliveryBinding) -> None:
    """The trial's first foreign row voids it and removes its file whether or not the row lands;
    a later one binds silently."""
    trial = binding.trials[row.agent_type]
    if trial.key in binding.voided:
        return
    binding.voided.add(trial.key)
    void = TrialVoid(
        trial.key, trial.agent, trial.pattern_id, row.delivered_hash, spool, row.line_offset
    )
    _write_trial_void(void, STAGE_AREA.BINDING)
    _delete_canaries(
        [_get_canary_path(trial.agent)], f"trial {trial.key} voided", STAGE_AREA.BINDING
    )
