"""The A/A criteria that read spawn facts, and the readings beside them: the roster's names, the
window and the days it runs, the balance and delivery criteria with the per-agent arm mismatches,
the look a trial is fed, the tool_use reading, and the validity void a trial takes from the same
criteria, the arm-difference design effect over parent-session clusters, and the engine
criterion: the looks the settled spawns give and the verdict the trial engine returns on them (a
win or a harm stop fails the A/A). No PG access, no file I/O and no clock
read lives here; every function answers from its arguments, the AA contract and the trial engine,
which is read through `lib_access` by attribute at call time.

daemon_cycle.py re-exports every name here. Like spawn_reads.py, this imports
from hooks/: `_outcome_signal` is stdlib-only by contract, and daemon_cycle.py puts the hooks
directory on sys.path before it imports any part, so this imports on an install's python3 3.9 the
same way. Imported by itself, it needs the hooks directory on sys.path. The stages that read and
write the ledger, and the reading of the tool budget from the environment, stay in daemon_cycle.py.
"""

from __future__ import annotations

import math
import statistics
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timedelta

from _outcome_signal import METRIC_BUDGET_OVERAGE, METRIC_EMIT_FAILURE, SpawnFacts, is_pending

from daemon_cycle_parts import lib_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_records import AaCriterion, AaLook, AaStart, AaWindow, ToolUseReading
from daemon_cycle_parts.discharge_match import ROSTER
from daemon_cycle_parts.signal_records import ArmedSpawn
from daemon_cycle_parts.spawn_reads import _get_aa_arms, _get_aa_event_test, _is_aa_emit_failure
from daemon_cycle_parts.trial_math import _get_pooled_z, _get_sample_ratio_p
from daemon_cycle_parts.trial_records import TrialArms, TrialCanary


def _get_roster_names(roster: frozenset[str]) -> list[str]:
    """Every name the roster read resolves to a stem: the stems and their bare or prefixed aliases."""
    prefix = ROSTER.STEM_PREFIX
    bare = {stem[len(prefix) :] for stem in roster if stem.startswith(prefix)}
    return sorted(roster | bare | {prefix + stem for stem in roster})


def _get_aa_days(
    latest: AaStart,
    roster: frozenset[str],
    spawns: Mapping[str, list[SpawnFacts]],
    *,
    is_extended: bool,
) -> int:
    rule = latest.duration
    cutoff = latest.window_start + timedelta(days=rule["days"])
    counts = sorted(
        (
            sum(spawn.started_at < cutoff for spawn in spawns.get(stem, ()))
            for stem in roster
        ),
        reverse=True,
    )[: rule["busiest_agents"]]
    # fewer roster agents than the rule counts → the missing ones are short too
    if (
        is_extended
        or len(counts) < rule["busiest_agents"]
        or min(counts) < rule["minimum_spawns"]
    ):
        return rule["extended_days"]
    return rule["days"]


def _get_aa_window(
    latest: AaStart,
    roster: frozenset[str],
    spawns: Mapping[str, list[SpawnFacts]],
    now: datetime,
    *,
    is_extended: bool,
    verdict_days: int | None,
) -> AaWindow | None:
    """The window at the days _get_aa_window_days gives; None while it runs."""
    days = _get_aa_window_days(
        latest, roster, spawns, is_extended=is_extended, verdict_days=verdict_days
    )
    end = latest.window_start + timedelta(days=days)
    return AaWindow(latest.window_start, end, days) if now >= end else None


def _get_aa_window_days(
    latest: AaStart,
    roster: frozenset[str],
    spawns: Mapping[str, list[SpawnFacts]],
    *,
    is_extended: bool,
    verdict_days: int | None,
) -> int:
    """The days the window runs: those its landed verdict was decided at; before that, its
    duration, or the extended one when the window was extended on a straddle or one of the busiest
    agents was short of the minimum spawns when the duration ended."""
    if verdict_days is not None:
        return verdict_days
    return _get_aa_days(latest, roster, spawns, is_extended=is_extended)


