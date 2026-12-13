"""Small pure readings the trial stages share: an arm's share, the pooled z of two arms, which
looks a trial has reached and what a look decides, the harm stop, the follow-up arms, the
sample-ratio check, and the arm and key a spawn or a trial hashes to. Arguments in, values out:
no PG access, no clock, no file.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import hashlib
import math
import statistics
from collections.abc import Mapping, Sequence
from datetime import datetime
from itertools import starmap, takewhile

from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.trial_records import Look, LookAccrual, TrialArms, TrialCanary


def get_trial_key(pattern: Pattern, detection_start: datetime) -> str:
    """64-hex sha256 of agent, learning_pattern_id, metric key and the pair's detection start."""
    parts = (pattern.agent, str(pattern.row_id), str(pattern.metric_key), detection_start.isoformat())
    return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()


def _get_share(count: int, total: int) -> float | None:
    return count / total if total else None


def _get_stage(alpha: float, sides: int, minimum_detectable: dict) -> dict:
    return {
        "alpha": alpha,
        "sides": sides,
        "alpha_per_side": alpha / sides,
        "minimum_detectable": minimum_detectable,
    }


def get_look_payload(look: Look, accrual: LookAccrual) -> dict:
    """One reached look: accrual beside its boundary; with arm data, the primary's z too."""
    payload: dict = {
        "look": look.number,
        "fraction": look.registration["fraction"],
        "milestone": look.registration["milestone"],
        "boundary": look.registration["boundary"],
        "accrued_tasks": accrual.tasks,
    }
    if accrual.arms is not None:
        payload["arms"] = {name: arm._asdict() for name, arm in accrual.arms._asdict().items()}
        payload["z"] = accrual.z
    return payload


def _get_pooled_z(arms: TrialArms) -> float | None:
    """Pooled two-proportion z, a reduction (control rate above treatment) positive; None without variance."""
    control, treatment = arms
    if control.units <= 0 or treatment.units <= 0:
        return None
    pooled = (control.events + treatment.events) / (control.units + treatment.units)
    variance = pooled * (1 - pooled) * (1 / control.units + 1 / treatment.units)
    if variance <= 0:
        return None
    return (control.events / control.units - treatment.events / treatment.units) / math.sqrt(variance)


def _get_reached_looks(looks: Sequence[Mapping[str, float]], accrual: LookAccrual) -> list[Look]:
    """The pre-registered looks, in order, whose milestone the accrual's total tasks reach."""
    return list(
        takewhile(
            lambda look: accrual.tasks >= look.registration["milestone"],
            starmap(Look, enumerate(looks, start=1)),
        )
    )


def _get_look_decision(canary: TrialCanary, payload: dict, *, is_last: bool) -> dict | None:
    """The decision a landing look takes, a validity void aside: the harm stop of its crossed
    checks, else the win at or over the boundary, else the last look's maximum-sample retire;
    None = none due."""
    crossed = [name for name, check in payload["harm"].items() if check["is_crossed"]]
    if crossed:
        return _get_harm_stop(canary, crossed)
    z = payload.get("z")
    if z is not None and z >= payload["boundary"]:
        return {"win": payload}
    if is_last:
        return {"retire": {"reason": "maximum-sample", "agent": canary.agent}}
    return None


def _get_harm_stop(canary: TrialCanary, crossed: Sequence[str]) -> dict:
    """The harm stop naming one crossed check: the primary's ahead of a guardrail's, guardrails
    by name."""
    reason = min(crossed, key=lambda name: (name != "primary", name))
    return {"harm": {"reason": reason, "agent": canary.agent}}


def _get_recorded_harm_stop(
    canary: TrialCanary, recorded: Mapping[int, dict]
) -> tuple[int, dict] | None:
    """The earliest recorded look whose row stores a crossed harm check, beside its harm stop:
    the verdict judged once, at its landing, read as stored — never judged on later data. A row
    whose harm, or a check in it, is no dict stores none, as a row without the key."""
    for number in sorted(recorded):
        harm = recorded[number].get("harm")
        checks = harm.items() if isinstance(harm, dict) else ()
        crossed = [
            name
            for name, check in checks
            if isinstance(check, dict) and check.get("is_crossed") is True
        ]
        if crossed:
            return number, _get_harm_stop(canary, crossed)
    return None


def _get_follow_up_arms(clusters: Sequence[Sequence[tuple[str, int, float]]]) -> dict:
    """Per arm: its counted spawns, their follow-ups, and how many of them were followed at all."""
    arms = {name: {"spawns": 0, "follow_ups": 0, "followed": 0} for name in TrialArms._fields}
    for cluster in clusters:
        for _, arm, follow_ups in cluster:
            row = arms[TrialArms._fields[arm]]
            row["spawns"] += 1
            row["follow_ups"] += int(follow_ups)
            row["followed"] += follow_ups > 0
    return arms


def _is_break_even_map(body: object) -> bool:
    try:
        return isinstance(body, dict) and all(
            isinstance(agent, str)
            and isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value)
            for agent, value in body.items()
        )
    except OverflowError:  # an int past the float range → malformed, not a cycle fault
        return False


def get_spawn_arm(salt_id: int | str, agent_id: str) -> int:
    """sha256 over the salt — a trial's decimal row id, or a re-draw's namespaced text — then
    the MANIFEST agent_id (the hook's `printf '%s%s'` bytes), mod 2."""
    digest = hashlib.sha256(f"{salt_id}{agent_id}".encode()).hexdigest()
    return int(digest, 16) % 2


def _get_sample_ratio_p(control: int, treatment: int) -> float:
    """Two-sided p of a 1:1 split: chi-square goodness of fit, 1 df, no continuity correction."""
    z = abs(treatment - control) / math.sqrt(control + treatment)
    return 2 * (1 - statistics.NormalDist().cdf(z))
