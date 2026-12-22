"""The figures a trial's pre-registration states from the trial engine: the re-delegation count's
randomization test and its window row with the margin, the look milestones on the required units,
the per-arm samples a payload states, the no-stop margin, and how far a watch widens over the
trial at equal sample. No PG access, no file I/O and no clock read lives here; every function
answers from its arguments and the trial engine.

daemon_cycle.py imports the names it calls from here. The trial engine is read
through `lib_access` by attribute at call time, so a test's patch of `daemon_cycle.lib_access.X`
reaches this part. The functions here call each other by this module's bindings; callers that
stay in daemon_cycle.py read daemon_cycle's bindings. Nothing here reads a daemon_cycle global.
Like spawn_reads.py, this imports `_outcome_signal` from hooks/, which daemon_cycle.py puts on
sys.path before it imports any part. The stages that build and write the payloads stay in
daemon_cycle.py.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import timedelta

from _outcome_signal import (
    PairWindows,
    Window,
    WindowCount,
    get_overran_gaps,
    get_redelegation_window,
)

from daemon_cycle_parts import lib_access
from daemon_cycle_parts.redelegation_reference import REDELEGATION_ROW, get_reference_rows
from daemon_cycle_parts.signal_records import PowerPass, RosterSpawns
from daemon_cycle_parts.spawn_reads import (
    _get_baseline_coverage,
    _get_covered_start,
    _get_follow_up_baseline,
    _get_primary_rate,
    _get_spawns_before,
)
from daemon_cycle_parts.trial_math import get_spawn_arm


def get_redelegation_test() -> dict:
    """The count's randomization test as a trial pre-registers it: its re-draw count, its
    re-draw salt namespace, and whether look 1 can cross at that count — by the library's own
    budget for the first look."""
    test = REDELEGATION_ROW.TEST
    first_look = lib_access.trial_design.get_randomization_look(
        [],
        get_arm=get_spawn_arm,
        salt_namespace=test.SALT_NAMESPACE,
        redraws=test.REDRAWS,
        fraction=lib_access.trial_design.LOOK_FRACTIONS[0],
    )
    return {
        "redraws": test.REDRAWS,
        "salt_namespace": test.SALT_NAMESPACE,
        "is_first_look_reachable": first_look.budget > 0,
    }


def get_redelegation_row(
    spawns: RosterSpawns, power_pass: PowerPass, windows: PairWindows
) -> dict:
    """W with its tier and gap count by `get_redelegation_window`, over the covered baseline.

    Spawns started at or after D are cut before the primitives, so no spawn from the trial's
    start on moves the row; the pool is every roster type's gaps, the trial's agent included.
    The gap window opens at the guardrail readings' covered start, so W reads no uncovered day.
    """
    cut = _get_spawns_before(spawns.by_type, windows.end)
    detection_start = windows.start.detection
    covered_start = _get_covered_start(detection_start, power_pass.provenance_start)
    gaps = get_overran_gaps(
        cut, Window(covered_start, detection_start), tool_budget=spawns.tool_budget
    )
    pooled_gaps = [gap for type_gaps in gaps.values() for gap in type_gaps]
    own_gaps = gaps.get(power_pass.pattern.agent, [])
    window = get_redelegation_window(own_gaps, pooled_gaps)
    follow_ups = _get_follow_up_baseline(
        cut, power_pass, windows, redelegation_window=timedelta(minutes=window.minutes)
    )
    return {
        **window._asdict(),
        "margin": _get_redelegation_margin(power_pass.baseline),
        "follow_ups": follow_ups._asdict(),
        **_get_baseline_coverage(windows.start, covered_start),
        **get_reference_rows(),
        "blind_spots": list(REDELEGATION_ROW.BLIND_SPOTS),
    }


def _get_redelegation_margin(baseline: WindowCount) -> float | None:
    """The margin is the trial's absolute primary effect, read as follow-ups per spawn."""
    primary_rate = _get_primary_rate(baseline)
    if primary_rate is None:
        return None
    return lib_access.trial_design.DEFAULT_RELATIVE_REDUCTION * primary_rate


def _get_looks(required: float, boundaries: Sequence[float]) -> list[dict]:
    """One look per LOOK_FRACTIONS share: its milestone on the required units and its boundary."""
    return [
        {"fraction": fraction, "milestone": fraction * required, "boundary": boundary}
        for fraction, boundary in zip(lib_access.trial_design.LOOK_FRACTIONS, boundaries)
    ]


def _get_samples(events: int, spawns: int) -> dict:
    """The efficacy and primary-harm per-arm samples the payload states; None outside (0, 1)."""
    if not 0 < events < spawns:
        return {"efficacy": None, "harm": None}
    rate = events / spawns
    return {
        "efficacy": lib_access.trial_design.get_maximum_sample_size(rate),
        "harm": lib_access.trial_design.get_harm_sample_size(rate),
    }


def _get_no_stop_margin(
    primary_rate: float | None, no_stop_rate: float | None
) -> float:
    """The stricter of the 30% rise and the trial's absolute primary effect, a fold at the leg's own rate."""
    relative = 1 + lib_access.trial_design.DEFAULT_RELATIVE_RISE
    if not primary_rate or not no_stop_rate:
        return relative
    absolute = lib_access.trial_design.DEFAULT_RELATIVE_REDUCTION * primary_rate
    return min(relative, 1 + absolute / no_stop_rate)


def _get_widening(row: dict, *, origin: float) -> dict:
    """The watch over the trial at equal sample: in the check's own unit (excess over ``origin``), and on the drift scale."""
    trial, watch = (
        row["trial"]["minimum_detectable"],
        row["watch"]["minimum_detectable"],
    )
    own_unit = {
        key: None
        if trial[key] is None or watch[key] is None
        else (watch[key] - origin) / (trial[key] - origin)
        for key in trial
    }
    drift = _get_drift_widening(row["watch"]["alpha"], row["watch"]["sides"])
    return {"own_unit": own_unit, "drift": drift}


def _get_drift_widening(watch_alpha: float, sides: int) -> dict:
    """Shipped fixed-sample drift ratio, and the ratio with each α's four-look inflation (per side)."""
    is_upward = sides == 1

    def get_drift(alpha: float) -> float:
        return lib_access.trial_design.get_tool_use_harm(
            1.0, 1.0, is_overage_primary=is_upward, alpha=alpha
        )

    fixed = get_drift(watch_alpha) / get_drift(lib_access.trial_design.DEFAULT_ALPHA)
    inflation = lib_access.trial_design.get_inflation_factor(
        alpha=watch_alpha / sides
    ) / lib_access.trial_design.get_inflation_factor(alpha=lib_access.trial_design.DEFAULT_ALPHA / sides)
    return {"fixed_sample": fixed, "four_look": fixed * math.sqrt(inflation)}