def get_aa_balance_criterion(armed: Mapping[str, Sequence[ArmedSpawn]]) -> AaCriterion:
    """Balance: every agent from BALANCE.MINIMUM_SPAWNS spawns keeps a sample-ratio p of at least
    BALANCE.ALPHA against a 1:1 split; no agent that large fails."""
    tested: dict[str, dict] = {}
    for agent in sorted(armed):
        treatment = sum(item.arm for item in armed[agent])
        control = len(armed[agent]) - treatment
        if control + treatment >= AA.BALANCE.MINIMUM_SPAWNS:
            p_value = _get_sample_ratio_p(control, treatment)
            tested[agent] = {"control": control, "treatment": treatment, "p": p_value}
    failed = [agent for agent, split in tested.items() if split["p"] < AA.BALANCE.ALPHA]
    return AaCriterion(
        AA.VERDICT.PASS if tested and not failed else AA.VERDICT.FAIL,
        {
            "tested": tested,
            "failed": failed,
            "untested": sorted(set(armed) - set(tested)),
        },
    )


def get_aa_delivery_criterion(armed: Mapping[str, Sequence[ArmedSpawn]]) -> AaCriterion:
    """Delivery: at least MINIMUM_DELIVERY_PERCENT of the treatment spawns had every activation
    delivered with one and the same hash, and no control spawn had any activation marked
    delivered, hash or not; no treatment spawn fails. Hook arms that differ from the recomputed arm are recorded per agent
    and decide nothing."""
    items = [item for agent_items in armed.values() for item in agent_items]
    treatment = [item for item in items if item.arm == 1]
    delivered = sum(item.spawn.is_delivered is True for item in treatment)
    # any activation, not every one: this count is the only check on control contamination
    control_delivered = sum(
        item.spawn.is_any_delivered is True for item in items if item.arm == 0
    )
    is_met = (
        bool(treatment)
        and delivered * 100 >= len(treatment) * AA.MINIMUM_DELIVERY_PERCENT
        and control_delivered == 0
    )
    return AaCriterion(
        AA.VERDICT.PASS if is_met else AA.VERDICT.FAIL,
        {
            "treatment": len(treatment),
            "delivered": delivered,
            "control_delivered": control_delivered,
            "arm_mismatches": _get_arm_mismatches(armed),
        },
    )


def _get_arm_mismatches(armed: Mapping[str, Sequence[ArmedSpawn]]) -> dict[str, int]:
    """agent → spawns whose hook-recorded arm differs from the recomputed one; no hook arm is no mismatch."""
    counts = {
        agent: sum(
            item.spawn.arm is not None and item.spawn.arm != item.arm for item in items
        )
        for agent, items in sorted(armed.items())
    }
    return {agent: count for agent, count in counts.items() if count}


def _get_aa_look(items: Sequence[ArmedSpawn], tool_budget: int) -> AaLook:
    return AaLook(
        _get_aa_arms(items, _get_aa_event_test(METRIC_BUDGET_OVERAGE, tool_budget)),
        {METRIC_EMIT_FAILURE: _get_aa_arms(items, _is_aa_emit_failure)},
        get_tool_use_reading(items, is_overage_primary=True),
    )


def get_tool_use_reading(
    items: Sequence[ArmedSpawn], *, is_overage_primary: bool
) -> ToolUseReading | None:
    """Mean shift and pooled sd over spawns with a recorded tool_use line; None below two per arm."""
    control, treatment = (
        [
            item.spawn.tool_use_actual
            for item in items
            if item.arm == arm and item.spawn.tool_use_actual is not None
        ]
        for arm in (0, 1)
    )
    if min(len(control), len(treatment)) < 2:
        return None
    pooled_variance = (
        (len(control) - 1) * statistics.variance(control)
        + (len(treatment) - 1) * statistics.variance(treatment)
    ) / (len(control) + len(treatment) - 2)
    return ToolUseReading(
        statistics.fmean(treatment) - statistics.fmean(control),
        math.sqrt(pooled_variance),
        min(len(control), len(treatment)),
        is_overage_primary,
    )


def _get_validity_void(canary: TrialCanary, counted: Sequence[ArmedSpawn]) -> dict | None:
    """The void due ahead of a harm stop, a win or a retire, on the A/A's criteria over the
    trial's counted spawns: an imbalanced split once BALANCE.MINIMUM_SPAWNS are counted, else
    delivery under MINIMUM_DELIVERY_PERCENT of the treatment spawns or to a control spawn; no
    treatment spawn and nothing delivered to control → None."""
    armed = {canary.agent: counted}
    delivery = get_aa_delivery_criterion(armed)
    is_delivery_read = delivery.detail["treatment"] or delivery.detail["control_delivered"]
    if canary.agent in get_aa_balance_criterion(armed).detail["failed"]:
        reason = "arm-imbalance"
    elif delivery.verdict == AA.VERDICT.FAIL and is_delivery_read:
        reason = "low-delivery"
    else:
        return None
    return {"void": {"reason": reason, "agent": canary.agent}}


