"""What the trial stage and the graduation stage do with a trial that cannot go on: the read of
the trials whose A/A start is invalidated, the split of the open trials on it, the void of an
invalidated trial and of one that never started, and the won rows the graduation stage keeps. Also
the read of a trial's recorded looks. A fault in a read or in a void's record is WARNed and never
fails the cycle: the reads give None, and a void removes the canary file whether or not its row
lands.

Split out of daemon_cycle.py, which imports the names it calls from here. The PG names are read
through `pg_access` by attribute at call time, so a test's patch of `daemon_cycle.pg_access.X`
reaches this part. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X`
reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.canary_files import (
    _delete_canaries,
    _get_canary_files,
    _get_canary_path,
)
from daemon_cycle_parts.stage_log import (
    STAGE_AREA,
    _describe_fault,
    _log_invalidated_void,
    _log_unstarted_void,
    _warn_shadow,
    _warn_stage,
    _warn_trial,
)
from daemon_cycle_parts.trial_ledger import (
    _read_invalidated_trial_keys,
    _read_look_payloads,
    _write_live_decision,
)
from daemon_cycle_parts.trial_records import OpenTrials, TrialCanary
from daemon_cycle_parts.trial_sql import LIVE_TRIAL


def _read_recorded_looks(canary: TrialCanary) -> dict[int, dict] | None:
    """The trial's recorded look payloads by look number; None (WARN) on a fault."""
    try:
        return _read_look_payloads(canary.key)
    except Exception as exc:  # noqa: BLE001 — a ledger read fault never fails the cycle
        _warn_shadow(
            f"trial {canary.key}: recorded looks unreadable: {_describe_fault(exc)}",
            "no look for it this cycle",
        )
        return None


def _get_split_open_trials(trials: list[TrialCanary]) -> OpenTrials | None:
    """`trials` split on their A/A start's invalidation; None when the invalidations are
    unreadable, WARNed."""
    invalidated = (
        _get_invalidated_trial_keys(STAGE_AREA.TRIAL, "no trial canary written this cycle")
        if trials
        else frozenset()
    )
    if invalidated is None:
        return None
    return OpenTrials(
        [trial for trial in trials if trial.key not in invalidated],
        [trial for trial in trials if trial.key in invalidated],
    )


def _get_invalidated_trial_keys(area: str, scope: str) -> frozenset[str] | None:
    """_read_invalidated_trial_keys; None, with a WARN naming that read under `area`, when it
    faults."""
    try:
        return _read_invalidated_trial_keys()
    except Exception as exc:  # noqa: BLE001 — a read fault holds the stage, never the cycle
        _warn_stage(area, f"invalidated A/A starts unreadable: {_describe_fault(exc)}", scope)
        return None


def _void_invalidated_trial(trial: TrialCanary) -> None:
    """Its void naming the invalidated A/A start; the file it holds removed whether or not the
    row lands — a void the ledger refuses is written by the next writing cycle."""
    start_id = trial.payload.get("aa_start_id")
    void = {
        "reason": LIVE_TRIAL.AA_INVALIDATED_REASON,
        "agent": trial.agent,
        "aa_start_id": start_id,
    }
    cause = f"trial {trial.key}: {trial.agent}'s A/A start {start_id} is invalidated"
    try:
        landed = _write_live_decision(trial.key, trial.agent, trial.pattern_id, {"void": void})
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        _warn_trial(
            f"{cause}, its void not recorded: {_describe_fault(exc)}",
            "no canary written; the next writing cycle retries",
        )
    else:
        _log_invalidated_void(trial, cause, landed)
    path = _get_canary_path(trial.agent)
    if path in _get_canary_files(STAGE_AREA.TRIAL):
        _delete_canaries([path], f"trial {trial.key} voided", STAGE_AREA.TRIAL)


def _void_unstarted_trial(trial: TrialCanary) -> None:
    """Its unstarted void decision row; the file it holds removed whether or not the row lands."""
    payload = {"void": {"reason": LIVE_TRIAL.UNSTARTED_REASON, "agent": trial.agent}}
    try:
        landed = _write_live_decision(trial.key, trial.agent, trial.pattern_id, payload)
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s unstarted void not recorded: "
            f"{_describe_fault(exc)}",
            "no canary written; the next writing cycle retries",
        )
    else:
        _log_unstarted_void(trial, landed)
    path = _get_canary_path(trial.agent)
    if path in _get_canary_files(STAGE_AREA.TRIAL):
        _delete_canaries([path], f"trial {trial.key} unstarted", STAGE_AREA.TRIAL)


def _get_graduating_agents(won_agents: dict[int, str] | None) -> dict[int, str] | None:
    """The won pending rows less each one whose trial's A/A start is invalidated, WARNed by name;
    None, with a named WARN, when that read faults."""
    if not won_agents:
        return won_agents
    invalidated = _get_invalidated_trial_keys(STAGE_AREA.GRADUATION, "no apply call this cycle")
    if invalidated is None:
        return None
    for proposal_id in won_agents:
        if (key := pg_access.get_live_trial_key(proposal_id)) in invalidated:
            _warn_stage(
                STAGE_AREA.GRADUATION,
                f"trial {key}: proposal {proposal_id} won on an A/A start invalidated since",
                "no apply call; the trial decision step ends its row unadjudicated",
            )
    return {
        proposal_id: agent
        for proposal_id, agent in won_agents.items()
        if pg_access.get_live_trial_key(proposal_id) not in invalidated
    }
