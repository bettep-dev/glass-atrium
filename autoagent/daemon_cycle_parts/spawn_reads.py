"""Small pure reads over the spawn facts and window counts of hooks/_outcome_signal.py: the
baseline's covered start, coverage and rates, the guardrail readings' members and baselines, the
pair-skip line, the spawns a trial or an A/A counts with their recomputed arms, the A/A's event
tests, and a candidate's lead power pass. No PG access, no file I/O and no clock read lives here;
every function answers from its arguments.

Split out of daemon_cycle.py, which re-exports every name here. Like signal_records.py, this
imports from hooks/: `_outcome_signal` is stdlib-only by contract, and daemon_cycle.py puts the
hooks directory on sys.path before it imports any part, so this imports on an install's python3
3.9 the same way. Imported by itself, it needs the hooks directory on sys.path.
"""

from __future__ import annotations

import statistics
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import datetime, timedelta

from _outcome_signal import (
    BASELINE,
    GRADER_VERDICT_FAIL,
    METRIC_BUDGET_OVERAGE,
    METRIC_EMIT_FAILURE,
    METRIC_NO_SUBAGENT_STOP,
    FloorResult,
    PairWindows,
    SpawnFacts,
    Window,
    WindowCount,
    WindowStarts,
    get_floor_verdict,
    get_follow_up_counts,
    is_floor_half,
    is_metric_event,
    is_task_overrun,
)

from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.signal_records import (
    ArmedSpawn,
    CountInputs,
    PowerInputs,
    PowerPass,
    PowerResult,
    PowerSubject,
)
from daemon_cycle_parts.trial_math import _get_share, get_spawn_arm
from daemon_cycle_parts.trial_records import (
    ArmCount,
    FollowUpBaseline,
    GuardrailBaseline,
    StartedTrial,
    ToolUseBaseline,
    TrialArms,
)


def _get_pair_skip_reason(
    metric_key: str | None, floor: FloorResult | None, detection_start: datetime
) -> str:
    pair = f"{metric_key} pair from {detection_start:%Y-%m-%d}"
    if floor is None:
        return f"{pair}: floor unreadable — no verdict, skipped (fail closed); status unchanged"
    confirmation, baseline = floor.confirmation, floor.baseline
    return (
        f"{pair}: {floor.verdict} — confirmation {confirmation.events}/{confirmation.spawns} "
        f"vs floor-half baseline {baseline.events}/{baseline.spawns}, event sessions "
        f"{floor.detection.sessions}/{confirmation.sessions}; status unchanged"
    )


def _get_method_b_baseline(
    subject: PowerSubject, inputs: PowerInputs, windows: PairWindows
) -> WindowCount:
    """Method-B baseline, information only: floor read over the agent's session-mapped spawns."""
    agent, metric_key = subject.key
    mapped = [spawn for spawn in inputs.spawns.get(agent, []) if spawn.session_id is not None]
    return get_floor_verdict(
        mapped, metric_key, windows, inputs.provenance_start, windows.end
    ).baseline


def _get_spawns_before(
    spawns_by_type: Mapping[str, list[SpawnFacts]], end: datetime
) -> dict[str, list[SpawnFacts]]:
    return {
        agent_type: [spawn for spawn in agent_spawns if spawn.started_at < end]
        for agent_type, agent_spawns in spawns_by_type.items()
    }


def _get_primary_rate(baseline: WindowCount) -> float | None:
    return baseline.events / baseline.spawns if baseline.spawns else None


def _get_baseline_coverage(start: WindowStarts, covered_start: datetime) -> dict:
    """The baseline window and its covered part: the covered start, its days beside the span's."""
    return {
        "coverage": {
            "start": covered_start.isoformat(),
            "days": (start.detection - covered_start) / timedelta(days=1),
            "span_days": BASELINE.SPAN.days,
        },
        "baseline_window": {
            "start": start.baseline.isoformat(),
            "end": start.detection.isoformat(),
        },
    }


