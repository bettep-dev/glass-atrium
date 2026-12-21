"""What a trial's look reads and counts: each trial agent's spawns over the pair windows, the
re-delegation count of the reached looks no row records yet with the verdict its row carries, the
counted spawns that have an outcome to read, and a look's z over armed spawns.

daemon_cycle.py imports the names it calls from here. The trial engine and its
captured import failure are read through `lib_access`, and the spawn read through `pg_access`, by
attribute at call time, so a test's patch of `daemon_cycle.lib_access.X` or
`daemon_cycle.pg_access.X` reaches this part. The count calls the verdict's payload by this
module's binding; callers that stay in daemon_cycle.py read daemon_cycle's bindings. Nothing here
reads a daemon_cycle global. Like spawn_reads.py, this imports `_outcome_signal` from hooks/,
which daemon_cycle.py puts on sys.path before it imports any part; daemon_cycle.py imports this
module after pg_access, for the reason pg_access.py gives. The stage that writes the look rows
stays in daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence

from _outcome_signal import PairWindows, SpawnFacts, is_pending

from daemon_cycle_parts import clock, lib_access, pg_access
from daemon_cycle_parts.signal_records import ArmedSpawn, CountInputs
from daemon_cycle_parts.spawn_reads import _get_follow_up_clusters
from daemon_cycle_parts.stage_log import _describe_fault, _warn_shadow
from daemon_cycle_parts.trial_math import _get_follow_up_arms, get_spawn_arm
from daemon_cycle_parts.trial_reads import _get_carried_crossings
from daemon_cycle_parts.trial_records import Look, StartedTrial


def _read_look_spawns(
    trials: list[StartedTrial], windows: PairWindows
) -> Mapping[str, list[SpawnFacts]] | None:
    """Each trial agent's spawns over the pair windows; None (WARN) on a fault, or when the
    trial_design import failed — the look's z reads that module."""
    if lib_access._TRIAL_DESIGN_IMPORT_EXC is not None:
        cause = f"trial_design import failed: {_describe_fault(lib_access._TRIAL_DESIGN_IMPORT_EXC)}"
    else:
        agents = sorted({trial.canary.agent for trial in trials})
        try:
            return pg_access._pg_read_spawn_facts(agents, windows)[1]
        except Exception as exc:  # noqa: BLE001 — a spawn read fault never fails the cycle
            cause = f"trial spawns unreadable: {_describe_fault(exc)}"
    _warn_shadow(cause, "no look this cycle")
    return None


def _get_look_count(
    trial: StartedTrial, reached: Sequence[Look], inputs: CountInputs
) -> dict | None:
    """The re-delegation count for the reached looks no row records yet: judged once, on this
    cycle's data, at the alpha spent through the highest reached look, its cut set on the
    crossings the latest recorded look carries; None when every reached look is recorded — a
    recorded look is never judged again."""
    if all(look.number in inputs.recorded for look in reached):
        return None
    payload = trial.canary.payload
    test = payload["redelegation_test"]
    clusters = _get_follow_up_clusters(trial, inputs)
    carried = _get_carried_crossings(trial.canary, inputs.recorded)
    judged = None if carried is None else lib_access.trial_design.get_randomization_look(
        clusters,
        get_arm=get_spawn_arm,
        salt_namespace=test["salt_namespace"],
        redraws=test["redraws"],
        fraction=reached[-1].registration["fraction"],
        crossed=carried,
    )
    return {
        "window_minutes": payload["redelegation"]["minutes"],
        "arms": _get_follow_up_arms(clusters),
        "reference": test["redraws"] + 1,
        **_get_crossing_payload(judged),
    }


def _get_crossing_payload(look: lib_access.trial_design.RandomizationLook | None) -> dict:
    """The count's verdict as the look row carries it; None = the carried crossings were
    unreadable → no crossing, and none carried on."""
    if look is None:
        return {
            "statistic": None,
            "critical": None,
            "crossed": None,
            "is_crossed": False,
            "label": "unreadable-earlier-look",
        }
    return {
        "statistic": look.statistic,
        "critical": look.critical,
        "crossed": sorted(look.crossed),
        "is_crossed": look.is_crossed,
        "label": None if look.statistic is not None else "undefined",
    }


def _get_settled_spawns(counted: Sequence[ArmedSpawn]) -> list[ArmedSpawn]:
    """The counted spawns with an outcome to read: one that may still be running has none yet
    → in no arm, as get_aa_looks."""
    now = clock._get_utc_now()
    return [item for item in counted if not is_pending(item.spawn, now)]


def _get_look_z(
    items: Sequence[ArmedSpawn], get_value: Callable[[SpawnFacts], float | None]
) -> float | None:
    """The reduction (control mean of a spawn's value above treatment's positive) over its
    independent-spawn standard error, whatever the spawns' sessions; None when undefined. A
    spawn whose value is None is in neither arm."""
    values = [(item.arm, get_value(item.spawn)) for item in items]
    z = lib_access.trial_design.get_independent_z(
        [(arm, float(value)) for arm, value in values if value is not None]
    )
    return None if z is None else -z