def _get_arm_design_effect(
    items: Sequence[ArmedSpawn],
    is_event: Callable[[SpawnFacts], bool],
    now: datetime,
    *,
    seed: str,
) -> lib_access.trial_design.ArmDesignEffect | None:
    """Arm-difference design effect over parent-session clusters; None when undefined.

    Settled spawns with a session only: a NULL session_id counts on no side, a pending spawn waits.
    """
    clusters: dict[str, list[tuple[int, float]]] = defaultdict(list)
    for item in items:
        spawn = item.spawn
        if spawn.session_id is not None and not is_pending(spawn, now):
            clusters[spawn.session_id].append((item.arm, float(is_event(spawn))))
    try:
        return lib_access.trial_design.get_arm_design_effect_reading(list(clusters.values()), seed=seed)
    except ValueError:  # fewer than 2 sessions, an empty arm or no variance → no value
        return None


def get_aa_looks(
    armed: Mapping[str, Sequence[ArmedSpawn]], now: datetime, *, tool_budget: int
) -> list[AaLook]:
    """The roster's settled spawns fed the engine as one trial, a look at each LOOK_FRACTIONS share
    in start order; primary = budget_overage per spawn, tool_use half included."""
    settled = sorted(
        (
            item
            for items in armed.values()
            for item in items
            if not is_pending(item.spawn, now)
        ),
        key=lambda item: (item.spawn.started_at, item.spawn.agent_id),
    )
    if not settled:
        return []
    return [
        _get_aa_look(settled[: math.ceil(fraction * len(settled))], tool_budget)
        for fraction in lib_access.trial_design.LOOK_FRACTIONS
    ]


def get_aa_engine_criterion(
    looks: Sequence[AaLook] | None, *, design_effect: float = 1.0
) -> AaCriterion:
    """The engine fed the A/A as a trial: fails on a win or a harm stop; pending-arms without looks.

    Win: a look's pooled z at or above its boundary. Harm stop: a rate guardrail whose
    treatment rate reaches its minimum detectable fold rise over control, or a tool_use
    reading whose shift reaches its minimum detectable shift (trial_design).
    """
    if not looks:
        return AaCriterion(AA.VERDICT.PENDING_ARMS, {"looks": 0})
    boundaries = lib_access.trial_design.get_boundaries()
    wins = [
        number
        for number, (look, boundary) in enumerate(zip(looks, boundaries), start=1)
        if (z := _get_pooled_z(look.arms)) is not None and z >= boundary
    ]
    harms = sorted(
        {
            name
            for look in looks
            for name, arms in look.guardrails.items()
            if _is_harm_stop(arms, design_effect)
        }
        | {
            AA.TOOL_USE_GUARDRAIL
            for look in looks
            if _is_tool_use_harm_stop(look.tool_use, design_effect)
        }
    )
    return AaCriterion(
        AA.VERDICT.FAIL if wins or harms else AA.VERDICT.PASS,
        {"looks": len(looks), "win_looks": wins, "harm_stops": harms},
    )


def _is_harm_stop(arms: TrialArms, design_effect: float) -> bool:
    control, treatment = arms
    per_arm = min(control.units, treatment.units)
    if per_arm < 1:
        return False
    base_rate = control.events / control.units
    try:
        fold = lib_access.trial_design.get_rate_harm(
            base_rate, per_arm, design_effect=design_effect
        )
    except ValueError:  # a control rate of 0 or 1 has no fold rise
        return False
    return treatment.events / treatment.units >= fold * base_rate


def _is_tool_use_harm_stop(
    reading: ToolUseReading | None, design_effect: float
) -> bool:
    """Overage-primary: shift ≥ harm, upward only; two-sided: |shift| ≥ harm."""
    if reading is None:
        return False
    try:
        harm = lib_access.trial_design.get_tool_use_harm(
            reading.sd,
            reading.per_arm,
            is_overage_primary=reading.is_overage_primary,
            design_effect=design_effect,
        )
    except ValueError:  # a zero sd has no harm value, as a rate of 0 or 1 has none
        return False
    shift = reading.shift if reading.is_overage_primary else abs(reading.shift)
    return shift >= harm