def _get_covered_start(detection_start: datetime, provenance_start: datetime | None) -> datetime:
    """The baseline's provenance-covered start; no provenance start covers nothing."""
    covered_start = detection_start if provenance_start is None else provenance_start
    return max(detection_start - BASELINE.SPAN, covered_start)


def _get_tool_use_baseline(spawns: list[SpawnFacts]) -> ToolUseBaseline:
    tool_uses = [
        spawn.tool_use_actual for spawn in spawns if spawn.tool_use_actual is not None
    ]
    return ToolUseBaseline(
        statistics.fmean(tool_uses) if tool_uses else None,
        statistics.stdev(tool_uses) if len(tool_uses) > 1 else None,
    )


def _get_follow_up_baseline(
    spawns_by_type: Mapping[str, list[SpawnFacts]],
    power_pass: PowerPass,
    windows: PairWindows,
    *,
    redelegation_window: timedelta,
) -> FollowUpBaseline:
    """Computed once, for the row and the count's rise: the guardrail readings' floor-half
    members that `get_follow_up_counts` counts at W evaluated at D, their follow-ups from every
    same-type spawn, whichever half."""
    detection_start = windows.start.detection
    member_ids = _get_member_ids(power_pass, detection_start)
    counts = [
        count
        for spawn, count in get_follow_up_counts(
            spawns_by_type,
            power_pass.pattern.agent,
            Window(windows.start.baseline, detection_start),
            redelegation_window=redelegation_window,
            evaluated_at=windows.end,
        )
        if spawn.agent_id in member_ids
    ]
    return FollowUpBaseline(
        len(counts),
        statistics.fmean(counts) if counts else None,
        statistics.stdev(counts) if len(counts) > 1 else None,
    )


def _get_member_ids(power_pass: PowerPass, detection_start: datetime) -> set[str | None]:
    """The guardrail readings' floor-half members, by agent id."""
    return {
        spawn.agent_id
        for spawn in _get_guardrail_members(
            power_pass.spawns, detection_start, power_pass.provenance_start
        )
    }


def get_guardrail_baseline(
    spawns: Iterable[SpawnFacts],
    detection_start: datetime,
    provenance_start: datetime | None,
) -> GuardrailBaseline:
    """Readings over the floor half of the provenance-covered baseline: the spawns the primary counts.

    verified_fail counts only outcome rows with a non-None grader_verdict: a row the grader
    has not reached sits in neither count, and none graded leaves it unread (None), never a
    measured zero.
    """
    members = _get_guardrail_members(spawns, detection_start, provenance_start)
    graded = [
        row
        for spawn in members
        for row in spawn.outcomes
        if row.get("grader_verdict") is not None
    ]
    return GuardrailBaseline(
        _get_share(sum(not spawn.has_subagent_stop for spawn in members), len(members)),
        _get_share(
            sum(row["grader_verdict"] == GRADER_VERDICT_FAIL for row in graded),
            len(graded),
        ),
        _get_tool_use_baseline(members),
    )


def _get_guardrail_members(
    spawns: Iterable[SpawnFacts],
    detection_start: datetime,
    provenance_start: datetime | None,
) -> list[SpawnFacts]:
    """The floor half of the provenance-covered baseline."""
    start = _get_covered_start(detection_start, provenance_start)
    return [
        spawn
        for spawn in spawns
        if spawn.agent_id is not None
        and start <= spawn.started_at < detection_start
        and is_floor_half(spawn.agent_id)
    ]


def _get_verified_fail(spawn: SpawnFacts) -> bool | None:
    """Whether a graded outcome row of the spawn failed verification; None = none graded, as
    the baseline leaves an ungraded row in neither count."""
    verdicts = [row.get("grader_verdict") for row in spawn.outcomes]
    graded = [verdict for verdict in verdicts if verdict is not None]
    return GRADER_VERDICT_FAIL in graded if graded else None


def _get_follow_up_clusters(
    trial: StartedTrial, inputs: CountInputs
) -> list[list[tuple[str, int, float]]]:
    """Per parent session, each closed-window spawn from the start record's second with its
    recomputed arm and its follow-ups at the pre-registered W; an `unknown` id is in no arm."""
    canary = trial.canary
    counts = get_follow_up_counts(
        {canary.agent: inputs.spawns},
        canary.agent,
        Window(trial.started_at.replace(microsecond=0), inputs.evaluated_at),
        redelegation_window=timedelta(minutes=canary.payload["redelegation"]["minutes"]),
        evaluated_at=inputs.evaluated_at,
    )
    clusters: dict[str | None, list[tuple[str, int, float]]] = defaultdict(list)
    for spawn, follow_ups in counts:
        if spawn.agent_id is not None:
            arm = get_spawn_arm(canary.salt_id, spawn.agent_id)
            clusters[spawn.session_id].append((spawn.agent_id, arm, float(follow_ups)))
    return list(clusters.values())


def _get_counted_spawns(
    trial: StartedTrial, spawns: list[SpawnFacts], window_end: datetime
) -> list[ArmedSpawn]:
    """The trial agent's spawns counted from the start record, each under its recomputed arm."""
    # started_at is whole seconds → floored start keeps a first-second spawn, as _bind_to_open_aa
    start = trial.started_at.replace(microsecond=0)
    salt_id = trial.canary.salt_id
    return [
        ArmedSpawn(spawn, get_spawn_arm(salt_id, spawn.agent_id))
        for spawn in spawns
        if spawn.agent_id is not None and start <= spawn.started_at < window_end
    ]


def _get_aa_event_test(metric_key: str, tool_budget: int) -> Callable[[SpawnFacts], bool]:
    """The A/A's event per metric key: budget_overage per spawn with the tool_use half, as the engine scores it."""
    if metric_key == METRIC_BUDGET_OVERAGE:
        return lambda spawn: is_task_overrun((spawn,), tool_budget)
    return lambda spawn: is_metric_event(spawn, metric_key)


def _is_aa_emit_failure(spawn: SpawnFacts) -> bool:
    """The engine's emit-failure harm-stop event: the pre-split union of both legs, so the A/A's
    criteria do not move with the split."""
    return is_metric_event(spawn, METRIC_EMIT_FAILURE) or is_metric_event(
        spawn, METRIC_NO_SUBAGENT_STOP
    )


def get_aa_armed_spawns(
    spawns: Mapping[str, Sequence[SpawnFacts]], salt_id: int
) -> dict[str, list[ArmedSpawn]]:
    """Each agent's spawns under the recomputed arm, whatever the hook recorded; `unknown` ids excluded."""
    return {
        agent: [
            ArmedSpawn(spawn, get_spawn_arm(salt_id, spawn.agent_id))
            for spawn in agent_spawns
            if spawn.agent_id is not None
        ]
        for agent, agent_spawns in spawns.items()
    }


def _get_aa_arms(
    items: Sequence[ArmedSpawn], is_event: Callable[[SpawnFacts], bool]
) -> TrialArms:
    control, treatment = (
        ArmCount(
            sum(is_event(item.spawn) for item in items if item.arm == arm),
            sum(item.arm == arm for item in items),
        )
        for arm in (0, 1)
    )
    return TrialArms(control, treatment)


def _get_lead_pass(power: PowerResult, lead_pattern: Pattern) -> PowerPass | None:
    """The cycle's power pass of the candidate's own lead pattern; None when it has none."""
    lead_key = (lead_pattern.agent, lead_pattern.row_id, lead_pattern.metric_key)
    for power_pass in power.passes:
        pattern = power_pass.pattern
        if (pattern.agent, pattern.row_id, pattern.metric_key) == lead_key:
            return power_pass
    return None
